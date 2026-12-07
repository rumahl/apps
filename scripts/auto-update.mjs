#!/usr/bin/env node
/**
 * Upstream updater helper for rumahl apps.
 *
 * It reads upstream.json, finds newer stable releases, pins the corresponding
 * image digest, signs the release with the store's curated key, rebuilds the
 * catalog, signs the catalog and (with --publish) commits and pushes the
 * result. Intended to run from an external scheduler, not from this repository.
 *
 * Usage:
 *   node scripts/auto-update.mjs --check
 *   node scripts/auto-update.mjs --app io.home-assistant.app
 *   node scripts/auto-update.mjs --publish
 *
 * Required for writes:
 *   RUMAHL_APP_SIGNING_KEY=/path/to/rumahl-curated.pem
 * Optional:
 *   RUMAHL_APP_SIGNING_KEY_ID=rumahl-curated-2026-1
 *   RUMAHL_CATALOG_SIGNING_KEY=/path/to/catalog.pem
 *   RUMAHL_CATALOG_SIGNING_KEY_ID=rumahl-catalog-2026-1
 *   GITHUB_TOKEN=...             # avoids the anonymous API limit
 */
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {compareVersions, releaseNotes, signManifest, UpdaterError} from "./lib/release.mjs";
import {validateManifest} from "./lib/catalog.mjs";
import {checkManifest, printCompatibility} from "./lib/compatibility.mjs";
import {
  expandTag,
  majorVersion,
  normalizeTagVersion,
  parseImageRepository,
  pinnedImage,
  selectLatestDockerTag,
  selectLatestGithubRelease,
  UpstreamError,
  validateUpstreamApp,
} from "./lib/upstream.mjs";
import {readJson, writeBytes, writeJson, ValidationError} from "./lib/util.mjs";

const root = process.cwd();
const args = new Set(process.argv.slice(2));
const appFilter = (() => {
  const index = process.argv.indexOf("--app");
  return index === -1 ? "" : process.argv[index + 1] ?? "";
})();
const check = args.has("--check");
const publish = args.has("--publish");
const dispatch = args.has("--dispatch");
const skipCompatibility = args.has("--skip-compatibility");
const requiredPlatforms = (process.env.RUMAHL_REQUIRED_PLATFORMS || "linux/amd64,linux/arm64")
  .split(",").map((entry) => entry.trim()).filter(Boolean);
const osFeatures = new Set(
  (process.env.RUMAHL_OS_FEATURES || "container,container-services")
    .split(",").map((entry) => entry.trim()).filter(Boolean),
);
const githubApi = (process.env.RUMAHL_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
const dispatchToken = process.env.RUMAHL_DISPATCH_TOKEN || "";
const githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || dispatchToken;
const dispatchRepository = process.env.RUMAHL_DISPATCH_REPOSITORY || "rumahl/apps";
const appKeyPath = process.env.RUMAHL_APP_SIGNING_KEY || "";
const appKeyId = process.env.RUMAHL_APP_SIGNING_KEY_ID || "rumahl-curated-2026-1";
const catalogKeyPath = process.env.RUMAHL_CATALOG_SIGNING_KEY || "";
const catalogKeyId = process.env.RUMAHL_CATALOG_SIGNING_KEY_ID || "rumahl-catalog-2026-1";

const digestCache = new Map();

function fail(message) {
  console.error(`auto-update: ${message}`);
  process.exit(1);
}

function run(command, commandArgs, options = {}) {
  console.log(`$ ${command} ${commandArgs.join(" ")}`);
  return execFileSync(command, commandArgs, {stdio: "inherit", ...options});
}

function git(commandArgs, options = {}) {
  return execFileSync("git", commandArgs, {encoding: "utf8", ...options});
}

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "rumahl-apps-auto-update",
      ...headers,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    if (response.status === 403 && url.startsWith(githubApi)) {
      throw new UpstreamError("GitHub API returned 403; set GITHUB_TOKEN to avoid the anonymous rate limit");
    }
    throw new UpstreamError(`${url} returned HTTP ${response.status}`);
  }
  return response.json();
}

function githubHeaders() {
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (githubToken) headers.authorization = `Bearer ${githubToken}`;
  return headers;
}

async function githubReleases(repository) {
  const releases = [];
  for (let page = 1; page <= 3; page += 1) {
    const pageItems = await fetchJson(
      `${githubApi}/repos/${repository}/releases?per_page=100&page=${page}`,
      githubHeaders(),
    );
    if (!Array.isArray(pageItems)) throw new UpstreamError(`GitHub releases for ${repository} are invalid`);
    releases.push(...pageItems);
    if (pageItems.length < 100) break;
  }
  return releases;
}

async function dockerTags(repository) {
  const parsed = parseImageRepository(repository);
  if (parsed.registry !== "docker.io") {
    throw new UpstreamError(`Docker tag source only supports Docker Hub: ${repository}`);
  }
  const tags = [];
  for (let page = 1; page <= 3; page += 1) {
    const data = await fetchJson(
      `https://hub.docker.com/v2/repositories/${parsed.repository}/tags?page_size=100&page=${page}`,
    );
    const results = data?.results;
    if (!Array.isArray(results)) throw new UpstreamError(`Docker tags for ${repository} are invalid`);
    tags.push(...results.map((entry) => entry?.name).filter((name) => typeof name === "string"));
    if (!data.next) break;
  }
  return tags;
}

async function latestUpstream(source) {
  if (source.type === "github-release") {
    return selectLatestGithubRelease(await githubReleases(source.repository), source);
  }
  if (source.type === "docker-tag") {
    return selectLatestDockerTag(await dockerTags(source.repository), source);
  }
  throw new UpstreamError(`unsupported source type: ${source.type}`);
}

async function resolveDigest(repository, tag) {
  const cacheKey = `${repository}@${tag}`;
  if (digestCache.has(cacheKey)) return digestCache.get(cacheKey);
  const parsed = parseImageRepository(repository);
  let digest = "";
  if (parsed.registry === "docker.io") {
    const data = await fetchJson(
      `https://hub.docker.com/v2/repositories/${parsed.repository}/tags/${encodeURIComponent(tag)}`,
    );
    digest = typeof data?.digest === "string" ? data.digest : "";
  } else if (parsed.registry === "ghcr.io") {
    const tokenResponse = await fetchJson(`https://ghcr.io/token?scope=repository:${parsed.repository}:pull`);
    const token = tokenResponse?.token;
    if (!token) throw new UpstreamError(`GHCR token for ${repository} is missing`);
    const url = `https://ghcr.io/v2/${parsed.repository}/manifests/${encodeURIComponent(tag)}`;
    const accept = [
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
      "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.docker.distribution.manifest.v2+json",
    ].join(", ");
    const headers = {authorization: `Bearer ${token}`, accept};
    let response = await fetch(url, {method: "HEAD", headers, signal: AbortSignal.timeout(30_000)});
    if (!response.ok) {
      response = await fetch(url, {headers, signal: AbortSignal.timeout(30_000)});
    }
    if (!response.ok) throw new UpstreamError(`${url} returned HTTP ${response.status}`);
    digest = response.headers.get("docker-content-digest") || "";
    if (!digest) {
      const body = Buffer.from(await response.arrayBuffer());
      digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    }
  } else {
    throw new UpstreamError(`unsupported registry for ${repository}: ${parsed.registry}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new UpstreamError(`no immutable digest for ${repository}:${tag}`);
  }
  digestCache.set(cacheKey, digest);
  return digest;
}

function currentManifestPath(appId, version) {
  return path.join(root, "apps", appId, "releases", version, "package.json");
}

async function planApp(appId, entry) {
  const listingPath = path.join(root, "apps", appId, "listing.json");
  const listing = await readJson(listingPath);
  const currentVersion = listing.release;
  const currentManifest = await readJson(currentManifestPath(appId, currentVersion));
  const latest = await latestUpstream(entry.source);
  if (!latest) return {appId, currentVersion, skipped: "no stable upstream release found"};
  if (compareVersions(latest.version, currentVersion) <= 0) {
    return {appId, currentVersion, latestVersion: latest.version, skipped: "already current"};
  }
  if (entry.allowMajor === false && majorVersion(latest.version) !== majorVersion(currentVersion)) {
    return {
      appId,
      currentVersion,
      latestVersion: latest.version,
      skipped: `major upgrade ${currentVersion} -> ${latest.version} needs review`,
    };
  }

  const manifest = structuredClone(currentManifest);
  delete manifest.files;
  manifest.app.version = latest.version;
  const changes = [];
  const services = manifest.app.runtime?.services ?? [];
  for (const service of services) {
    const image = entry.images[service.id];
    if (!image) continue;
    const tag = expandTag(image.tag, latest.version);
    const digest = await resolveDigest(image.repository, tag);
    changes.push({
      service: service.id,
      repository: image.repository,
      tag,
      digest,
      image: pinnedImage(image.repository, digest),
    });
    service.image = pinnedImage(image.repository, digest);
  }
  const configured = Object.keys(entry.images);
  const applied = new Set(changes.map((change) => change.service));
  const missing = configured.filter((service) => !applied.has(service));
  if (missing.length) {
    throw new UpstreamError(`${appId}: manifest has no service ${missing.join(", ")}`);
  }

  const publishedAt = typeof latest.publishedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(latest.publishedAt)
    ? latest.publishedAt.slice(0, 10)
    : "";
  const releaseDates = {
    ...(listing.releaseDates && typeof listing.releaseDates === "object" ? listing.releaseDates : {}),
    ...(publishedAt ? {[latest.version]: publishedAt} : {}),
  };
  const nextListing = {
    ...listing,
    release: latest.version,
    ...(releaseNotes(latest.notes) ? {releaseNotes: releaseNotes(latest.notes)} : {}),
    ...(Object.keys(releaseDates).length ? {releaseDates} : {}),
  };
  return {
    appId,
    currentVersion,
    latestVersion: latest.version,
    manifest,
    listing: nextListing,
    changes,
    skipped: "",
  };
}

async function applyPlan(plan, appKey) {
  const releaseRoot = path.join(root, "apps", plan.appId, "releases", plan.latestVersion);
  try {
    await fs.access(releaseRoot);
    throw new UpdaterError(`${plan.appId} ${plan.latestVersion} already exists; review the release manually`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await fs.mkdir(releaseRoot, {recursive: true});
  const manifestBytes = Buffer.from(JSON.stringify({...plan.manifest, files: []}), "utf8");
  validateManifest(JSON.parse(manifestBytes.toString("utf8")), path.join(releaseRoot, "package.json"));
  const envelope = signManifest(manifestBytes, appKey, appKeyId);
  await writeJson(path.join(root, "apps", plan.appId, "manifest.template.json"), plan.manifest);
  await writeBytes(path.join(releaseRoot, "package.json"), manifestBytes);
  await writeJson(path.join(releaseRoot, "package.sig.json"), envelope);
  await writeJson(path.join(root, "apps", plan.appId, "listing.json"), plan.listing);
}

async function dispatchUpdate(plan) {
  if (!dispatchToken) {
    throw new UpdaterError("RUMAHL_DISPATCH_TOKEN is required for --dispatch");
  }
  const response = await fetch(`${githubApi}/repos/${dispatchRepository}/dispatches`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${dispatchToken}`,
      "content-type": "application/json",
      "user-agent": "rumahl-apps-auto-update",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({
      event_type: "upstream-release",
      client_payload: {app: plan.appId, version: plan.latestVersion},
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 204) {
    throw new UpdaterError(`repository_dispatch for ${plan.appId} returned HTTP ${response.status}`);
  }
  console.log(`Dispatched ${plan.appId} ${plan.latestVersion} to ${dispatchRepository}.`);
}

function printPlan(plan) {
  if (plan.skipped) {
    if (plan.latestVersion) {
      console.log(`- ${plan.appId}: ${plan.currentVersion} (latest ${plan.latestVersion}; ${plan.skipped})`);
    } else {
      console.log(`- ${plan.appId}: ${plan.currentVersion} (${plan.skipped})`);
    }
    return;
  }
  console.log(`- ${plan.appId}: ${plan.currentVersion} -> ${plan.latestVersion}`);
  for (const change of plan.changes) {
    console.log(`    ${change.service}: ${change.repository}:${change.tag} -> ${change.digest}`);
  }
}

async function main() {
  if (dispatch && publish) fail("choose --dispatch or --publish, not both");
  if (dispatch && check) fail("choose --check or --dispatch, not both");
  if (publish && !appKeyPath) fail("RUMAHL_APP_SIGNING_KEY is required with --publish");
  if (publish && !catalogKeyPath) fail("RUMAHL_CATALOG_SIGNING_KEY is required with --publish");
  if (!check && !dispatch && !appKeyPath) fail("RUMAHL_APP_SIGNING_KEY is required to write releases");
  if (!check && dispatch && !dispatchToken) fail("RUMAHL_DISPATCH_TOKEN is required with --dispatch");
  if (publish && !check) {
    const dirty = git(["status", "--porcelain", "--untracked-files=no"]).trim();
    if (dirty) fail("tracked files are modified; commit or stash them before --publish");
    run("git", ["pull", "--ff-only"]);
  }

  const config = await readJson(path.join(root, "upstream.json"));
  if (config.formatVersion !== 1) fail("upstream.json:formatVersion must be 1");
  if (!config.apps || typeof config.apps !== "object" || Array.isArray(config.apps)) {
    fail("upstream.json:apps must be an object");
  }
  const appKey = appKeyPath ? await fs.readFile(path.resolve(appKeyPath), "utf8") : "";
  const entries = Object.entries(config.apps)
    .filter(([appId]) => !appFilter || appId === appFilter)
    .sort(([left], [right]) => left.localeCompare(right));
  if (appFilter && entries.length === 0) fail(`unknown app: ${appFilter}`);

  const plans = [];
  for (const [appId, rawEntry] of entries) {
    const entry = validateUpstreamApp(appId, rawEntry);
    if (!entry) {
      console.log(`- ${appId}: disabled in upstream.json`);
      continue;
    }
    const plan = await planApp(appId, entry);
    printPlan(plan);
    if (!plan.skipped) plans.push(plan);
  }

  if (plans.length === 0) {
    console.log("No upstream updates.");
    return;
  }

  const accepted = [];
  const rejected = [];
  for (const plan of plans) {
    if (skipCompatibility) {
      accepted.push(plan);
      continue;
    }
    const compatibility = await checkManifest(plan.manifest, {
      appId: plan.appId,
      platforms: requiredPlatforms,
      osFeatures,
    });
    printCompatibility(compatibility);
    if (compatibility.ok) accepted.push(plan);
    else rejected.push({plan, compatibility});
  }
  if (rejected.length) {
    const report = {
      formatVersion: 1,
      generatedAt: new Date().toISOString(),
      platforms: requiredPlatforms,
      osFeatures: [...osFeatures],
      blocked: rejected.map(({plan, compatibility}) => ({
        appId: plan.appId,
        version: plan.latestVersion,
        compatibility,
      })),
    };
    await fs.writeFile(path.join(root, "compatibility-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.error(`${rejected.length} update(s) blocked by compatibility checks; see compatibility-report.json.`);
  }
  if (accepted.length === 0) {
    if (check) console.log("Check only; no files written.");
    process.exitCode = 1;
    return;
  }
  if (check) {
    console.log("Check only; no files written.");
    if (rejected.length) process.exitCode = 1;
    return;
  }
  if (dispatch) {
    for (const plan of accepted) {
      await dispatchUpdate(plan);
    }
    if (rejected.length) process.exitCode = 1;
    return;
  }

  for (const plan of accepted) {
    await applyPlan(plan, appKey);
    console.log(`Signed ${plan.appId} ${plan.latestVersion} with ${appKeyId}.`);
  }
  if (rejected.length) process.exitCode = 1;

  run("node", ["scripts/validate.mjs"]);
  run("node", ["scripts/build.mjs"]);
  if (catalogKeyPath) {
    run("node", ["scripts/sign-catalog.mjs", "--key", path.resolve(catalogKeyPath), "--key-id", catalogKeyId]);
  }
  run("node", ["scripts/validate.mjs"]);
  if (catalogKeyPath) run("node", ["scripts/verify-catalog.mjs"]);

  if (!publish) {
    console.log("Updated files locally; run with --publish to commit and push.");
    return;
  }

  run("git", ["add", "apps", "store.json", "store.sig.json", "packages", "theme-packages"]);
  let staged = true;
  try {
    git(["diff", "--cached", "--quiet"]);
    staged = false;
  } catch {
    staged = true;
  }
  if (!staged) {
    console.log("Nothing to commit.");
    return;
  }
  const summary = accepted.map((plan) => `${plan.appId} ${plan.latestVersion}`).join(", ");
  run("git", ["commit", "-m", `chore(apps): update ${summary} [skip catalog]`]);
  run("git", ["push", "origin", "HEAD:main"]);
  console.log(`Published ${accepted.length} update(s).`);
}

try {
  await main();
} catch (error) {
  if (error instanceof UpstreamError || error instanceof UpdaterError || error instanceof ValidationError) {
    fail(error.message);
  }
  throw error;
}
