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
 *   node scripts/auto-update.mjs --app io.home-assistant.app --history
 *   node scripts/auto-update.mjs --publish
 *
 * `--history` publishes every stable upstream release since the configured
 * cutoff (`historySince` in upstream.json, 2026-08-01 by default) that has no
 * signed package yet. Without it only the latest release is considered.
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
  selectDockerTags,
  selectGithubReleases,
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
const history = args.has("--history");
const backfill = args.has("--backfill");
const notesMode = args.has("--notes");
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
const securityFeedPath = process.env.RUMAHL_SECURITY_FEED || "/var/lib/rumahl/security-advisories.json";
const sspUrl = (process.env.RUMAHL_SSP_URL || process.env.SSP_API_URL || "").replace(/\/$/, "");
const sspToken = process.env.RUMAHL_SSP_TOKEN || process.env.SSP_API_TOKEN || "";
const sspMinSeverity = (process.env.RUMAHL_SSP_MIN_SEVERITY || "").trim().toLowerCase();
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

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function fetchJson(url, headers = {}) {
  let last = "";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        headers: {
          accept: "application/json",
          "user-agent": "rumahl-apps-auto-update",
          ...headers,
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      last = error.message;
      if (attempt < 4) await sleep(attempt * 2_000);
      continue;
    }
    if (response.ok) return response.json();
    last = `HTTP ${response.status}`;
    if (response.status === 403 && url.startsWith(githubApi)) {
      throw new UpstreamError("GitHub API returned 403; set GITHUB_TOKEN to avoid the anonymous rate limit");
    }
    if (response.status !== 429 && response.status < 500) {
      throw new UpstreamError(`${url} returned HTTP ${response.status}`);
    }
    if (attempt < 4) await sleep(attempt * 2_000);
  }
  throw new UpstreamError(`${url} returned ${last || "an invalid response"}`);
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
    tags.push(...results
      .filter((entry) => typeof entry?.name === "string")
      .map((entry) => ({
        name: entry.name,
        ...(typeof entry.last_updated === "string" ? {last_updated: entry.last_updated} : {}),
      })));
    if (!data.next) break;
  }
  return tags;
}

async function upstreamReleases(source) {
  if (source.type === "github-release") {
    return selectGithubReleases(await githubReleases(source.repository), source);
  }
  if (source.type === "docker-tag") {
    return selectDockerTags(await dockerTags(source.repository), source);
  }
  throw new UpstreamError(`unsupported source type: ${source.type}`);
}

function publishedDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
}

/** Calendar versions share a year.month line; everything else uses its major. */
function releaseLine(version) {
  const parts = version.split(/[+-]/, 1)[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  if (parts.length >= 2 && parts[0] >= 2000) return `${parts[0]}.${parts[1]}`;
  return String(parts[0] ?? 0);
}

async function releaseExists(appId, version) {
  try {
    await fs.access(currentManifestPath(appId, version));
    return true;
  } catch {
    return false;
  }
}

async function publishedVersions(appId) {
  try {
    const entries = await fs.readdir(path.join(root, "apps", appId, "releases"), {withFileTypes: true});
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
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

async function planRelease(appId, entry, template, release) {
  const manifest = structuredClone(template);
  delete manifest.files;
  manifest.app.version = release.version;
  const changes = [];
  const services = manifest.app.runtime?.services ?? [];
  for (const service of services) {
    const image = entry.images[service.id];
    if (!image) continue;
    const tag = expandTag(image.tag, release.version);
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
  return {
    version: release.version,
    notes: release.notes,
    publishedAt: release.publishedAt,
    url: release.url || "",
    manifest,
    changes,
  };
}

async function planApp(appId, entry, {history = false, since = ""} = {}) {
  const listingPath = path.join(root, "apps", appId, "listing.json");
  const listing = await readJson(listingPath);
  const currentVersion = listing.release;
  const templatePath = path.join(root, "apps", appId, "manifest.template.json");
  let currentManifest;
  try {
    currentManifest = await readJson(templatePath);
  } catch {
    currentManifest = await readJson(currentManifestPath(appId, currentVersion));
  }
  const available = await upstreamReleases(entry.source);
  if (available.length === 0) return {appId, currentVersion, skipped: "no stable upstream release found"};
  const latestOverall = available[0];
  const currentMajor = majorVersion(currentVersion);
  const lineIds = Array.isArray(entry.lines) && entry.lines.length ? new Set(entry.lines) : null;
  const published = await publishedVersions(appId);
  const sameMajor = entry.allowMajor === false
    ? available.filter((release) => majorVersion(release.version) === currentMajor)
    : available;
  const latest = sameMajor[0] ?? null;

  if (!history && !lineIds && entry.allowMajor === false) {
    if (!latest) {
      return {
        appId,
        currentVersion,
        latestVersion: latestOverall.version,
        skipped: `no stable ${currentMajor}.x release; major upgrade ${currentVersion} -> ${latestOverall.version} needs review`,
      };
    }
    if (compareVersions(latest.version, currentVersion) <= 0) {
      const newerMajor = majorVersion(latestOverall.version) !== currentMajor ? latestOverall : null;
      return {
        appId,
        currentVersion,
        latestVersion: newerMajor ? newerMajor.version : latest.version,
        skipped: newerMajor
          ? `major upgrade ${currentVersion} -> ${newerMajor.version} needs review`
          : "already current",
      };
    }
  }

  let candidates;
  if (history) {
    // Publish every stable upstream version since the cutoff that has no
    // signed package yet. Oldest first so release dates accumulate in order.
    candidates = [];
    for (const release of available) {
      if (lineIds && !lineIds.has(releaseLine(release.version))) continue;
      const published = publishedDate(release.publishedAt);
      if (since && published && published < since) continue;
      if (await releaseExists(appId, release.version)) continue;
      candidates.push(release);
    }
    candidates.sort((left, right) => compareVersions(left.version, right.version));
  } else if (lineIds) {
    // A multi-line package gets the newest release of every declared line.
    // This keeps older service majors available without making them the
    // recommended version.
    candidates = [];
    for (const line of entry.lines) {
      const head = available.find((release) => releaseLine(release.version) === line);
      if (head && !(await releaseExists(appId, head.version))) candidates.push(head);
    }
    candidates.sort((left, right) => compareVersions(left.version, right.version));
  } else {
    if (!latest) {
      return {appId, currentVersion, latestVersion: latestOverall.version, skipped: "no stable release in the current major"};
    }
    if (compareVersions(latest.version, currentVersion) <= 0) {
      return {appId, currentVersion, latestVersion: latest.version, skipped: "already current"};
    }
    candidates = [latest];
  }
  const promoteExisting = async () => {
    if (entry.allowMajor === false || lineIds) return null;
    const newestPublished = [currentVersion, ...published].sort((left, right) => compareVersions(left, right)).at(-1);
    if (!newestPublished || compareVersions(newestPublished, currentVersion) <= 0) return null;
    const notes = listing.releaseNotesByVersion && typeof listing.releaseNotesByVersion === "object"
      ? listing.releaseNotesByVersion[newestPublished]
      : "";
    return {
      appId,
      currentVersion,
      latestVersion: newestPublished,
      manifest: currentManifest,
      listing: {
        ...listing,
        release: newestPublished,
        ...(releaseNotes(notes) ? {releaseNotes: releaseNotes(notes)} : {}),
      },
      targets: [],
      skipped: "",
    };
  };
  if (candidates.length === 0) {
    const promoted = await promoteExisting();
    if (promoted) return promoted;
    return {
      appId,
      currentVersion,
      latestVersion: latest?.version ?? latestOverall.version,
      skipped: "already current",
    };
  }

  const targets = [];
  for (const release of candidates) {
    try {
      targets.push(await planRelease(appId, entry, currentManifest, release));
    } catch (error) {
      // A missing image tag (for example a GitHub release without its
      // container build yet) must not fail the whole history run. The bot
      // retries the latest release on the next pass.
      console.warn(`- ${appId} ${release.version}: skipped (${error.message})`);
    }
  }
  if (targets.length === 0) {
    const promoted = await promoteExisting();
    if (promoted) return promoted;
    return {
      appId,
      currentVersion,
      latestVersion: latest?.version ?? latestOverall.version,
      skipped: "no resolvable upstream release",
    };
  }
  // Backfilled history may end below the already published version, and an app
  // without automatic major upgrades may add a newer line without promoting
  // it. The listing stays on the recommended line, not on the newest file this
  // run happened to add.
  const recommendedTargets = entry.allowMajor === false
    ? targets.filter((target) => majorVersion(target.version) === majorVersion(currentVersion))
    : targets;
  const existing = entry.allowMajor === false || lineIds ? [] : published;
  const newestVersion = [currentVersion, ...existing, ...recommendedTargets.map((target) => target.version)]
    .sort((left, right) => compareVersions(left, right))
    .at(-1);
  const newest = targets.find((target) => target.version === newestVersion) ?? null;
  const releaseDates = {
    ...(listing.releaseDates && typeof listing.releaseDates === "object" ? listing.releaseDates : {}),
  };
  const releaseNotesByVersion = {
    ...(listing.releaseNotesByVersion && typeof listing.releaseNotesByVersion === "object"
      ? listing.releaseNotesByVersion
      : {}),
  };
  const releaseUrls = {
    ...(listing.releaseUrls && typeof listing.releaseUrls === "object" ? listing.releaseUrls : {}),
  };
  for (const target of targets) {
    const published = publishedDate(target.publishedAt);
    if (published) releaseDates[target.version] = published;
    const notes = releaseNotes(target.notes);
    if (notes) releaseNotesByVersion[target.version] = notes;
    if (target.url) releaseUrls[target.version] = target.url;
  }
  const newestNotes = newest
    ? releaseNotes(newest.notes)
    : (listing.releaseNotesByVersion && typeof listing.releaseNotesByVersion === "object"
      ? releaseNotes(listing.releaseNotesByVersion[newestVersion] ?? "")
      : "");
  const nextListing = {
    ...listing,
    release: newestVersion,
    ...(newestNotes ? {releaseNotes: newestNotes} : {}),
    ...(Object.keys(releaseDates).length ? {releaseDates} : {}),
    ...(Object.keys(releaseNotesByVersion).length ? {releaseNotesByVersion} : {}),
    ...(Object.keys(releaseUrls).length ? {releaseUrls} : {}),
  };
  return {
    appId,
    currentVersion,
    latestVersion: newestVersion,
    manifest: newest?.manifest ?? currentManifest,
    listing: nextListing,
    targets,
    skipped: "",
  };
}

async function applyPlan(plan, appKey) {
  let written = 0;
  for (const target of plan.targets) {
    const releaseRoot = path.join(root, "apps", plan.appId, "releases", target.version);
    if (await releaseExists(plan.appId, target.version)) {
      console.log(`- ${plan.appId} ${target.version}: already exists; skipped`);
      continue;
    }
    await fs.mkdir(releaseRoot, {recursive: true});
    const manifestBytes = Buffer.from(JSON.stringify({...target.manifest, files: []}), "utf8");
    validateManifest(JSON.parse(manifestBytes.toString("utf8")), path.join(releaseRoot, "package.json"));
    const envelope = signManifest(manifestBytes, appKey, appKeyId);
    await writeBytes(path.join(releaseRoot, "package.json"), manifestBytes);
    await writeJson(path.join(releaseRoot, "package.sig.json"), envelope);
    written += 1;
  }
  await writeJson(path.join(root, "apps", plan.appId, "manifest.template.json"), plan.manifest);
  await writeJson(path.join(root, "apps", plan.appId, "listing.json"), plan.listing);
  return written;
}

function normalizeSecurityEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const advisory = typeof raw.advisory === "string" ? raw.advisory.trim().slice(0, 128) : "";
  const severity = typeof raw.severity === "string" ? raw.severity.trim().toLowerCase() : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim().slice(0, 500) : "";
  if (!advisory && !severity && !summary) return null;
  return {
    ...(advisory ? {advisory} : {}),
    ...(["critical", "high", "medium", "low"].includes(severity) ? {severity} : {}),
    ...(summary ? {summary} : {}),
  };
}

function securityRepositories(entry) {
  const repositories = new Set();
  if (typeof entry?.securityRepository === "string" && entry.securityRepository.trim()) {
    repositories.add(entry.securityRepository.trim().toLowerCase());
  }
  if (entry?.source?.type === "github-release" && typeof entry.source.repository === "string" && entry.source.repository.trim()) {
    repositories.add(entry.source.repository.trim().toLowerCase());
  }
  return [...repositories];
}

/**
 * Reads the native Security Scanner Plus store-bot interface:
 *   GET <RUMAHL_SSP_URL>
 *   Authorization: Bearer <RUMAHL_SSP_TOKEN>
 * The endpoint returns advisories keyed by GitHub repository. The upstream
 * mapping translates them back to app ids.
 */
async function fetchSspFeed(config) {
  const url = new URL(sspUrl);
  if (sspMinSeverity) url.searchParams.set("minSeverity", sspMinSeverity);
  const headers = {accept: "application/json", "user-agent": "rumahl-apps-auto-update"};
  if (sspToken) headers.authorization = `Bearer ${sspToken}`;
  let last = "";
  let data = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {headers, signal: AbortSignal.timeout(20_000)});
      if (response.ok) {
        data = await response.json();
        break;
      }
      last = `HTTP ${response.status}`;
      if (response.status !== 403 && response.status !== 429 && response.status < 500) break;
    } catch (error) {
      last = error.message;
    }
    if (attempt < 3) await sleep(attempt * 2_000);
  }
  if (!data) throw new UpstreamError(`${url.origin}${url.pathname} returned ${last || "an invalid response"}`);
  const source =
    data && typeof data === "object" && !Array.isArray(data) && data.advisories && typeof data.advisories === "object"
      ? data.advisories
      : data;
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};

  const byKey = new Map();
  for (const [key, raw] of Object.entries(source)) {
    const entry = normalizeSecurityEntry(raw);
    if (entry) byKey.set(key.trim().toLowerCase(), entry);
  }
  const feed = {};
  for (const [appId, entry] of Object.entries(config.apps ?? {})) {
    if (!entry || typeof entry !== "object" || entry.enabled === false) continue;
    const match =
      byKey.get(appId.toLowerCase()) ??
      securityRepositories(entry).map((repository) => byKey.get(repository)).find(Boolean);
    if (match) feed[appId] = match;
  }
  return feed;
}

/**
 * Reads the security feed from SSP's native interface. Without RUMAHL_SSP_URL
 * the legacy local file is used as a compatibility fallback.
 */
async function readSecurityFeed(config) {
  if (sspUrl) {
    try {
      return await fetchSspFeed(config);
    } catch (error) {
      console.warn(`SSP security feed ignored: ${error.message}`);
      return {};
    }
  }
  try {
    const data = JSON.parse(await fs.readFile(securityFeedPath, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    const feed = {};
    for (const [appId, raw] of Object.entries(data)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(appId)) continue;
      const entry = normalizeSecurityEntry(raw);
      if (entry) feed[appId] = entry;
    }
    return feed;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    console.warn(`security feed ignored: ${error.message}`);
    return {};
  }
}

async function dispatchEvent(eventType, clientPayload) {
  if (process.env.RUMAHL_DISPATCH_DRY_RUN === "1") {
    console.log(`dry-run ${eventType}: ${JSON.stringify(clientPayload)}`);
    return;
  }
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
    body: JSON.stringify({event_type: eventType, client_payload: clientPayload}),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 204) {
    throw new UpdaterError(`${eventType} dispatch returned HTTP ${response.status}`);
  }
}

async function dispatchUpdate(plan, {history = false, security = null} = {}) {
  await dispatchEvent("upstream-release", {
    app: plan.appId,
    version: plan.latestVersion,
    ...(history ? {history: true} : {}),
    ...(security ? {security} : {}),
  });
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
  const versions = plan.targets?.map((target) => target.version) ?? [];
  const upgrade = compareVersions(plan.latestVersion, plan.currentVersion) > 0;
  const range = upgrade
    ? versions.length === 1
      ? `${plan.currentVersion} -> ${plan.latestVersion}`
      : `${plan.currentVersion} -> ${plan.latestVersion} (${versions.length} releases: ${versions.join(", ")})`
    : `${plan.currentVersion} stays recommended; adding ${versions.length} release(s): ${versions.join(", ")}`;
  console.log(`- ${plan.appId}: ${range}`);
  if (versions.length === 1) {
    for (const change of plan.targets?.[0]?.changes ?? []) {
      console.log(`    ${change.service}: ${change.repository}:${change.tag} -> ${change.digest}`);
    }
  }
}

async function main() {
  if (dispatch && publish) fail("choose --dispatch or --publish, not both");
  if (dispatch && check) fail("choose --check or --dispatch, not both");
  if (backfill && (check || publish)) fail("--backfill only dispatches; do not combine it with --check or --publish");
  if (notesMode && (check || dispatch || publish || backfill || history)) {
    fail("--notes updates listings only; run it without --check, --dispatch, --publish, --backfill or --history");
  }
  if (publish && !appKeyPath) fail("RUMAHL_APP_SIGNING_KEY is required with --publish");
  if (publish && !catalogKeyPath) fail("RUMAHL_CATALOG_SIGNING_KEY is required with --publish");
  if (!check && !dispatch && !backfill && !notesMode && !appKeyPath) fail("RUMAHL_APP_SIGNING_KEY is required to write releases");
  if (((!check && dispatch) || backfill) && process.env.RUMAHL_DISPATCH_DRY_RUN !== "1") {
    if (!dispatchToken) fail("RUMAHL_DISPATCH_TOKEN is required with --dispatch and --backfill");
  }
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
  const since = process.env.RUMAHL_HISTORY_SINCE || config.historySince || "2026-08-01";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) fail(`history cutoff must be YYYY-MM-DD: ${since}`);
  const appKey = appKeyPath ? await fs.readFile(path.resolve(appKeyPath), "utf8") : "";
  const entries = Object.entries(config.apps)
    .filter(([appId]) => !appFilter || appId === appFilter)
    .sort(([left], [right]) => left.localeCompare(right));
  if (appFilter && entries.length === 0) fail(`unknown app: ${appFilter}`);

  if (notesMode) {
    let changed = 0;
    for (const [appId, rawEntry] of entries) {
      const entry = validateUpstreamApp(appId, rawEntry);
      if (!entry) {
        console.log(`- ${appId}: disabled in upstream.json`);
        continue;
      }
      const listingPath = path.join(root, "apps", appId, "listing.json");
      const listing = await readJson(listingPath);
      const available = await upstreamReleases(entry.source);
      const releaseNotesByVersion = {
        ...(listing.releaseNotesByVersion && typeof listing.releaseNotesByVersion === "object"
          ? listing.releaseNotesByVersion
          : {}),
      };
      const releaseUrls = {
        ...(listing.releaseUrls && typeof listing.releaseUrls === "object" ? listing.releaseUrls : {}),
      };
      let touched = false;
      for (const release of available) {
        if (!(await releaseExists(appId, release.version))) continue;
        const notes = releaseNotes(release.notes);
        if (notes && releaseNotesByVersion[release.version] !== notes) {
          releaseNotesByVersion[release.version] = notes;
          touched = true;
        }
        if (release.url && releaseUrls[release.version] !== release.url) {
          releaseUrls[release.version] = release.url;
          touched = true;
        }
      }
      if (!touched) {
        console.log(`- ${appId}: release notes current`);
        continue;
      }
      await writeJson(listingPath, {...listing, releaseNotesByVersion, releaseUrls});
      changed += 1;
      console.log(`- ${appId}: release notes updated`);
    }
    console.log(`Updated release notes for ${changed} app(s).`);
    return;
  }

  if (backfill) {
    // One-off catch-up: dispatch every app whose signed history is missing a
    // stable release since the cutoff. The workflow resolves digests, signs
    // and publishes; this pass stays cheap and never downloads images.
    let dispatched = 0;
    for (const [appId, rawEntry] of entries) {
      const entry = validateUpstreamApp(appId, rawEntry);
      if (!entry) {
        console.log(`- ${appId}: disabled in upstream.json`);
        continue;
      }
      const listing = await readJson(path.join(root, "apps", appId, "listing.json"));
      const available = await upstreamReleases(entry.source);
      const missing = [];
      for (const release of available) {
        const published = publishedDate(release.publishedAt);
        if (since && published && published < since) continue;
        if (await releaseExists(appId, release.version)) continue;
        missing.push(release.version);
      }
      missing.sort(compareVersions);
      if (missing.length === 0) {
        console.log(`- ${appId}: history complete at ${listing.release}`);
        continue;
      }
      await dispatchUpdate({appId, latestVersion: listing.release}, {history: true});
      console.log(`    ${missing.length} missing release(s) since ${since}: ${missing.join(", ")}`);
      dispatched += 1;
    }
    console.log(`Dispatched ${dispatched} app(s) for history backfill.`);
    return;
  }

  const plans = [];
  for (const [appId, rawEntry] of entries) {
    const entry = validateUpstreamApp(appId, rawEntry);
    if (!entry) {
      console.log(`- ${appId}: disabled in upstream.json`);
      continue;
    }
    const plan = await planApp(appId, entry, {history, since});
    printPlan(plan);
    if (!plan.skipped) plans.push(plan);
  }

  if (plans.length === 0 && !dispatch) {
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
  if (dispatch) {
    const security = await readSecurityFeed(config);
    for (const plan of accepted) {
      await dispatchUpdate(plan, {security: security[plan.appId] ?? null});
    }
    if (rejected.length) process.exitCode = 1;
    return;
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

  for (const plan of accepted) {
    const written = await applyPlan(plan, appKey);
    console.log(`Signed ${plan.appId} ${written} release(s) up to ${plan.latestVersion} with ${appKeyId}.`);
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

  run("git", ["add", "apps", "store.json", "store.sig.json", "packages", "theme-packages", "catalog"]);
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
  const summary = accepted.map((plan) => {
    const versions = plan.targets?.map((target) => target.version) ?? [plan.latestVersion];
    return `${plan.appId} ${versions.join(", ")}`;
  }).join("; ");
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
