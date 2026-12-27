/**
 * Submission issue handling for apps and themes.
 *
 * The store's submission forms are GitHub issue forms. This module turns the
 * rendered issue body into a validated plan and a report a maintainer can
 * review. It is deliberately pure: tests run it against fixture bodies, and the
 * workflow only executes a plan it produced here.
 *
 * Nothing in a submission is trusted. The plan only decides whether a release
 * may go through the normal importer and validator; the signed manifest, the
 * trust store and a maintainer review still decide what reaches the catalog.
 * The bot never merges.
 */

import {deriveAppId} from "./lib/onboard.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/// The official store signs curated packages. Submitters never provide a key.
const CURATED_PUBLISHER = "com.rumahl";
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98})\/[A-Za-z0-9_.-]{1,100}$/;
const HTTPS = /^https:\/\/[^\s]+$/i;
const MAX_SUMMARY = 600;
const MAX_CATEGORIES = 6;

const APP_LABELS = {
  "App ID": "appId",
  Developer: "developer",
  "GitHub repository": "repository",
  "Source or package URL": "repository",
  "Container image": "image",
  Version: "version",
  Runtime: "runtime",
  "Display name": "title",
  Summary: "summary",
  Description: "description",
  Categories: "categories",
  "Search tags": "searchTags",
  "What should a reviewer test?": "testing",
  Confirmations: "confirmations",
};

const THEME_LABELS = {
  "Theme ID": "appId",
  Author: "author",
  Version: "version",
  "Source or package URL": "repository",
  Summary: "summary",
  Modes: "modes",
  Confirmations: "confirmations",
};

/** Parses the `### Label` sections GitHub creates from an issue form. */
export function parseIssueForm(body, kind = "app") {
  const labels = kind === "theme" ? THEME_LABELS : APP_LABELS;
  const sections = new Map();
  let current = null;
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = heading[1].trim();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) sections.get(current).push(line);
  }
  const fields = {};
  for (const [label, lines] of sections) {
    const key = labels[label] ?? labels[label.replace(/\s+\(optional\)$/i, "")] ?? label;
    const value = lines.join("\n").trim();
    fields[key] = value === "_No response_" ? "" : value;
  }
  return fields;
}

/** Accepts `owner/repo` or a github.com URL and returns `owner/repo`. */
export function normalizeRepository(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const match = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text);
  if (match) return `${match[1]}/${match[2]}`;
  return REPOSITORY.test(text) ? text : "";
}

/** Uses the supplied app id, a configured repository match, or derives from GitHub. */
export function resolveAppId(fields, config = {}) {
  const supplied = String(fields?.appId ?? "").trim();
  if (supplied) return supplied;
  const repository = normalizeRepository(fields?.repository);
  if (!repository) return "";
  const configured = Object.entries(config?.apps ?? {})
    .find(([, value]) => value && typeof value === "object" && value.repository === repository);
  return configured ? configured[0] : deriveAppId(repository);
}

export function parseCategories(value) {
  return [...new Set(
    String(value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  )];
}

export function parseModes(value) {
  return [...new Set(
    String(value ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  )];
}

/** The form renders confirmations as `- [x] text` lines. */
export function checkedConfirmations(value) {
  return String(value ?? "")
    .split(/\r?\n/)
    .map((line) => /^\s*[-*]\s*\[([xX])\]\s*(.+?)\s*$/.exec(line))
    .filter(Boolean)
    .map((match) => match[2]);
}

function addCheck(checks, label, ok, value = "", state = "") {
  const resolved = state || (ok ? "ok" : "fail");
  checks.push({label, ok: Boolean(ok), state: resolved, value});
  return state ? state !== "fail" : Boolean(ok);
}

function appPlan({fields, config, existingVersions}) {
  const errors = [];
  const warnings = [];
  const checks = [];
  const appId = resolveAppId(fields, config);
  const developer = String(fields.developer ?? "").trim();
  const developerGithub = String(fields.developerGithub ?? "").trim();
  const developerOrg = String(fields.developerOrg ?? "").trim();
  const version = String(fields.version ?? "").trim().replace(/^v/, "");
  const repository = normalizeRepository(fields.repository);
  const image = String(fields.image ?? "").trim();
  const runtime = String(fields.runtime ?? "").trim().toLowerCase() || "container";
  const title = String(fields.title ?? "").trim();
  const summary = String(fields.summary ?? "").trim();
  const description = String(fields.description ?? "").trim();
  const categories = parseCategories(fields.categories);
  const testing = String(fields.testing ?? "").trim();
  const confirmations = checkedConfirmations(fields.confirmations);

  const validAppId = ID.test(appId) && appId.split(".").length >= 2
    && appId.split(".").every((segment) => /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/.test(segment));
  if (!addCheck(checks, "App ID", validAppId, appId)) {
    errors.push("Use a reverse-domain app ID such as io.github.owner.app or fill the App ID field.");
  }
  if (!addCheck(checks, "GitHub repository", Boolean(repository), fields.repository)) {
    errors.push("Use a public GitHub repository (owner/repo or its URL).");
  }
  if (developerGithub && !LOGIN.test(developerGithub)) errors.push("The developer GitHub account is not a valid login.");
  if (developerOrg && !LOGIN.test(developerOrg)) errors.push("The GitHub organization is not a valid login.");
  if (developerGithub || developerOrg) {
    warnings.push("GitHub membership is verified by a maintainer with `node scripts/verify-developer.mjs` and annotated in the listing.");
  }
  if (version && !VERSION.test(version)) errors.push("The version must look like 1.2.3.");
  if (image && /\s/.test(image)) errors.push("The container image reference must not contain spaces.");
  if (!["web", "container", "native"].includes(runtime)) errors.push("Choose a runtime: Web, Container or Native.");
  if (summary.length > MAX_SUMMARY) errors.push(`The summary must stay under ${MAX_SUMMARY} characters.`);
  if (categories.length > MAX_CATEGORIES) errors.push(`Choose at most ${MAX_CATEGORIES} categories.`);
  if (confirmations.length !== 3) errors.push("All three confirmations must be checked.");

  const configured = config?.apps?.[appId];
  const known = Boolean(configured && typeof configured === "object");
  const listed = !known && existingVersions.length > 0;
  if (known) {
    if (!addCheck(checks, "Configured repository", configured.repository === repository, configured.repository)) {
      errors.push(`${appId} is already configured for ${configured.repository}, not ${repository}.`);
    }
    if (!addCheck(checks, "Version", Boolean(version) && VERSION.test(version), version)) {
      errors.push("Version is required when updating an existing app.");
    }
  } else if (listed) {
    errors.push(`${appId} is already listed and updates automatically from its upstream repository. Open an issue only for a manual change or choose a new App ID.`);
  }
  addCheck(checks, "Format", true, known ? "existing app" : listed ? "already listed" : "new app");
  addCheck(checks, "Signing publisher", true, CURATED_PUBLISHER);

  if (version) {
    const isNewVersion = !existingVersions.includes(version);
    if (!addCheck(checks, "New version", isNewVersion, version)) {
      errors.push(`${appId} ${version} is already imported; publish a new version.`);
    }
  } else if (!known) {
    addCheck(checks, "Version", true, "latest release (bot detects)", "ok");
  }

  let action = "blocked";
  if (errors.length === 0) {
    if (known) {
      action = "import";
      warnings.push("The importer and validator still check the signature, every digest and the release layout.");
    } else if (runtime === "container") {
      action = "onboard";
      warnings.push("The bot resolves the latest release, container image, icon and metadata, creates the listing, signed package and pull request, and adds automatic updates.");
      warnings.push("The bot signs the curated package as `com.rumahl`; no submitter key is needed. A maintainer must test and approve the pull request before it can merge.");
    } else {
      action = "needs-listing";
      warnings.push("Automatic onboarding currently creates container apps. Add a manual listing with the package source for this runtime.");
    }
  }

  const slug = appId.replace(/[^A-Za-z0-9._-]/g, "-") || "new-app";
  const branch = `submission/${slug}-${version || "new"}`;
  return {
    kind: "app",
    action,
    appId,
    developer,
    version,
    repository,
    image,
    runtime,
    title,
    summary,
    description,
    publisherId: CURATED_PUBLISHER,
    known,
    errors,
    warnings,
    checks,
    fields,
    branch,
    title: `${appId} ${version || "latest"}`,
  };
}

function themePlan({fields, existingVersions}) {
  const errors = [];
  const warnings = [];
  const checks = [];
  const themeId = String(fields.appId ?? "").trim();
  const author = String(fields.author ?? "").trim();
  const version = String(fields.version ?? "").trim().replace(/^v/, "");
  const repository = String(fields.repository ?? "").trim();
  const summary = String(fields.summary ?? "").trim();
  const modes = parseModes(fields.modes);
  const confirmations = checkedConfirmations(fields.confirmations);

  if (!addCheck(checks, "Theme ID", ID.test(themeId), themeId)) errors.push("The theme ID must look like com.example.paper.");
  if (!addCheck(checks, "Author", Boolean(author), author)) errors.push("The author is required.");
  if (!addCheck(checks, "Version", VERSION.test(version), version)) errors.push("The version must look like 1.2.3.");
  const validSource = Boolean(normalizeRepository(repository)) || HTTPS.test(repository);
  if (!addCheck(checks, "Source URL", validSource, repository)) errors.push("Use the public source or package URL (https://… or owner/repo).");
  if (!addCheck(checks, "Summary", Boolean(summary), "")) errors.push("A store summary is required.");
  else if (summary.length > MAX_SUMMARY) {
    checks[checks.length - 1].ok = false;
    errors.push(`The summary must stay under ${MAX_SUMMARY} characters.`);
  }
  const validModes = modes.length > 0 && modes.every((mode) => mode === "light" || mode === "dark");
  if (!addCheck(checks, "Modes", validModes, modes.join(", "))) errors.push("Modes must be light, dark or both.");
  if (!addCheck(checks, "Confirmations", confirmations.length === 3, `${confirmations.length} of 3 checked`)) {
    errors.push("All three confirmations must be checked.");
  }
  const isNewVersion = !existingVersions.includes(version);
  if (!addCheck(checks, "New version", isNewVersion, version)) {
    errors.push(`${themeId} ${version} is already in the catalog; publish a new version.`);
  }
  warnings.push("Themes are committed to this repository; the bot validates the request, a maintainer reviews the package pull request.");

  return {
    kind: "theme",
    action: errors.length > 0 ? "blocked" : "review",
    appId: themeId,
    version,
    repository: normalizeRepository(repository) || repository,
    known: false,
    errors,
    warnings,
    checks,
    fields,
    branch: "",
    title: `${themeId} ${version}`,
  };
}

/**
 * Builds the plan for one issue.
 *
 * @param {{kind?: "app" | "theme", body: string, config?: object, trust?: object, existingVersions?: string[]}} input
 */
export function submissionPlan({kind = "app", body, config = {}, trust = {}, existingVersions = []}) {
  const fields = parseIssueForm(body, kind);
  return kind === "theme"
    ? themePlan({fields, existingVersions})
    : appPlan({fields, config, existingVersions});
}

function cell(value) {
  const text = String(value ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

function reportTable(plan) {
  const rows = [
    "| Check | Result |",
    "| --- | --- |",
    ...plan.checks.map((check) => {
      const mark = check.state === "pending" ? "⏳" : check.ok ? "✅" : "❌";
      return `| ${check.label} | ${mark}${check.value ? ` · ${cell(check.value)}` : ""} |`;
    }),
  ];
  return rows.join("\n");
}

function submittedTable(plan) {
  const fields = plan.fields ?? {};
  const keys = plan.kind === "theme"
    ? ["appId", "author", "version", "repository", "modes", "summary"]
    : ["appId", "title", "developer", "developerGithub", "developerOrg", "version", "runtime", "repository", "image", "publisherId", "categories", "summary"];
  const labels = {
    appId: plan.kind === "theme" ? "Theme ID" : "App ID",
    title: "Display name",
    author: "Author",
    developer: "Developer",
    developerGithub: "Developer GitHub",
    developerOrg: "Developer organization",
    version: "Version",
    runtime: "Runtime",
    repository: "Source",
    image: "Container image",
    publisherId: "Signing publisher",
    categories: "Categories",
    modes: "Modes",
    summary: "Summary",
  };
  const rows = ["| Field | Value |", "| --- | --- |"];
  for (const key of keys) {
    const value = key === "publisherId" ? (plan.publisherId ?? fields.publisherId) : fields[key];
    rows.push(`| ${labels[key]} | ${cell(value) || "—"} |`);
  }
  return rows.join("\n");
}

const APPROVAL_APP = [
  "Review the listing copy, icon, screenshots and categories.",
  "Review the runtime, port, volumes, environment and permission surface.",
  "Confirm the upstream developer, license and submitter are accurate.",
  "Confirm the signed package and every digest match the reviewed source; the store signs curated packages as `com.rumahl`.",
  "Install, launch and uninstall the package in rumahl OS and test the main flow.",
  "Comment `/approve-new-app <head-sha>` on a new-app pull request after testing, then approve and merge; the bot never merges.",
];

const APPROVAL_THEME = [
  "Review the theme tokens and the light/dark modes.",
  "Confirm the preview is a real screenshot of the theme.",
  "Check that the package is self-contained and makes no network calls.",
  "Confirm the author can handle security reports.",
  "Approve and merge the pull request; the bot never merges.",
];

/** Comment body for the issue, without secrets or fetched content. */
export function submissionComment(plan, {pullRequest} = {}) {
  const kind = plan.kind === "theme" ? "Theme" : "App";
  const lines = ["<!-- rumahl-submission-bot -->"];
  lines.push(`## ${plan.action === "blocked" ? "❌" : "✅"} ${kind} submission report — \`${plan.appId || "(missing)"}\` ${plan.version ? `\`${plan.version}\`` : ""}`.trim(), "");
  lines.push(submittedTable(plan), "", reportTable(plan), "");

  if (plan.action === "blocked") {
    lines.push("**Verdict: needs changes.**", "", "Fix these before a review:", "");
    for (const error of plan.errors) lines.push(`- ${error}`);
    lines.push("", "Update this issue after the fixes; the checks run again on every edit.");
    return lines.join("\n");
  }

  if (plan.action === "onboard") {
    lines.push("**Verdict: new app is ready for automated preparation.**", "");
    lines.push(
      "The bot is preparing the app automatically: it resolves the latest release and container image, creates the listing, icon, manifest, signed first package, and adds the app to automatic updates.",
      "",
      "The app is being prepared automatically in a pull request.",
      "",
      "Before it can be merged and appear in the store:",
      "1. A maintainer installs and tests the app in rumahl OS (launch, main flow, permissions, uninstall).",
      "2. The maintainer comments `/approve-new-app <head-sha>` on the pull request.",
      "3. The normal validation checks must pass.",
      "",
      "The bot signs the curated package as `com.rumahl`; no submitter key is needed. You can refine the icon, screenshots or test notes in the pull request. Later upstream releases publish automatically.",
    );
  } else if (plan.action === "needs-listing") {
    lines.push(`**Verdict: new app needs a reviewed listing.**`, "");
    lines.push(
      "Thanks. This app is new to the catalog, so it needs a listing before the release can be imported.",
      "",
      "Next steps:",
      "1. Open a pull request that adds `apps/<id>/listing.json`, `assets/icon.png`, real screenshots and the package source, or use the templates under `templates/app/`.",
      "2. Add the source repository to `store.config.json:apps` in the same pull request.",
      "3. A maintainer reviews the app and **signs the curated package as `com.rumahl`**; no submitter key is needed.",
      "4. Link this issue in the pull request; the `Validate submissions` check must pass.",
      "",
      "After the listing is merged and signed, later releases are imported automatically.",
    );
  } else if (plan.action === "review") {
    lines.push("**Verdict: ready for review.**", "");
    lines.push(
      "Themes are committed to this repository, so the next step is one pull request:",
      "",
      `\`\`\`text`,
      `themes/${plan.appId || "<id>"}/listing.json`,
      `themes/${plan.appId || "<id>"}/assets/...`,
      `themes/${plan.appId || "<id>"}/releases/${plan.version || "<version>"}/theme.json`,
      `themes/${plan.appId || "<id>"}/releases/${plan.version || "<version>"}/theme.css`,
      `\`\`\``,
      "",
      "Link this issue in the pull request. The bot reports the validation result on the pull request.",
    );
  } else {
    lines.push(
      `**Verdict: ready to import.**`,
      "",
      `Imported \`${plan.appId}\` \`${plan.version}\` from \`${plan.repository}\`.`,
      "",
      pullRequest
        ? `The review happens in ${pullRequest}.`
        : "The import pull request is being prepared.",
      "",
      "The bot verified the signed release through the normal importer and validator.",
    );
  }

  if (plan.warnings.length) lines.push("", "Notes:", ...plan.warnings.map((item) => `- ${item}`));
  lines.push("", "### Maintainer approval required", "");
  for (const item of plan.kind === "theme" ? APPROVAL_THEME : APPROVAL_APP) lines.push(`- [ ] ${item}`);
  return lines.join("\n");
}
