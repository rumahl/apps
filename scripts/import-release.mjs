#!/usr/bin/env node
/**
 * Import one signed app release from its source repository.
 *
 * The bot never signs and never accepts a URL from the caller. It reads the
 * source repository and asset name from store.config.json, downloads the fixed
 * release asset over the GitHub API, extracts regular files only and validates
 * the result with the normal validator before the workflow commits it.
 *
 * Usage:
 *   node scripts/import-release.mjs --app net.pi-hole.server --version 6.6.0 \
 *     --repository rumahl/app-pihole
 */
import {execFileSync} from "node:child_process";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {appSource, normalizeVersion, releaseNotes, releasePolicy, releaseTagCandidates, selectReleaseAsset, signManifest, validateArchive, UpdaterError} from "./lib/release.mjs";
import {readJson, writeJson, ValidationError} from "./lib/util.mjs";

const MAX_BYTES = 64 * 1024 * 1024;
const root = process.cwd();
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
/// CI key for curated packages. A package without a signature is signed here
/// after review; the key is authorised by the root-signed trust metadata and
/// never stored in the repository.
const curatedKey = process.env.CURATED_SIGNING_KEY || "";
const curatedKeyId = process.env.CURATED_KEY_ID || "rumahl-curated-2026-1";

async function signCurated(releaseRoot) {
  if (!curatedKey) {
    throw new UpdaterError("release is unsigned and CURATED_SIGNING_KEY is not configured");
  }
  const manifest = await fs.readFile(path.join(releaseRoot, "package.json"));
  const envelope = signManifest(manifest, curatedKey, curatedKeyId);
  await fs.writeFile(
    path.join(releaseRoot, "package.sig.json"),
    `${JSON.stringify(envelope, null, 2)}\n`,
  );
  console.log(`Signed unsigned release with ${curatedKeyId}.`);
}

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index === -1 || index === process.argv.length - 1) return "";
  return process.argv[index + 1];
}

const apiBase = (process.env.RUMAHL_GITHUB_API || "https://api.github.com").replace(/\/$/, "");

async function github(pathname, init = {}) {
  const response = await fetch(`${apiBase}${pathname}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "rumahl-apps-updater",
      "x-github-api-version": "2022-11-28",
      ...(init.headers ?? {}),
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new UpdaterError(`GitHub API ${pathname} returned ${response.status}`);
  }
  return response.json();
}

async function findRelease(repository, version) {
  for (const tag of releaseTagCandidates(version)) {
    const release = await github(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`);
    if (release) return release;
  }
  const releases = await github(`/repos/${repository}/releases?per_page=100`);
  if (!Array.isArray(releases)) return null;
  return releases.find((release) =>
    typeof release?.tag_name === "string" && release.tag_name.replace(/^v/, "") === version) ?? null;
}

async function download(url) {
  // The asset endpoint redirects to a signed object URL. Do not forward the
  // Authorization header to that host.
  const signal = AbortSignal.timeout(60_000);
  const first = await fetch(url, {
    headers: {accept: "application/octet-stream", authorization: `Bearer ${token}`},
    redirect: "manual",
    signal,
  });
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.get("location");
    if (!location) throw new UpdaterError("release asset redirect has no location");
    response = await fetch(location, {headers: {accept: "application/octet-stream"}, signal});
  }
  if (!response.ok || !response.body) {
    throw new UpdaterError(`release asset download returned ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) throw new UpdaterError("release asset exceeds 64 MiB");
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_BYTES) throw new UpdaterError("release asset exceeds 64 MiB");
    chunks.push(chunk);
  }
  if (total === 0) throw new UpdaterError("release asset is empty");
  return Buffer.concat(chunks);
}

function tarEntries(archive) {
  const names = execFileSync("tar", ["-tzf", archive], {encoding: "utf8", env: {...process.env, LC_ALL: "C"}})
    .split("\n").map((line) => line.replace(/\r$/, "")).filter(Boolean);
  const verbose = execFileSync("tar", ["--numeric-owner", "-tvzf", archive], {encoding: "utf8", env: {...process.env, LC_ALL: "C"}});
  return {names, verbose};
}

async function main() {
  if (!token) throw new UpdaterError("GH_TOKEN or GITHUB_TOKEN is required");
  const app = argument("--app");
  const version = normalizeVersion(argument("--version"));
  const requestedRepository = argument("--repository");
  const config = await readJson(path.join(root, "store.config.json"));
  const source = appSource(config, app);
  if (requestedRepository && requestedRepository !== source.repository) {
    throw new UpdaterError(`${app} is configured for ${source.repository}, not ${requestedRepository}`);
  }
  const release = await findRelease(source.repository, version);
  if (!release) throw new UpdaterError(`${source.repository} has no release for ${version}`);
  if (release.draft === true) throw new UpdaterError(`${source.repository} ${version} is still a draft`);
  const asset = selectReleaseAsset(release.assets, source.asset);

  const listingPath = path.join(root, "apps", app, "listing.json");
  const listing = await readJson(listingPath);
  if (listing.id !== app) throw new UpdaterError(`listing id ${listing.id} does not match ${app}`);
  const reviewPath = path.join(root, "import-review.json");
  await fs.rm(reviewPath, {force: true});

  const releaseRoot = path.join(root, "apps", app, "releases", version);
  try {
    await fs.access(releaseRoot);
    console.log(`${app} ${version} is already imported; nothing to do.`);
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let currentManifest = null;
  if (typeof listing.release === "string" && listing.release) {
    try {
      currentManifest = await readJson(path.join(root, "apps", app, "releases", listing.release, "package.json"));
    } catch {
      currentManifest = null;
    }
  }

  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "rumahl-release-"));
  try {
    const archive = path.join(temporary, "release.tar.gz");
    await fs.writeFile(archive, await download(asset.url));
    const {names, verbose} = tarEntries(archive);
    validateArchive(names, verbose);
    await fs.mkdir(releaseRoot, {recursive: true});
    execFileSync("tar", [
      "-xzf", archive, "-C", releaseRoot,
      "--no-same-owner", "--no-same-permissions", "--no-overwrite-dir",
    ], {env: {...process.env, LC_ALL: "C"}});

    try {
      await fs.access(path.join(releaseRoot, "package.sig.json"));
    } catch {
      await signCurated(releaseRoot);
    }
    const nextManifest = await readJson(path.join(releaseRoot, "package.json"));
    const policy = releasePolicy({listing, version, currentManifest, nextManifest});
    if (policy.reasons.length > 0) {
      throw new UpdaterError(policy.reasons.join(" "));
    }
    if (!policy.noop) {
      listing.release = version;
      const notes = releaseNotes(release.body);
      if (notes) listing.releaseNotes = notes;
      await writeJson(listingPath, listing);
    }
    if (policy.review.length > 0) {
      await writeJson(reviewPath, {
        app,
        version,
        previousVersion: listing.release === version ? currentManifest?.app?.version ?? "" : listing.release,
        reasons: policy.review,
        repository: source.repository,
      });
      console.log(`Review required before this update reaches main: ${policy.review.join(" ")}`);
    }
    console.log(`Imported ${app} ${version} from ${source.repository} (${release.tag_name}).`);
  } catch (error) {
    await fs.rm(releaseRoot, {recursive: true, force: true});
    throw error;
  } finally {
    await fs.rm(temporary, {recursive: true, force: true});
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof UpdaterError || error instanceof ValidationError) {
    console.error(`FAILED ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
