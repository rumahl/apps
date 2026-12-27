/**
 * Pure helpers for the automated new-app onboarding flow.
 *
 * The onboarding script turns a minimal submission (repository plus optional
 * hints) into a complete listing, manifest, signed package and updater entry.
 * These helpers keep the decisions testable without network or filesystem
 * access.
 */

const CATEGORY_KEYWORDS = [
  ["AI", ["ai", "llm", "machine-learning", "chat", "agent", "ollama", "openai"]],
  ["Automation", ["automation", "workflow", "cron", "home-assistant", "smart-home"]],
  ["Files", ["file", "files", "storage", "backup", "photo", "photos", "document", "documents", "sync"]],
  ["Home", ["home", "smart-home", "iot", "matter", "zigbee", "sensor"]],
  ["Media", ["media", "video", "audio", "music", "stream", "movies", "photo", "photos"]],
  ["Networking", ["network", "networking", "dns", "vpn", "proxy", "firewall", "mesh", "router"]],
  ["Productivity", ["notes", "note", "bookmark", "bookmarks", "task", "tasks", "calendar", "productivity"]],
  ["Security", ["security", "password", "passwords", "auth", "authentication", "2fa", "vault"]],
  ["Services", ["database", "cache", "queue", "broker", "service"]],
  ["System", ["system", "monitor", "monitoring", "metrics", "server", "container"]],
  ["Tools", ["tool", "tools", "utility", "utilities", "cli"]],
  ["Utilities", ["utility", "utilities", "tool", "tools", "helper"]],
];

/** Turns a GitHub release tag into a store version, or returns "". */
export function normalizeOnboardVersion(value) {
  const base = String(value ?? "").trim().replace(/^v/i, "");
  if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(base)) return base;
  if (/^\d+\.\d+$/.test(base)) return `${base}.0`;
  return "";
}

export function versionTagCandidates(version) {
  const values = [version, `v${version}`];
  const parts = String(version ?? "").split(".");
  if (parts.length === 3 && parts[2] === "0") {
    values.push(`${parts[0]}.${parts[1]}`, `v${parts[0]}.${parts[1]}`);
  }
  return [...new Set(values)];
}

/** Derives a stable reverse-domain app id from a GitHub repository. */
export function deriveAppId(repository) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(String(repository ?? "").trim());
  if (!match) return "";
  const clean = (value) => value.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  const owner = clean(match[1]) || "unknown";
  const repo = clean(match[2]) || "app";
  return `io.github.${owner}.${repo}`.slice(0, 255);
}

export function titleFromRepo(name) {
  return String(name ?? "")
    .replace(/^v\d+(?:\.\d+)*$/i, "App")
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part.length <= 3 && part === part.toUpperCase() ? part : `${part[0].toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

/** Picks up to six known store categories from repository metadata. */
export function categoriesFromMetadata({topics = [], description = "", language = ""} = {}) {
  const words = `${(topics ?? []).join(" ")} ${description ?? ""} ${language ?? ""}`.toLowerCase();
  const picked = [];
  for (const [category, keywords] of CATEGORY_KEYWORDS) {
    if (picked.includes(category)) continue;
    if (keywords.some((keyword) => new RegExp(`(^|[^a-z0-9])${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i").test(words))) {
      picked.push(category);
      if (picked.length >= 4) break;
    }
  }
  if (picked.length === 0) picked.push("Utilities");
  return picked.slice(0, 6);
}

/** Converts a README into the short plain-text store description. */
export function readmeExcerpt(markdown, maximum = 1200) {
  let source = String(markdown ?? "").replace(/\r\n?/g, "\n");
  source = source.replace(/^---\n[\s\S]*?\n---\n/, "");
  source = source.replace(/```[\s\S]*?```/g, "\n");
  source = source.replace(/<!--[\s\S]*?-->/g, "");
  const lines = [];
  for (const rawLine of source.split("\n")) {
    const raw = rawLine.trim();
    if (!raw) continue;
    if (/^<hr\b/i.test(raw)) {
      if (lines.length) break;
      continue;
    }
    if (raw.startsWith("#")) continue;
    if (/^\[!\[|shields\.io|badge/i.test(raw)) continue;
    if (/^\|/.test(raw)) continue;
    if (/^<\/?[A-Za-z][^>]*>$/.test(raw) && !/^<p\b/i.test(raw) && !/^<h\d\b/i.test(raw)) continue;
    let line = raw
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/[*_`~]/g, "")
      .replace(/^\s*>\s*/, "")
      .replace(/\s+/g, " ").trim();
    if (!line) continue;
    // Drop navigation rows, sponsor labels and tiny badge fragments that
    // survive HTML/picture stripping in many READMEs.
    if (/^(?:a project|releases?|docs?|documentation|get help|features|install|menu|overview|quick start|about|powered by|special thanks to:?)[.!:·\s-]*$/i.test(line)) continue;
    if (/[·•|]$/.test(line)) continue;
    if (line.length < 25 && !/[.!?]$/.test(line)) continue;
    lines.push(line);
    if (lines.join("\n\n").length > maximum) break;
  }
  const text = lines.join("\n\n");
  return text.length > maximum ? `${text.slice(0, maximum - 1).trimEnd()}…` : text;
}

export function parseImageReference(value) {
  let textValue = String(value ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!textValue) return null;
  const at = textValue.indexOf("@");
  if (at >= 0) textValue = textValue.slice(0, at);
  const slash = textValue.lastIndexOf("/");
  const colon = textValue.indexOf(":", slash + 1);
  if (colon > slash) {
    return {repository: textValue.slice(0, colon), tag: textValue.slice(colon + 1)};
  }
  return {repository: textValue, tag: ""};
}

export function chooseWebPort(config) {
  const ports = Object.keys(config?.ExposedPorts ?? {})
    .map((key) => Number.parseInt(key, 10))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535);
  if (ports.length === 0) return null;
  for (const preferred of [80, 8080, 8000, 3000, 5000, 9000, 9090, 443]) {
    if (ports.includes(preferred)) return preferred;
  }
  return [...ports].sort((left, right) => left - right)[0] ?? null;
}

export function volumesFromImageConfig(config) {
  const paths = Object.keys(config?.Volumes ?? {})
    .filter((value) => /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(value))
    .slice(0, 4);
  const used = new Set();
  const volumes = [];
  for (const volumePath of paths) {
    const base = volumePath.split("/").filter(Boolean).at(-1) ?? "data";
    let name = base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!name || !/^[a-z]/.test(name)) name = `data-${name || "root"}`;
    name = name.slice(0, 63).replace(/-+$/g, "");
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) name = "data";
    let unique = name;
    for (let suffix = 2; used.has(unique); suffix += 1) unique = `${name.slice(0, 58)}-${suffix}`;
    used.add(unique);
    volumes.push({name: unique, path: volumePath});
  }
  return volumes;
}

export function tagTemplateFor(tag, version) {
  const value = String(tag ?? "");
  if (value === version) return "{version}";
  if (value === `v${version}`) return "v{version}";
  if (version && value.includes(version)) return value.replace(version, "{version}");
  const parts = String(version ?? "").split(".");
  if (parts.length === 3 && parts[2] === "0") {
    const short = `${parts[0]}.${parts[1]}`;
    if (value === short) return "{major}.{minor}";
    if (value === `v${short}`) return "v{major}.{minor}";
  }
  return value;
}

export function inferTagPattern(tagName, version) {
  const base = String(tagName ?? "").trim().replace(/^v/i, "");
  if (/^\d+\.\d+\.\d+$/.test(base)) {
    return {tagPattern: "^v?\\d+\\.\\d+\\.\\d+$", versionSuffix: ""};
  }
  if (/^\d+\.\d+$/.test(base) && version.endsWith(".0")) {
    return {tagPattern: "^v?\\d+\\.\\d+$", versionSuffix: ".0"};
  }
  return {tagPattern: "^v?\\d+\\.\\d+\\.\\d+$", versionSuffix: ""};
}

export function buildManifestTemplate({appId, title, version, image, port, volumes = []}) {
  return {
    formatVersion: 1,
    publisherId: "com.rumahl",
    app: {
      appId,
      version,
      displayName: title,
      runtime: {
        kind: "container",
        services: [{
          id: "main",
          image,
          environment: [{name: "TZ", value: "UTC"}],
          ...(volumes.length ? {volumes} : {}),
          user: "image",
          readOnlyRootfs: false,
        }],
        entrypoints: [{
          id: "main",
          kind: "endpoint",
          service: "main",
          endpoint: "web",
          protocol: "http",
          port,
          path: "/",
          health: "/",
        }],
      },
      lifecycle: "always-on",
      permissions: [{
        id: "com.rumahl.os.network",
        scope: "user-selected",
        required: true,
        reason: "Connect to the services and devices this app manages.",
      }],
    },
    files: [],
  };
}

export function buildListing({
  appId, title, summary, description, version, categories, icon, screenshots = [],
  source, developer, submittedBy, license = "", releaseNotes = "", releaseDate = "",
  releaseUrl = "", searchTags = [],
}) {
  return {
    schemaVersion: 1,
    id: appId,
    title,
    summary,
    description,
    publisher: "rumahl",
    publisherId: "com.rumahl",
    release: version,
    categories,
    icon,
    screenshots,
    featured: false,
    permissions: [],
    source,
    releaseNotes,
    submittedBy,
    developer,
    ...(license ? {license} : {}),
    ...(releaseDate ? {releaseDates: {[version]: releaseDate}} : {}),
    ...(releaseNotes ? {releaseNotesByVersion: {[version]: releaseNotes}} : {}),
    ...(releaseUrl ? {releaseUrls: {[version]: releaseUrl}} : {}),
    ...(searchTags.length ? {searchTags: searchTags.slice(0, 16)} : {}),
  };
}

export function buildUpstreamEntry({repository, version, tagName, imageRepository, tagTemplate}) {
  const {tagPattern, versionSuffix} = inferTagPattern(tagName, version);
  return {
    source: {
      type: "github-release",
      repository,
      tagPattern,
      ...(versionSuffix ? {versionSuffix} : {}),
    },
    images: {
      main: {
        repository: imageRepository,
        tag: tagTemplate,
      },
    },
  };
}
