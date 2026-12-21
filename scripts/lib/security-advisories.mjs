/**
 * Pure helpers that turn GitHub security advisories into the catalog's
 * advisory model. GitHub publishes ranges per maintained line, for example
 * `>= 8.1.0, <= 9.2.0-rc2` or `10.6.1-10.6.25, 11.4.1-11.4.10`. The catalog
 * stores the lowest introduced version plus the releases that fix the issue.
 */
import {compareVersions} from "./release.mjs";

const VERSION = /(\d+)\.(\d+)(?:\.(\d+))?/;
const SEVERITY = new Map([
  ["critical", "critical"],
  ["high", "high"],
  ["moderate", "medium"],
  ["medium", "medium"],
  ["low", "low"],
]);

/** Normalizes `7.2`, `v9.0.2` and `9.2.0-rc2` to a three-part stable version. */
export function normalizeSecurityVersion(value) {
  const match = VERSION.exec(String(value ?? ""));
  if (!match) return "";
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3] ?? "0")}`;
}

function lower(left, right) {
  if (!left) return right;
  if (!right) return left;
  return compareVersions(left, right) <= 0 ? left : right;
}

/**
 * Returns the lowest version covered by an advisory range. GitHub writes one
 * clause per maintained line, so the catalog can only keep the global lower
 * bound; the per-line fixes come from `patched_versions`.
 */
export function parseLowerBound(range) {
  const value = String(range ?? "").trim();
  if (!value || /^all$/i.test(value)) return "0.0.0";
  let bound = "";
  // Hyphen ranges such as `10.6.1-10.6.25` name both ends of one line.
  for (const match of value.matchAll(/(\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+)/g)) {
    bound = lower(bound, normalizeSecurityVersion(match[1]));
  }
  // Comparator ranges such as `>= 8.1.0`, `=> 9.0.0` (upstream typo) and `> 7.2`.
  for (const match of value.matchAll(/(?:>=|=>|>)\s*v?(\d+(?:\.\d+){1,2})/g)) {
    bound = lower(bound, normalizeSecurityVersion(match[1]));
  }
  return bound || "0.0.0";
}

/** Extracts the stable versions listed as patched, ignoring "TBD" and prose. */
export function parsePatchedVersions(value) {
  const versions = new Set();
  for (const match of String(value ?? "").matchAll(/\d+\.\d+\.\d+/g)) {
    const version = normalizeSecurityVersion(match[0]);
    if (version) versions.add(version);
  }
  return [...versions].sort(compareVersions);
}

function text(value, maximum) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maximum);
}

/**
 * Builds one catalog advisory from a GitHub advisory. `existing` keeps fix
 * versions that were recorded by an earlier release, and `publishedFixes`
 * carries versions the updater has already marked as a security fix.
 */
function affectedMajor(description) {
  const matches = [...String(description ?? "").matchAll(/affects?(?:\s+the)?\s+(\d+)\.x\s+line/gi)];
  const majors = matches.map((match) => Number(match[1])).filter((value) => Number.isFinite(value));
  return majors.length ? Math.min(...majors) : 0;
}

function excludedLines(description) {
  const lines = new Set();
  for (const sentence of String(description ?? "").split(/(?<=[.!?])\s+/)) {
    if (!/not affected/i.test(sentence)) continue;
    for (const match of sentence.matchAll(/(\d+)\.(\d+)\.x/g)) {
      lines.add(`${Number(match[1])}.${Number(match[2])}`);
    }
  }
  return [...lines];
}

function packageName(value) {
  const name = String(value ?? "").split("/").at(-1) ?? "";
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Matches the advisory package against the container images the app ships. */
function packageMatches(name, hints) {
  if (!hints.length || !name) return true;
  const packageId = packageName(name);
  return hints.some((hint) => hint && (packageId.includes(hint) || hint.includes(packageId)));
}

const NON_SERVER_ECOSYSTEMS = new Set(["ios", "android", "swift", "cocoapods"]);

export function advisoryFromGithub(raw, {existing = null, publishedFixes = [], packageHints = []} = {}) {
  const vulnerabilities = (Array.isArray(raw?.vulnerabilities) ? raw.vulnerabilities : [])
    .filter((entry) => !NON_SERVER_ECOSYSTEMS.has(String(entry?.package?.ecosystem ?? "").toLowerCase()))
    .filter((entry) => packageMatches(entry?.package?.name, packageHints));
  if (!vulnerabilities.length) return null;
  const id = text(existing?.id, 128) || text(raw.cve_id, 128) || text(raw.ghsa_id, 128);
  if (!id) return null;
  const introduced = vulnerabilities
    .map((entry) => parseLowerBound(entry?.vulnerable_version_range))
    .reduce((current, value) => lower(current, value), "");
  const fixes = new Set();
  for (const entry of vulnerabilities) {
    for (const version of parsePatchedVersions(entry?.patched_versions)) fixes.add(version);
  }
  for (const version of [existing?.fixed, ...(existing?.fixedIn ?? []), ...publishedFixes]) {
    if (typeof version === "string" && version) fixes.add(normalizeSecurityVersion(version));
  }
  const usable = [...fixes]
    .filter((version) => version && compareVersions(version, introduced || "0.0.0") > 0)
    .sort(compareVersions);
  // Keep the upstream lower bound. An advisory without one covers every
  // version before the first fix, even when only one line got a backport.
  const vulnerableRanges = vulnerabilities
    .map((entry) => text(entry?.vulnerable_version_range, 200))
    .filter(Boolean);
  // An advisory without a fix is still actionable: versions in its range are
  // marked as affected and the UI says that no fixed release is known yet.
  if (!usable.length && !vulnerableRanges.length) return null;
  const major = affectedMajor(raw.description);
  const introduction = major
    ? (compareVersions(introduced || "0.0.0", `${major}.0.0`) >= 0 ? introduced : `${major}.0.0`)
    : introduced || "0.0.0";
  const excluded = excludedLines(raw.description);
  const severity = SEVERITY.get(text(raw.severity, 16).toLowerCase()) ?? "medium";
  const summary = text(raw.summary, 500);
  const publishedAt = text(raw.published_at, 10);
  const url = text(raw.html_url, 2048);
  return {
    id,
    severity,
    ...(summary ? {summary} : {}),
    introduced: introduction,
    ...(usable.length ? {fixed: usable[0]} : {}),
    ...(vulnerableRanges.length ? {vulnerableRanges} : {}),
    ...(excluded.length ? {excludedLines: excluded} : {}),
    ...(usable.length > 1 ? {fixedIn: usable.slice(1)} : {}),
    ...(publishedAt && /^\d{4}-\d{2}-\d{2}$/.test(publishedAt) ? {publishedAt} : {}),
    ...(url.startsWith("https://") ? {url} : {}),
  };
}

/** Merges synced advisories with entries that only came from the security feed. */
export function mergeSecurityAdvisories(existing, incoming) {
  const byId = new Map();
  for (const advisory of incoming) byId.set(advisory.id, advisory);
  for (const advisory of existing) {
    if (!byId.has(advisory.id)) byId.set(advisory.id, advisory);
  }
  return [...byId.values()].sort((left, right) => {
    const byDate = (right.publishedAt ?? "").localeCompare(left.publishedAt ?? "");
    return byDate || left.id.localeCompare(right.id);
  });
}

const HYPHEN_RANGE = /^(\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+)$/;
const BELOW_RANGE = /^(\d+\.\d+\.\d+)\s+(?:and|or)\s+below$/i;
const COMPARATOR = /^(>=|=>|>|<=|=<|<|=|==)\s*v?(\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?)$/i;

function parseClause(raw) {
  const value = raw.trim();
  if (!value) return null;
  if (/^all$/i.test(value)) return {lower: null, upper: null};
  const hyphen = HYPHEN_RANGE.exec(value);
  if (hyphen) return {lower: normalizeSecurityVersion(hyphen[1]), upper: normalizeSecurityVersion(hyphen[2])};
  const below = BELOW_RANGE.exec(value);
  if (below) return {lower: null, upper: normalizeSecurityVersion(below[1])};
  const comparator = COMPARATOR.exec(value);
  if (comparator) {
    const version = normalizeSecurityVersion(comparator[2]);
    const operator = comparator[1];
    if (operator === ">" || operator === ">=" || operator === "=>") return {lower: version, upper: null};
    if (operator === "<" || operator === "<=" || operator === "=<") return {lower: null, upper: version};
    return {lower: version, upper: version};
  }
  const plain = normalizeSecurityVersion(value);
  return plain ? {lower: plain, upper: plain} : null;
}

/**
 * Parses one GitHub range string into line ranges. GitHub separates lines
 * with commas, so a lower bound followed by an upper bound belongs together
 * while repeated upper bounds are separate lines.
 */
export function parseSecurityRanges(value) {
  const tokens = String(value ?? "").split(",").map(parseClause).filter(Boolean);
  const ranges = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token.lower && !token.upper && next && next.upper && !next.lower) {
      ranges.push({lower: token.lower, upper: next.upper});
      index += 1;
    } else {
      ranges.push(token);
    }
  }
  return ranges;
}

function inRange(version, range) {
  if (range.lower && compareVersions(version, range.lower) < 0) return false;
  if (range.upper && compareVersions(version, range.upper) > 0) return false;
  return true;
}

/** True when a published version is exposed to an advisory. */
export function affectsRelease(version, advisory) {
  const versionLine = version.split(".").slice(0, 2).join(".");
  if (Array.isArray(advisory.excludedLines) && advisory.excludedLines.includes(versionLine)) return false;
  if (compareVersions(version, advisory.introduced) < 0) return false;
  const ranges = Array.isArray(advisory.vulnerableRanges) ? advisory.vulnerableRanges : [];
  const fixes = [advisory.fixed, ...(advisory.fixedIn ?? [])].filter(Boolean);
  const fixedInLine = fixes.find((fixed) =>
    version.split(".").slice(0, 2).join(".") === fixed.split(".").slice(0, 2).join("."));
  if (fixes.length) {
    // A line newer than every fix cannot have been part of the advisory. This
    // keeps an old open-ended range such as `>= 7.2` from condemning 9.x.
    const newestFixLine = fixes
      .map((fixed) => fixed.split(".").slice(0, 2).join("."))
      .sort(compareVersions)
      .at(-1);
    const versionLine = version.split(".").slice(0, 2).join(".");
    if (compareVersions(versionLine, newestFixLine) > 0) return false;
  }
  if (fixedInLine && compareVersions(version, fixedInLine) >= 0) return false;
  if (ranges.length) {
    if (ranges.some((range) => parseSecurityRanges(range).some((entry) => inRange(version, entry)))) {
      return true;
    }
    // Upstream often stops a range at a release candidate. A fix recorded on
    // the same line still means the stable releases before it were affected.
    return Boolean(fixedInLine && compareVersions(version, advisory.introduced) >= 0);
  }
  if (compareVersions(version, advisory.introduced) < 0) return false;
  return Boolean(fixedInLine);
}

/**
 * Keeps an advisory when it affects a published version or when a published
 * release is the one that fixes it. The second case is how a project like
 * Home Assistant still shows the CVE fixed by its oldest available version.
 */
export function advisoryRelevantTo(advisory, versions) {
  if (!versions.length) return true;
  if (versions.some((version) => affectsRelease(version, advisory))) return true;
  return [advisory.fixed, ...(advisory.fixedIn ?? [])].some((version) => versions.includes(version));
}

/**
 * Converts a Home Assistant Alerts entry into a catalog advisory. The official
 * alerts feed covers library-level fixes that Home Assistant deliberately does
 * not publish as repository advisories (for example the orjson swap).
 */
export function advisoryFromHomeAssistantAlert(alert, body) {
  if (!alert || typeof alert !== "object") return null;
  const home = alert.homeassistant;
  if (!home || typeof home !== "object") return null;
  const title = text(alert.title, 500);
  const textValue = `${title}\n${String(body ?? "")}`;
  if (!/(vulnerabilit|CVE-\d{4}-\d+|security (?:update|advisory|release|fix))/i.test(textValue)) return null;
  const fixed = home.resolved_in_version ? normalizeSecurityVersion(home.resolved_in_version) : "";
  const introduced = home.affected_from_version || home.min
    ? normalizeSecurityVersion(home.affected_from_version || home.min)
    : "0.0.0";
  if (fixed && compareVersions(introduced || "0.0.0", fixed) >= 0) return null;
  const cve = /CVE-\d{4}-\d+/i.exec(textValue)?.[0]?.toUpperCase();
  const alertId = text(alert.id, 64).replace(/[^A-Za-z0-9._-]/g, "");
  const id = cve || (alertId ? `HA-ALERT-${alertId}` : "");
  if (!id) return null;
  const severity = /critical/i.test(textValue) ? "critical" : /high/i.test(textValue) ? "high" : "medium";
  const publishedAt = typeof alert.created === "string" && /^\d{4}-\d{2}-\d{2}/.test(alert.created)
    ? alert.created.slice(0, 10)
    : "";
  const url = typeof alert.alert_url === "string" && alert.alert_url.startsWith("https://") ? alert.alert_url : "";
  return {
    id,
    severity,
    ...(title ? {summary: title} : {}),
    introduced: introduced || "0.0.0",
    ...(fixed ? {fixed} : {}),
    ...(fixed ? {vulnerableRanges: [`< ${fixed}`]} : {}),
    ...(publishedAt ? {publishedAt} : {}),
    ...(url ? {url} : {}),
  };
}
