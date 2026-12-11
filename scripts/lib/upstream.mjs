/**
 * Pure helpers for the upstream release updater.
 *
 * These functions deliberately avoid network and filesystem access so the
 * version selection and image-tag rules can be tested without credentials.
 */
import {compareVersions} from "./release.mjs";

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export class UpstreamError extends Error {
  constructor(message) {
    super(message);
    this.name = "UpstreamError";
  }
}

/** Rejects anything the catalog cannot express as an app version. */
export function validateVersion(version) {
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new UpstreamError(`invalid version: ${String(version)}`);
  }
  return version;
}

/** Strips the common `v` prefix and applies a configured suffix. */
export function normalizeTagVersion(tag, versionSuffix = "") {
  if (typeof tag !== "string") throw new UpstreamError("release tag is missing");
  const base = tag.trim().replace(/^v/, "");
  if (!/^[0-9]+(?:\.[0-9]+)*(?:[-+][0-9A-Za-z.-]+)?$/.test(base)) {
    throw new UpstreamError(`release tag is not a version: ${tag}`);
  }
  const version = `${base}${versionSuffix}`;
  validateVersion(version);
  return version;
}

/**
 * Expands the small set of version placeholders used by image tags.
 * Example: `{major}.{minor}` for Jellyfin 12.4.0 -> `12.4`.
 */
export function expandTag(template, version) {
  validateVersion(version);
  if (typeof template !== "string" || !template) {
    throw new UpstreamError("image tag template is missing");
  }
  const core = version.split(/[+-]/, 1)[0];
  const parts = core.split(".");
  const values = {
    version,
    major: parts[0] ?? "0",
    minor: parts[1] ?? "0",
    patch: parts[2] ?? "0",
  };
  const tag = template.replace(/\{(version|major|minor|patch)\}/g, (_, key) => values[key]);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(tag)) {
    throw new UpstreamError(`expanded image tag is invalid: ${tag}`);
  }
  return tag;
}

function matches(pattern, value) {
  if (!pattern) return true;
  try {
    return new RegExp(pattern).test(value);
  } catch {
    throw new UpstreamError(`invalid tag pattern: ${pattern}`);
  }
}

/**
 * Selects every stable GitHub release, newest first. The caller supplies the
 * raw releases API response; no network access happens here.
 */
export function selectGithubReleases(releases, {tagPattern = "", versionSuffix = ""} = {}) {
  if (!Array.isArray(releases)) throw new UpstreamError("GitHub releases response is invalid");
  const seen = new Set();
  const candidates = [];
  for (const release of releases) {
    if (!release || typeof release !== "object") continue;
    if (release.draft === true || release.prerelease === true) continue;
    const tag = typeof release.tag_name === "string" ? release.tag_name : "";
    if (!tag || !matches(tagPattern, tag)) continue;
    let version;
    try {
      version = normalizeTagVersion(tag, versionSuffix);
    } catch {
      continue;
    }
    if (version.includes("-")) continue;
    if (seen.has(version)) continue;
    seen.add(version);
    candidates.push({
      tag,
      version,
      notes: typeof release.body === "string" ? release.body : "",
      publishedAt: typeof release.published_at === "string" ? release.published_at : "",
      url: typeof release.html_url === "string" ? release.html_url : "",
    });
  }
  candidates.sort((left, right) => compareVersions(right.version, left.version));
  return candidates;
}

/** Selects the newest stable GitHub release. */
export function selectLatestGithubRelease(releases, options = {}) {
  return selectGithubReleases(releases, options)[0] ?? null;
}

/** Selects every stable Docker Hub tag, newest first. */
export function selectDockerTags(tags, {tagPattern = "", versionSuffix = ""} = {}) {
  if (!Array.isArray(tags)) throw new UpstreamError("Docker tags response is invalid");
  const seen = new Set();
  const candidates = [];
  for (const entry of tags) {
    const tag = typeof entry === "string" ? entry : entry?.name;
    if (typeof tag !== "string" || !tag || !matches(tagPattern, tag)) continue;
    const publishedAt = typeof entry === "object" && typeof entry?.last_updated === "string"
      ? entry.last_updated
      : "";
    let version;
    try {
      version = normalizeTagVersion(tag, versionSuffix);
    } catch {
      continue;
    }
    if (version.includes("-")) continue;
    if (seen.has(version)) continue;
    seen.add(version);
    candidates.push({tag, version, notes: "", publishedAt});
  }
  candidates.sort((left, right) => compareVersions(right.version, left.version));
  return candidates;
}

/** Selects the newest stable Docker Hub tag. */
export function selectLatestDockerTag(tags, options = {}) {
  return selectDockerTags(tags, options)[0] ?? null;
}

/** Returns the numeric major version, used for opt-in major upgrades. */
export function majorVersion(version) {
  validateVersion(version);
  return Number.parseInt(version.split(/[.+-]/, 1)[0], 10);
}

/**
 * Splits an image reference into registry and repository. Tags and digests
 * are not allowed here; callers add the immutable digest afterwards.
 */
export function parseImageRepository(reference) {
  if (typeof reference !== "string" || !reference.trim()) {
    throw new UpstreamError("image repository is missing");
  }
  const raw = reference.trim();
  if (raw.includes("@") || raw.includes(":") || raw.includes(" ")) {
    throw new UpstreamError(`image repository must not contain a tag or digest: ${reference}`);
  }
  const parts = raw.split("/");
  const first = parts[0];
  const hasRegistry = parts.length > 1 && (first.includes(".") || first === "localhost");
  if (!hasRegistry) {
    const repository = parts.length === 1 ? `library/${raw}` : raw;
    return {registry: "docker.io", repository};
  }
  const registry = first === "index.docker.io" ? "docker.io" : first;
  const repository = parts.slice(1).join("/");
  if (!repository) throw new UpstreamError(`image repository is missing: ${reference}`);
  return {registry, repository};
}

/** Formats a digest-pinned image reference for a manifest. */
export function pinnedImage(repository, digest) {
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new UpstreamError(`invalid image digest for ${repository}: ${String(digest)}`);
  }
  return `${repository}@${digest}`;
}

/** Validates one app entry from upstream.json. */
export function validateUpstreamApp(appId, entry) {
  if (typeof appId !== "string" || !APP_ID.test(appId)) {
    throw new UpstreamError(`invalid app id in upstream.json: ${String(appId)}`);
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new UpstreamError(`${appId}: upstream entry must be an object`);
  }
  if (entry.enabled === false) return null;
  const source = entry.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new UpstreamError(`${appId}: source is missing`);
  }
  if (source.type !== "github-release" && source.type !== "docker-tag") {
    throw new UpstreamError(`${appId}: source.type must be github-release or docker-tag`);
  }
  if (typeof source.repository !== "string" || !source.repository.includes("/")) {
    throw new UpstreamError(`${appId}: source.repository is invalid`);
  }
  if (source.tagPattern !== undefined && typeof source.tagPattern !== "string") {
    throw new UpstreamError(`${appId}: source.tagPattern must be a string`);
  }
  if (source.versionSuffix !== undefined && typeof source.versionSuffix !== "string") {
    throw new UpstreamError(`${appId}: source.versionSuffix must be a string`);
  }
  if (entry.allowMajor !== undefined && typeof entry.allowMajor !== "boolean") {
    throw new UpstreamError(`${appId}: allowMajor must be a boolean`);
  }
  if (entry.lines !== undefined) {
    if (!Array.isArray(entry.lines) || entry.lines.length === 0 || entry.lines.length > 32) {
      throw new UpstreamError(`${appId}: lines must contain between 1 and 32 entries`);
    }
    for (const line of entry.lines) {
      if (typeof line !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(line)) {
        throw new UpstreamError(`${appId}: lines contains an invalid line id`);
      }
    }
  }
  const images = entry.images;
  if (!images || typeof images !== "object" || Array.isArray(images) || Object.keys(images).length === 0) {
    throw new UpstreamError(`${appId}: images must contain at least one service`);
  }
  for (const [service, image] of Object.entries(images)) {
    if (!image || typeof image !== "object" || Array.isArray(image)) {
      throw new UpstreamError(`${appId}: image entry for ${service} is invalid`);
    }
    parseImageRepository(image.repository);
    if (typeof image.tag !== "string" || !image.tag) {
      throw new UpstreamError(`${appId}: image entry for ${service} needs a tag template`);
    }
  }
  return entry;
}
