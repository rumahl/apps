#!/usr/bin/env node
/**
 * Records that a published release fixes a security issue.
 *
 * The updater itself only publishes upstream versions. A vulnerability feed
 * outside this repository decides which release is a security patch and sends
 * the advisory with the dispatch. This script writes that decision into the
 * app listing so the store can label the version.
 *
 * Usage:
 *   node scripts/mark-security-release.mjs --app io.home-assistant.app \
 *     --advisory GHSA-xxxx-xxxx-xxxx --severity high \
 *     --summary "Fixes an authentication bypass"
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const args = process.argv.slice(2);

function argument(name) {
  const index = args.indexOf(name);
  return index === -1 ? "" : args[index + 1] ?? "";
}

const appId = argument("--app");
const advisory = argument("--advisory").trim();
const severity = argument("--severity").trim().toLowerCase();
const summary = argument("--summary").trim();
const requestedVersion = argument("--version").trim();

if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(appId)) {
  console.error("mark-security-release: --app needs a valid app id");
  process.exit(1);
}
if (severity && !["critical", "high", "medium", "low"].includes(severity)) {
  console.error("mark-security-release: --severity must be critical, high, medium or low");
  process.exit(1);
}
if (!advisory && !severity && !summary) {
  console.error("mark-security-release: pass at least one of --advisory, --severity or --summary");
  process.exit(1);
}

const listingPath = path.join(root, "apps", appId, "listing.json");
const listing = JSON.parse(await fs.readFile(listingPath, "utf8"));
const version = requestedVersion || listing.release;
if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`mark-security-release: invalid release version: ${version}`);
  process.exit(1);
}
try {
  await fs.access(path.join(root, "apps", appId, "releases", version, "package.json"));
} catch {
  console.error(`mark-security-release: ${appId} ${version} has no signed package`);
  process.exit(1);
}

const securityReleases = {
  ...(listing.securityReleases && typeof listing.securityReleases === "object" ? listing.securityReleases : {}),
  [version]: {
    ...(advisory ? {advisory} : {}),
    ...(severity ? {severity} : {}),
    ...(summary ? {summary} : {}),
  },
};

// The feed reports an advisory for the installed release and the updater
// publishes the release that fixes it. Older published versions stay
// installable, so record the range too: every earlier version is affected
// until this fix is installed.
let securityAdvisories = Array.isArray(listing.securityAdvisories) ? listing.securityAdvisories : [];
if (advisory && summary) {
  securityAdvisories = [
    ...securityAdvisories.filter((entry) => !entry || entry.id !== advisory),
    {
      id: advisory,
      severity: severity || "medium",
      summary,
      introduced: "0.0.0",
      fixed: version,
      publishedAt: new Date().toISOString().slice(0, 10),
      ...(advisory.startsWith("CVE-")
        ? {url: `https://nvd.nist.gov/vuln/detail/${advisory}`}
        : advisory.startsWith("GHSA-")
          ? {url: `https://github.com/advisories/${advisory}`}
          : {}),
    },
  ];
}
await fs.writeFile(listingPath, `${JSON.stringify({...listing, securityReleases, ...(securityAdvisories.length ? {securityAdvisories} : {})}, null, 2)}\n`);
console.log(`Marked ${appId} ${version} as a security release${advisory ? ` (${advisory})` : ""}.`);
