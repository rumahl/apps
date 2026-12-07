#!/usr/bin/env node
/**
 * Backfill release dates for existing app releases.
 *
 * Reads the GitHub release history for every github-release app in
 * upstream.json and records the matching release date in the app's
 * listing.json under `releaseDates`. New releases are recorded by
 * auto-update.mjs; this script only fills the historical versions.
 *
 * Usage:
 *   node scripts/backfill-release-dates.mjs
 *   node scripts/backfill-release-dates.mjs --write
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {normalizeTagVersion} from "./lib/upstream.mjs";

const root = process.cwd();
const write = process.argv.includes("--write");
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const api = (process.env.RUMAHL_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;

function headers() {
  return {
    accept: "application/vnd.github+json",
    "user-agent": "rumahl-apps-backfill",
    "x-github-api-version": "2022-11-28",
    ...(token ? {authorization: `Bearer ${token}`} : {}),
  };
}

async function releasesFor(repository) {
  const releases = [];
  for (let page = 1; page <= 3; page += 1) {
    const response = await fetch(`${api}/repos/${repository}/releases?per_page=100&page=${page}`, {
      headers: headers(),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`${repository}: GitHub returned HTTP ${response.status}`);
    }
    const pageItems = await response.json();
    if (!Array.isArray(pageItems)) throw new Error(`${repository}: invalid release response`);
    releases.push(...pageItems);
    if (pageItems.length < 100) break;
  }
  return releases;
}

async function releaseVersions(appRoot) {
  try {
    const entries = await fs.readdir(path.join(appRoot, "releases"), {withFileTypes: true});
    return new Set(entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name).filter((name) => VERSION.test(name)));
  } catch {
    return new Set();
  }
}

async function main() {
  const upstream = JSON.parse(await fs.readFile(path.join(root, "upstream.json"), "utf8"));
  let changed = 0;
  for (const [appId, config] of Object.entries(upstream.apps ?? {})) {
    const source = config?.source;
    if (!source || source.type !== "github-release" || !source.repository) continue;
    const appRoot = path.join(root, "apps", appId);
    const listingPath = path.join(appRoot, "listing.json");
    let listing;
    try {
      listing = JSON.parse(await fs.readFile(listingPath, "utf8"));
    } catch {
      continue;
    }
    const versions = await releaseVersions(appRoot);
    if (versions.size === 0) continue;

    const pattern = source.tagPattern ? new RegExp(source.tagPattern) : null;
    const releases = await releasesFor(source.repository);
    const dates = {...(listing.releaseDates && typeof listing.releaseDates === "object" ? listing.releaseDates : {})};
    for (const release of releases) {
      if (!release || release.draft === true || release.prerelease === true) continue;
      const tag = typeof release.tag_name === "string" ? release.tag_name : "";
      if (!tag || (pattern && !pattern.test(tag))) continue;
      let version;
      try {
        version = normalizeTagVersion(tag, source.versionSuffix ?? "");
      } catch {
        continue;
      }
      if (!versions.has(version) || typeof release.published_at !== "string") continue;
      if (!/^\d{4}-\d{2}-\d{2}/.test(release.published_at)) continue;
      dates[version] = release.published_at.slice(0, 10);
    }

    const next = {...listing, releaseDates: dates};
    const before = JSON.stringify(listing.releaseDates ?? {});
    const after = JSON.stringify(dates);
    if (before === after) {
      console.log(`- ${appId}: already current`);
      continue;
    }
    changed += 1;
    console.log(`- ${appId}: ${Object.keys(dates).length} dates`);
    if (write) {
      await fs.writeFile(listingPath, `${JSON.stringify(next, null, 2)}\n`);
    }
  }
  console.log(write ? `Updated ${changed} listing(s).` : `Would update ${changed} listing(s); pass --write to apply.`);
}

main().catch((error) => {
  console.error(`backfill-release-dates: ${error.message}`);
  process.exit(1);
});
