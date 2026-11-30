/**
 * Pure helpers for the repository updater. No network or filesystem access, so
 * the workflow can test the risky parts (release selection and archive paths)
 * without credentials.
 */

const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98})\/[A-Za-z0-9_.-]{1,100}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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
    files.add(trimmed);
  }
  for (const line of String(verbose).split("\n").filter(Boolean)) {
    const kind = line[0];
    if (kind !== "-" && kind !== "d") {
      throw new UpdaterError("release archive may only contain regular files and directories");
    }
  }
  if (!files.has("package.json") || !files.has("package.sig.json")) {
    throw new UpdaterError("release archive must contain package.json and package.sig.json at its root");
  }
  return [...files];
}

export function releaseNotes(value) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 6000);
}
