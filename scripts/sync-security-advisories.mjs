#!/usr/bin/env node
/**
 * Keeps the catalog's security advisories in step with GitHub.
 *
 * For every app with a GitHub repository, this reads the repository's
 * published security advisories and rewrites the advisory ranges in
 * apps/<id>/listing.json. Fix versions come from `patched_versions`, from a
 * release the updater already marked as a security fix, or from an existing
 * entry. The catalog is rebuilt and signed by the workflow afterwards.
 *
 * Usage:
 *   GITHUB_TOKEN=... node scripts/sync-security-advisories.mjs [--app id] [--check]
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {advisoryFromGithub, affectsRelease, mergeSecurityAdvisories} from "./lib/security-advisories.mjs";

const root = process.cwd();
const args = process.argv.slice(2);
const check = args.includes("--check");
const appFilter = args.includes("--app") ? args[args.indexOf("--app") + 1] ?? "" : "";
const token = process.env.GITHUB_TOKEN || "";

async function publishedVersions(appId) {
  try {
    const entries = await fs.readdir(path.join(root, "apps", appId, "releases"), {withFileTypes: true});
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function publishedFixes(listing) {
  const fixes = new Map();
  for (const [version, value] of Object.entries(listing.securityReleases ?? {})) {
    const advisory = typeof value?.advisory === "string" ? value.advisory : "";
    if (!advisory) continue;
    if (!fixes.has(advisory)) fixes.set(advisory, []);
    fixes.get(advisory).push(version);
  }
  return fixes;
}

async function githubAdvisories(repository) {
  const response = await fetch(
    `https://api.github.com/repos/${repository}/security-advisories?state=published&per_page=100`,
    {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "rumahl-apps-security-sync",
        ...(token ? {authorization: `Bearer ${token}`} : {}),
      },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) {
    throw new Error(`${repository}: GitHub returned HTTP ${response.status}`);
  }
  const body = await response.json();
  if (!Array.isArray(body)) throw new Error(`${repository}: GitHub returned an invalid advisory list`);
  return body;
}

function repositoryFor(entry) {
  if (typeof entry.securityRepository === "string" && entry.securityRepository.trim()) {
    return entry.securityRepository.trim();
  }
  if (entry.source?.type === "github-release" && typeof entry.source.repository === "string") {
    return entry.source.repository;
  }
  return "";
}

const config = JSON.parse(await fs.readFile(path.join(root, "upstream.json"), "utf8"));
let fetched = 0;
let changed = 0;
let failed = 0;
let added = 0;

for (const [appId, entry] of Object.entries(config.apps ?? {})) {
  if (entry?.enabled === false) continue;
  if (appFilter && appId !== appFilter) continue;
  const repository = repositoryFor(entry);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) continue;
  const listingPath = path.join(root, "apps", appId, "listing.json");
  let listing;
  try {
    listing = JSON.parse(await fs.readFile(listingPath, "utf8"));
  } catch {
    continue;
  }

  let advisories;
  try {
    advisories = await githubAdvisories(repository);
  } catch (error) {
    console.warn(`- ${appId}: ${error.message}`);
    failed += 1;
    continue;
  }
  fetched += 1;
  const existing = Array.isArray(listing.securityAdvisories) ? listing.securityAdvisories : [];
  const fixesByAdvisory = publishedFixes(listing);
  const imageHints = [...new Set(Object.values(entry.images ?? {})
    .map((image) => String(image?.repository ?? "").split("/").at(-1) ?? "")
    .map((name) => name.toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter(Boolean))];
  const versions = await publishedVersions(appId);
  const incoming = [];
  for (const raw of advisories) {
    const cve = typeof raw?.cve_id === "string" ? raw.cve_id : "";
    const ghsa = typeof raw?.ghsa_id === "string" ? raw.ghsa_id : "";
    const current = existing.find((item) =>
      item.id === cve || item.id === ghsa
      || (cve && item.url?.endsWith(cve))
      || (ghsa && item.url?.includes(ghsa))) ?? null;
    const fixes = [
      ...(fixesByAdvisory.get(cve) ?? []),
      ...(fixesByAdvisory.get(ghsa) ?? []),
    ];
    const advisory = advisoryFromGithub(raw, {existing: current, publishedFixes: fixes, packageHints: imageHints});
    if (!advisory) continue;
    if (versions.length && !versions.some((version) => affectsRelease(version, advisory))) continue;
    incoming.push(advisory);
  }

  const merged = mergeSecurityAdvisories(existing, incoming);
  if (JSON.stringify(merged) === JSON.stringify(existing)) continue;
  added += merged.length - existing.length;
  changed += 1;
  console.log(`- ${appId}: ${existing.length} -> ${merged.length} advisory(ies) from ${repository}`);
  if (!check) {
    await fs.writeFile(listingPath, `${JSON.stringify({...listing, securityAdvisories: merged}, null, 2)}\n`);
  }
}

console.log(`${check ? "Checked" : "Synced"} ${fetched} repositor${fetched === 1 ? "y" : "ies"}; ${changed} listing(s) changed, ${added} net new advisory(ies)${failed ? `, ${failed} request(s) failed` : ""}.`);
if (check) console.log("Check only; no files written.");
