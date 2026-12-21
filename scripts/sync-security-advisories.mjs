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
import {advisoryFromGithub, advisoryFromHomeAssistantAlert, advisoryRelevantTo, mergeSecurityAdvisories} from "./lib/security-advisories.mjs";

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

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function nextLink(header) {
  const match = /<([^>]+)>;\s*rel="next"/.exec(header ?? "");
  return match?.[1] ?? "";
}

async function githubPage(repository, url) {
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "rumahl-apps-security-sync",
    ...(token ? {authorization: `Bearer ${token}`} : {}),
  };
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {headers, signal: AbortSignal.timeout(30_000)});
      if (response.status === 404) return {body: [], next: ""};
      if (response.ok) {
        const body = await response.json();
        if (!Array.isArray(body)) throw new Error("invalid advisory list");
        // GitHub paginates this endpoint with a cursor in the Link header.
        // A plain ?page= parameter is ignored and would repeat the first page.
        const next = nextLink(response.headers.get("link"));
        return {body, next: next.startsWith("https://api.github.com/") ? next : ""};
      }
      last = `HTTP ${response.status}`;
      if (response.status !== 403 && response.status !== 429 && response.status < 500) break;
    } catch (error) {
      last = error.message;
    }
    if (attempt < 3) await sleep(attempt * 2_000);
  }
  throw new Error(`${repository}: GitHub returned ${last || "an invalid response"}`);
}

async function githubAdvisories(repository) {
  const advisories = [];
  const seen = new Set();
  let url = `https://api.github.com/repos/${repository}/security-advisories?state=published&per_page=100`;
  for (let page = 1; page <= 20 && url; page += 1) {
    const {body, next} = await githubPage(repository, url);
    for (const advisory of body) {
      const key = advisory?.ghsa_id || advisory?.cve_id || `${advisory?.summary ?? ""}|${advisory?.published_at ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      advisories.push(advisory);
    }
    url = next;
  }
  return advisories;
}

async function fetchTextWithRetry(url, headers = {}) {
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {headers, signal: AbortSignal.timeout(30_000)});
      if (response.ok) return await response.text();
      last = `HTTP ${response.status}`;
      if (response.status !== 403 && response.status !== 429 && response.status < 500) break;
    } catch (error) {
      last = error.message;
    }
    if (attempt < 3) await sleep(attempt * 2_000);
  }
  throw new Error(`${url} returned ${last || "an invalid response"}`);
}

async function homeAssistantAlerts(entry) {
  const feed = entry.securityFeed;
  if (feed?.type !== "home-assistant-alerts") return [];
  const url = typeof feed.url === "string" ? feed.url : "https://alerts.home-assistant.io/alerts.json";
  const sourceBase = typeof feed.sourceBase === "string"
    ? feed.sourceBase.replace(/\/$/, "")
    : "https://raw.githubusercontent.com/home-assistant/alerts.home-assistant.io/master/alerts";
  const alerts = JSON.parse(await fetchTextWithRetry(url));
  if (!Array.isArray(alerts)) throw new Error("Home Assistant alerts feed is invalid");
  const advisories = [];
  for (const alert of alerts) {
    if (!alert?.filename || !alert.homeassistant || typeof alert.filename !== "string") continue;
    const integrations = Array.isArray(alert.integrations) ? alert.integrations : [];
    if (integrations.length && !integrations.some((item) => item?.package === "homeassistant")) continue;
    const filename = alert.filename.replace(/\.markdown$/i, ".md");
    const body = await fetchTextWithRetry(`${sourceBase}/${encodeURIComponent(filename)}`);
    const advisory = advisoryFromHomeAssistantAlert(alert, body);
    if (advisory) advisories.push(advisory);
  }
  return advisories;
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
  let alertAdvisories = [];
  try {
    alertAdvisories = await homeAssistantAlerts(entry);
  } catch (error) {
    console.warn(`- ${appId}: ${error.message}`);
    failed += 1;
  }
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
    if (!advisoryRelevantTo(advisory, versions)) continue;
    incoming.push(advisory);
  }
  for (const advisory of alertAdvisories) {
    if (!advisoryRelevantTo(advisory, versions)) continue;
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
// A total API outage must be visible instead of looking like a quiet no-op.
if (fetched === 0 && failed > 0) process.exitCode = 1;
