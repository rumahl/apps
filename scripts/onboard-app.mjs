#!/usr/bin/env node
/**
 * Builds a complete, reviewable app submission from a new-app issue.
 *
 * The submission issue only needs a GitHub repository (and optional hints).
 * This script resolves the latest stable release and container image, derives
 * the app id, listing, manifest, icon and signed first release, and adds the
 * upstream entry so later releases update automatically. It never merges; the
 * created pull request must be tested and approved by a maintainer.
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {readJson, writeJson} from "./lib/util.mjs";
import {inspectImage, resolveTagDigest} from "./lib/registry.mjs";
import {releaseNotes, signManifest} from "./lib/release.mjs";
import {parseImageRepository} from "./lib/upstream.mjs";
import {
  buildListing,
  buildManifestTemplate,
  buildUpstreamEntry,
  categoriesFromMetadata,
  chooseWebPort,
  deriveAppId,
  normalizeOnboardVersion,
  parseImageReference,
  readmeExcerpt,
  tagTemplateFor,
  titleFromRepo,
  versionTagCandidates,
  volumesFromImageConfig,
} from "./lib/onboard.mjs";
import {parseCategories} from "./submission.mjs";

const root = process.cwd();
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
const apiBase = (process.env.RUMAHL_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
const curatedKey = process.env.CURATED_SIGNING_KEY || "";
const curatedKeyId = process.env.CURATED_KEY_ID || "rumahl-curated-2026-1";
const issueAuthor = (process.env.ISSUE_AUTHOR || "community").trim().slice(0, 256) || "community";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

class OnboardError extends Error {
  constructor(message) {
    super(message);
    this.name = "OnboardError";
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function githubFetch(pathname, {accept, bearer}) {
  return fetch(`${apiBase}${pathname}`, {
    headers: {
      accept,
      ...(bearer ? {authorization: `Bearer ${bearer}`} : {}),
      "user-agent": "rumahl-apps-onboarding",
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.timeout(30_000),
  });
}

async function githubRequest(pathname, {accept = "application/vnd.github+json", binary = false} = {}) {
  let last = "";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let response;
    try {
      response = await githubFetch(pathname, {accept, bearer: token});
    } catch (error) {
      last = error.message;
      if (attempt < 4) await sleep(attempt * 2_000);
      continue;
    }
    // An installation token scoped to rumahl/apps may not see a public
    // upstream repository. Retry public metadata anonymously before giving up.
    if (response.status === 404 && token) {
      try {
        const anonymous = await githubFetch(pathname, {accept, bearer: ""});
        if (anonymous.ok) return binary ? Buffer.from(await anonymous.arrayBuffer()) : anonymous.json();
        if (anonymous.status !== 404) {
          response = anonymous;
        } else {
          return null;
        }
      } catch {
        return null;
      }
    } else if (response.status === 404) {
      return null;
    }
    if (response.ok) return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
    last = `HTTP ${response.status}`;
    if (response.status !== 429 && response.status < 500) break;
    if (attempt < 4) await sleep(attempt * 2_000);
  }
  throw new OnboardError(`GitHub request failed (${last || "invalid response"}).`);
}

async function githubJson(pathname) {
  return githubRequest(pathname);
}

async function githubText(pathname) {
  const value = await githubRequest(pathname, {accept: "application/vnd.github.raw+json", binary: true});
  return value ? value.toString("utf8") : "";
}

async function githubBytes(pathname) {
  return githubRequest(pathname, {accept: "application/vnd.github.raw+json", binary: true});
}

function encodedPath(value) {
  return value.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

async function contents(repository, pathname, ref) {
  const suffix = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const route = `/repos/${repository}/contents${pathname ? `/${encodedPath(pathname)}` : ""}${suffix}`;
  try {
    return await githubJson(route);
  } catch {
    return null;
  }
}

async function repositoryRelease(repository, requestedVersion) {
  const releases = await githubJson(`/repos/${repository}/releases?per_page=100`).catch(() => null);
  const stable = Array.isArray(releases)
    ? releases.filter((release) => release && release.draft !== true && release.prerelease !== true)
    : [];
  let version = requestedVersion ? normalizeOnboardVersion(requestedVersion) : "";
  if (requestedVersion && !version) throw new OnboardError("Version must look like 1.2.3.");
  let release = null;
  if (version) {
    release = stable.find((entry) => normalizeOnboardVersion(entry.tag_name) === version) ?? null;
  } else {
    release = stable.find((entry) => normalizeOnboardVersion(entry.tag_name)) ?? null;
    if (release) version = normalizeOnboardVersion(release.tag_name);
  }
  let tagName = typeof release?.tag_name === "string" ? release.tag_name : "";
  if (!release) {
    const tags = await githubJson(`/repos/${repository}/tags?per_page=100`).catch(() => null);
    const tag = Array.isArray(tags)
      ? tags.find((entry) => {
        const candidate = normalizeOnboardVersion(entry?.name);
        return candidate && (!version || candidate === version);
      })
      : null;
    if (tag) {
      tagName = String(tag.name);
      if (!version) version = normalizeOnboardVersion(tag.name);
    }
  }
  if (!version) {
    throw new OnboardError("No stable release tag was found. Add a Version to the issue or publish a GitHub release first.");
  }
  return {
    version,
    tagName: tagName || version,
    notes: releaseNotes(release?.body),
    date: typeof release?.published_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(release.published_at)
      ? release.published_at.slice(0, 10)
      : "",
    url: typeof release?.html_url === "string" && release.html_url.startsWith("https://") ? release.html_url : "",
  };
}

function canonicalImageRepository(reference) {
  const parsed = parseImageRepository(reference.toLowerCase());
  if (parsed.registry !== "docker.io" && parsed.registry !== "ghcr.io") {
    throw new OnboardError(`The container image registry ${parsed.registry} is not supported; use Docker Hub or GHCR.`);
  }
  return parsed.registry === "docker.io" ? `docker.io/${parsed.repository}` : `${parsed.registry}/${parsed.repository}`;
}

async function resolveImage(owner, repositoryName, requestedImage, versionInfo, warnings) {
  const explicit = parseImageReference(requestedImage);
  let candidates;
  let tags;
  if (explicit) {
    let canonical;
    try {
      canonical = canonicalImageRepository(explicit.repository);
    } catch {
      throw new OnboardError("The container image must be an OCI reference such as ghcr.io/owner/app or docker.io/owner/app.");
    }
    candidates = [canonical];
    tags = explicit.tag ? [explicit.tag] : [...versionTagCandidates(versionInfo.version), ...(versionInfo.tagName ? [versionInfo.tagName] : []), "latest"];
  } else {
    const lowerOwner = owner.toLowerCase();
    const lowerRepo = repositoryName.toLowerCase();
    candidates = [
      `ghcr.io/${lowerOwner}/${lowerRepo}`,
      `docker.io/${lowerOwner}/${lowerRepo}`,
      `docker.io/library/${lowerRepo}`,
    ];
    tags = [...new Set([
      ...versionTagCandidates(versionInfo.version),
      ...(versionInfo.tagName ? [versionInfo.tagName] : []),
      "latest",
    ])];
  }
  let lastError = null;
  for (const tag of [...new Set(tags)]) {
    for (const candidate of candidates) {
      try {
        const digest = await resolveTagDigest(candidate, tag);
        const template = tagTemplateFor(tag, versionInfo.version);
        if (!template.includes("{version}")) {
          warnings.push(`The image tag "${tag}" is not derived from the release version (updater template "${template}"); check the image tag template in upstream.json when future releases use another tag.`);
        }
        return {repository: candidate, tag, digest, template};
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw new OnboardError(
    `No container image was found for ${versionInfo.version} in ${candidates.join(", ")} (tried ${tags.join(", ")}). ` +
    `Add the Container image field (for example ghcr.io/owner/app) or publish the matching image tag. ${lastError?.message ?? ""}`.trim(),
  );
}

function scoreIcon(entry) {
  const name = entry.name.toLowerCase();
  const base = name.replace(/\.[a-z0-9]+$/, "");
  let score = 0;
  if (base === "icon" || base === "app-icon" || base === "appicon") score += 10;
  if (base === "logo") score += 8;
  if (base.includes("icon")) score += 5;
  if (base.includes("logo")) score += 4;
  if (entry.directory === "") score += 2;
  if (entry.directory === "assets" || entry.directory === "public") score += 2;
  return score;
}

async function discoverMedia(repository, branch) {
  const directories = ["", "assets", "public", "static", ".github", "screenshots", "docs"];
  const icons = [];
  const screenshots = [];
  const seen = new Set();
  for (const directory of directories) {
    const listing = await contents(repository, directory, branch);
    if (!Array.isArray(listing)) continue;
    for (const entry of listing) {
      if (!entry || entry.type !== "file" || typeof entry.name !== "string" || typeof entry.path !== "string") continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(extension)) continue;
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      if (Number(entry.size) > MAX_MEDIA_BYTES) continue;
      const name = entry.name.toLowerCase();
      const isIcon = name.replace(/\.[a-z0-9]+$/, "").match(/^(icon|appicon|app-icon|logo|.*-icon|icon-.*|favicon.*)$/);
      if (isIcon) {
        icons.push({...entry, directory});
        continue;
      }
      if (directory === "screenshots" || /(?:screenshot|screen|demo|preview)/i.test(entry.name)) {
        screenshots.push({...entry, directory});
      }
    }
  }
  icons.sort((left, right) => scoreIcon(right) - scoreIcon(left));
  return {icons, screenshots: screenshots.slice(0, 4)};
}

async function downloadMedia(repository, entry, branch) {
  const route = `/repos/${repository}/contents/${encodedPath(entry.path)}${branch ? `?ref=${encodeURIComponent(branch)}` : ""}`;
  const bytes = await githubBytes(route);
  if (!bytes || bytes.length === 0 || bytes.length > MAX_MEDIA_BYTES) return null;
  return bytes;
}

async function main() {
  const plan = await readJson(path.join(root, "plan.json"));
  if (!plan || plan.kind !== "app" || plan.action !== "onboard") {
    throw new OnboardError("This issue is not a new-app onboarding plan.");
  }
  const fields = plan.fields ?? {};
  const repository = plan.repository;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository || "")) {
    throw new OnboardError("The GitHub repository is missing or invalid.");
  }
  const [owner, repositoryName] = repository.split("/");
  const appId = String(plan.appId || fields.appId || deriveAppId(repository)).trim();
  if (!appId) throw new OnboardError("Could not derive an app ID; add the App ID field.");
  if (!curatedKey) throw new OnboardError("Signing key is not configured for the submission workflow.");
  if (await fs.access(path.join(root, "apps", appId)).then(() => true).catch(() => false)) {
    throw new OnboardError(`apps/${appId} already exists; use an update or choose another App ID.`);
  }
  const upstreamPath = path.join(root, "upstream.json");
  const upstream = await readJson(upstreamPath);
  upstream.apps = upstream.apps && typeof upstream.apps === "object" ? upstream.apps : {};
  if (upstream.apps[appId]) throw new OnboardError(`upstream.json already contains ${appId}.`);
  const duplicateRepo = Object.entries(upstream.apps).find(([, entry]) =>
    typeof entry?.source?.repository === "string"
    && entry.source.repository.toLowerCase() === repository.toLowerCase());
  if (duplicateRepo) {
    throw new OnboardError(`${repository} is already listed as ${duplicateRepo[0]} and updates automatically from upstream. Open an update for that app instead of a new submission.`);
  }

  const metadata = await githubJson(`/repos/${repository}`);
  if (!metadata) throw new OnboardError(`The repository ${repository} is not public or could not be read.`);
  const ownerProfile = await githubJson(`/users/${encodeURIComponent(owner)}`).catch(() => null);
  const branch = typeof metadata.default_branch === "string" ? metadata.default_branch : "main";
  let readme = "";
  try {
    readme = await githubText(`/repos/${repository}/readme`);
  } catch {
    readme = "";
  }

  const versionInfo = await repositoryRelease(repository, String(fields.version ?? "").trim());
  const warnings = [];
  const image = await resolveImage(owner, repositoryName, String(fields.image ?? "").trim(), versionInfo, warnings);

  let imageConfig = null;
  try {
    const inspected = await inspectImage(image.repository, image.digest);
    imageConfig = inspected.configs["linux/amd64"]?.config
      ?? Object.values(inspected.configs)[0]?.config
      ?? null;
  } catch (error) {
    warnings.push(`The image config could not be inspected (${error.message}); the endpoint port and volumes need review.`);
  }
  const detectedPort = chooseWebPort(imageConfig);
  const port = detectedPort ?? 80;
  if (!detectedPort) warnings.push("The image does not declare an exposed port; the HTTP endpoint defaults to 80 and needs review.");
  const volumes = volumesFromImageConfig(imageConfig);

  const title = (String(fields.title ?? "").trim() || titleFromRepo(repositoryName) || repositoryName).slice(0, 120);
  const summarySource = String(fields.summary ?? "").trim()
    || String(metadata.description ?? "").trim()
    || `${title} for rumahl OS.`;
  const summary = summarySource.length > 600 ? `${summarySource.slice(0, 599)}…` : summarySource;
  const descriptionSource = String(fields.description ?? "").trim()
    || readmeExcerpt(readme, 1200)
    || summary;
  const description = descriptionSource.slice(0, 12000);
  const requestedCategories = parseCategories(String(fields.categories ?? ""))
    .map((category) => category.slice(0, 48))
    .slice(0, 6);
  const categories = requestedCategories.length
    ? requestedCategories
    : categoriesFromMetadata({
      topics: Array.isArray(metadata.topics) ? metadata.topics : [],
      description: `${metadata.description ?? ""} ${summary} ${description}`,
      language: metadata.language ?? "",
    });
  const searchTags = [...new Set(
    (Array.isArray(metadata.topics) ? metadata.topics : [])
      .filter((tag) => typeof tag === "string")
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0 && tag.length <= 48),
  )].slice(0, 16);
  const source = typeof metadata.homepage === "string" && /^https:\/\//i.test(metadata.homepage)
    ? metadata.homepage
    : typeof metadata.html_url === "string" && /^https:\/\//i.test(metadata.html_url)
      ? metadata.html_url
      : `https://github.com/${repository}`;
  const developer = (String(fields.developer ?? "").trim()
    || (typeof ownerProfile?.name === "string" ? ownerProfile.name.trim() : "")
    || (typeof ownerProfile?.login === "string" ? ownerProfile.login.trim() : "")
    || owner).slice(0, 256);
  const license = typeof metadata.license?.spdx_id === "string" && metadata.license.spdx_id !== "NOASSERTION"
    ? metadata.license.spdx_id
    : "";

  const appRoot = path.join(root, "apps", appId);
  const assetsRoot = path.join(appRoot, "assets");
  await fs.mkdir(assetsRoot, {recursive: true});

  const media = await discoverMedia(repository, branch);
  let iconPath = "";
  let iconSource = "template";
  for (const candidate of media.icons.slice(0, 4)) {
    try {
      const bytes = await downloadMedia(repository, candidate, branch);
      if (!bytes) continue;
      const extension = path.extname(candidate.name).toLowerCase();
      const filename = `icon${extension}`;
      await fs.writeFile(path.join(assetsRoot, filename), bytes);
      iconPath = `assets/${filename}`;
      iconSource = `repository:${candidate.path}`;
      break;
    } catch {
      // Try the next candidate or the template icon.
    }
  }
  if (!iconPath) {
    warnings.push("No raster icon was found in the repository; the placeholder icon was used. Replace assets/icon.png with a real app icon before merge.");
    const templateIcon = path.join(root, "templates", "app", "icon.png");
    try {
      const bytes = await fs.readFile(templateIcon);
      await fs.writeFile(path.join(assetsRoot, "icon.png"), bytes);
      iconPath = "assets/icon.png";
    } catch {
      throw new OnboardError("The repository icon could not be downloaded and templates/app/icon.png is missing.");
    }
  }
  const screenshotPaths = [];
  for (const [index, candidate] of media.screenshots.entries()) {
    try {
      const bytes = await downloadMedia(repository, candidate, branch);
      if (!bytes) continue;
      const extension = path.extname(candidate.name).toLowerCase();
      const filename = `screenshot-${index + 1}${extension}`;
      await fs.writeFile(path.join(assetsRoot, filename), bytes);
      screenshotPaths.push(`assets/${filename}`);
      if (screenshotPaths.length >= 4) break;
    } catch {
      // Screenshots are optional.
    }
  }
  if (screenshotPaths.length === 0) {
    warnings.push("No screenshots were found in the repository; add real screenshots under apps/<id>/assets/ before merge so the listing is complete.");
  }

  const imageRef = `${image.repository}@${image.digest}`;
  const manifestTemplate = buildManifestTemplate({
    appId, title, version: versionInfo.version, image: imageRef, port, volumes,
  });
  const listing = buildListing({
    appId, title, summary, description, version: versionInfo.version, categories,
    icon: iconPath, screenshots: screenshotPaths, source, developer, submittedBy: issueAuthor,
    license, releaseNotes: versionInfo.notes, releaseDate: versionInfo.date, releaseUrl: versionInfo.url,
    searchTags,
  });
  await writeJson(path.join(appRoot, "listing.json"), listing);
  await writeJson(path.join(appRoot, "manifest.template.json"), manifestTemplate);

  const releaseRoot = path.join(appRoot, "releases", versionInfo.version);
  await fs.mkdir(releaseRoot, {recursive: true});
  const manifestBytes = Buffer.from(JSON.stringify({...manifestTemplate, files: []}), "utf8");
  const envelope = signManifest(manifestBytes, curatedKey, curatedKeyId);
  await fs.writeFile(path.join(releaseRoot, "package.json"), manifestBytes);
  await writeJson(path.join(releaseRoot, "package.sig.json"), envelope);

  upstream.apps[appId] = buildUpstreamEntry({
    repository,
    version: versionInfo.version,
    tagName: versionInfo.tagName,
    imageRepository: image.repository,
    tagTemplate: image.template,
  });
  await writeJson(upstreamPath, upstream);

  const submitterTesting = String(fields.testing ?? "").trim().replace(/\s+/g, " ").slice(0, 1000);
  const report = [
    "<!-- rumahl-onboard-bot -->",
    "## Automated app preparation",
    "",
    `- **App ID:** \`${appId}\``,
    `- **Version:** \`${versionInfo.version}\``,
    `- **Upstream:** \`${repository}\``,
    `- **Image:** \`${imageRef}\` (updater tag \`${image.template}\`)`,
    `- **HTTP endpoint:** port \`${port}\``,
    `- **Volumes:** ${volumes.length ? volumes.map((volume) => `\`${volume.path}\``).join(", ") : "none detected"}`,
    `- **Categories:** ${categories.join(", ")}`,
    `- **Icon:** ${iconSource}`,
    `- **Screenshots:** ${screenshotPaths.length ? `${screenshotPaths.length} from the repository` : "none found; optional"}`,
    "- **Automatic updates:** added to `upstream.json`",
    ...(submitterTesting ? [`- **Submitter test notes:** ${submitterTesting}`] : []),
    ...(fields.developerGithub ? [`- **Developer GitHub:** \`${String(fields.developerGithub).trim().slice(0, 64)}\``] : []),
    ...(fields.developerOrg ? [`- **Developer organization:** \`${String(fields.developerOrg).trim().slice(0, 64)}\``] : []),
    "",
    ...(warnings.length ? ["### Notes", ...warnings.map((item) => `- ${item}`), ""] : []),
    "### What the reviewer still checks",
    "",
    "- Install the app on rumahl OS and test launch, the primary flow, permissions and uninstall.",
    "- Confirm the port, volumes, environment, icon and screenshots are accurate.",
    "- A maintainer comments `/approve-new-app <head-sha>` on the pull request after testing and approval.",
    "- The bot never merges the pull request.",
  ].join("\n");
  await fs.writeFile(path.join(root, "onboard.md"), `${report}\n`);
  if (process.env.GITHUB_OUTPUT) {
    await fs.appendFile(process.env.GITHUB_OUTPUT, `app=${appId}\nversion=${versionInfo.version}\ntitle=${title.replace(/\n/g, " ")}\n`);
  }
  console.log(`Prepared ${appId} ${versionInfo.version} from ${repository} with ${imageRef}.`);
  console.log(`Wrote apps/${appId} and updated upstream.json.`);
}

try {
  await main();
} catch (error) {
  const message = error instanceof OnboardError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error);
  try {
    await fs.writeFile(path.join(root, "onboard-error.md"), `<!-- rumahl-onboard-bot -->\n## Automated preparation could not finish\n\n${message}\n\nUpdate this issue with the missing details and the bot runs again.\n`);
  } catch {
    // Ignore writing errors; the workflow still fails visibly.
  }
  console.error(`onboard-app: ${message}`);
  process.exit(1);
}
