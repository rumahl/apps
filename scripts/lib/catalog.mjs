import {promises as fs} from "node:fs";
import path from "node:path";
import {
  array,
  boolean,
  httpsUrl,
  integer,
  isSafeRelative,
  listFiles,
  packagePath,
  pathInside,
  readJson,
  resetDirectory,
  sha256,
  text,
  ValidationError,
  writeBytes,
  writeJson,
} from "./util.mjs";
import {loadTrustStore, validAppId, validPublisherId, verifyWithTrust} from "./trust.mjs";
import {compareVersions} from "./release.mjs";
import {affectsRelease} from "./security-advisories.mjs";

const MAX_FILES = 2048;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_PACKAGE_DOCUMENT_BYTES = 32 * 1024 * 1024;
const MAX_THEME_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_SERVICES = 8;
const MAX_SERVICE_ENVIRONMENT = 64;
const MAX_SERVICE_VOLUMES = 16;
const MAX_SERVICE_PORTS = 8;
const MAX_SERVICE_CAPABILITIES = 8;
const MAX_SERVICE_DEVICES = 4;
const MAX_SERVICE_SYSCTLS = 8;
const MAX_SERVICE_COMMAND_ARGS = 32;
const SERVICE_ID = /^[a-z][a-z0-9-]{0,62}$/;
const SERVICE_IMAGE = /^[a-z0-9][a-z0-9._:/@-]{0,500}@sha256:[0-9a-f]{64}$/;
const SERVICE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SERVICE_PATH = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const SERVICE_CAPABILITIES = new Set([
  "NET_BIND_SERVICE", "NET_ADMIN", "NET_RAW", "CHOWN", "DAC_OVERRIDE",
  "FOWNER", "SETUID", "SETGID",
]);
const SERVICE_DEVICES = new Set(["/dev/net/tun"]);
const SERVICE_SYSCTLS = new Set([
  "net.ipv4.ip_forward", "net.ipv6.conf.all.forwarding",
]);
const SHARING_MODES = new Set(["optional", "unsupported"]);
const SERVICE_ISOLATION = new Set(["database", "keyspace"]);
const SHARING_ENV_KEYS = ["host", "port", "database", "user", "password"];
// Only upstream service images that expose a well-known, stable network
// protocol are shareable. A fork such as Immich's PostgreSQL image carries
// extra extensions and must stay dedicated to the app that ships it.
const SERVICE_KINDS = new Map([
  ["docker.io/library/postgres", "postgresql"],
  ["postgres", "postgresql"],
  ["docker.io/valkey/valkey", "valkey"],
  ["valkey/valkey", "valkey"],
  ["docker.io/library/redis", "redis"],
  ["redis", "redis"],
  ["docker.io/library/mariadb", "mariadb"],
  ["mariadb", "mariadb"],
  ["docker.io/library/mysql", "mysql"],
  ["mysql", "mysql"],
  ["docker.io/library/mongo", "mongodb"],
  ["mongo", "mongodb"],
  ["docker.io/library/rabbitmq", "rabbitmq"],
  ["rabbitmq", "rabbitmq"],
  ["docker.io/library/memcached", "memcached"],
  ["memcached", "memcached"],
  ["quay.io/minio/minio", "minio"],
  ["minio/minio", "minio"],
]);
const MEDIA_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

function validateVersion(value, field) {
  const version = text(value, field, 128);
  if (!VERSION.test(version)) throw new ValidationError(field, "must be a semantic version such as 1.0.0");
  return version;
}

function validateAppId(value, field) {
  const id = text(value, field, 255);
  if (!APP_ID.test(id) || !validAppId(id)) throw new ValidationError(field, "must be a valid rumahl app id");
  return id;
}

function validatePublisherId(value, field) {
  const id = text(value, field, 255);
  if (!validPublisherId(id)) throw new ValidationError(field, "must be a valid rumahl publisher id");
  return id;
}

export function validateServiceId(value, field) {
  if (typeof value !== "string" || !SERVICE_ID.test(value)) {
    throw new ValidationError(field, "must be a lowercase service id");
  }
  return value;
}

export function serviceKindFor(service) {
  if (typeof service?.serviceKind === "string") return service.serviceKind;
  if (typeof service?.image !== "string") return null;
  return SERVICE_KINDS.get(service.image.split("@")[0]) ?? null;
}

function validateSharingEnvironment(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(field, "must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > SHARING_ENV_KEYS.length) {
    throw new ValidationError(field, "must map at least one connection field");
  }
  const result = {};
  for (const [key, name] of entries) {
    if (!SHARING_ENV_KEYS.includes(key)) {
      throw new ValidationError(`${field}.${key}`, `must be one of ${SHARING_ENV_KEYS.join(", ")}`);
    }
    if (typeof name !== "string" || !SERVICE_ENV_NAME.test(name)) {
      throw new ValidationError(`${field}.${key}`, "must be a valid environment name");
    }
    result[key] = name;
  }
  return result;
}

function validateServiceImage(value, field) {
  if (typeof value !== "string" || !SERVICE_IMAGE.test(value) || value.length > 512) {
    throw new ValidationError(field, "must be an immutable registry image reference with @sha256");
  }
  const name = value.split("@sha256:")[0];
  const parts = value.split("@");
  if (parts.length !== 2 || name.includes("@")) {
    throw new ValidationError(field, "must be a single immutable registry reference");
  }
  if (name.includes(":") && !/^[a-z0-9][a-z0-9._-]*:[0-9]+(?:\/|$)/.test(name)) {
    throw new ValidationError(field, "must not carry a mutable tag");
  }
  const first = name.split("/")[0];
  if (
    first === "localhost"
    || first.startsWith("127.")
    || first.startsWith("169.254.")
    || first.endsWith(".local")
    || name.includes("..")
    || name.startsWith("/")
    || name.endsWith("/")
  ) {
    throw new ValidationError(field, "must not point at a loopback or link-local registry");
  }
  return value;
}

function validateContainerServices(runtime, file) {
  const services = runtime.services;
  if (services === undefined) return;
  if (!Array.isArray(services) || services.length === 0 || services.length > MAX_SERVICES) {
    throw new ValidationError(file, `runtime.services must contain 1 to ${MAX_SERVICES} services`);
  }
  if (runtime.kind !== "container") {
    throw new ValidationError(file, "runtime.services require a container runtime");
  }

  const ids = new Set();
  const hostPorts = new Set();
  for (const [index, service] of services.entries()) {
    const field = `${file}:runtime.services[${index}]`;
    if (!service || typeof service !== "object" || Array.isArray(service)) {
      throw new ValidationError(field, "must be an object");
    }
    const id = validateServiceId(service.id, `${field}.id`);
    if (ids.has(id)) throw new ValidationError(field, `duplicate service ${id}`);
    ids.add(id);
    validateServiceImage(service.image, `${field}.image`);
    if (service.serviceKind !== undefined) {
      validateServiceId(service.serviceKind, `${field}.serviceKind`);
    }
    if (service.sharing !== undefined && !SHARING_MODES.has(service.sharing)) {
      throw new ValidationError(`${field}.sharing`, "must be optional or unsupported");
    }
    if (service.sharingEnv !== undefined) {
      if (service.sharing === "unsupported") {
        throw new ValidationError(`${field}.sharingEnv`, "cannot be set when sharing is unsupported");
      }
      if (service.serviceKind === undefined && serviceKindFor(service) === null) {
        throw new ValidationError(`${field}.serviceKind`, "is required when sharingEnv is set");
      }
      validateSharingEnvironment(service.sharingEnv, `${field}.sharingEnv`);
    }
    if (service.minVersion !== undefined && service.fixedVersion !== undefined) {
      throw new ValidationError(field, "minVersion and fixedVersion are mutually exclusive");
    }
    if (service.minVersion !== undefined || service.fixedVersion !== undefined) {
      if (service.serviceKind === undefined && serviceKindFor(service) === null) {
        throw new ValidationError(`${field}.serviceKind`, "is required when a service version is required");
      }
      validateVersion(
        service.minVersion ?? service.fixedVersion,
        `${field}.${service.minVersion !== undefined ? "minVersion" : "fixedVersion"}`,
      );
    }

    const environment = service.environment === undefined ? [] : service.environment;
    if (!Array.isArray(environment) || environment.length > MAX_SERVICE_ENVIRONMENT) {
      throw new ValidationError(field, `environment may contain at most ${MAX_SERVICE_ENVIRONMENT} entries`);
    }
    const envNames = new Set();
    for (const [envIndex, entry] of environment.entries()) {
      const envField = `${field}.environment[${envIndex}]`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new ValidationError(envField, "must be an object");
      }
      if (typeof entry.name !== "string" || !SERVICE_ENV_NAME.test(entry.name)) {
        throw new ValidationError(`${envField}.name`, "is not a valid environment name");
      }
      if (envNames.has(entry.name)) throw new ValidationError(envField, "duplicate environment name");
      envNames.add(entry.name);
      const hasValue = entry.value !== undefined;
      const hasSecret = entry.secret !== undefined;
      if (hasValue === hasSecret) {
        throw new ValidationError(envField, "must set exactly one of value or secret");
      }
      if (hasValue) {
        if (typeof entry.value !== "string" || entry.value.length > 4096 || /[\0\r\n]/.test(entry.value)) {
          throw new ValidationError(`${envField}.value`, "is not a valid environment value");
        }
      } else {
        validateServiceId(entry.secret, `${envField}.secret`);
      }
    }

    const volumes = service.volumes === undefined ? [] : service.volumes;
    if (!Array.isArray(volumes) || volumes.length > MAX_SERVICE_VOLUMES) {
      throw new ValidationError(field, `volumes may contain at most ${MAX_SERVICE_VOLUMES} entries`);
    }
    const volumeNames = new Set();
    const volumePaths = new Set();
    for (const [volumeIndex, volume] of volumes.entries()) {
      const volumeField = `${field}.volumes[${volumeIndex}]`;
      if (!volume || typeof volume !== "object" || Array.isArray(volume)) {
        throw new ValidationError(volumeField, "must be an object");
      }
      const name = validateServiceId(volume.name, `${volumeField}.name`);
      if (volumeNames.has(name)) throw new ValidationError(volumeField, "duplicate volume name");
      volumeNames.add(name);
      if (typeof volume.path !== "string" || !SERVICE_PATH.test(volume.path)) {
        throw new ValidationError(`${volumeField}.path`, "must be an absolute container path");
      }
      if (volumePaths.has(volume.path)) throw new ValidationError(volumeField, "duplicate volume path");
      volumePaths.add(volume.path);
      if (volume.readOnly !== undefined && typeof volume.readOnly !== "boolean") {
        throw new ValidationError(`${volumeField}.readOnly`, "must be a boolean");
      }
    }

    const dependencies = service.dependsOn === undefined ? [] : service.dependsOn;
    if (!Array.isArray(dependencies) || dependencies.length > 8) {
      throw new ValidationError(field, "dependsOn may contain at most 8 entries");
    }
    const dependencyIds = new Set();
    for (const [dependencyIndex, dependency] of dependencies.entries()) {
      const dependencyId = validateServiceId(dependency, `${field}.dependsOn[${dependencyIndex}]`);
      if (dependencyId === id) throw new ValidationError(field, "a service must not depend on itself");
      if (dependencyIds.has(dependencyId)) throw new ValidationError(field, "duplicate dependency");
      dependencyIds.add(dependencyId);
    }

    const ports = service.ports === undefined ? [] : service.ports;
    if (!Array.isArray(ports) || ports.length > MAX_SERVICE_PORTS) {
      throw new ValidationError(field, `ports may contain at most ${MAX_SERVICE_PORTS} entries`);
    }
    for (const [portIndex, port] of ports.entries()) {
      const portField = `${field}.ports[${portIndex}]`;
      if (!port || typeof port !== "object" || Array.isArray(port)) {
        throw new ValidationError(portField, "must be an object");
      }
      const container = integer(port.container, `${portField}.container`, {min: 1, max: 65535, optional: false});
      const host = integer(port.host, `${portField}.host`, {min: 1, max: 65535, optional: false});
      const protocol = port.protocol === undefined ? "tcp" : port.protocol;
      if (protocol !== "tcp" && protocol !== "udp") {
        throw new ValidationError(`${portField}.protocol`, "must be tcp or udp");
      }
      const key = `${host}/${protocol}`;
      if (hostPorts.has(key)) throw new ValidationError(field, `host port ${host}/${protocol} is used twice`);
      hostPorts.add(key);
      if (service.network === "host") {
        throw new ValidationError(field, "host networking must not publish ports");
      }
      if (container < 1) throw new ValidationError(`${portField}.container`, "must be positive");
    }

    const capabilities = service.capabilities === undefined ? [] : service.capabilities;
    if (!Array.isArray(capabilities) || capabilities.length > MAX_SERVICE_CAPABILITIES) {
      throw new ValidationError(field, `capabilities may contain at most ${MAX_SERVICE_CAPABILITIES} entries`);
    }
    for (const capability of capabilities) {
      if (!SERVICE_CAPABILITIES.has(capability)) {
        throw new ValidationError(field, `capability ${capability} is not allowlisted`);
      }
    }
    const devices = service.devices === undefined ? [] : service.devices;
    if (!Array.isArray(devices) || devices.length > MAX_SERVICE_DEVICES) {
      throw new ValidationError(field, `devices may contain at most ${MAX_SERVICE_DEVICES} entries`);
    }
    for (const device of devices) {
      if (!SERVICE_DEVICES.has(device)) {
        throw new ValidationError(field, `device ${device} is not allowlisted`);
      }
    }
    const sysctls = service.sysctls === undefined ? [] : service.sysctls;
    if (!Array.isArray(sysctls) || sysctls.length > MAX_SERVICE_SYSCTLS) {
      throw new ValidationError(field, `sysctls may contain at most ${MAX_SERVICE_SYSCTLS} entries`);
    }
    for (const sysctl of sysctls) {
      if (!sysctl || typeof sysctl !== "object" || !SERVICE_SYSCTLS.has(sysctl.name)) {
        throw new ValidationError(field, "sysctl is not allowlisted");
      }
      if (sysctl.value !== "0" && sysctl.value !== "1") {
        throw new ValidationError(field, "sysctl value must be 0 or 1");
      }
    }
    if (service.network !== undefined && service.network !== "bridge" && service.network !== "host") {
      throw new ValidationError(`${field}.network`, "must be bridge or host");
    }
    if (service.user !== undefined && service.user !== "platform" && service.user !== "image") {
      throw new ValidationError(`${field}.user`, "must be platform or image");
    }
    if (service.readOnlyRootfs !== undefined && typeof service.readOnlyRootfs !== "boolean") {
      throw new ValidationError(`${field}.readOnlyRootfs`, "must be a boolean");
    }
    const command = service.command === undefined ? [] : service.command;
    if (!Array.isArray(command) || command.length > MAX_SERVICE_COMMAND_ARGS) {
      throw new ValidationError(field, `command may contain at most ${MAX_SERVICE_COMMAND_ARGS} arguments`);
    }
    for (const argument of command) {
      if (typeof argument !== "string" || argument.length === 0 || argument.length > 4096 || argument.includes("\0")) {
        throw new ValidationError(`${field}.command`, "contains an invalid argument");
      }
    }
  }

  for (const [index, service] of services.entries()) {
    for (const [dependencyIndex, dependency] of (service.dependsOn ?? []).entries()) {
      if (!ids.has(dependency)) {
        throw new ValidationError(
          `${file}:runtime.services[${index}].dependsOn[${dependencyIndex}]`,
          `unknown service ${dependency}`,
        );
      }
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const byId = new Map(services.map((service) => [service.id, service]));
  const visit = (id) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new ValidationError(file, "runtime.services contain a dependency cycle");
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
  return services;
}

export function validateManifest(manifest, file) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new ValidationError(file, "manifest must be an object");
  }
  if (manifest.formatVersion !== 1) throw new ValidationError(file, "formatVersion must be 1");
  const publisherId = validatePublisherId(manifest.publisherId, `${file}:publisherId`);
  const app = manifest.app;
  if (!app || typeof app !== "object" || Array.isArray(app)) throw new ValidationError(file, "app must be an object");
  const appId = validateAppId(app.appId, `${file}:app.appId`);
  const version = validateVersion(app.version, `${file}:app.version`);
  const displayName = text(app.displayName, `${file}:app.displayName`, 120);
  const runtime = app.runtime;
  if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) {
    throw new ValidationError(file, "app.runtime must be an object");
  }
  if (!["web", "container", "native"].includes(runtime.kind)) {
    throw new ValidationError(file, "app.runtime.kind must be web, container or native");
  }
  const services = validateContainerServices(runtime, file);
  let serviceProvider = null;
  if (app.service !== undefined) {
    if (!app.service || typeof app.service !== "object" || Array.isArray(app.service)) {
      throw new ValidationError(file, "app.service must be an object");
    }
    const kind = validateServiceId(app.service.kind, `${file}:app.service.kind`);
    if (!SERVICE_ISOLATION.has(app.service.isolation)) {
      throw new ValidationError(`${file}:app.service.isolation`, "must be database or keyspace");
    }
    if (!services) throw new ValidationError(file, "app.service requires runtime.services");
    if (!services.some((service) => serviceKindFor(service) === kind)) {
      throw new ValidationError(`${file}:app.service.kind`, "must match a declared service kind");
    }
    serviceProvider = {kind, isolation: app.service.isolation};
  }
  if (
    !Array.isArray(runtime.entrypoints)
    || runtime.entrypoints.length > 64
    || (runtime.entrypoints.length === 0 && !services)
  ) {
    throw new ValidationError(file, "app.runtime.entrypoints must contain 1 to 64 entries");
  }
  const entrypointIds = new Set();
  let httpEndpoints = 0;
  for (const [index, entrypoint] of runtime.entrypoints.entries()) {
    if (!entrypoint || typeof entrypoint !== "object") throw new ValidationError(file, `runtime.entrypoints[${index}] is invalid`);
    const id = text(entrypoint.id, `${file}:runtime.entrypoints[${index}].id`, 64);
    if (entrypointIds.has(id)) throw new ValidationError(file, `duplicate entrypoint ${id}`);
    entrypointIds.add(id);
    if (!["web-asset", "container-artifact", "endpoint", "native-artifact"].includes(entrypoint.kind)) {
      throw new ValidationError(file, `runtime.entrypoints[${index}].kind is invalid`);
    }
    if (entrypoint.path !== undefined) {
      if (entrypoint.kind === "endpoint") {
        if (
          typeof entrypoint.path !== "string"
          || !entrypoint.path.startsWith("/")
          || entrypoint.path.length > 256
          || (entrypoint.path.length > 1 && entrypoint.path.endsWith("/"))
          || entrypoint.path.includes("//")
          || entrypoint.path.includes("%")
          || /[\\?#\s]/.test(entrypoint.path)
          || entrypoint.path.split("/").some((part) => part === "." || part === "..")
        ) {
          throw new ValidationError(file, `runtime.entrypoints[${index}].path is unsafe`);
        }
      } else if (!isSafeRelative(entrypoint.path)) {
        throw new ValidationError(file, `runtime.entrypoints[${index}].path is unsafe`);
      }
    }
    const hasService = entrypoint.service !== undefined;
    if (hasService && entrypoint.kind !== "endpoint") {
      throw new ValidationError(file, `runtime.entrypoints[${index}].service is only valid on endpoints`);
    }
    if (services) {
      if (!hasService) {
        throw new ValidationError(file, `runtime.entrypoints[${index}] must name a service`);
      }
      const serviceId = validateServiceId(entrypoint.service, `${file}:runtime.entrypoints[${index}].service`);
      if (!services.some((service) => service.id === serviceId)) {
        throw new ValidationError(file, `runtime.entrypoints[${index}].service is unknown`);
      }
      if (entrypoint.kind === "container-artifact") {
        throw new ValidationError(file, "container services must not mix with a container-artifact entrypoint");
      }
    } else if (hasService) {
      throw new ValidationError(file, "a service reference requires runtime.services");
    }
    if (entrypoint.port !== undefined) {
      const port = integer(entrypoint.port, `${file}:runtime.entrypoints[${index}].port`, {min: 1, max: 65535, optional: false});
      httpEndpoints += 1;
      if (httpEndpoints > 1) throw new ValidationError(file, "at most one container HTTP endpoint is allowed");
      if (services) {
        const service = services.find((entry) => entry.id === entrypoint.service);
        if (service?.network === "host") {
          throw new ValidationError(file, `runtime.entrypoints[${index}] cannot target a host-network service`);
        }
        const privileged = port < 1024;
        const allowed = service?.user === "image" || (service?.capabilities ?? []).includes("NET_BIND_SERVICE");
        if (privileged && !allowed) {
          throw new ValidationError(file, `runtime.entrypoints[${index}] uses a privileged port without NET_BIND_SERVICE or the image user`);
        }
      } else if (port < 1024) {
        throw new ValidationError(file, `runtime.entrypoints[${index}] uses a privileged port without a service capability`);
      }
    }
  }
  if (!Array.isArray(manifest.files)) throw new ValidationError(file, "files must be an array");
  if (services && manifest.files.length > 0) {
    throw new ValidationError(file, "registry container services must not declare payload files");
  }
  if (manifest.files.length > MAX_FILES) throw new ValidationError(file, `may list at most ${MAX_FILES} files`);
  const files = new Map();
  let total = 0;
  for (const [index, entry] of manifest.files.entries()) {
    if (!entry || typeof entry !== "object") throw new ValidationError(file, `files[${index}] is invalid`);
    const relative = packagePath(entry.path, `${file}:files[${index}].path`);
    if (files.has(relative)) throw new ValidationError(file, `duplicate file ${relative}`);
    const size = integer(entry.size, `${file}:files[${index}].size`, {min: 0, max: MAX_FILE_BYTES, optional: false});
    const digest = text(entry.sha256, `${file}:files[${index}].sha256`, 64);
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new ValidationError(file, `files[${index}].sha256 is invalid`);
    total += size;
    if (total > MAX_PACKAGE_BYTES) throw new ValidationError(file, "package exceeds the total payload limit");
    files.set(relative, {size, sha256: digest});
  }
  return {manifest, publisherId, appId, version, displayName, runtime, serviceProvider, files};
}

async function readMedia(root, relative, field) {
  const value = text(relative, field, 1024);
  const absolute = pathInside(root, value);
  let stat;
  try {
    stat = await fs.lstat(absolute);
  } catch {
    throw new ValidationError(field, "asset does not exist");
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ValidationError(field, "asset must be a regular file");
  if (stat.size > MAX_MEDIA_BYTES) throw new ValidationError(field, "asset exceeds the 8 MiB limit");
  if (!MEDIA_EXTENSIONS.has(path.extname(absolute).toLowerCase())) {
    throw new ValidationError(field, "asset must be PNG, JPEG, WebP, GIF or AVIF");
  }
  return value;
}

function githubLogin(value, field, optional = true) {
  const login = text(value, field, 64, {optional});
  if (!login) return "";
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login)) {
    throw new ValidationError(field, "must be a GitHub login");
  }
  return login;
}

function developerVerification(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new ValidationError(field, "must be an object");
  const method = text(value.method, `${field}:method`, 32);
  const user = githubLogin(value.user, `${field}:user`, false);
  const org = value.org === undefined || value.org === null ? "" : githubLogin(value.org, `${field}:org`, false);
  const checkedAt = text(value.checkedAt, `${field}:checkedAt`, 32);
  if (method !== "github-cli" || !user || !/^\d{4}-\d{2}-\d{2}T/.test(checkedAt)) {
    throw new ValidationError(field, "is invalid");
  }
  return {method, user, org: org || null, checkedAt};
}

const LINE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHANNEL_ID = /^[a-z][a-z0-9-]{0,31}$/;
const LINE_STATUS = new Set(["active", "lts", "deprecated", "eol"]);
const SECURITY_SEVERITIES = new Set(["critical", "high", "medium", "low"]);

function advisoryFixedVersions(advisory) {
  return [advisory.fixed, ...(advisory.fixedIn ?? [])].filter((version) => typeof version === "string" && version);
}

function minorLine(version) {
  const match = /^(\d+)\.(\d+)/.exec(version);
  return match ? `${match[1]}.${match[2]}` : version;
}

// A release is only fixed when the same maintenance line carries a fix. A
// backport to 8.1 does not protect a server that still runs 8.0.
function advisoryAffects(advisory, version) {
  if (Array.isArray(advisory.vulnerableRanges) && advisory.vulnerableRanges.length) {
    return affectsRelease(version, advisory);
  }
  if (compareVersions(version, advisory.introduced) < 0) return false;
  return !advisoryFixedVersions(advisory).some((fixed) =>
    minorLine(fixed) === minorLine(version) && compareVersions(version, fixed) >= 0);
}

function advisoryNearestFix(advisory, version) {
  const candidates = advisoryFixedVersions(advisory)
    .filter((fixed) => compareVersions(fixed, version) > 0)
    .sort(compareVersions);
  if (!candidates.length) return undefined;
  const major = version.split(".")[0];
  return candidates.find((fixed) => fixed.split(".")[0] === major) ?? candidates[0];
}

function securityAdvisories(value, file) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 512) {
    throw new ValidationError(file, "securityAdvisories must contain at most 512 entries");
  }
  const advisories = [];
  const ids = new Set();
  for (const [index, raw] of value.entries()) {
    const field = `${file}:securityAdvisories[${index}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError(field, "must be an object");
    const id = text(raw.id, `${field}.id`, 128);
    if (ids.has(id)) throw new ValidationError(field, `duplicate advisory ${id}`);
    ids.add(id);
    const severity = text(raw.severity, `${field}.severity`, 16);
    if (!SECURITY_SEVERITIES.has(severity)) {
      throw new ValidationError(`${field}.severity`, "must be critical, high, medium or low");
    }
    const introduced = raw.introduced === undefined ? "0.0.0" : validateVersion(raw.introduced, `${field}.introduced`);
    const fixed = raw.fixed === undefined ? "" : validateVersion(raw.fixed, `${field}.fixed`);
    if (fixed && compareVersions(introduced, fixed) >= 0) {
      throw new ValidationError(`${field}.fixed`, "must be newer than introduced");
    }
    const excludedLines = [];
    if (raw.excludedLines !== undefined) {
      if (!Array.isArray(raw.excludedLines) || raw.excludedLines.length > 32) {
        throw new ValidationError(`${field}.excludedLines`, "must contain at most 32 lines");
      }
      for (const [offset, line] of raw.excludedLines.entries()) {
        if (typeof line !== "string" || !/^\d+\.\d+$/.test(line)) {
          throw new ValidationError(`${field}.excludedLines[${offset}]`, "must be a major.minor line");
        }
        excludedLines.push(line);
      }
    }
    const vulnerableRanges = [];
    if (raw.vulnerableRanges !== undefined) {
      if (!Array.isArray(raw.vulnerableRanges) || raw.vulnerableRanges.length > 32) {
        throw new ValidationError(`${field}.vulnerableRanges`, "must contain at most 32 ranges");
      }
      for (const [offset, range] of raw.vulnerableRanges.entries()) {
        vulnerableRanges.push(text(range, `${field}.vulnerableRanges[${offset}]`, 200));
      }
    }
    const fixedIn = [];
    if (raw.fixedIn !== undefined) {
      if (!fixed) throw new ValidationError(`${field}.fixed`, "is required when fixedIn is set");
      if (!Array.isArray(raw.fixedIn) || raw.fixedIn.length > 32) {
        throw new ValidationError(`${field}.fixedIn`, "must contain at most 32 versions");
      }
      for (const [offset, entry] of raw.fixedIn.entries()) {
        const version = validateVersion(entry, `${field}.fixedIn[${offset}]`);
        if (compareVersions(version, introduced) <= 0) {
          throw new ValidationError(`${field}.fixedIn[${offset}]`, "must be newer than introduced");
        }
        if (version !== fixed && !fixedIn.includes(version)) fixedIn.push(version);
      }
    }
    const publishedAt = text(raw.publishedAt, `${field}.publishedAt`, 10, {optional: true});
    if (publishedAt && (!/^\d{4}-\d{2}-\d{2}$/.test(publishedAt) || Number.isNaN(Date.parse(publishedAt)))) {
      throw new ValidationError(`${field}.publishedAt`, "must be a YYYY-MM-DD date");
    }
    advisories.push({
      id,
      severity,
      introduced,
      ...(fixed ? {fixed} : {}),
      ...(fixedIn.length ? {fixedIn} : {}),
      ...(vulnerableRanges.length ? {vulnerableRanges} : {}),
      ...(excludedLines.length ? {excludedLines} : {}),
      summary: text(raw.summary, `${field}.summary`, 500, {optional: true}),
      publishedAt,
      url: httpsUrl(raw.url, `${field}.url`),
    });
  }
  return advisories;
}

function releaseNotesByVersion(value, file) {
  const notes = {};
  if (value === undefined) return notes;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(file, "releaseNotesByVersion must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 512) {
    throw new ValidationError(file, "releaseNotesByVersion must contain at most 512 entries");
  }
  for (const [version, raw] of entries) {
    validateVersion(version, `${file}:releaseNotesByVersion.${version}`);
    const note = text(raw, `${file}:releaseNotesByVersion.${version}`, 6000);
    if (note) notes[version] = note;
  }
  return notes;
}

function releaseUrls(value, file) {
  const urls = {};
  if (value === undefined) return urls;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(file, "releaseUrls must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 512) throw new ValidationError(file, "releaseUrls must contain at most 512 entries");
  for (const [version, raw] of entries) {
    validateVersion(version, `${file}:releaseUrls.${version}`);
    const url = httpsUrl(raw, `${file}:releaseUrls.${version}`);
    if (url) urls[version] = url;
  }
  return urls;
}

/** Free-form search tags; the store index and the OS app directory use them. */
function searchTags(value, file) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) {
    throw new ValidationError(file, "searchTags must contain at most 16 entries");
  }
  const tags = [];
  const seen = new Set();
  for (const [index, raw] of value.entries()) {
    const tag = text(raw, `${file}:searchTags[${index}]`, 48);
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/**
 * Default maintenance line for a version. Calendar versions such as
 * `2026.12.2` share the `2026.12` line; everything else uses the major number.
 */
export function defaultLine(version) {
  const core = String(version).split(/[+-]/, 1)[0];
  const parts = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
  if (parts.length >= 2 && parts[0] >= 2000) return `${parts[0]}.${parts[1]}`;
  return String(parts[0] ?? 0);
}

function releaseMeta(value, file) {
  const meta = {};
  if (value === undefined) return meta;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(file, "releaseMeta must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 512) throw new ValidationError(file, "releaseMeta must contain at most 512 entries");
  for (const [version, raw] of entries) {
    validateVersion(version, `${file}:releaseMeta.${version}`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(`${file}:releaseMeta.${version}`, "must be an object");
    }
    const line = text(raw.line, `${file}:releaseMeta.${version}:line`, 64, {optional: true}) || defaultLine(version);
    if (!LINE_ID.test(line)) throw new ValidationError(`${file}:releaseMeta.${version}:line`, "is invalid");
    const channel = text(raw.channel, `${file}:releaseMeta.${version}:channel`, 32, {optional: true}) || "stable";
    if (!CHANNEL_ID.test(channel)) throw new ValidationError(`${file}:releaseMeta.${version}:channel`, "is invalid");
    meta[version] = {line, channel};
  }
  return meta;
}

function lineInfo(value, file) {
  const info = {};
  if (value === undefined) return info;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(file, "lineInfo must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 64) throw new ValidationError(file, "lineInfo must contain at most 64 entries");
  for (const [line, raw] of entries) {
    if (!LINE_ID.test(line)) throw new ValidationError(`${file}:lineInfo.${line}`, "is invalid");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(`${file}:lineInfo.${line}`, "must be an object");
    }
    const label = text(raw.label, `${file}:lineInfo.${line}:label`, 64, {optional: true});
    const status = text(raw.status, `${file}:lineInfo.${line}:status`, 16, {optional: true}) || "active";
    if (!LINE_STATUS.has(status)) {
      throw new ValidationError(`${file}:lineInfo.${line}:status`, "must be active, lts, deprecated or eol");
    }
    let until;
    if (raw.until !== undefined) {
      until = text(raw.until, `${file}:lineInfo.${line}:until`, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until))) {
        throw new ValidationError(`${file}:lineInfo.${line}:until`, "must be a YYYY-MM-DD date");
      }
    }
    info[line] = {
      label: label || line,
      status,
      ...(until ? {until} : {}),
    };
  }
  return info;
}

function securityReleases(value, file) {
  const releases = {};
  if (value === undefined) return releases;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(file, "securityReleases must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 512) throw new ValidationError(file, "securityReleases must contain at most 512 entries");
  for (const [version, raw] of entries) {
    validateVersion(version, `${file}:securityReleases.${version}`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError(`${file}:securityReleases.${version}`, "must be an object");
    }
    const advisory = text(raw.advisory, `${file}:securityReleases.${version}:advisory`, 128, {optional: true});
    const severity = text(raw.severity, `${file}:securityReleases.${version}:severity`, 16, {optional: true});
    if (severity && !SECURITY_SEVERITIES.has(severity)) {
      throw new ValidationError(
        `${file}:securityReleases.${version}:severity`,
        "must be critical, high, medium or low",
      );
    }
    const summary = text(raw.summary, `${file}:securityReleases.${version}:summary`, 500, {optional: true});
    if (!advisory && !severity && !summary) {
      throw new ValidationError(`${file}:securityReleases.${version}`, "needs an advisory, severity or summary");
    }
    releases[version] = {
      ...(advisory ? {advisory} : {}),
      ...(severity ? {severity} : {}),
      ...(summary ? {summary} : {}),
    };
  }
  return releases;
}

function commonListing(value, file, kind) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(file, "must be an object");
  if (value.schemaVersion !== 1) throw new ValidationError(file, "schemaVersion must be 1");
  const id = kind === "app"
    ? validateAppId(value.id, `${file}:id`)
    : text(value.id, `${file}:id`, 255);
  if (kind === "theme" && !APP_ID.test(id)) throw new ValidationError(file, "id must be a valid theme id");
  const title = text(value.title, `${file}:title`, 120);
  const summary = text(value.summary, `${file}:summary`, 600);
  const description = text(value.description, `${file}:description`, 12000, {optional: true});
  const release = validateVersion(value.release, `${file}:release`);
  const categories = value.categories === undefined ? [] : value.categories;
  if (!Array.isArray(categories) || categories.length > 6) throw new ValidationError(file, "categories must contain at most 6 entries");
  const normalizedCategories = categories.map((category, index) => text(category, `${file}:categories[${index}]`, 48));
  const permissions = value.permissions === undefined ? [] : value.permissions;
  if (!Array.isArray(permissions) || permissions.length > 16) throw new ValidationError(file, "permissions must contain at most 16 entries");
  const normalizedPermissions = permissions.map((permission, index) => text(permission, `${file}:permissions[${index}]`, 120));
  const rating = value.rating === undefined
    ? null
    : typeof value.rating === "number" && Number.isFinite(value.rating) && value.rating >= 0 && value.rating <= 5
      ? Math.round(value.rating * 10) / 10
      : (() => { throw new ValidationError(file, "rating must be a number between 0 and 5"); })();
  const releaseDates = {};
  if (value.releaseDates !== undefined) {
    if (!value.releaseDates || typeof value.releaseDates !== "object" || Array.isArray(value.releaseDates)) {
      throw new ValidationError(file, "releaseDates must be an object");
    }
    const entries = Object.entries(value.releaseDates);
    if (entries.length > 512) throw new ValidationError(file, "releaseDates must contain at most 512 entries");
    for (const [version, date] of entries) {
      validateVersion(version, `${file}:releaseDates.${version}`);
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
        throw new ValidationError(`${file}:releaseDates.${version}`, "must be a YYYY-MM-DD date");
      }
      releaseDates[version] = date;
    }
  }
  return {
    id,
    title,
    summary,
    description,
    release,
    categories: normalizedCategories,
    searchTags: searchTags(value.searchTags, file),
    permissions: normalizedPermissions,
    featured: boolean(value.featured, `${file}:featured`),
    fullAccess: boolean(value.fullAccess, `${file}:fullAccess`),
    rating,
    downloads: value.downloads === undefined ? null : integer(value.downloads, `${file}:downloads`, {min: 0, optional: false}),
    releaseNotes: text(value.releaseNotes, `${file}:releaseNotes`, 6000, {optional: true}),
    source: httpsUrl(value.source, `${file}:source`),
    publisher: kind === "app" ? text(value.publisher, `${file}:publisher`, 256) : "",
    developer: kind === "app" ? text(value.developer, `${file}:developer`, 256) : "",
    developerGithub: kind === "app" ? githubLogin(value.developerGithub, `${file}:developerGithub`) : "",
    developerOrg: kind === "app" ? githubLogin(value.developerOrg, `${file}:developerOrg`) : "",
    developerVerified: kind === "app" ? developerVerification(value.developerVerified, `${file}:developerVerified`) : null,
    publisherId: kind === "app" ? validatePublisherId(value.publisherId, `${file}:publisherId`) : "",
    submittedBy: text(value.submittedBy, `${file}:submittedBy`, 256, {optional: true}) || "rumahl",
    author: kind === "theme" ? text(value.author, `${file}:author`, 256) : "",
    preview: kind === "theme" ? text(value.preview, `${file}:preview`, 1024, {optional: true}) : "",
    icon: value.icon === undefined ? "" : text(value.icon, `${file}:icon`, 1024),
    screenshots: value.screenshots,
    screenshotAspect: value.screenshotAspect === "portrait" ? "portrait" : undefined,
    releaseDates,
    releaseNotesByVersion: releaseNotesByVersion(value.releaseNotesByVersion, file),
    releaseUrls: releaseUrls(value.releaseUrls, file),
    securityReleases: securityReleases(value.securityReleases, file),
    securityAdvisories: securityAdvisories(value.securityAdvisories, file),
    releaseMeta: releaseMeta(value.releaseMeta, file),
    lineInfo: lineInfo(value.lineInfo, file),
  };
}

async function loadAppRelease({appRoot, appId, listing, version, trust}) {
  const releaseRoot = path.join(appRoot, "releases", version);
  const manifestPath = path.join(releaseRoot, "package.json");
  const manifestBytes = await fs.readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const validated = validateManifest(manifest, manifestPath);
  if (validated.appId !== appId) throw new ValidationError(manifestPath, `id does not match manifest app id ${validated.appId}`);
  if (validated.version !== version) throw new ValidationError(manifestPath, `release does not match manifest version ${validated.version}`);
  if (validated.publisherId !== listing.publisherId) {
    throw new ValidationError(manifestPath, "publisherId does not match the signed manifest");
  }
  const envelopePath = path.join(releaseRoot, "package.sig.json");
  let signed = true;
  try {
    await fs.access(envelopePath);
  } catch {
    // Unsigned packages are allowed. The OS asks for explicit consent and
    // the catalog marks the entry as unsigned.
    signed = false;
  }
  if (signed) {
    const envelope = await readJson(envelopePath);
    verifyWithTrust(trust, {
      manifestBytes,
      manifest: validated.manifest,
      envelope,
      file: envelopePath,
    });
  }
  const actualFiles = await listFiles(releaseRoot);
  const actual = new Map(actualFiles.map((file) => [file.relative, file.absolute]));
  for (const [relative, expected] of validated.files) {
    const absolute = actual.get(relative);
    if (!absolute) throw new ValidationError(manifestPath, `listed file is missing: ${relative}`);
    const bytes = await fs.readFile(absolute);
    if (bytes.length !== expected.size) throw new ValidationError(absolute, `size mismatch: expected ${expected.size}, found ${bytes.length}`);
    if (sha256(bytes) !== expected.sha256) throw new ValidationError(absolute, "digest mismatch");
    actual.delete(relative);
  }
  for (const relative of actual.keys()) {
    if (relative !== "package.json" && relative !== "package.sig.json") {
      throw new ValidationError(manifestPath, `unlisted file in release: ${relative}`);
    }
  }
  return {
    version,
    manifest: validated.manifest,
    signed,
    releaseRoot,
    files: validated.files,
  };
}

export async function loadApps(root, trust) {
  const appsRoot = path.join(root, "apps");
  const entries = [];
  let appDirectories;
  try {
    appDirectories = await fs.readdir(appsRoot, {withFileTypes: true});
  } catch (error) {
    throw new ValidationError(appsRoot, `cannot read apps directory: ${error.message}`);
  }
  for (const entry of appDirectories.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const appRoot = path.join(appsRoot, entry.name);
    const listingPath = path.join(appRoot, "listing.json");
    const listing = commonListing(await readJson(listingPath), listingPath, "app");
    if (listing.id !== entry.name) throw new ValidationError(listingPath, `id must equal the directory name ${entry.name}`);
    if (!listing.developer) throw new ValidationError(listingPath, "developer is required for curated apps");
    const icon = listing.icon ? await readMedia(appRoot, listing.icon, `${listingPath}:icon`) : null;
    const screenshots = [];
    if (Array.isArray(listing.screenshots)) {
      if (listing.screenshots.length > 6) throw new ValidationError(listingPath, "screenshots must contain at most 6 entries");
      for (const [index, value] of listing.screenshots.entries()) {
        screenshots.push(await readMedia(appRoot, value, `${listingPath}:screenshots[${index}]`));
      }
    } else if (listing.screenshots !== undefined) {
      throw new ValidationError(listingPath, "screenshots must be an array");
    }

    const releasesRoot = path.join(appRoot, "releases");
    let releaseDirectories = [];
    try {
      releaseDirectories = (await fs.readdir(releasesRoot, {withFileTypes: true}))
        .filter((release) => release.isDirectory() && !release.isSymbolicLink())
        .map((release) => release.name)
        .sort((left, right) => compareVersions(right, left));
    } catch {
      // A draft listing may not have a release directory yet.
    }
    const releases = [];
    for (const version of releaseDirectories) {
      // A malformed historical release must not silently disappear from the
      // catalog; it would make a download link in version history lie.
      releases.push(await loadAppRelease({appRoot, appId: listing.id, listing, version, trust}));
    }
    const current = releases.find((release) => release.version === listing.release);
    if (!current) {
      console.warn(`Draft app skipped: ${listing.id} (no release ${listing.release} yet)`);
      continue;
    }
    const notesFor = (release) => {
      const notes = listing.releaseNotesByVersion[release.version] || "";
      return release.version === listing.release ? listing.releaseNotes || notes : notes;
    };
    // Releases without explicit metadata follow the longest declared line that
    // prefixes their version (0.13.4 belongs to the declared 0.13 line), then
    // fall back to the major or calendar line.
    const declaredLines = [...new Set([
      ...Object.keys(listing.lineInfo),
      ...Object.values(listing.releaseMeta).map((meta) => meta.line),
    ])];
    const declaredChannels = new Map();
    for (const meta of Object.values(listing.releaseMeta)) {
      if (!declaredChannels.has(meta.line)) declaredChannels.set(meta.line, meta.channel);
    }
    const metaFor = (version) => {
      const explicit = listing.releaseMeta[version];
      if (explicit) return explicit;
      let line = "";
      for (const candidate of declaredLines) {
        if ((version === candidate || version.startsWith(`${candidate}.`)) && candidate.length > line.length) {
          line = candidate;
        }
      }
      return line
        ? {line, channel: declaredChannels.get(line) ?? "stable"}
        : {line: defaultLine(version), channel: "stable"};
    };
    const releaseSummary = releases.map((release) => {
      const meta = metaFor(release.version);
      const advisories = listing.securityAdvisories.filter((advisory) => advisoryAffects(advisory, release.version));
      const fixedAdvisory = listing.securityAdvisories.find((advisory) =>
        advisoryFixedVersions(advisory).includes(release.version));
      const security = listing.securityReleases[release.version]
        ?? (fixedAdvisory
          ? {
              advisory: fixedAdvisory.id,
              severity: fixedAdvisory.severity,
              ...(fixedAdvisory.summary ? {summary: fixedAdvisory.summary} : {}),
              ...(fixedAdvisory.url ? {url: fixedAdvisory.url} : {}),
            }
          : undefined);
      return {
        version: release.version,
        line: meta.line,
        channel: meta.channel,
        releaseNotes: notesFor(release),
        signed: release.signed,
        ...(listing.releaseDates[release.version] ? {publishedAt: listing.releaseDates[release.version]} : {}),
        ...(listing.releaseUrls[release.version] ? {releaseNotesUrl: listing.releaseUrls[release.version]} : {}),
        ...(security ? {security} : {}),
        ...(advisories.length
          ? {
              vulnerable: true,
              advisories: advisories.map((advisory) => {
                const nearest = advisoryNearestFix(advisory, release.version);
                return {
                  id: advisory.id,
                  severity: advisory.severity,
                  ...(nearest ? {fixed: nearest} : {}),
                  ...(advisory.summary ? {summary: advisory.summary} : {}),
                  ...(advisory.url ? {url: advisory.url} : {}),
                };
              }),
            }
          : {}),
      };
    });
    // A line is one maintenance branch and channel. Its head is the newest
    // signed release in that branch, which is what an installed device follows.
    const lineHeads = new Map();
    for (const release of releases) {
      const meta = metaFor(release.version);
      const key = `${meta.line}\u0000${meta.channel}`;
      const head = lineHeads.get(key);
      if (!head || compareVersions(release.version, head.version) > 0) lineHeads.set(key, release);
    }
    const recommendedMeta = metaFor(listing.release);
    const recommendedHead = lineHeads.get(`${recommendedMeta.line}\u0000${recommendedMeta.channel}`);
    if (recommendedHead && compareVersions(recommendedHead.version, listing.release) > 0) {
      console.warn(
        `App ${listing.id}: release ${listing.release} is behind ${recommendedHead.version} in its line; the store offers ${recommendedHead.version}.`,
      );
    }
    const releaseLines = [...lineHeads.entries()]
      .map(([, release]) => {
        const meta = metaFor(release.version);
        const info = listing.lineInfo[meta.line];
        const recommended = meta.line === recommendedMeta.line && meta.channel === recommendedMeta.channel;
        return {
          id: meta.line,
          label: info?.label ?? meta.line,
          channel: meta.channel,
          version: release.version,
          status: info?.status ?? "active",
          maintained: recommended || Boolean(info),
          ...(info?.until ? {until: info.until} : {}),
          recommended,
          ...(listing.releaseDates[release.version] ? {publishedAt: listing.releaseDates[release.version]} : {}),
          ...(listing.securityReleases[release.version] ? {security: listing.securityReleases[release.version]} : {}),
        };
      })
      .sort((left, right) => compareVersions(right.version, left.version));
    const derivedPermissions = Array.isArray(current.manifest.app.permissions)
      ? current.manifest.app.permissions.map((request) => request?.id).filter((value) => typeof value === "string")
      : [];
    entries.push({
      ...listing,
      icon,
      screenshots,
      permissions: listing.permissions.length ? listing.permissions : derivedPermissions,
      manifest: current.manifest,
      signed: current.signed,
      releaseRoot: current.releaseRoot,
      appRoot,
      releases,
      versionHistory: releaseSummary,
      releaseLines,
    });
  }
  return entries;
}

function themeContent(root, value, field, extension) {
  if (typeof value !== "string" || value.length === 0) return value;
  if (!value.includes("\n") && !value.includes("\r") && value.toLowerCase().endsWith(extension)) {
    const absolute = pathInside(root, value);
    return fs.readFile(absolute, "utf8").catch(() => {
      throw new ValidationError(field, `theme file does not exist: ${value}`);
    });
  }
  return value;
}

function assertSelfContained(value, field) {
  if (typeof value !== "string") return;
  if (/https?:\/\//i.test(value)) throw new ValidationError(field, "remote URLs are not allowed in a theme package");
  if (/@import\b/i.test(value)) throw new ValidationError(field, "CSS imports are not allowed in a theme package");
  if (/\b(fetch|XMLHttpRequest|WebSocket)\s*\(/i.test(value)) {
    throw new ValidationError(field, "network calls are not allowed in a theme package");
  }
}

export async function loadThemes(root) {
  const themesRoot = path.join(root, "themes");
  const entries = [];
  let directories;
  try {
    directories = await fs.readdir(themesRoot, {withFileTypes: true});
  } catch (error) {
    throw new ValidationError(themesRoot, `cannot read themes directory: ${error.message}`);
  }
  for (const entry of directories.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const themeRoot = path.join(themesRoot, entry.name);
    const listingPath = path.join(themeRoot, "listing.json");
    const listing = commonListing(await readJson(listingPath), listingPath, "theme");
    if (listing.id !== entry.name) throw new ValidationError(listingPath, `id must equal the directory name ${entry.name}`);
    const releaseRoot = path.join(themeRoot, "releases", listing.release);
    const themePath = path.join(releaseRoot, "theme.json");
    const source = await readJson(themePath);
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new ValidationError(themePath, "must be an object");
    if (text(source.id, `${themePath}:id`, 255) !== listing.id) throw new ValidationError(themePath, "id does not match listing");
    if (validateVersion(source.version, `${themePath}:version`) !== listing.release) throw new ValidationError(themePath, "version does not match listing");
    const name = text(source.name, `${themePath}:name`, 120);
    if (!Array.isArray(source.modes) || source.modes.length === 0 || source.modes.some((mode) => !["light", "dark"].includes(mode))) {
      throw new ValidationError(themePath, "modes must contain light or dark");
    }
    if (!source.tokens || typeof source.tokens !== "object" || Array.isArray(source.tokens)) {
      throw new ValidationError(themePath, "tokens must be an object");
    }
    for (const role of [
      "color.accent", "color.on.accent", "color.text.primary", "color.text.muted",
      "color.surface.strong", "color.panel.background", "color.canvas.background",
    ]) {
      if (typeof source.tokens[role] !== "string" || source.tokens[role].length === 0) {
        throw new ValidationError(themePath, `missing required theme colour role ${role}`);
      }
    }
    const css = await themeContent(releaseRoot, source.css, `${themePath}:css`, ".css");
    const code = await themeContent(releaseRoot, source.code, `${themePath}:code`, ".js");
    assertSelfContained(css, `${themePath}:css`);
    assertSelfContained(code, `${themePath}:code`);
    let preview = source.preview;
    if (typeof preview === "string" && !preview.startsWith("data:") && !preview.includes("\n")) {
      const absolute = pathInside(releaseRoot, preview);
      const bytes = await fs.readFile(absolute);
      if (bytes.length > MAX_MEDIA_BYTES) throw new ValidationError(themePath, "preview exceeds 8 MiB");
      const mime = path.extname(absolute).toLowerCase() === ".jpg" || path.extname(absolute).toLowerCase() === ".jpeg"
        ? "image/jpeg" : path.extname(absolute).toLowerCase() === ".webp" ? "image/webp" : "image/png";
      preview = `data:${mime};base64,${bytes.toString("base64")}`;
    }
    const iconValue = typeof listing.icon === "string" && listing.icon
      ? listing.icon
      : typeof listing.preview === "string" && listing.preview
        ? listing.preview
        : null;
    const icon = iconValue ? await readMedia(themeRoot, iconValue, `${listingPath}:icon`) : null;
    const screenshots = [];
    if (Array.isArray(listing.screenshots)) {
      if (listing.screenshots.length > 6) throw new ValidationError(listingPath, "screenshots must contain at most 6 entries");
      for (const [index, value] of listing.screenshots.entries()) {
        screenshots.push(await readMedia(themeRoot, value, `${listingPath}:screenshots[${index}]`));
      }
    } else if (listing.screenshots !== undefined) {
      throw new ValidationError(listingPath, "screenshots must be an array");
    }
    entries.push({
      ...listing,
      name,
      author: listing.author,
      modes: [...source.modes],
      package: {
        ...source,
        css,
        code,
        preview,
      },
      icon,
      screenshots,
      releaseRoot,
      themeRoot,
    });
  }
  return entries;
}


async function validateEditorialImage(root, value, field) {
  const relative = text(value, field, 1024);
  const absolute = pathInside(root, relative);
  let stat;
  try {
    stat = await fs.lstat(absolute);
  } catch {
    throw new ValidationError(field, "editorial image does not exist");
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ValidationError(field, "editorial image must be a regular file");
  if (stat.size > MAX_MEDIA_BYTES) throw new ValidationError(field, "editorial image exceeds the 8 MiB limit");
  if (!MEDIA_EXTENSIONS.has(path.extname(absolute).toLowerCase())) {
    throw new ValidationError(field, "editorial image must be PNG, JPEG, WebP, GIF or AVIF");
  }
  return relative;
}

async function loadEditorial(root, apps, fileName = "editorial.json") {
  const file = path.join(root, fileName);
  try {
    await fs.access(file);
  } catch {
    return null;
  }
  const raw = await readJson(file);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError(file, "must be an object");
  if (raw.schemaVersion !== 1) throw new ValidationError(file, "schemaVersion must be 1");
  const hero = raw.hero;
  if (!hero || typeof hero !== "object" || Array.isArray(hero)) throw new ValidationError(file, "hero must be an object");
  const appIds = new Set(apps.map((app) => app.id));
  const featured = Array.isArray(raw.featured)
    ? raw.featured.map((value, index) => text(value, `${file}:featured[${index}]`, 255)).filter((id) => appIds.has(id))
    : [];
  const popular = Array.isArray(raw.popular)
    ? raw.popular.map((value, index) => text(value, `${file}:popular[${index}]`, 255)).filter((id) => appIds.has(id))
    : [];
  const recent = Array.isArray(raw.recent)
    ? raw.recent.map((value, index) => text(value, `${file}:recent[${index}]`, 255)).filter((id) => appIds.has(id))
    : [];
  let feature;
  if (raw.feature !== undefined) {
    if (!raw.feature || typeof raw.feature !== "object" || Array.isArray(raw.feature)) throw new ValidationError(file, "feature must be an object");
    feature = {
      eyebrow: text(raw.feature.eyebrow, `${file}:feature.eyebrow`, 48, {optional: true}),
      title: text(raw.feature.title, `${file}:feature.title`, 120),
      summary: text(raw.feature.summary, `${file}:feature.summary`, 600),
      cta: text(raw.feature.cta, `${file}:feature.cta`, 64, {optional: true}),
      target: text(raw.feature.target, `${file}:feature.target`, 48, {optional: true}),
      appIds: Array.isArray(raw.feature.appIds)
        ? raw.feature.appIds.map((value, index) => text(value, `${file}:feature.appIds[${index}]`, 255)).filter((id) => appIds.has(id))
        : [],
    };
  }
  const collections = [];
  if (raw.collections !== undefined) {
    if (!Array.isArray(raw.collections) || raw.collections.length > 6) {
      throw new ValidationError(file, "collections must contain at most 6 entries");
    }
    const seen = new Set();
    for (const [index, value] of raw.collections.entries()) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(file, `collections[${index}] is invalid`);
      const id = text(value.id, `${file}:collections[${index}].id`, 64);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || seen.has(id)) throw new ValidationError(file, `collections[${index}].id is invalid`);
      seen.add(id);
      collections.push({
        id,
        title: text(value.title, `${file}:collections[${index}].title`, 120),
        summary: text(value.summary, `${file}:collections[${index}].summary`, 600),
        category: text(value.category, `${file}:collections[${index}].category`, 48),
        image: await validateEditorialImage(root, value.image, `${file}:collections[${index}].image`),
      });
    }
  }
  return {
    hero: {
      eyebrow: text(hero.eyebrow, `${file}:hero.eyebrow`, 48, {optional: true}),
      title: text(hero.title, `${file}:hero.title`, 120),
      summary: text(hero.summary, `${file}:hero.summary`, 600),
      cta: text(hero.cta, `${file}:hero.cta`, 64, {optional: true}),
      target: text(hero.target, `${file}:hero.target`, 48, {optional: true}),
      image: await validateEditorialImage(root, hero.image, `${file}:hero.image`),
    },
    featured,
    popular,
    recent,
    feature,
    collections,
  };
}

function mediaUrl(base, relative) {
  return relative ? `${base.replace(/\/+$/, "")}/${relative}` : null;
}


async function loadShowcase(root, rawBaseUrl) {
  const file = path.join(root, "showcase.json");
  try {
    await fs.access(file);
  } catch {
    return [];
  }
  const raw = await readJson(file);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError(file, "must be an object");
  if (raw.schemaVersion !== 1) throw new ValidationError(file, "schemaVersion must be 1");
  if (!Array.isArray(raw.apps) || raw.apps.length > 64) throw new ValidationError(file, "apps must contain at most 64 entries");
  const entries = [];
  const seen = new Set();
  for (const [index, value] of raw.apps.entries()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(file, `apps[${index}] is invalid`);
    const id = validateAppId(value.id, `${file}:apps[${index}].id`);
    if (seen.has(id)) throw new ValidationError(file, `duplicate showcase app ${id}`);
    seen.add(id);
    const sourceUrl = httpsUrl(value.sourceUrl, `${file}:apps[${index}].sourceUrl`, {optional: false});
    const icon = await readMedia(root, value.icon, `${file}:apps[${index}].icon`);
    const screenshots = [];
    if (value.screenshots !== undefined) {
      if (!Array.isArray(value.screenshots) || value.screenshots.length > 8) throw new ValidationError(file, `apps[${index}].screenshots must contain at most 8 entries`);
      for (const [shotIndex, shot] of value.screenshots.entries()) {
        screenshots.push(await readMedia(root, shot, `${file}:apps[${index}].screenshots[${shotIndex}]`));
      }
    }
    const screenshotAspect = value.screenshotAspect === "portrait" ? "portrait" : undefined;
    const categories = array(value.categories, `${file}:apps[${index}].categories`, {maximum: 6});
    const permissions = array(value.permissions, `${file}:apps[${index}].permissions`, {maximum: 16});
    // Upcoming releases are maintainer-curated, never a public submission.
    const curatedBy = text(value.curatedBy, `${file}:apps[${index}].curatedBy`, 64);
    if (curatedBy !== "rumahl") {
      throw new ValidationError(`${file}:apps[${index}].curatedBy`, "must be rumahl for a curated upcoming release");
    }
    const availableAt = value.availableAt === undefined || value.availableAt === null
      ? null
      : text(value.availableAt, `${file}:apps[${index}].availableAt`, 40);
    if (availableAt !== null && Number.isNaN(Date.parse(availableAt))) {
      throw new ValidationError(`${file}:apps[${index}].availableAt`, "must be an ISO 8601 date");
    }
    const availabilityNote = text(value.availabilityNote, `${file}:apps[${index}].availabilityNote`, 160, {optional: true});
    if (availableAt === null && !availabilityNote) {
      throw new ValidationError(`${file}:apps[${index}]`, "needs availableAt or availabilityNote");
    }
    entries.push({
      id,
      title: text(value.title, `${file}:apps[${index}].title`, 120),
      version: text(value.version, `${file}:apps[${index}].version`, 64),
      summary: text(value.summary, `${file}:apps[${index}].summary`, 600),
      description: text(value.description, `${file}:apps[${index}].description`, 12000, {optional: true}),
      releaseNotes: text(value.releaseNotes, `${file}:apps[${index}].releaseNotes`, 6000, {optional: true}),
      publisher: text(value.publisher, `${file}:apps[${index}].publisher`, 256),
      developer: text(value.developer, `${file}:apps[${index}].developer`, 256, {optional: true}) || text(value.publisher, `${file}:apps[${index}].publisher`, 256),
      developerGithub: githubLogin(value.developerGithub, `${file}:apps[${index}].developerGithub`),
      developerOrg: githubLogin(value.developerOrg, `${file}:apps[${index}].developerOrg`),
      developerVerified: developerVerification(value.developerVerified, `${file}:apps[${index}].developerVerified`),
      signed: false,
      ...(value.system === "app" || value.system === "service" ? {system: value.system} : {}),
      publisherId: value.publisherId === undefined
        ? ""
        : validatePublisherId(value.publisherId, `${file}:apps[${index}].publisherId`),
      submittedBy: text(value.submittedBy, `${file}:apps[${index}].submittedBy`, 256, {optional: true}) || "rumahl",
      sourceUrl,
      packageUrl: sourceUrl,
      categories,
      searchTags: searchTags(value.searchTags, file),
      permissions,
      featured: boolean(value.featured, `${file}:apps[${index}].featured`),
      fullAccess: boolean(value.fullAccess, `${file}:apps[${index}].fullAccess`),
      rating: null,
      downloads: null,
      runtime: text(value.runtime, `${file}:apps[${index}].runtime`, 32, {optional: true}) || "container",
      lifecycle: text(value.lifecycle, `${file}:apps[${index}].lifecycle`, 32, {optional: true}) || "always-on",
      curatedBy,
      availableAt,
      availabilityNote: availabilityNote || "",
      status: value.status === "in-development" || value.status === "private" ? value.status : "public",
      iconUrl: mediaUrl(rawBaseUrl, icon),
      screenshots: screenshots.map((shot) => mediaUrl(rawBaseUrl, shot)),
      ...(screenshotAspect ? {screenshotAspect} : {}),
      showcase: true,
    });
  }
  return entries;
}

export async function buildCatalog(root, {rawBaseUrl}) {
  const trust = await loadTrustStore(path.join(root, "trust", "trust-store.json"));
  const config = await readJson(path.join(root, "store.config.json"));
  const name = text(config.name, "store.config.json:name", 96);
  const description = text(config.description, "store.config.json:description", 1024, {optional: true});
  const apps = await loadApps(root, trust);
  const themes = await loadThemes(root);
  const editorial = await loadEditorial(root, apps);
  const signedAppIds = new Set(apps.map((app) => app.id));
  const showcase = (await loadShowcase(root, rawBaseUrl)).filter(
    (entry) => !signedAppIds.has(entry.id),
  );
  const showcaseEditorial = await loadEditorial(root, showcase, "showcase-editorial.json");
  const catalogApps = apps.map((app) => ({
    id: app.id,
    title: app.title,
    version: app.release,
    summary: app.summary,
    description: app.description,
    releaseNotes: app.releaseNotes,
    publisher: app.publisher,
    developer: app.developer,
    developerGithub: app.developerGithub,
    developerOrg: app.developerOrg,
    developerVerified: app.developerVerified,
    publisherId: app.publisherId,
    signed: app.signed,
    submittedBy: app.submittedBy,
    packageUrl: `${rawBaseUrl}/packages/${encodeURIComponent(app.id)}/${encodeURIComponent(app.release)}.package.json`,
    versionHistory: app.versionHistory.map((release) => ({
      ...release,
      packageUrl: `${rawBaseUrl}/packages/${encodeURIComponent(app.id)}/${encodeURIComponent(release.version)}.package.json`,
    })),
    releaseLines: app.releaseLines.map((line) => ({
      ...line,
      packageUrl: `${rawBaseUrl}/packages/${encodeURIComponent(app.id)}/${encodeURIComponent(line.version)}.package.json`,
    })),
    sourceUrl: app.source || null,
    categories: app.categories,
    searchTags: app.searchTags,
    securityAdvisories: app.securityAdvisories,
    rating: app.rating,
    downloads: app.downloads,
    featured: app.featured,
    permissions: app.permissions,
    fullAccess: app.fullAccess,
    runtime: app.manifest.app.runtime.kind,
    lifecycle: app.manifest.app.lifecycle ?? "on-demand",
    ...(app.manifest.app.service ? {system: "service"} : {}),
    services: Array.isArray(app.manifest.app.runtime.services)
      ? app.manifest.app.runtime.services.slice(0, MAX_SERVICES).map((service) => {
          const kind = serviceKindFor(service);
          return {
            id: service.id,
            image: service.image,
            ...(kind ? {kind, shareable: service.sharing !== "unsupported"} : {}),
            ...(service.sharingEnv ? {sharingEnv: service.sharingEnv} : {}),
            ...(service.minVersion ? {minVersion: service.minVersion} : {}),
            ...(service.fixedVersion ? {fixedVersion: service.fixedVersion} : {}),
            ...(Array.isArray(service.dependsOn) && service.dependsOn.length
              ? {dependsOn: service.dependsOn}
              : {}),
          };
        })
      : [],
    ...(app.manifest.app.service
      ? {service: {
          kind: app.manifest.app.service.kind,
          isolation: app.manifest.app.service.isolation,
        }}
      : {}),
    ...(app.screenshotAspect ? {screenshotAspect: app.screenshotAspect} : {}),
    iconUrl: mediaUrl(rawBaseUrl, app.icon ? `apps/${encodeURIComponent(app.id)}/${app.icon}` : null),
    screenshots: app.screenshots.map((file) => mediaUrl(rawBaseUrl, `apps/${encodeURIComponent(app.id)}/${file}`)),
  }));
  const catalogThemes = themes.map((theme) => ({
    id: theme.id,
    title: theme.title,
    version: theme.release,
    summary: theme.summary,
    description: theme.description,
    author: theme.author,
    packageUrl: `${rawBaseUrl}/theme-packages/${encodeURIComponent(theme.id)}/${encodeURIComponent(theme.release)}.theme.json`,
    categories: theme.categories,
    modes: theme.modes,
    featured: theme.featured,
    iconUrl: mediaUrl(rawBaseUrl, theme.icon ? `themes/${encodeURIComponent(theme.id)}/${theme.icon}` : null),
    screenshots: theme.screenshots.map((file) => mediaUrl(rawBaseUrl, `themes/${encodeURIComponent(theme.id)}/${file}`)),
  }));
  catalogApps.sort((left, right) => left.id.localeCompare(right.id));
  catalogThemes.sort((left, right) => left.id.localeCompare(right.id));
  const publicEditorialFor = (value) => value ? {
    hero: {...value.hero, image: mediaUrl(rawBaseUrl, value.hero.image)},
    featured: value.featured,
    popular: value.popular,
    recent: value.recent,
    ...(value.feature ? {feature: value.feature} : {}),
    collections: value.collections.map((collection) => ({...collection, image: mediaUrl(rawBaseUrl, collection.image)})),
  } : null;
  const publicEditorial = publicEditorialFor(editorial);
  const publicShowcaseEditorial = publicEditorialFor(showcaseEditorial);
  return {
    catalog: {
      storeVersion: 1,
      name,
      description,
      apps: catalogApps,
      themes: catalogThemes,
      ...(showcase.length ? {showcase} : {}),
      ...(publicEditorial ? {editorial: publicEditorial} : {}),
      ...(publicShowcaseEditorial ? {showcaseEditorial: publicShowcaseEditorial} : {}),
    },
    apps,
    themes,
  };
}


export async function validatePackageDocuments(root, {rawBaseUrl}) {
  const {apps, themes} = await buildCatalog(root, {rawBaseUrl});
  for (const app of apps) {
    for (const release of app.releases) {
      const files = await listFiles(release.releaseRoot);
      const encoded = [];
      for (const file of files) {
        const bytes = await fs.readFile(file.absolute);
        encoded.push({path: file.relative, content: bytes.toString("base64")});
      }
      const document = {packageVersion: 1, files: encoded};
      if (Buffer.byteLength(JSON.stringify(document)) > MAX_PACKAGE_DOCUMENT_BYTES) {
        throw new ValidationError(release.releaseRoot, "package document exceeds the 32 MiB store transport limit");
      }
    }
  }
  for (const theme of themes) {
    if (Buffer.byteLength(JSON.stringify(theme.package)) > MAX_THEME_BYTES) {
      throw new ValidationError(theme.releaseRoot, "theme package exceeds the 2 MiB limit");
    }
  }
}

export async function writePackages(root, {rawBaseUrl, catalogVersion, expires, trustVersion}) {
  const {catalog, apps, themes} = await buildCatalog(root, {rawBaseUrl});
  const packagesRoot = path.join(root, "packages");
  const themesRoot = path.join(root, "theme-packages");
  const catalogRoot = path.join(root, "catalog");
  await resetDirectory(packagesRoot);
  await resetDirectory(themesRoot);
  await resetDirectory(catalogRoot);

  for (const app of apps) {
    for (const release of app.releases) {
      const files = await listFiles(release.releaseRoot);
      const encoded = [];
      let total = 0;
      for (const file of files) {
        const bytes = await fs.readFile(file.absolute);
        total += bytes.length;
        if (total > MAX_PACKAGE_BYTES) throw new ValidationError(release.releaseRoot, "package exceeds the total payload limit");
        encoded.push({path: file.relative, content: bytes.toString("base64")});
      }
      const document = {packageVersion: 1, files: encoded};
      const documentBytes = Buffer.from(JSON.stringify(document), "utf8");
      if (documentBytes.length > MAX_PACKAGE_DOCUMENT_BYTES) {
        throw new ValidationError(release.releaseRoot, "package document exceeds the 32 MiB store transport limit");
      }
      await writeBytes(path.join(packagesRoot, app.id, `${release.version}.package.json`), documentBytes);
    }
  }

  for (const theme of themes) {
    const document = Buffer.from(JSON.stringify(theme.package), "utf8");
    if (document.length > MAX_THEME_BYTES) {
      throw new ValidationError(theme.releaseRoot, "theme package exceeds the 2 MiB limit");
    }
    await writeBytes(path.join(themesRoot, theme.id, `${theme.release}.theme.json`), document);
  }

  // Heavy per-version data lives in immutable, content-addressed files. The
  // root store.json stays a small signed index whose entries point at them.
  const indexApps = [];
  for (const app of catalog.apps) {
    const detailBytes = Buffer.from(JSON.stringify(app), "utf8");
    const hash = sha256(detailBytes);
    const detailPath = `catalog/apps/${app.id}/${hash}.json`;
    const detailFile = path.join(root, detailPath);
    await fs.mkdir(path.dirname(detailFile), {recursive: true});
    await writeBytes(detailFile, detailBytes);
    const summary = {...app};
    delete summary.versionHistory;
    delete summary.securityAdvisories;
    delete summary.releaseNotes;
    indexApps.push({
      ...summary,
      detailPath,
      detailUrl: `${rawBaseUrl}/${detailPath}`,
      detailSha256: hash,
      detailBytes: detailBytes.length,
    });
  }
  const document = {
    ...catalog,
    catalogFormat: 2,
    apps: indexApps,
    ...(Number.isInteger(catalogVersion) ? {catalogVersion} : {}),
    ...(typeof expires === "string" ? {expires} : {}),
    ...(Number.isInteger(trustVersion) ? {trustVersion} : {}),
  };
  await writeJson(path.join(root, "store.json"), document);
  return document;
}
