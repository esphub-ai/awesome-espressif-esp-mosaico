// Validate sdk.version, project.json manifests, ESP-Mosaico build sources, and optional preview images.
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const defaultRepoUrl = "https://github.com/esphub-ai/awesome-espressif-esp-mosaico";
export const supportedBoards = new Set(["espressif/esp-mosaico"]);

export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const boardIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const sdkTagPattern = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const safeRelativePathPattern = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const dotSegmentPattern = /(^|\/)\.\.?(\/|$)/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const gitShaPattern = /^[0-9a-f]{40}$/;
const githubRepoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const allowedManifestKeys = new Set([
  "id",
  "name",
  "description",
  "boards",
  "images",
  "upstream",
  "tags",
  "author_id",
  "sync_metadata",
]);
const allowedImageEntryKeys = new Set(["file", "is_cover"]);
const allowedPartitionsFileKeys = new Set(["app_slot_size", "partitions"]);
const allowedPartitionEntryKeys = new Set(["label", "type", "subtype", "size", "image"]);
const reservedPartitionLabels = new Set([
  "nvs",
  "otadata",
  "phy_init",
  "launcher_a",
  "launcher_b",
  "app",
]);
export const partitionLabelPattern = /^[A-Za-z0-9._-]{1,15}$/;
const namedDataSubtypes = {
  ota: 0x00,
  phy: 0x01,
  nvs: 0x02,
  coredump: 0x03,
  nvs_keys: 0x04,
  efuse: 0x05,
  undefined: 0x06,
  esphttpd: 0x80,
  fat: 0x81,
  spiffs: 0x82,
  littlefs: 0x83,
};
const appAlignment = 64 * 1024;
const sectorSize = 4096;
const default16MbTailSize = 16 * 1024 * 1024 - 0x2a0000;
const maxProjectImages = 10;
const maxImageBytes = 5 * 1024 * 1024;

export function parseDataSubtype(value) {
  if (Number.isInteger(value) && value >= 0 && value <= 0xfe) return value;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (Object.hasOwn(namedDataSubtypes, trimmed)) return namedDataSubtypes[trimmed];
    if (/^0x[0-9a-f]{1,2}$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 16);
      if (parsed >= 0 && parsed <= 0xfe) return parsed;
    }
  }
  return null;
}

async function loadPartitionsConfig(slug, dir) {
  const path = join(dir, "partitions.json");
  if (!(await fileExists(path))) return undefined;
  const raw = JSON.parse(await readFile(path, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error(`${slug}: partitions.json must be a JSON object`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowedPartitionsFileKeys.has(key)) {
      throw Error(`${slug}: unexpected key in partitions.json: ${key}`);
    }
  }
  if (
    !Number.isInteger(raw.app_slot_size) ||
    raw.app_slot_size < appAlignment ||
    raw.app_slot_size % appAlignment !== 0 ||
    raw.app_slot_size > default16MbTailSize
  ) {
    throw Error(`${slug}: invalid app_slot_size in partitions.json`);
  }
  if (!Array.isArray(raw.partitions) || raw.partitions.length > 15) {
    throw Error(`${slug}: partitions.json partitions must be an array of at most 15 entries`);
  }
  const seen = new Set(reservedPartitionLabels);
  let total = raw.app_slot_size;
  const partitions = [];
  for (let i = 0; i < raw.partitions.length; i++) {
    const entry = raw.partitions[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw Error(`${slug}: invalid partitions.json partitions[${i}]`);
    }
    for (const key of Object.keys(entry)) {
      if (!allowedPartitionEntryKeys.has(key)) {
        throw Error(`${slug}: unexpected key partitions[${i}].${key} in partitions.json`);
      }
    }
    if (typeof entry.label !== "string" || !partitionLabelPattern.test(entry.label)) {
      throw Error(`${slug}: invalid partitions[${i}].label in partitions.json`);
    }
    if (seen.has(entry.label)) {
      throw Error(`${slug}: duplicate or reserved partition label ${entry.label}`);
    }
    seen.add(entry.label);
    const type = entry.type === undefined ? 1 : entry.type === "data" || entry.type === 1 ? 1 : null;
    if (type !== 1) {
      throw Error(`${slug}: invalid partitions[${i}].type in partitions.json`);
    }
    const subtype = parseDataSubtype(entry.subtype);
    if (subtype === null) {
      throw Error(`${slug}: invalid partitions[${i}].subtype in partitions.json`);
    }
    if (
      !Number.isInteger(entry.size) ||
      entry.size < sectorSize ||
      entry.size % sectorSize !== 0 ||
      entry.size > default16MbTailSize
    ) {
      throw Error(`${slug}: invalid partitions[${i}].size in partitions.json`);
    }
    if (entry.image !== undefined && typeof entry.image !== "boolean") {
      throw Error(`${slug}: invalid partitions[${i}].image in partitions.json`);
    }
    total += entry.size;
    partitions.push({
      label: entry.label,
      type,
      subtype,
      size: entry.size,
      image: Boolean(entry.image),
    });
  }
  if (total > default16MbTailSize) {
    throw Error(`${slug}: partitions.json total tail (${total} bytes) exceeds 16 MiB mutable tail`);
  }
  return { app_slot_size: raw.app_slot_size, partitions };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function detectImageContentType(bytes, fileName = "") {
  if (!bytes || bytes.length < 12) return null;
  // RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    if (fileName && extname(fileName).toLowerCase() !== ".webp") return null;
    return "image/webp";
  }
  // PNG signature
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    if (fileName && extname(fileName).toLowerCase() !== ".png") return null;
    return "image/png";
  }
  // JPEG SOI
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const ext = extname(fileName).toLowerCase();
    if (fileName && ext !== ".jpg" && ext !== ".jpeg") return null;
    return "image/jpeg";
  }
  return null;
}

export async function loadSdkVersion(root = repoRoot) {
  const raw = await readFile(join(root, "sdk.version"), "utf8");
  const tag = raw.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!sdkTagPattern.test(tag)) {
    throw Error(`Invalid sdk.version tag: ${JSON.stringify(tag)}`);
  }
  return { tag, version: tag.slice(1) };
}

async function fileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function validateGitSource(slug, label, source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw Error(`${slug}: ${label} must be an object`);
  }
  if (typeof source.repository !== "string" || !githubRepoPattern.test(source.repository)) {
    throw Error(`${slug}: invalid ${label}.repository`);
  }
  if (typeof source.ref !== "string" || !gitShaPattern.test(source.ref)) {
    throw Error(`${slug}: invalid ${label}.ref (expected 40-char lowercase git SHA)`);
  }
}

async function detectProjectKind(slug, dir, root) {
  const hasRegistry = await fileExists(join(dir, "registry.json"));
  const hasPatch = await fileExists(join(dir, "esphub.patch"));
  const hasLocalProject = await fileExists(join(dir, "project", "CMakeLists.txt"));
  const count = Number(hasRegistry) + Number(hasPatch) + Number(hasLocalProject);
  if (count === 0) {
    throw Error(
      `${slug}: missing build entrypoint (expected registry.json, esphub.patch + upstream.json, or project/CMakeLists.txt)`,
    );
  }
  if (count > 1) {
    throw Error(`${slug}: ambiguous build layout (multiple entrypoint types present)`);
  }

  if (hasRegistry) {
    if (!(await fileExists(join(root, "projects", "common", "raylib-esphub.patch")))) {
      throw Error(`${slug}: missing shared projects/common/raylib-esphub.patch`);
    }
    const reg = JSON.parse(await readFile(join(dir, "registry.json"), "utf8"));
    if (typeof reg?.archive !== "string" || !reg.archive.startsWith("https://")) {
      throw Error(`${slug}: registry.json archive must be an https:// URL`);
    }
    if (typeof reg?.sha256 !== "string" || !sha256Pattern.test(reg.sha256)) {
      throw Error(`${slug}: registry.json sha256 must be a 64-char lowercase hex digest`);
    }
    return "raylib-registry";
  }

  if (hasPatch) {
    const upstreamPath = join(dir, "upstream.json");
    if (!(await fileExists(upstreamPath))) {
      throw Error(`${slug}: esphub.patch requires upstream.json`);
    }
    const upstream = JSON.parse(await readFile(upstreamPath, "utf8"));
    validateGitSource(slug, "upstream.json", upstream);
    if (
      typeof upstream.project !== "string" ||
      (upstream.project !== "." &&
        (!safeRelativePathPattern.test(upstream.project) ||
          dotSegmentPattern.test(upstream.project)))
    ) {
      throw Error(`${slug}: invalid upstream.json project path`);
    }
    if (upstream.submodules !== undefined && typeof upstream.submodules !== "boolean") {
      throw Error(`${slug}: upstream.json submodules must be a boolean`);
    }
    if (
      upstream.pip_requirements !== undefined &&
      (typeof upstream.pip_requirements !== "string" ||
        !safeRelativePathPattern.test(upstream.pip_requirements) ||
        dotSegmentPattern.test(upstream.pip_requirements))
    ) {
      throw Error(`${slug}: invalid upstream.json pip_requirements path`);
    }
    if (upstream.bmgr !== undefined) {
      if (
        !upstream.bmgr ||
        typeof upstream.bmgr !== "object" ||
        Array.isArray(upstream.bmgr) ||
        typeof upstream.bmgr.config !== "string" ||
        !upstream.bmgr.config.trim() ||
        typeof upstream.bmgr.board !== "string" ||
        !upstream.bmgr.board.trim()
      ) {
        throw Error(`${slug}: invalid upstream.json bmgr config`);
      }
    }
    return "upstream-patch";
  }

  const hasMain =
    (await fileExists(join(dir, "project", "main", "main.c"))) ||
    (await fileExists(join(dir, "project", "main", "main.cpp")));
  if (!hasMain) {
    throw Error(`${slug}: local project missing project/main/main.c or main.cpp`);
  }
  const upstreamPath = join(dir, "upstream.json");
  if (await fileExists(upstreamPath)) {
    const upstream = JSON.parse(await readFile(upstreamPath, "utf8"));
    if (!upstream || typeof upstream !== "object" || Array.isArray(upstream)) {
      throw Error(`${slug}: upstream.json must be an object mapping component names to git sources`);
    }
    for (const [key, value] of Object.entries(upstream)) {
      validateGitSource(slug, `upstream.json.${key}`, value);
    }
  }
  return "local-project";
}

export async function loadProject(slug, { root = repoRoot, allowMissingId = false } = {}) {
  if (!slugPattern.test(slug)) throw Error(`Invalid project directory slug: ${slug}`);
  const dir = join(root, "projects", slug);
  const manifestPath = join(dir, "project.json");
  const raw = JSON.parse(await readFile(manifestPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error(`${slug}: project.json must be a JSON object`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowedManifestKeys.has(key)) {
      throw Error(`${slug}: unexpected key in project.json: ${key}`);
    }
  }

  let id = null;
  if (raw.id !== undefined && raw.id !== null) {
    if (typeof raw.id !== "string" || !uuidPattern.test(raw.id)) {
      throw Error(`${slug}: invalid project id`);
    }
    id = raw.id.toLowerCase();
  } else if (!allowMissingId) {
    throw Error(`${slug}: missing project id in project.json`);
  }

  if (typeof raw.name !== "string" || raw.name.includes("\0")) {
    throw Error(`${slug}: invalid name`);
  }
  const name = raw.name.trim();
  if (!name.length || name.length > 120) {
    throw Error(`${slug}: name must be 1..120 characters`);
  }

  const description = raw.description === undefined ? "" : raw.description;
  if (typeof description !== "string" || description.includes("\0") || description.length > 4000) {
    throw Error(`${slug}: invalid description`);
  }

  if (!Array.isArray(raw.boards) || raw.boards.length === 0) {
    throw Error(`${slug}: boards must be a non-empty array`);
  }
  const seenBoards = new Set();
  for (const boardId of raw.boards) {
    if (typeof boardId !== "string" || !boardIdPattern.test(boardId)) {
      throw Error(`${slug}: invalid board ID ${JSON.stringify(boardId)}`);
    }
    if (!supportedBoards.has(boardId)) {
      throw Error(`${slug}: unsupported board ID ${boardId}`);
    }
    if (seenBoards.has(boardId)) {
      throw Error(`${slug}: duplicate board ID ${boardId}`);
    }
    seenBoards.add(boardId);
  }

  if (raw.upstream !== undefined) {
    if (typeof raw.upstream !== "string" || !raw.upstream.startsWith("https://")) {
      throw Error(`${slug}: upstream must be an https:// URL`);
    }
  }

  const kind = await detectProjectKind(slug, dir, root);
  const partitions = await loadPartitionsConfig(slug, dir);

  let images;
  if (raw.images !== undefined) {
    if (!Array.isArray(raw.images) || raw.images.length > maxProjectImages) {
      throw Error(`${slug}: images must be an array of at most ${maxProjectImages} entries`);
    }
    images = [];
    const seenSha = new Set();
    let coverCount = 0;
    for (let i = 0; i < raw.images.length; i++) {
      const entry = raw.images[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw Error(`${slug}: invalid images[${i}]`);
      }
      for (const key of Object.keys(entry)) {
        if (!allowedImageEntryKeys.has(key)) {
          throw Error(`${slug}: unexpected key images[${i}].${key}`);
        }
      }
      if (
        typeof entry.file !== "string" ||
        !safeRelativePathPattern.test(entry.file) ||
        dotSegmentPattern.test(entry.file)
      ) {
        throw Error(`${slug}: invalid images[${i}].file`);
      }
      const isCover = entry.is_cover === undefined ? false : entry.is_cover;
      if (typeof isCover !== "boolean") {
        throw Error(`${slug}: invalid images[${i}].is_cover`);
      }
      if (isCover) coverCount++;
      const imgPath = join(dir, entry.file);
      const bytes = await readFile(imgPath);
      if (bytes.length < 1 || bytes.length > maxImageBytes) {
        throw Error(`${slug}: images[${i}] exceeds 5 MiB limit or is empty`);
      }
      const contentType = detectImageContentType(bytes, entry.file);
      if (!contentType) {
        throw Error(`${slug}: images[${i}] (${entry.file}) is not a valid WebP, PNG, or JPEG`);
      }
      const hash = sha256(bytes);
      if (seenSha.has(hash)) {
        throw Error(`${slug}: duplicate image content at images[${i}]`);
      }
      seenSha.add(hash);
      images.push({
        file: entry.file,
        path: imgPath,
        is_cover: isCover,
        content_type: contentType,
        size: bytes.length,
        sha256: hash,
      });
    }
    if (coverCount > 1) {
      throw Error(`${slug}: at most one image may set is_cover: true`);
    }
  }

  let tags;
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.length > 10) {
      throw Error(`${slug}: Invalid tags`);
    }
    tags = [];
    for (const tag of raw.tags) {
      if (typeof tag !== "string" || !slugPattern.test(tag) || tag.length > 32) {
        throw Error(`${slug}: Invalid tag ${JSON.stringify(tag)}`);
      }
      if (!tags.includes(tag)) tags.push(tag);
    }
  }

  let author_id;
  if (raw.author_id !== undefined) {
    if (
      raw.author_id !== null &&
      (typeof raw.author_id !== "string" || !slugPattern.test(raw.author_id) || raw.author_id.length > 64)
    ) {
      throw Error(`${slug}: Invalid author_id`);
    }
    author_id = raw.author_id;
  }

  let sync_metadata = true;
  if (raw.sync_metadata !== undefined) {
    if (typeof raw.sync_metadata !== "boolean") {
      throw Error(`${slug}: sync_metadata must be a boolean`);
    }
    sync_metadata = raw.sync_metadata;
  }

  return {
    slug,
    dir,
    kind,
    sync_metadata,
    repo_path: `projects/${slug}`,
    id,
    name,
    description,
    boards: [...raw.boards],
    upstream: raw.upstream ?? null,
    ...(tags !== undefined ? { tags } : {}),
    ...(author_id !== undefined ? { author_id } : {}),
    ...(partitions !== undefined ? { partitions } : {}),
    images,
  };
}

export async function validateRepo({ root = repoRoot, allowMissingId = false } = {}) {
  const sdk = await loadSdkVersion(root);
  const entries = await readdir(join(root, "projects"), { withFileTypes: true });
  const slugs = entries
    .filter((entry) => entry.isDirectory() && entry.name !== "common")
    .map((entry) => entry.name)
    .sort();
  if (slugs.length === 0) throw Error("No projects found under projects/");

  const projects = [];
  const seenIds = new Set();
  for (const slug of slugs) {
    const project = await loadProject(slug, { root, allowMissingId });
    if (project.id) {
      if (seenIds.has(project.id)) {
        throw Error(`Duplicate project ID ${project.id} in ${slug}`);
      }
      seenIds.add(project.id);
    }
    projects.push(project);
  }
  return { sdk, projects };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const allowMissingId = process.argv.includes("--allow-missing-id");
  const { sdk, projects } = await validateRepo({ allowMissingId });
  console.log(
    `Validated ${projects.length} projects (sdk ${sdk.tag}): ${projects.map((p) => p.slug).join(", ")}`,
  );
}
