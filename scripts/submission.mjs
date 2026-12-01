/**
 * Submission issue handling.
 *
 * The store's submission form is a GitHub issue form. This module turns the
 * rendered issue body into a validated import plan. It is deliberately pure:
 * tests run it against fixture bodies, and the workflow only executes a plan it
 * produced here.
 *
 * Nothing in a submission is trusted. The plan only decides whether a release
 * may go through the normal importer and validator; the signed manifest, the
 * trust store and a maintainer review still decide what reaches the catalog.
 */

const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const PUBLISHER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98})\/[A-Za-z0-9_.-]{1,100}$/;
const MAX_SUMMARY = 600;
const MAX_CATEGORIES = 6;

const LABELS = {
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

/** Parses the `### Label` sections GitHub creates from an issue form. */
export function parseIssueForm(body) {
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
    const key = LABELS[label] ?? label;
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

/**
 * Builds the import plan for one issue.
 *
 * @param {{body: string, config: object, trust: object, existingVersions?: string[]}} input
 * @returns {{
 *   action: "import" | "needs-listing" | "blocked",
 *   appId: string,
 *   version: string,
 *   repository: string,
 *   known: boolean,
 *   errors: string[],
 *   warnings: string[],
 *   branch: string,
 *   title: string
 * }}
 */
export function submissionPlan({body, config, trust, existingVersions = []}) {
  const fields = parseIssueForm(body);
  const errors = [];
  const warnings = [];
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

  if (!APP_ID.test(appId)) errors.push("The app ID must look like com.example.notes.");
  if (!PUBLISHER_ID.test(publisherId)) errors.push("The publisher ID must look like com.example.");
  if (!VERSION.test(version)) errors.push("The version must look like 1.2.3.");
  if (!["web", "container", "native"].includes(runtime)) errors.push("Choose a runtime: Web, Container or Native.");
  if (!repository) errors.push("Use a public GitHub repository (owner/repo or its URL).");
  if (!KEY_ID.test(keyId)) errors.push("The signing key ID is missing or invalid.");
  if (!summary) errors.push("A store summary is required.");
  if (summary.length > MAX_SUMMARY) errors.push(`The summary must stay under ${MAX_SUMMARY} characters.`);
  if (categories.length > MAX_CATEGORIES) errors.push(`Use at most ${MAX_CATEGORIES} categories.`);
  if (!testing) errors.push("Describe what a reviewer should test.");
  if (confirmations.length !== 3) errors.push("All three confirmations must be checked.");
  if (trustedKey(trust, publisherId, keyId) === false) {
    errors.push(`The key ${keyId || "(missing)"} is not trusted for publisher ${publisherId || "(missing)"}. A new publisher key must be added to trust/trust-store.json by a maintainer.`);
  }

  const configured = config?.apps?.[appId];
  const known = Boolean(configured && typeof configured === "object");
  if (known && configured.repository !== repository) {
    errors.push(`${appId} is already configured for ${configured.repository}, not ${repository}.`);
  }
  if (!known && errors.length === 0) {
    warnings.push("This app is not in store.config.json yet; a maintainer must add the source repository.");
  }
  if (existingVersions.includes(version)) {
    errors.push(`${appId} ${version} is already imported; publish a new version.`);
  }
  if (known && errors.length === 0) {
    warnings.push("The importer and validator still check the signature, every digest and the release layout.");
  }

  const branch = `submission/${appId.replace(/[^A-Za-z0-9._-]/g, "-")}-${version}`;
  const action = errors.length > 0 ? "blocked" : known ? "import" : "needs-listing";
  return {
    action,
    appId,
    version,
    repository,
    known,
    errors,
    warnings,
    branch,
    title: `${appId} ${version}`,
  };
}

/** Comment body for the issue, without secrets or fetched content. */
export function submissionComment(plan, {pullRequest} = {}) {
  const lines = [`<!-- rumahl-submission-bot -->`];
  if (plan.action === "blocked") {
    lines.push("This submission cannot be imported yet.", "", "What to fix:", "");
    for (const error of plan.errors) lines.push(`- ${error}`);
    lines.push("", "Update this issue after the fixes; the check runs again on every edit.");
    return lines.join("\n");
  }
  if (plan.action === "needs-listing") {
    lines.push(
      `Thanks. \`${plan.appId}\` is new to this catalog, so it needs a reviewed listing before the release can be imported.`,
      "",
      "Next steps:",
      "1. Open a pull request that adds `apps/<id>/listing.json`, `assets/icon.png` and real screenshots.",
      "2. Add the public signing key to `trust/trust-store.json` if it is not there yet.",
      "3. Add the source repository to `store.config.json:apps` in the same pull request.",
      "4. Link this issue in the pull request; the `Validate submissions` check must pass.",
      "",
      "After the listing is merged, this version can be imported and later releases are automatic.",
    );
    if (plan.warnings.length) lines.push("", "Notes:", ...plan.warnings.map((item) => `- ${item}`));
    return lines.join("\n");
  }
  lines.push(
    `Imported \`${plan.appId}\` \`${plan.version}\` from \`${plan.repository}\`.`,
    "",
    pullRequest ? `The review happens in ${pullRequest}.` : "The import pull request is being prepared.",
    "",
    "The bot verified the signed release through the normal importer and validator. A maintainer still reviews the listing, permissions and install behaviour before merge.",
  );
  if (plan.warnings.length) lines.push("", "Notes:", ...plan.warnings.map((item) => `- ${item}`));
  return lines.join("\n");
}
