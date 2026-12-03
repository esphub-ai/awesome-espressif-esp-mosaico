// Plan which ESP-Mosaico projects to build, shard, and publish in GitHub Actions.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot, validateRepo } from "./validate.mjs";

export const versionPattern =
  /^([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?|[0-9a-f]{7,40})$/;

const sharedBuildFiles = new Set(["sdk.version", "scripts/build.py", ".github/workflows/projects.yml"]);
const sharedBuildPrefixes = ["common/", "projects/common/"];
const metadataFilePattern = /^(?:project\.json|.*\.(?:webp|png|jpe?g))$/i;

function isSharedBuildInput(file) {
  return sharedBuildFiles.has(file) || sharedBuildPrefixes.some((prefix) => file.startsWith(prefix));
}

export function shardProjects(slugs, maxPerShard = 3) {
  if (!slugs.length) return [];
  const sorted = [...slugs].sort();
  const shardCount = Math.ceil(sorted.length / maxPerShard);
  const baseSize = Math.floor(sorted.length / shardCount);
  const extra = sorted.length % shardCount;
  const shards = [];
  let offset = 0;
  for (let i = 0; i < shardCount; i++) {
    const size = baseSize + (i < extra ? 1 : 0);
    shards.push({
      shard: i + 1,
      projects: sorted.slice(offset, offset + size),
    });
    offset += size;
  }
  return shards;
}

export function resolveVersion({ refType, refName, sha, manualVersion }) {
  if (manualVersion) {
    const trimmed = manualVersion.trim();
    if (!versionPattern.test(trimmed)) {
      throw Error(`Invalid version override: ${JSON.stringify(trimmed)}`);
    }
    return trimmed;
  }
  if (refType === "tag" && typeof refName === "string" && refName.startsWith("v")) {
    const candidate = refName.slice(1);
    if (!versionPattern.test(candidate)) {
      throw Error(`Invalid release tag version: ${JSON.stringify(refName)}`);
    }
    return candidate;
  }
  const normalizedSha = (sha || "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(normalizedSha)) {
    throw Error(`Invalid commit SHA: ${JSON.stringify(sha)}`);
  }
  return normalizedSha.slice(0, 12);
}

export function planBuilds({
  allProjects,
  changedFiles = null,
  eventName = "push",
  refType = "branch",
  refName = "main",
  sha = "",
  manualProject = "",
  manualVersion = "",
  manualPublish = true,
  manualPromote = true,
}) {
  const bySlug = new Map(
    allProjects.map((entry) =>
      typeof entry === "string"
        ? [entry, { slug: entry, sync_metadata: true }]
        : [entry.slug, { slug: entry.slug, sync_metadata: entry.sync_metadata !== false }],
    ),
  );
  const allSlugs = [...bySlug.keys()];
  const version = resolveVersion({ refType, refName, sha, manualVersion });
  const isTag = refType === "tag" && typeof refName === "string" && refName.startsWith("v");

  let buildSet;
  let metadataSet;

  if (manualProject) {
    const slug = manualProject.trim();
    if (!bySlug.has(slug)) throw Error(`Unknown project slug: ${slug}`);
    buildSet = new Set([slug]);
    metadataSet = new Set([slug]);
  } else if (
    eventName === "workflow_dispatch" ||
    isTag ||
    changedFiles === null ||
    changedFiles.some(isSharedBuildInput)
  ) {
    buildSet = new Set(allSlugs);
    metadataSet = new Set(allSlugs);
  } else {
    buildSet = new Set();
    metadataSet = new Set();
    for (const file of changedFiles) {
      if (!file.startsWith("projects/")) continue;
      const parts = file.split("/");
      const slug = parts[1];
      if (!bySlug.has(slug)) continue;
      const rest = parts.slice(2).join("/");
      metadataSet.add(slug);
      if (!metadataFilePattern.test(rest)) {
        buildSet.add(slug);
      }
    }
  }

  const buildProjects = [...buildSet].sort();
  const metadataProjects = [...metadataSet]
    .filter((slug) => bySlug.get(slug).sync_metadata !== false)
    .sort();
  const publish =
    eventName === "workflow_dispatch"
      ? Boolean(manualPublish)
      : eventName === "push" && (refName === "main" || isTag);
  const promote =
    eventName === "workflow_dispatch" ? Boolean(manualPromote) : publish;

  return {
    version,
    buildProjects,
    metadataProjects,
    shards: shardProjects(buildProjects),
    publish,
    promote,
  };
}

function detectChangedFiles(eventName, baseSha, headSha) {
  if (eventName === "workflow_dispatch") return null;
  if (!baseSha || /^0+$/.test(baseSha)) return null;
  try {
    const output = execFileSync(
      "git",
      ["-C", repoRoot, "diff", "--name-only", baseSha, headSha || "HEAD"],
      { encoding: "utf8" },
    );
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { sdk, projects } = await validateRepo();
  const eventName = process.env.GITHUB_EVENT_NAME || "push";
  const refType = process.env.GITHUB_REF_TYPE || "branch";
  const refName = process.env.GITHUB_REF_NAME || "main";
  const sha = process.env.GITHUB_SHA || "";
  const baseSha = process.env.BASE_SHA || "";
  const manualProject = process.env.INPUT_PROJECT || "";
  const manualVersion = process.env.INPUT_VERSION || "";
  const manualPublish = process.env.INPUT_PUBLISH !== "false";
  const manualPromote = process.env.INPUT_PROMOTE !== "false";

  const changedFiles = detectChangedFiles(eventName, baseSha, sha);
  const plan = planBuilds({
    allProjects: projects.map((p) => ({ slug: p.slug, sync_metadata: p.sync_metadata })),
    changedFiles,
    eventName,
    refType,
    refName,
    sha,
    manualProject,
    manualVersion,
    manualPublish,
    manualPromote,
  });

  const outputs = {
    sdk_tag: sdk.tag,
    version: plan.version,
    projects: JSON.stringify(plan.buildProjects),
    metadata_projects: JSON.stringify(plan.metadataProjects),
    shards: JSON.stringify(plan.shards),
    publish: String(plan.publish),
    promote: String(plan.promote),
  };

  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join("");
    appendFileSync(process.env.GITHUB_OUTPUT, lines);
  }
  console.log(JSON.stringify(plan, null, 2));
}
