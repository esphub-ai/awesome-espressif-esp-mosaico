#!/usr/bin/env python3
"""Build one or more EspHub projects in awesome-espressif-esp-mosaico and emit dist artifacts."""

import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile

REPO_ROOT = Path(__file__).resolve().parents[1]
PARTITIONS_DIR = REPO_ROOT / "common" / "partitions"
PROJECTS_DIR = REPO_ROOT / "projects"
RAYLIB_PATCH = PROJECTS_DIR / "common" / "raylib-esphub.patch"

# ESP-IDF image header chip IDs (esp_chip_id_t)
CHIP_IDS = {
    "esp32": 0,
    "esp32s2": 2,
    "esp32c3": 5,
    "esp32s3": 9,
    "esp32c2": 12,
    "esp32c6": 13,
    "esp32h2": 16,
    "esp32p4": 18,
    "esp32c61": 20,
    "esp32c5": 23,
    "esp32s31": 32,
}

BOARDS = {
    "espressif/esp-mosaico": {
        "soc": "esp32s31",
        "flash_mb": 16,
        "flash_bus": "quad",
    },
}

ESP_IMAGE_HEADER_MAGIC = 0xE9
ESP_APP_DESC_MAGIC_WORD = 0xABCD5432
REVISION_RE = re.compile(r"^[0-9a-f]{40}$")
SDK_VERSION_RE = re.compile(r'^#define\s+EH_SDK_VERSION\s+"([^"]+)"', re.M)

RAYLIB_PIP_PACKAGES = (
    "esp-bmgr-assist==0.8.4",
    "Pillow==12.0.0",
    "numpy==2.3.5",
)


def read_sdk_tag() -> str:
    tag = (REPO_ROOT / "sdk.version").read_text(encoding="utf-8").strip().splitlines()[0].strip()
    if not re.match(r"^v\d+\.\d+\.\d+", tag):
        raise SystemExit(f"Invalid sdk.version tag: {tag!r}")
    return tag


def resolve_revision(explicit: str | None) -> str | None:
    candidate = (explicit or os.environ.get("GITHUB_SHA") or "").strip().lower()
    if candidate:
        if not REVISION_RE.match(candidate):
            raise SystemExit(f"Invalid source revision (expected 40-char lowercase hex): {candidate!r}")
        return candidate
    try:
        res = subprocess.run(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"],
            capture_output=True, text=True, check=True,
        )
        sha = res.stdout.strip().lower()
        return sha if REVISION_RE.match(sha) else None
    except Exception:
        return None


def checkout(parent: Path, source: dict, name: str | None = None) -> Path:
    directory = parent / (name or source["repository"].split("/")[-1])
    subprocess.run(["git", "init", "-q", str(directory)], check=True)
    subprocess.run(
        [
            "git", "-C", str(directory), "fetch", "-q", "--depth=1",
            "https://github.com/" + source["repository"] + ".git",
            source["ref"],
        ],
        check=True,
    )
    subprocess.run(["git", "-C", str(directory), "checkout", "-q", "--detach", "FETCH_HEAD"], check=True)
    if source.get("submodules"):
        subprocess.run(
            ["git", "-C", str(directory), "submodule", "update", "--init", "--recursive"],
            check=True,
        )
    return directory


def prepare_eh_agent(sdk_tag: str, root: Path) -> Path:
    explicit = os.environ.get("EH_SDK_DIR", "").strip()
    if explicit:
        agent_dir = Path(explicit).resolve()
        if agent_dir.name != "eh_agent" or not (agent_dir / "CMakeLists.txt").is_file():
            raise SystemExit(
                f"EH_SDK_DIR must point to a directory named 'eh_agent' containing CMakeLists.txt (got {agent_dir})"
            )
        return agent_dir
    return checkout(root, {"repository": "esphub-ai/esphub-sdk", "ref": sdk_tag}, name="eh_agent")


def build_partitions(flash_mb: int, app_size_bytes: int | None, work: Path) -> tuple[Path, int]:
    source = PARTITIONS_DIR / f"{flash_mb}mb.csv"
    with source.open(encoding="utf-8") as handle:
        rows = [
            row
            for row in csv.reader(
                (line for line in handle if line.strip() and not line.lstrip().startswith("#")),
                skipinitialspace=True,
            )
            if row
        ]
    app_row = next((row for row in rows if row[0] == "app"), None)
    if app_row is None:
        raise ValueError(f"Missing app partition in {source}")
    if app_size_bytes is None:
        return source, int(app_row[4], 0)

    app, data = rows[-2:]
    if app[0] != "app" or data[0] != "data":
        raise ValueError("Expected app and data as the last two partitions")
    data_start = int(app[3], 0) + app_size_bytes
    data_size = int(data[3], 0) + int(data[4], 0) - data_start
    if app_size_bytes <= 0 or app_size_bytes % 65536 or data_size < 8192:
        raise ValueError("App size must be a positive multiple of 65536 and leave space for LittleFS")
    app[4], data[3], data[4] = hex(app_size_bytes), hex(data_start), hex(data_size)
    output = work / "partitions.csv"
    with output.open("w", newline="", encoding="utf-8") as table:
        csv.writer(table, lineterminator="\n").writerows(rows)
    return output, app_size_bytes


def inspect_app_image(image: bytes, expected_soc: str, max_app_bytes: int) -> dict:
    if len(image) < 288:
        raise SystemExit(f"ESP app image too small ({len(image)} bytes)")
    if image[0] != ESP_IMAGE_HEADER_MAGIC:
        raise SystemExit(f"Invalid ESP image magic: 0x{image[0]:02x}")
    if len(image) > max_app_bytes:
        raise SystemExit(f"App image ({len(image)} bytes) exceeds app partition ({max_app_bytes} bytes)")

    expected_chip_id = CHIP_IDS[expected_soc]
    chip_id = struct.unpack_from("<H", image, 12)[0]
    if chip_id != expected_chip_id:
        raise SystemExit(f"Image chip_id {chip_id} does not match {expected_soc} ({expected_chip_id})")

    app_desc_magic = struct.unpack_from("<I", image, 32)[0]
    if app_desc_magic != ESP_APP_DESC_MAGIC_WORD:
        raise SystemExit(f"Invalid esp_app_desc_t magic: 0x{app_desc_magic:08x}")

    embedded_version = image[48:80].split(b"\0", 1)[0].decode("ascii", errors="strict")
    project_name = image[80:112].split(b"\0", 1)[0].decode("ascii", errors="strict")
    idf_ver_raw = image[144:176].split(b"\0", 1)[0].decode("ascii", errors="strict")
    idf_version = idf_ver_raw[1:] if idf_ver_raw.startswith("v") else idf_ver_raw
    elf_sha256 = image[176:208].hex()
    if elf_sha256 == "0" * 64:
        raise SystemExit("App image has empty app_elf_sha256")

    return {
        "size": len(image),
        "sha256": hashlib.sha256(image).hexdigest(),
        "elf_sha256": elf_sha256,
        "embedded_version": embedded_version,
        "project_name": project_name,
        "idf_version": idf_version,
    }


def read_compiled_sdk_version(description: dict, expected_sdk_tag: str) -> str:
    agent_dir = None
    for raw_path in description.get("build_component_paths", []):
        candidate = Path(raw_path)
        if candidate.name == "eh_agent":
            agent_dir = candidate
            break
    if agent_dir is None:
        raise SystemExit("Compiled build did not include the eh_agent component")
    header = (agent_dir / "include" / "eh_agent.h").read_text(encoding="utf-8")
    match = SDK_VERSION_RE.search(header)
    if not match:
        raise SystemExit(f"Could not read EH_SDK_VERSION from {agent_dir / 'include' / 'eh_agent.h'}")
    sdk_version = match.group(1)
    expected_version = expected_sdk_tag.lstrip("v")
    if sdk_version != expected_version:
        raise SystemExit(f"Compiled eh_agent version {sdk_version!r} != sdk.version {expected_version!r}")
    return sdk_version


def write_mosaico_notices(output: Path, project: Path, upstream_root: Path, description: dict) -> None:
    sources = list(
        dict.fromkeys(
            [REPO_ROOT, upstream_root, Path(description["idf_path"])]
            + [Path(path) for path in description.get("build_component_paths", [])]
        )
    )
    with ZipFile(output, "w", ZIP_DEFLATED) as notices:
        for index, directory in enumerate(sources):
            if not directory.is_dir():
                continue
            for path in sorted(directory.iterdir()):
                name = path.name.upper()
                if path.is_file() and (
                    name.split(".", 1)[0]
                    in {"LICENSE", "LICENCE", "COPYING", "NOTICE", "THIRD_PARTY_NOTICES", "ASSET_PROVENANCE"}
                    or name.startswith(("LICENSE-", "COPYING-", "NOTICE-"))
                ):
                    notices.write(path, f"{index:03d}-{directory.name}/{path.name}")
        lock = project / "dependencies.lock"
        if lock.is_file():
            notices.write(lock, "dependencies.lock")


def list_all_projects() -> list[str]:
    return sorted(
        entry.name
        for entry in PROJECTS_DIR.iterdir()
        if entry.is_dir() and entry.name != "common" and (entry / "project.json").is_file()
    )


def append_mosaico_esphub_sdkconfig(defaults_path: Path, flash_mb: int, partitions: Path) -> None:
    with defaults_path.open("a", encoding="utf-8") as defaults:
        defaults.write(f"\nCONFIG_ESPTOOLPY_FLASHSIZE_{flash_mb}MB=y\n")
        defaults.write("CONFIG_PARTITION_TABLE_CUSTOM=y\n")
        defaults.write(f'CONFIG_PARTITION_TABLE_CUSTOM_FILENAME="{partitions}"\n')
        defaults.write("CONFIG_MBEDTLS_CERTIFICATE_BUNDLE=y\n")
        defaults.write("CONFIG_MBEDTLS_PEM_WRITE_C=y\n")
        defaults.write("CONFIG_MBEDTLS_X509_CREATE_C=y\n")
        defaults.write("CONFIG_MBEDTLS_X509_CSR_WRITE_C=y\n")
        defaults.write("CONFIG_ESP_MAIN_TASK_STACK_SIZE=20480\n")


def build_project(
    slug: str,
    board_id: str,
    version: str,
    revision: str | None,
    app_size_bytes: int | None,
    out_root: Path,
    work: Path,
    sdk_tag: str,
    eh_agent_dir: Path,
    state: dict,
) -> Path:
    board = BOARDS.get(board_id)
    if board is None:
        raise SystemExit(f"Unsupported board: {board_id}")
    project_dir = PROJECTS_DIR / slug
    manifest = json.loads((project_dir / "project.json").read_text(encoding="utf-8"))
    if board_id not in manifest.get("boards", []):
        raise SystemExit(f"Project {slug!r} does not declare support for board {board_id!r}")

    partitions, max_app_bytes = build_partitions(board["flash_mb"], app_size_bytes, work)
    env = dict(
        os.environ,
        IDF_TARGET=board["soc"],
        EH_AGENT_DIR=str(eh_agent_dir),
    )
    config = work / "sdkconfig"
    build_dir = work / "build"
    options = [
        f"-DSDKCONFIG={config}",
        f"-DPROJECT_VER={version}",
        f"-DEH_AGENT_DIR={eh_agent_dir}",
    ]

    registry_file = project_dir / "registry.json"
    patch_file = project_dir / "esphub.patch"
    local_project = project_dir / "project"
    upstream_root: Path | None = None

    if registry_file.is_file():
        upstream = json.loads(registry_file.read_text(encoding="utf-8"))
        archive = work / "example.tgz"
        with urlopen(upstream["archive"], timeout=60) as download, archive.open("wb") as target:
            shutil.copyfileobj(download, target)
        if hashlib.sha256(archive.read_bytes()).hexdigest() != upstream["sha256"]:
            raise SystemExit(f"{slug}: Raylib example archive checksum mismatch")
        project = work / "project"
        upstream_root = project
        project.mkdir()
        with tarfile.open(archive, "r:gz") as bundle:
            bundle.extractall(project, filter="data")
        subprocess.run(["git", "apply", str(RAYLIB_PATCH.resolve())], cwd=str(project), check=True)
        if not state.get("raylib_deps_installed"):
            subprocess.run(
                [sys.executable, "-m", "pip", "install", "--quiet", *RAYLIB_PIP_PACKAGES],
                check=True,
            )
            state["raylib_deps_installed"] = True
        subprocess.run(
            ["idf.py", "bmgr", "-c", "shared/boards/esp-mosaico/bmgr", "-b", "esp_mosaico"],
            cwd=str(project),
            env=env,
            check=True,
        )
        append_mosaico_esphub_sdkconfig(project / "sdkconfig.defaults", board["flash_mb"], partitions)
    elif patch_file.is_file():
        upstream = json.loads((project_dir / "upstream.json").read_text(encoding="utf-8"))
        source = checkout(work, upstream)
        upstream_root = source
        subprocess.run(["git", "-C", str(source), "apply", str(patch_file.resolve())], check=True)
        project = source if upstream["project"] == "." else source / upstream["project"]
        pip_req = upstream.get("pip_requirements")
        if pip_req:
            subprocess.run(
                [sys.executable, "-m", "pip", "install", "--quiet", "-r", str(project / pip_req)],
                check=True,
            )
        bmgr = upstream.get("bmgr")
        if bmgr:
            subprocess.run(
                ["idf.py", "-C", str(project), "-B", str(build_dir), "bmgr", "-c", bmgr["config"], "-b", bmgr["board"]],
                cwd=str(project),
                env=env,
                check=True,
            )
            stale_sdkconfig = project / "sdkconfig"
            if stale_sdkconfig.is_file():
                stale_sdkconfig.unlink()
        append_mosaico_esphub_sdkconfig(project / "sdkconfig.defaults", board["flash_mb"], partitions)
        target_defaults = project / f"sdkconfig.defaults.{board['soc']}"
        if target_defaults.is_file():
            append_mosaico_esphub_sdkconfig(target_defaults, board["flash_mb"], partitions)
    elif (local_project / "CMakeLists.txt").is_file():
        project = work / "project"
        shutil.copytree(local_project, project)
        with (project / "sdkconfig.defaults").open("a", encoding="utf-8") as defaults:
            defaults.write(f'\nCONFIG_PARTITION_TABLE_CUSTOM_FILENAME="{partitions}"\n')
        upstream_file = project_dir / "upstream.json"
        if upstream_file.is_file():
            upstream = json.loads(upstream_file.read_text(encoding="utf-8"))
            for component, source in upstream.items():
                env["MOSAICO_" + component.upper()] = str(checkout(work, source))
    else:
        raise SystemExit(f"{slug}: unrecognized ESP-Mosaico project layout")

    subprocess.run(
        ["idf.py", "-C", str(project), "-B", str(build_dir), *options, "app"],
        env=env,
        check=True,
    )

    description = json.loads((build_dir / "project_description.json").read_text(encoding="utf-8"))
    image = (build_dir / description["app_bin"]).read_bytes()
    info = inspect_app_image(image, board["soc"], max_app_bytes)
    sdk_version = read_compiled_sdk_version(description, sdk_tag)

    target_dir = out_root / slug / board_id.replace("/", "_")
    target_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / "app.bin").write_bytes(image)
    (target_dir / "app.sha256").write_text(f"{info['sha256']}  app.bin\n", encoding="utf-8")
    if upstream_root is not None:
        write_mosaico_notices(target_dir / "notices.zip", project, upstream_root, description)

    descriptor = {
        "project_slug": slug,
        "project_id": manifest.get("id"),
        "board_id": board_id,
        "soc": board["soc"],
        "version": version,
        "sdk_version": sdk_version,
        "idf_version": info["idf_version"],
        "source_revision": revision,
        "app": {
            "file": "app.bin",
            "size": info["size"],
            "sha256": info["sha256"],
            "elf_sha256": info["elf_sha256"],
        },
    }
    (target_dir / "build.json").write_text(json.dumps(descriptor, indent=2) + "\n", encoding="utf-8")
    print(
        f"Built {slug} ({board_id}) v{version}: {info['size']} bytes, "
        f"SDK {sdk_version}, IDF {info['idf_version']}, sha256 {info['sha256'][:12]}",
        flush=True,
    )
    return target_dir


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--project", help="Single project slug to build")
    selection.add_argument("--projects", nargs="+", help="List of project slugs to build")
    selection.add_argument("--all", action="store_true", help="Build every project")
    parser.add_argument("--board", default="espressif/esp-mosaico", help="Target board ID")
    parser.add_argument("--version", default="0.0.0-dev", help="Release version string")
    parser.add_argument("--revision", help="40-char git commit SHA (defaults to GITHUB_SHA or git HEAD)")
    parser.add_argument(
        "--app-size-bytes",
        type=lambda value: int(value, 0),
        help="Optional app slot override in bytes (64 KiB aligned)",
    )
    parser.add_argument("--out", type=Path, default=REPO_ROOT / "dist", help="Output directory")
    parser.add_argument("--sccache", action="store_true", help="Enable sccache compiler launcher")
    args = parser.parse_args()

    sdk_tag = read_sdk_tag()
    revision = resolve_revision(args.revision)
    if args.all:
        slugs = list_all_projects()
    elif args.project:
        slugs = [args.project]
    else:
        slugs = args.projects

    if args.sccache:
        os.environ["CMAKE_C_COMPILER_LAUNCHER"] = "sccache"
        os.environ["CMAKE_CXX_COMPILER_LAUNCHER"] = "sccache"

    with TemporaryDirectory(prefix="esphub-esp-mosaico-") as temp_root:
        root = Path(temp_root)
        if args.sccache:
            os.environ["SCCACHE_BASEDIRS"] = str(root)
        eh_agent_dir = prepare_eh_agent(sdk_tag, root)
        state: dict = {}
        work = root / "work"
        for slug in slugs:
            print(f"::group::build {slug} ({args.board})", flush=True)
            work.mkdir()
            try:
                build_project(
                    slug=slug,
                    board_id=args.board,
                    version=args.version,
                    revision=revision,
                    app_size_bytes=args.app_size_bytes,
                    out_root=args.out.resolve(),
                    work=work,
                    sdk_tag=sdk_tag,
                    eh_agent_dir=eh_agent_dir,
                    state=state,
                )
            finally:
                shutil.rmtree(work)
                print("::endgroup::", flush=True)


if __name__ == "__main__":
    main()
