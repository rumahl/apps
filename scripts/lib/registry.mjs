/**
 * Minimal OCI registry client for compatibility checks.
 *
 * It reads image indexes and config blobs only. Layers are never downloaded.
 * Docker Hub and GHCR are supported; the catalog uses those two registries.
 */
import {createHash} from "node:crypto";
import {parseImageRepository, UpstreamError} from "./upstream.mjs";

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const MANIFEST_LIMIT = 8 * 1024 * 1024;
const CONFIG_LIMIT = 8 * 1024 * 1024;

export class RegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = "RegistryError";
  }
}

const authCache = new Map();
const manifestCache = new Map();
const blobCache = new Map();

function registryUrl(registry) {
  if (registry === "docker.io") return "https://registry-1.docker.io";
  if (registry === "ghcr.io") return "https://ghcr.io";
  throw new RegistryError(`unsupported registry: ${registry}`);
}

async function registryToken(registry, repository) {
  const cacheKey = `${registry}/${repository}`;
  if (authCache.has(cacheKey)) return authCache.get(cacheKey);
  let url;
  if (registry === "docker.io") {
    url = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`;
  } else if (registry === "ghcr.io") {
    url = `https://ghcr.io/token?scope=repository:${repository}:pull`;
  } else {
    throw new RegistryError(`unsupported registry: ${registry}`);
  }
  const response = await fetch(url, {signal: AbortSignal.timeout(30_000)});
  if (!response.ok) throw new RegistryError(`${url} returned HTTP ${response.status}`);
  const data = await response.json();
  if (typeof data?.token !== "string" || !data.token) {
    throw new RegistryError(`no pull token for ${registry}/${repository}`);
  }
  authCache.set(cacheKey, data.token);
  return data.token;
}

async function readBounded(response, limit, label) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > limit) throw new RegistryError(`${label} exceeds ${limit} bytes`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > limit) throw new RegistryError(`${label} exceeds ${limit} bytes`);
  return bytes;
}

async function fetchManifest(registry, repository, reference, token) {
  const key = `${registry}/${repository}@${reference}`;
  if (manifestCache.has(key)) return manifestCache.get(key);
  const response = await fetch(
    `${registryUrl(registry)}/v2/${repository}/manifests/${encodeURIComponent(reference)}`,
    {
      headers: {authorization: `Bearer ${token}`, accept: MANIFEST_ACCEPT},
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) throw new RegistryError(`${registry}/${repository}@${reference} returned HTTP ${response.status}`);
  const bytes = await readBounded(response, MANIFEST_LIMIT, `${registry}/${repository} manifest`);
  let document;
  try {
    document = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new RegistryError(`${registry}/${repository} returned an invalid manifest`);
  }
  const value = {
    digest: response.headers.get("docker-content-digest") || reference,
    mediaType: document.mediaType || response.headers.get("content-type") || "",
    document,
  };
  manifestCache.set(key, value);
  return value;
}

async function fetchConfig(registry, repository, digest, token) {
  const key = `${registry}/${repository}@${digest}`;
  if (blobCache.has(key)) return blobCache.get(key);
  const response = await fetch(
    `${registryUrl(registry)}/v2/${repository}/blobs/${encodeURIComponent(digest)}`,
    {
      headers: {authorization: `Bearer ${token}`},
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) throw new RegistryError(`${registry}/${repository} config returned HTTP ${response.status}`);
  const bytes = await readBounded(response, CONFIG_LIMIT, `${registry}/${repository} config`);
  let config;
  try {
    config = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new RegistryError(`${registry}/${repository} returned an invalid config`);
  }
  blobCache.set(key, config);
  return config;
}

/** Splits `repository@sha256:…` into registry, repository and digest. */
export function parsePinnedImage(image) {
  if (typeof image !== "string") throw new RegistryError("image is missing");
  const at = image.lastIndexOf("@");
  if (at <= 0) throw new RegistryError(`image is not digest-pinned: ${image}`);
  const repository = image.slice(0, at);
  const digest = image.slice(at + 1);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new RegistryError(`image digest is invalid: ${image}`);
  }
  return {...parseImageRepository(repository), digest};
}

function platformKey(value) {
  return `linux/${value.architecture}${value.variant ? `/${value.variant}` : ""}`;
}

/**
 * Returns the image index platforms and the config for every requested
 * platform. The config contains the runtime contract (entrypoint, command,
 * exposed ports, volumes, user, healthcheck).
 */
export async function inspectImage(repository, digest, {platforms = ["linux/amd64", "linux/arm64"]} = {}) {
  const parsed = parseImageRepository(repository);
  const token = await registryToken(parsed.registry, parsed.repository);
  const top = await fetchManifest(parsed.registry, parsed.repository, digest, token);
  const entries = Array.isArray(top.document.manifests) ? top.document.manifests : [];
  const result = {
    repository,
    digest,
    mediaType: top.mediaType,
    platforms: [],
    configs: {},
  };

  if (entries.length === 0) {
    // Single-platform manifest. The config is the only source of architecture.
    const configDigest = top.document.config?.digest;
    if (!configDigest) throw new RegistryError(`${repository} manifest has no config`);
    const config = await fetchConfig(parsed.registry, parsed.repository, configDigest, token);
    const key = `linux/${config.architecture}${config.variant ? `/${config.variant}` : ""}`;
    result.platforms.push({
      digest: top.digest,
      os: config.os,
      architecture: config.architecture,
      variant: config.variant,
      platform: key,
    });
    result.configs[key] = {manifest: top.document, config};
    return result;
  }

  for (const entry of entries) {
    if (!entry || entry.platform?.os !== "linux") continue;
    const platform = platformKey(entry.platform);
    result.platforms.push({
      digest: entry.digest,
      os: entry.platform.os,
      architecture: entry.platform.architecture,
      variant: entry.platform.variant,
      platform,
    });
  }

  for (const platform of platforms) {
    const entry = entries.find((candidate) =>
      candidate?.platform?.os === "linux"
      && `linux/${candidate.platform.architecture}` === platform);
    if (!entry) continue;
    const child = await fetchManifest(parsed.registry, parsed.repository, entry.digest, token);
    const configDigest = child.document.config?.digest;
    if (!configDigest) throw new RegistryError(`${repository}:${platform} manifest has no config`);
    const config = await fetchConfig(parsed.registry, parsed.repository, configDigest, token);
    result.configs[platform] = {manifest: child.document, config};
  }
  return result;
}

/** Returns the sha256 of an image config, useful for reporting. */
export function digestBytes(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
