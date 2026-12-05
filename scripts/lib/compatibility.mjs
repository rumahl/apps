/**
 * Static image/manifest compatibility checks.
 *
 * This is deliberately network-only and read-only: it never starts a container.
 * It answers whether the pinned image still looks usable under the runtime
 * contract the manifest promises, and whether the target OS advertises the
 * required runtime features.
 */
import {inspectImage, parsePinnedImage} from "./registry.mjs";

function normalizePlatform(value) {
  return value.split("/").slice(0, 2).join("/");
}

function servicePorts(manifest) {
  return new Set(
    (manifest.app.runtime.services ?? [])
      .flatMap((service) => service.ports ?? [])
      .map((port) => `${port.container}/${port.protocol ?? "tcp"}`),
  );
}

function normalizeVolume(value) {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function manifestVolumes(service) {
  return new Set((service.volumes ?? []).map((volume) => normalizeVolume(volume.path)));
}

async function checkService(service, manifest, platforms) {
  const result = {service: service.id, errors: [], warnings: [], info: []};
  let image;
  try {
    const pinned = parsePinnedImage(service.image);
    image = await inspectImage(`${pinned.registry}/${pinned.repository}`, pinned.digest, {platforms});
  } catch (error) {
    result.errors.push(error.message);
    return result;
  }

  const available = new Set(image.platforms.map((platform) => normalizePlatform(platform.platform)));
  for (const platform of platforms) {
    if (!available.has(normalizePlatform(platform))) {
      result.errors.push(`image has no ${platform} manifest`);
    }
  }

  const requiredSecrets = new Set(
    (service.environment ?? []).filter((entry) => entry.secret).map((entry) => entry.secret),
  );
  if (requiredSecrets.size) {
    result.warnings.push(
      `generated runtime secret(s) ${[...requiredSecrets].join(", ")}: the OS creates them, but the user needs a way to read or change them`,
    );
  }

  const configs = Object.entries(image.configs);
  if (configs.length === 0) {
    result.errors.push("no image config could be read for the required platforms");
    return result;
  }

  for (const [platform, {config}] of configs) {
    const label = platform;
    if (config.os !== "linux") result.errors.push(`${label}: image OS is ${config.os}`);
    if (`linux/${config.architecture}` !== normalizePlatform(platform)) {
      result.errors.push(`${label}: config architecture is ${config.architecture}`);
    }
    const entrypoint = Array.isArray(config.config?.Entrypoint) ? config.config.Entrypoint : [];
    const command = Array.isArray(config.config?.Cmd) ? config.config.Cmd : [];
    if (entrypoint.length === 0 && command.length === 0 && (service.command ?? []).length === 0) {
      result.errors.push(`${label}: image has no entrypoint or command and the manifest supplies none`);
    }
    const user = config.config?.User;
    if (!user || user === "0" || user === "root" || user === "0:0") {
      result.warnings.push(`${label}: image defaults to root; capability dropping and no-new-privileges must stay in place`);
    }
    const imageVolumes = Object.keys(config.config?.Volumes ?? {});
    const mounted = manifestVolumes(service);
    for (const volume of imageVolumes) {
      if (!mounted.has(normalizeVolume(volume))) {
        result.warnings.push(`${label}: image declares volume ${volume}, but the manifest does not mount it`);
      }
    }
    if (config.config?.Healthcheck) {
      result.info.push(`${label}: image has a Docker healthcheck; rumahl OS uses the manifest endpoint instead`);
    }
  }

  const ports = servicePorts(manifest);
  const first = configs[0][1].config;
  const exposed = Object.keys(first.config?.ExposedPorts ?? {});
  if (exposed.length) {
    for (const endpoint of manifest.app.runtime.entrypoints ?? []) {
      if (endpoint.service !== service.id || !endpoint.port) continue;
      const protocol = `${endpoint.port}/tcp`;
      if (!exposed.includes(protocol) && !ports.has(protocol)) {
        result.warnings.push(`entrypoint port ${protocol} is not declared in the image ExposedPorts`);
      }
    }
  }
  return result;
}

/**
 * Returns one compatibility result for a validated manifest.
 * `ok` is false on hard errors; with `strict`, warnings also fail.
 */
export async function checkManifest(manifest, {
  appId = manifest?.app?.appId ?? "",
  platforms = ["linux/amd64", "linux/arm64"],
  osFeatures = new Set(["container", "container-services"]),
  strict = false,
} = {}) {
  const app = {appId, requires: [], errors: [], warnings: [], info: [], services: []};
  const runtime = manifest?.app?.runtime;
  if (!runtime || runtime.kind !== "container") {
    app.info.push(`runtime is ${runtime?.kind ?? "unknown"}; static container checks skipped`);
    app.ok = true;
    return app;
  }
  const requiredFeature = (runtime.services ?? []).length > 0 ? "container-services" : "container";
  app.requires.push(requiredFeature);
  if (!osFeatures.has(requiredFeature)) {
    app.errors.push(`requires OS feature ${requiredFeature}, target has ${[...osFeatures].join(", ") || "none"}`);
  }
  for (const service of runtime.services ?? []) {
    app.services.push(await checkService(service, manifest, platforms));
  }
  for (const service of app.services) {
    app.errors.push(...service.errors.map((entry) => `${service.service}: ${entry}`));
    app.warnings.push(...service.warnings.map((entry) => `${service.service}: ${entry}`));
    app.info.push(...service.info.map((entry) => `${service.service}: ${entry}`));
  }
  app.ok = app.errors.length === 0 && (!strict || app.warnings.length === 0);
  return app;
}

export function printCompatibility(app) {
  const state = app.ok ? "OK" : "FAIL";
  const requires = app.requires?.length ? ` (requires ${app.requires.join(", ")})` : "";
  console.log(`- ${app.appId}: ${state}${requires}`);
  for (const error of app.errors) console.log(`    error: ${error}`);
  for (const warning of app.warnings) console.log(`    warning: ${warning}`);
  for (const info of app.info) console.log(`    info: ${info}`);
}
