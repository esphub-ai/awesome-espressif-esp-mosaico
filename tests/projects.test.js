import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planBuilds, shardProjects } from "../scripts/plan.mjs";
import {
  parseAppImageHeader,
  publishReleaseDir,
  registerMissingProjects,
  syncProjectMetadata,
  validateReleaseBuild,
} from "../scripts/publish.mjs";
import { detectImageContentType, validateRepo } from "../scripts/validate.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function makeFakeAppBin({
  chipId = 32,
  version = "1.0.0",
  projectName = "mosaico_hello",
  idfVersion = "v6.2-dev",
  elfShaHex = "ab".repeat(32),
  extraBytes = 64,
} = {}) {
  const buf = Buffer.alloc(288 + extraBytes, 0);
  buf[0] = 0xe9;
  buf.writeUInt16LE(chipId, 12);
  buf.writeUInt32LE(0xabcd5432, 32);
  buf.write(version, 48, 32, "ascii");
  buf.write(projectName, 80, 32, "ascii");
  buf.write(idfVersion, 144, 32, "ascii");
  Buffer.from(elfShaHex, "hex").copy(buf, 176);
  buf.fill(0x42, 288);
  return buf;
}

function makeFakeWebp(payload = "demo") {
  const body = Buffer.from(payload, "utf8");
  const buf = Buffer.alloc(12 + body.length);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(4 + body.length, 4);
  buf.write("WEBP", 8, "ascii");
  body.copy(buf, 12);
  return buf;
}

test("repository passes full manifest and build-source validation", async () => {
  const { sdk, projects } = await validateRepo();
  assert.match(sdk.tag, /^v\d+\.\d+\.\d+/);
  assert.equal(projects.length, 9);
  const bySlug = new Map(projects.map((p) => [p.slug, p]));
  const expectedKinds = {
    "hello-world": "local-project",
    "mosaico-claw": "upstream-patch",
    "openai-live": "upstream-patch",
    "last-zone-extraction": "raylib-registry",
    "living-worlds": "raylib-registry",
    "neon-rift-rally": "raylib-registry",
    "raylib-shooter": "raylib-registry",
    "sky-hop": "raylib-registry",
    "tower-defense": "raylib-registry",
  };
  for (const [slug, expectedKind] of Object.entries(expectedKinds)) {
    const project = bySlug.get(slug);
    assert.ok(project, `missing expected project ${slug}`);
    assert.equal(project.kind, expectedKind);
    assert.deepEqual(project.boards, ["espressif/esp-mosaico"]);
    assert.equal(project.repo_path, `projects/${slug}`);
  }
  const mosaicoClaw = bySlug.get("mosaico-claw");
  assert.equal(mosaicoClaw.partitions.app_slot_size, 7602176);
  assert.deepEqual(
    mosaicoClaw.partitions.partitions.map((p) => ({
      label: p.label,
      subtype: p.subtype,
      size: p.size,
      image: p.image,
    })),
    [
      { label: "ui_apps", subtype: 0x41, size: 3276800, image: true },
      { label: "system", subtype: 0x83, size: 3072000, image: true },
    ],
  );
});

test("detectImageContentType checks magic headers and extensions", () => {
  assert.equal(detectImageContentType(makeFakeWebp(), "cover.webp"), "image/webp");
  assert.equal(detectImageContentType(makeFakeWebp(), "cover.png"), null);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.equal(detectImageContentType(png, "shot.png"), "image/png");
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  assert.equal(detectImageContentType(jpg, "shot.jpg"), "image/jpeg");
});

test("planBuilds handles initial push, code edits, metadata-only edits, shared inputs, and tags", () => {
  const all = [
    "ai-model-gallery",
    "camera-lcd-preview",
    "camera-photo-app",
    "gmf-audio-player",
    "hello-world",
    "last-zone-extraction",
    "living-worlds",
    "neon-rift-rally",
    "raylib-shooter",
    "sky-hop",
    "tower-defense",
    "usb-extend-screen",
    "voice-tts",
    "voice-wake-cmd",
    "wifi-http-cam",
  ];
  const sha = "a".repeat(40);

  const initial = planBuilds({ allProjects: all, changedFiles: null, sha });
  assert.equal(initial.version, "a".repeat(12));
  assert.equal(initial.buildProjects.length, 15);
  assert.equal(initial.publish, true);
  assert.equal(initial.shards.length, 5);
  assert.deepEqual(
    initial.shards.map((s) => s.projects.length),
    [3, 3, 3, 3, 3],
  );

  const singleEdit = planBuilds({
    allProjects: all,
    changedFiles: ["projects/hello-world/project/main/main.c"],
    eventName: "pull_request",
    sha,
  });
  assert.deepEqual(singleEdit.buildProjects, ["hello-world"]);
  assert.deepEqual(singleEdit.metadataProjects, ["hello-world"]);
  assert.equal(singleEdit.publish, false);
  assert.deepEqual(singleEdit.shards, [{ shard: 1, projects: ["hello-world"] }]);

  const metaOnly = planBuilds({
    allProjects: all,
    changedFiles: ["projects/sky-hop/project.json"],
    eventName: "push",
    refName: "main",
    sha,
  });
  assert.deepEqual(metaOnly.buildProjects, []);
  assert.deepEqual(metaOnly.metadataProjects, ["sky-hop"]);
  assert.deepEqual(metaOnly.shards, []);
  assert.equal(metaOnly.publish, true);

  const sharedEdit = planBuilds({
    allProjects: all,
    changedFiles: ["projects/common/raylib-esphub.patch"],
    eventName: "pull_request",
    sha,
  });
  assert.equal(sharedEdit.buildProjects.length, 15);

  const tagged = planBuilds({
    allProjects: all,
    changedFiles: ["README.md"],
    eventName: "push",
    refType: "tag",
    refName: "v1.2.3",
    sha,
  });
  assert.equal(tagged.version, "1.2.3");
  assert.equal(tagged.buildProjects.length, 15);
  assert.equal(tagged.publish, true);

  const secondary = planBuilds({
    allProjects: [
      { slug: "hello-world", sync_metadata: true },
      { slug: "openai-live", sync_metadata: false },
    ],
    changedFiles: ["projects/openai-live/esphub.patch", "projects/openai-live/project.json"],
    eventName: "push",
    refName: "main",
    sha,
  });
  assert.deepEqual(secondary.buildProjects, ["openai-live"]);
  assert.deepEqual(secondary.metadataProjects, []);
  assert.equal(secondary.publish, true);
});

test("shardProjects balances shards and caps size at 3", () => {
  assert.deepEqual(shardProjects(["b", "a"]), [{ shard: 1, projects: ["a", "b"] }]);
  const seven = shardProjects(["a", "b", "c", "d", "e", "f", "g"]);
  assert.deepEqual(seven, [
    { shard: 1, projects: ["a", "b", "c"] },
    { shard: 2, projects: ["d", "e"] },
    { shard: 3, projects: ["f", "g"] },
  ]);
});

test("parseAppImageHeader and validateReleaseBuild verify ESP32-S31 binary integrity", () => {
  const elfSha = "cd".repeat(32);
  const appBytes = makeFakeAppBin({ chipId: 32, elfShaHex: elfSha, idfVersion: "v6.2-dev" });
  const header = parseAppImageHeader(appBytes);
  assert.equal(header.chipId, 32);
  assert.equal(header.idfVersion, "6.2-dev");
  assert.equal(header.elfSha256, elfSha);

  const descriptor = {
    project_id: randomUUID(),
    board_id: "espressif/esp-mosaico",
    soc: "esp32s31",
    version: "abcdef123456",
    sdk_version: "8.2.0",
    idf_version: "6.2-dev",
    source_revision: "e".repeat(40),
    app: {
      file: "app.bin",
      size: appBytes.length,
      sha256: sha256(appBytes),
      elf_sha256: elfSha,
    },
  };
  const validated = validateReleaseBuild(descriptor, appBytes);
  assert.equal(validated.app.elf_sha256, elfSha);

  const wrongChip = makeFakeAppBin({ chipId: 9 });
  assert.throws(
    () =>
      validateReleaseBuild(
        { ...descriptor, app: { file: "app.bin", size: wrongChip.length, sha256: sha256(wrongChip) } },
        wrongChip,
      ),
    /chip_id/,
  );
});

test("syncProjectMetadata and publishReleaseDir exercise /v1/uploads, R2 PUT, PUT /v1/projects/:id, and POST /v1/projects/:id/releases", async () => {
  const work = await mkdtemp(join(tmpdir(), "esphub-esp-mosaico-test-"));
  const projectId = randomUUID();
  const staged = new Map();
  const existingImageBytes = makeFakeWebp("existing-cover");
  const existingImageSha = sha256(existingImageBytes);
  const newImageBytes = makeFakeWebp("new-screenshot");
  const newImageSha = sha256(newImageBytes);

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = Buffer.concat(chunks);
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "PUT" && url.pathname.startsWith("/r2/")) {
      const id = url.pathname.slice("/r2/".length);
      staged.set(id, {
        bytes: bodyBuf,
        contentType: req.headers["content-type"],
        contentLength: req.headers["content-length"],
      });
      res.statusCode = 200;
      res.end();
      return;
    }

    assert.equal(req.headers.authorization, "Bearer ak_test_personal_key");
    res.setHeader("Content-Type", "application/json");

    if (req.method === "POST" && url.pathname === "/v1/uploads") {
      const parsed = JSON.parse(bodyBuf.toString("utf8"));
      const uploads = parsed.files.map((f) => {
        const id = randomUUID();
        return {
          id,
          method: "PUT",
          url: `http://127.0.0.1:${server.address().port}/r2/${id}`,
          headers: {
            "Content-Type": f.content_type,
            "Content-Length": String(f.size),
          },
          expires_at: new Date(Date.now() + 900_000).toISOString(),
        };
      });
      res.statusCode = 201;
      res.end(JSON.stringify({ uploads }));
      return;
    }

    if (req.method === "GET" && url.pathname === `/v1/projects/${projectId}`) {
      res.end(
        JSON.stringify({
          id: projectId,
          images: [{ sha256: existingImageSha, content_type: "image/webp", size: existingImageBytes.length }],
        }),
      );
      return;
    }

    if (req.method === "PUT" && url.pathname === `/v1/projects/${projectId}`) {
      const parsed = JSON.parse(bodyBuf.toString("utf8"));
      assert.equal(parsed.images.length, 2);
      assert.equal(parsed.images[0].sha256, existingImageSha);
      assert.equal(parsed.images[0].upload_id, undefined);
      assert.equal(parsed.images[1].sha256, newImageSha);
      assert.ok(staged.has(parsed.images[1].upload_id));
      assert.equal(staged.get(parsed.images[1].upload_id).contentType, "image/webp");
      res.end(JSON.stringify({ id: projectId, name: parsed.name }));
      return;
    }

    if (req.method === "POST" && url.pathname === `/v1/projects/${projectId}/releases`) {
      const parsed = JSON.parse(bodyBuf.toString("utf8"));
      const uploaded = staged.get(parsed.app.upload_id);
      assert.ok(uploaded);
      assert.equal(uploaded.contentType, "application/octet-stream");
      assert.equal(uploaded.bytes.length, parsed.app.size);
      assert.equal(sha256(uploaded.bytes), parsed.app.sha256);
      if (parsed.partitions) {
        for (const part of parsed.partitions) {
          if (part.upload_id) {
            const pUp = staged.get(part.upload_id);
            assert.ok(pUp, `missing staged upload for partition ${part.label}`);
            assert.equal(pUp.contentType, "application/octet-stream");
            assert.equal(pUp.bytes.length, part.image_size);
            assert.equal(sha256(pUp.bytes), part.sha256);
          }
        }
      }
      res.statusCode = 201;
      res.end(
        JSON.stringify({
          project_id: projectId,
          board_id: parsed.board_id,
          version: parsed.version,
          promoted: parsed.promote,
          app_slot_size: parsed.app_slot_size ?? null,
          partitions: parsed.partitions ?? [],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/projects") {
      const newId = randomUUID();
      res.statusCode = 201;
      res.end(JSON.stringify({ id: newId }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const imgExistingPath = join(work, "cover.webp");
    const imgNewPath = join(work, "shot.webp");
    await writeFile(imgExistingPath, existingImageBytes);
    await writeFile(imgNewPath, newImageBytes);

    const synced = await syncProjectMetadata({
      project: {
        slug: "hello-world",
        id: projectId,
        name: "ESP-Mosaico Hello World",
        description: "Display Hello World and update a counter on touch.",
        repo_path: "projects/hello-world",
        images: [
          {
            file: "cover.webp",
            path: imgExistingPath,
            is_cover: true,
            content_type: "image/webp",
            size: existingImageBytes.length,
            sha256: existingImageSha,
          },
          {
            file: "shot.webp",
            path: imgNewPath,
            is_cover: false,
            content_type: "image/webp",
            size: newImageBytes.length,
            sha256: newImageSha,
          },
        ],
      },
      apiUrl,
      apiKey: "ak_test_personal_key",
    });
    assert.equal(synced.id, projectId);

    const appBytes = makeFakeAppBin({ chipId: 32, elfShaHex: "12".repeat(32) });
    const distDir = join(work, "dist");
    await mkdir(distDir, { recursive: true });
    await writeFile(join(distDir, "app.bin"), appBytes);
    await writeFile(
      join(distDir, "build.json"),
      JSON.stringify({
        project_slug: "hello-world",
        project_id: projectId,
        board_id: "espressif/esp-mosaico",
        soc: "esp32s31",
        version: "0.1.0",
        sdk_version: "8.2.0",
        idf_version: "6.2-dev",
        source_revision: "f".repeat(40),
        app: {
          file: "app.bin",
          size: appBytes.length,
          sha256: sha256(appBytes),
          elf_sha256: "12".repeat(32),
        },
      }),
    );

    const release = await publishReleaseDir({
      dir: distDir,
      apiUrl,
      apiKey: "ak_test_personal_key",
      promote: true,
    });
    assert.equal(release.status, 201);
    assert.equal(release.body.version, "0.1.0");
    assert.equal(release.body.promoted, true);

    // Also test publishing a release with custom app_slot_size and raw partition images
    const distPartDir = join(work, "dist-partitions");
    await mkdir(join(distPartDir, "partitions"), { recursive: true });
    const uiBytes = Buffer.alloc(1024, 0xaa);
    const sysBytes = Buffer.alloc(2048, 0xbb);
    await writeFile(join(distPartDir, "app.bin"), appBytes);
    await writeFile(join(distPartDir, "partitions", "ui_apps.bin"), uiBytes);
    await writeFile(join(distPartDir, "partitions", "system.bin"), sysBytes);
    await writeFile(
      join(distPartDir, "build.json"),
      JSON.stringify({
        project_slug: "mosaico-claw",
        project_id: projectId,
        board_id: "espressif/esp-mosaico",
        soc: "esp32s31",
        version: "0.2.0",
        sdk_version: "8.2.0",
        idf_version: "6.2-dev",
        source_revision: "f".repeat(40),
        app_slot_size: 7602176,
        app: {
          file: "app.bin",
          size: appBytes.length,
          sha256: sha256(appBytes),
          elf_sha256: "12".repeat(32),
        },
        partitions: [
          {
            label: "ui_apps",
            type: 1,
            subtype: 0x41,
            size: 3276800,
            file: "partitions/ui_apps.bin",
            image_size: uiBytes.length,
            sha256: sha256(uiBytes),
          },
          {
            label: "system",
            type: 1,
            subtype: 0x83,
            size: 3072000,
            file: "partitions/system.bin",
            image_size: sysBytes.length,
            sha256: sha256(sysBytes),
          },
        ],
      }),
    );
    const partRelease = await publishReleaseDir({
      dir: distPartDir,
      apiUrl,
      apiKey: "ak_test_personal_key",
      promote: true,
    });
    assert.equal(partRelease.status, 201);
    assert.equal(partRelease.body.app_slot_size, 7602176);
    assert.equal(partRelease.body.partitions.length, 2);
    assert.equal(partRelease.body.partitions[0].label, "ui_apps");
    assert.equal(partRelease.body.partitions[1].label, "system");

    // Also test registerMissingProjects on a temporary repo root
    const tmpRepo = join(work, "repo");
    await mkdir(join(tmpRepo, "projects", "demo", "project", "main"), { recursive: true });
    await writeFile(join(tmpRepo, "sdk.version"), "v8.2.0\n");
    await writeFile(join(tmpRepo, "projects", "demo", "project", "CMakeLists.txt"), "project(demo)\n");
    await writeFile(join(tmpRepo, "projects", "demo", "project", "main", "main.c"), "void app_main(void) {}\n");
    await writeFile(
      join(tmpRepo, "projects", "demo", "project.json"),
      JSON.stringify({ name: "Demo", description: "Test", boards: ["espressif/esp-mosaico"] }),
    );
    const created = await registerMissingProjects({
      root: tmpRepo,
      apiUrl,
      apiKey: "ak_test_personal_key",
    });
    assert.equal(created.length, 1);
    assert.equal(created[0].slug, "demo");
  } finally {
    server.close();
    await rm(work, { recursive: true, force: true });
  }
});
