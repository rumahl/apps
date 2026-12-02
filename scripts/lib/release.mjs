import {createPrivateKey, sign} from "node:crypto";

/**
 * Pure helpers for the repository updater. No network or filesystem access, so
 * the workflow can test the risky parts (release selection and archive paths)
 * without credentials.
 */

const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98})\/[A-Za-z0-9_.-]{1,100}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;

export class UpdaterError extends Error {
  constructor(message) {
    super(message);
    this.name = "UpdaterError";
  }
}

/** Resolves the signed-release source configured for an app. */
export function appSource(config, app) {
  if (typeof app !== "string" || !APP_ID.test(app)) {
    throw new UpdaterError("invalid app id");
  }
  const entry = config?.apps?.[app];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new UpdaterError(`${app} is not configured in store.config.json:apps`);
  }
  if (typeof entry.repository !== "string" || !REPOSITORY.test(entry.repository)) {
    throw new UpdaterError(`${app} needs a valid source repository in store.config.json:apps`);
  }
  const asset = entry.asset ?? "release.tar.gz";
  if (typeof asset !== "string" || !ASSET.test(asset)) {
    throw new UpdaterError(`${app} has an invalid release asset name`);
  }
  return {repository: entry.repository, asset};
}

/** True for `1.2.3-beta.1`, `-rc.2` and any other prerelease tag. */
export function isPrerelease(version) {
  return String(version ?? "").replace(/\+.*$/, "").includes("-");
}

function versionParts(version) {
  const clean = String(version).trim().replace(/^v/, "").replace(/\+.*$/, "");
  const [core, pre = ""] = clean.split("-", 2);
  return {core: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre: pre ? pre.split(".") : []};
}

/** Semver-style comparison; returns -1, 0 or 1. */
export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < Math.max(a.core.length, b.core.length); index += 1) {
    const one = a.core[index] ?? 0;
    const two = b.core[index] ?? 0;
    if (one !== two) return one < two ? -1 : 1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const one = a.pre[index];
    const two = b.pre[index];
    if (one === undefined) return -1;
    if (two === undefined) return 1;
    const oneNumeric = /^\d+$/.test(one);
    const twoNumeric = /^\d+$/.test(two);
    if (oneNumeric && twoNumeric) {
      const delta = Number(one) - Number(two);
      if (delta !== 0) return delta < 0 ? -1 : 1;
    } else if (oneNumeric !== twoNumeric) {
      return oneNumeric ? -1 : 1;
    } else if (one !== two) {
      return one < two ? -1 : 1;
    }
  }
  return 0;
}

function permissionIds(manifest) {
  const permissions = manifest?.app?.permissions;
  if (!Array.isArray(permissions)) return [];
  return permissions.map((permission) => (typeof permission?.id === "string" ? permission.id : "")).filter(Boolean).sort();
}

function sameList(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Decides whether a release may replace the published one.
 *
 * `reasons` block the import. `review` still imports the files but requires a
 * human pull request: runtime kind and permission changes are consent changes.
 */
export function releasePolicy({listing, version, currentManifest, nextManifest}) {
  const reasons = [];
  const review = [];
  const currentVersion = typeof listing?.release === "string" ? listing.release : "";
  if (currentVersion) {
    const comparison = compareVersions(version, currentVersion);
    if (comparison === 0) return {noop: true, reasons, review};
    if (comparison < 0) {
      reasons.push(`Version ${version} is older than the published ${currentVersion}; publish a higher version.`);
    }
  }
  if (isPrerelease(version)) {
    reasons.push("Prereleases are not imported into the stable catalog yet; publish a stable version.");
  }
  if (currentManifest && nextManifest) {
    const previousPublisher = currentManifest.publisherId;
    const nextPublisher = nextManifest.publisherId;
    if (previousPublisher !== nextPublisher) {
      reasons.push(`The publisher changes from ${previousPublisher} to ${nextPublisher}; a new identity is a new listing, not an update.`);
    }
    const previousApp = currentManifest.app?.appId;
    const nextApp = nextManifest.app?.appId;
    if (previousApp && nextApp && previousApp !== nextApp) {
      reasons.push(`The app id changes from ${previousApp} to ${nextApp}.`);
    }
    const previousRuntime = currentManifest.app?.runtime?.kind;
    const nextRuntime = nextManifest.app?.runtime?.kind;
    if (previousRuntime && nextRuntime && previousRuntime !== nextRuntime) {
      review.push(`The runtime changes from ${previousRuntime} to ${nextRuntime}.`);
    }
    if (!sameList(permissionIds(currentManifest), permissionIds(nextManifest))) {
      review.push("The permission set changes; a maintainer must review the new consent surface.");
    }
  }
  return {noop: false, reasons, review};
}

export function normalizeVersion(version) {
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new UpdaterError("version must look like 1.2.3");
  }
  return version;
}

export function releaseTagCandidates(version) {
  return [version, `v${version}`];
}

/** Selects the release asset the updater may import. Never accepts URLs. */
export function selectReleaseAsset(assets, name) {
  if (!Array.isArray(assets)) throw new UpdaterError("release assets are missing");
  const asset = assets.find((item) => item && item.name === name && typeof item.url === "string");
  if (!asset) throw new UpdaterError(`release has no ${name} asset`);
  if (typeof asset.size !== "number" || asset.size <= 0 || asset.size > 64 * 1024 * 1024) {
    throw new UpdaterError(`${name} asset is empty or too large`);
  }
  return asset;
}

/**
 * The archive must contain regular files only. Directories are ignored on
 * extraction; links, devices and traversal paths are rejected before tar runs.
 */
export function validateArchive(names, verbose) {
  if (!Array.isArray(names) || names.length === 0) throw new UpdaterError("release archive is empty");
  if (names.length > 4096) throw new UpdaterError("release archive has too many entries");
  const files = new Set();
  let duplicates = 0;
  for (const name of names) {
    if (typeof name !== "string" || name.length === 0 || name.length > 1024) {
      throw new UpdaterError("release archive contains an invalid path");
    }
    const normalized = name.replace(/^\.\//, "");
    // `tar czf ... .` starts with a harmless `./` directory entry.
    if (normalized === "." || normalized === "") continue;
    const trimmed = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
    const parts = trimmed.split("/");
    if (
      trimmed.startsWith("/") ||
      trimmed.includes("\\") ||
      parts.some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new UpdaterError(`release archive path is unsafe: ${name}`);
    }
    if (files.has(trimmed)) duplicates += 1;
    files.add(trimmed);
  }
  if (duplicates > 0) throw new UpdaterError("release archive contains duplicate paths");
  let total = 0;
  for (const line of String(verbose).split("\n").filter(Boolean)) {
    const kind = line[0];
    if (kind !== "-" && kind !== "d") {
      throw new UpdaterError("release archive may only contain regular files and directories");
    }
    if (kind === "-") {
      // `tar -tvf --numeric-owner`: mode, owner/group, size, date, time, name.
      const size = Number.parseInt(line.trim().split(/\s+/)[2] ?? "0", 10);
      if (Number.isFinite(size) && size > 0) total += size;
      if (total > MAX_EXTRACTED_BYTES) {
        throw new UpdaterError("release archive expands to more than 512 MiB");
      }
    }
  }
  if (!files.has("package.json")) {
    throw new UpdaterError("release archive must contain package.json at its root");
  }
  return [...files];
}

/** Signs the exact manifest bytes with a curated CI key. */
export function signManifest(manifestBytes, privateKeyPem, keyId) {
  const key = createPrivateKey(privateKeyPem);
  const signature = sign(null, manifestBytes, key);
  return {
    formatVersion: 1,
    algorithm: "ed25519",
    keyId,
    signature: signature.toString("base64url"),
  };
}

export function releaseNotes(value) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 6000);
}
