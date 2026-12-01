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

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const PUBLISHER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98})\/[A-Za-z0-9_.-]{1,100}$/;
const HTTPS = /^https:\/\/[^\s]+$/i;
const MAX_SUMMARY = 600;
const MAX_CATEGORIES = 6;

const APP_LABELS = {
  "App ID": "appId",
  "Publisher ID": "publisherId",
  Version: "version",
  Runtime: "runtime",
  "Source or package URL": "repository",
  "Signing key ID": "keyId",
  Summary: "summary",
  Categories: "categories",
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
    const key = labels[label] ?? label;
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

function trustedKey(trust, publisherId, keyId) {
  const keys = Array.isArray(trust?.keys) ? trust.keys : [];
  return keys.some((key) => key?.keyId === keyId && key?.publisherId === publisherId);
}

function addCheck(checks, label, ok, value = "", state = "") {
  const resolved = state || (ok ? "ok" : "fail");
  checks.push({label, ok: Boolean(ok), state: resolved, value});
  return state ? state !== "fail" : Boolean(ok);
}

function appPlan({fields, config, trust, existingVersions}) {
  const errors = [];
  const warnings = [];
  const checks = [];
  const appId = String(fields.appId ?? "").trim();
  const publisherId = String(fields.publisherId ?? "").trim();
  const version = String(fields.version ?? "").trim().replace(/^v/, "");
  const repository = normalizeRepository(fields.repository);
  const keyId = String(fields.keyId ?? "").trim();
  const runtime = String(fields.runtime ?? "").trim().toLowerCase();
  const summary = String(fields.summary ?? "").trim();
  const categories = parseCategories(fields.categories);
  const testing = String(fields.testing ?? "").trim();
  const confirmations = checkedConfirmations(fields.confirmations);

  if (!addCheck(checks, "App ID", ID.test(appId), appId)) errors.push("The app ID must look like com.example.notes.");
  if (!addCheck(checks, "Publisher ID", PUBLISHER_ID.test(publisherId), publisherId)) errors.push("The publisher ID must look like com.example.");
  if (!addCheck(checks, "Version", VERSION.test(version), version)) errors.push("The version must look like 1.2.3.");
  if (!addCheck(checks, "Runtime", ["web", "container", "native"].includes(runtime), runtime)) errors.push("Choose a runtime: Web, Container or Native.");
  if (!addCheck(checks, "Source repository", Boolean(repository), fields.repository)) errors.push("Use a public GitHub repository (owner/repo or its URL).");
  if (!addCheck(checks, "Signing key", KEY_ID.test(keyId), keyId)) errors.push("The signing key ID is missing or invalid.");
  if (!addCheck(checks, "Summary", Boolean(summary), "")) errors.push("A store summary is required.");
  else if (summary.length > MAX_SUMMARY) {
    checks[checks.length - 1].ok = false;
    errors.push(`The summary must stay under ${MAX_SUMMARY} characters.`);
  }
  addCheck(checks, "Categories", categories.length <= MAX_CATEGORIES, `${categories.length} selected`);
  if (!addCheck(checks, "Review instructions", Boolean(testing), "")) errors.push("Describe what a reviewer should test.");
  if (!addCheck(checks, "Confirmations", confirmations.length === 3, `${confirmations.length} of 3 checked`)) {
    errors.push("All three confirmations must be checked.");
  }
  const configured = config?.apps?.[appId];
  const known = Boolean(configured && typeof configured === "object");

  const keyTrusted = trustedKey(trust, publisherId, keyId);
  if (!keyTrusted && !known && KEY_ID.test(keyId) && PUBLISHER_ID.test(publisherId)) {
    // First submission of a new publisher: the key is added in the same
    // listing pull request, so this is pending, not a reason to block.
    addCheck(
      checks,
      "Trusted publisher key",
      false,
      `${keyId} not registered yet`,
      "pending",
    );
  } else if (!addCheck(checks, "Trusted publisher key", keyTrusted, `${keyId || "(missing)"} for ${publisherId || "(missing)"}`)) {
    errors.push(`The key ${keyId || "(missing)"} is not trusted for publisher ${publisherId || "(missing)"}. A new publisher key must be added to trust/trust-store.json by a maintainer.`);
  }
  if (known) {
    if (!addCheck(checks, "Configured repository", configured.repository === repository, configured.repository)) {
      errors.push(`${appId} is already configured for ${configured.repository}, not ${repository}.`);
    }
  }
  const isNewVersion = !existingVersions.includes(version);
  if (!addCheck(checks, "New version", isNewVersion, version)) {
    errors.push(`${appId} ${version} is already imported; publish a new version.`);
  }
  if (!known && errors.length === 0) {
    warnings.push("This app is not in store.config.json yet; a maintainer must add the source repository and the publisher key.");
  }
  if (known && errors.length === 0) {
    warnings.push("The importer and validator still check the signature, every digest and the release layout.");
  }

  const branch = `submission/${appId.replace(/[^A-Za-z0-9._-]/g, "-")}-${version}`;
  const action = errors.length > 0 ? "blocked" : known ? "import" : "needs-listing";
  return {
    kind: "app",
    action,
    appId,
    version,
    repository,
    known,
    errors,
    warnings,
    checks,
    fields,
    branch,
    title: `${appId} ${version}`,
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
    : appPlan({fields, config, trust, existingVersions});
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
    : ["appId", "publisherId", "version", "runtime", "repository", "keyId", "categories", "summary"];
  const labels = {
    appId: plan.kind === "theme" ? "Theme ID" : "App ID",
    author: "Author",
    publisherId: "Publisher ID",
    version: "Version",
    runtime: "Runtime",
    repository: "Source",
    keyId: "Signing key",
    categories: "Categories",
    modes: "Modes",
    summary: "Summary",
  };
  const rows = ["| Field | Value |", "| --- | --- |"];
  for (const key of keys) {
    rows.push(`| ${labels[key]} | ${cell(fields[key]) || "—"} |`);
  }
  return rows.join("\n");
}

const APPROVAL_APP = [
  "Review the listing copy, icon, screenshots and categories.",
  "Review the runtime and the permission surface.",
  "Install, launch and uninstall the package in rumahl OS.",
  "Confirm the publisher can handle security reports.",
  "Approve and merge the pull request; the bot never merges.",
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

  if (plan.action === "needs-listing") {
    lines.push(`**Verdict: new app needs a reviewed listing.**`, "");
    lines.push(
      "Thanks. This app is new to the catalog, so it needs a listing before the release can be imported.",
      "",
      "Next steps:",
      "1. Open a pull request that adds `apps/<id>/listing.json`, `assets/icon.png` and real screenshots.",
      "2. Add the public signing key to `trust/trust-store.json` if it is not there yet.",
      "3. Add the source repository to `store.config.json:apps` in the same pull request.",
      "4. Link this issue in the pull request; the `Validate submissions` check must pass.",
      "",
      "After the listing is merged, this version can be imported and later releases are automatic.",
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
