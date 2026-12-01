import assert from "node:assert/strict";
import test from "node:test";
import {
  checkedConfirmations,
  normalizeRepository,
  parseCategories,
  parseIssueForm,
  submissionComment,
  submissionPlan,
} from "./submission.mjs";

const config = {
  apps: {
    "app.pihole": {repository: "rumahl/app-pihole"},
  },
};

const trust = {
  keys: [{keyId: "example-1", publisherId: "com.example"}],
};

function body(overrides = {}) {
  const values = {
    "App ID": "app.pihole",
    "Publisher ID": "com.example",
    Version: "1.2.3",
    Runtime: "Container",
    "Source or package URL": "https://github.com/rumahl/app-pihole",
    "Signing key ID": "example-1",
    Summary: "A useful app.",
    Categories: "Networking, Security",
    "What should a reviewer test?": "Install, launch, uninstall.",
    Confirmations: "- [x] I own or maintain this package and can respond to security reports.\n- [x] The package is signed and the private key is not included.\n- [x] The listing does not claim certification, review or support that does not exist.",
    ...overrides,
  };
  return Object.entries(values)
    .map(([label, value]) => `### ${label}\n\n${value || "_No response_"}\n`)
    .join("\n");
}

test("the rendered issue form becomes named fields", () => {
  const fields = parseIssueForm(body({"Categories": ""}));
  assert.equal(fields.appId, "app.pihole");
  assert.equal(fields.categories, "");
  assert.equal(fields.runtime, "Container");
  assert.equal(checkedConfirmations(fields.confirmations).length, 3);
  assert.deepEqual(parseCategories("A, B, A"), ["A", "B"]);
});

test("repository URLs normalise to owner/repo", () => {
  assert.equal(normalizeRepository("https://github.com/rumahl/app-pihole"), "rumahl/app-pihole");
  assert.equal(normalizeRepository("github.com/rumahl/app-pihole.git"), "rumahl/app-pihole");
  assert.equal(normalizeRepository("rumahl/app-pihole"), "rumahl/app-pihole");
  assert.equal(normalizeRepository("https://gitlab.com/x/y"), "");
});

test("a known app with a trusted key is imported", () => {
  const plan = submissionPlan({body: body(), config, trust});
  assert.equal(plan.action, "import");
  assert.equal(plan.branch, "submission/app.pihole-1.2.3");
  assert.equal(plan.errors.length, 0);
  assert.match(submissionComment(plan), /Imported `app\.pihole`/);
});

test("a new app needs a reviewed listing instead of an import", () => {
  const plan = submissionPlan({body: body({"App ID": "com.example.notes", "Source or package URL": "https://github.com/example/notes"}), config, trust});
  assert.equal(plan.action, "needs-listing");
  assert.match(submissionComment(plan), /needs a reviewed listing/);
});

test("mismatched repositories, unknown keys and duplicate versions block", () => {
  const mismatch = submissionPlan({body: body({"Source or package URL": "https://github.com/example/other"}), config, trust});
  assert.equal(mismatch.action, "blocked");
  assert.ok(mismatch.errors.some((error) => error.includes("configured for rumahl/app-pihole")));

  const unknownKey = submissionPlan({body: body({"Signing key ID": "unknown-1"}), config, trust});
  assert.equal(unknownKey.action, "blocked");
  assert.ok(unknownKey.errors.some((error) => error.includes("not trusted")));

  const duplicate = submissionPlan({body: body(), config, trust, existingVersions: ["1.2.3"]});
  assert.equal(duplicate.action, "blocked");
  assert.ok(duplicate.errors.some((error) => error.includes("already imported")));
});

test("all confirmations must be checked", () => {
  const partial = submissionPlan({
    body: body({"Confirmations": "- [x] I own or maintain this package and can respond to security reports."}),
    config,
    trust,
  });
  assert.equal(partial.action, "blocked");
  assert.ok(partial.errors.some((error) => error.includes("All three confirmations")));
});

test("invalid versions and missing fields are reported, not guessed", () => {
  const plan = submissionPlan({body: body({Version: "latest", Runtime: "VM"}), config, trust});
  assert.equal(plan.action, "blocked");
  assert.ok(plan.errors.some((error) => error.includes("version must look like")));
  assert.ok(plan.errors.some((error) => error.includes("Choose a runtime")));
});

function themeBody(overrides = {}) {
  const values = {
    "Theme ID": "com.example.paper",
    Author: "Example Studio",
    Version: "1.0.0",
    "Source or package URL": "https://github.com/example/paper-theme",
    Summary: "A warm paper theme.",
    Modes: "light, dark",
    Confirmations: "- [x] The theme is self-contained and has no remote fonts, images, styles or network calls.\n- [x] The preview is a real screenshot of the theme.\n- [x] I own or maintain this theme and can respond to security reports.",
    ...overrides,
  };
  return Object.entries(values)
    .map(([label, value]) => `### ${label}\n\n${value || "_No response_"}\n`)
    .join("\n");
}

test("a complete theme submission is ready for a package pull request", () => {
  const plan = submissionPlan({kind: "theme", body: themeBody()});
  assert.equal(plan.kind, "theme");
  assert.equal(plan.action, "review");
  assert.equal(plan.appId, "com.example.paper");
  assert.equal(plan.errors.length, 0);
  const comment = submissionComment(plan);
  assert.match(comment, /Theme submission report/);
  assert.match(comment, /themes\/com\.example\.paper\/listing\.json/);
  assert.match(comment, /Maintainer approval required/);
  assert.match(comment, /Approve and merge the pull request; the bot never merges\./);
});

test("theme modes and confirmations are validated", () => {
  const badModes = submissionPlan({kind: "theme", body: themeBody({Modes: "sepia"})});
  assert.equal(badModes.action, "blocked");
  assert.ok(badModes.errors.some((error) => error.includes("Modes must be light, dark or both")));

  const partial = submissionPlan({kind: "theme", body: themeBody({"Confirmations": "- [x] The preview is a real screenshot of the theme."})});
  assert.equal(partial.action, "blocked");
  assert.ok(partial.errors.some((error) => error.includes("All three confirmations")));
});

test("theme reports show the submitted fields and a pass/fail table", () => {
  const plan = submissionPlan({kind: "theme", body: themeBody()});
  const comment = submissionComment(plan);
  assert.match(comment, /\| Theme ID \| `?com\.example\.paper`? \|/);
  assert.match(comment, /\| Check \| Result \|/);
  assert.match(comment, /✅/);
});

test("app reports include the checks and the approval checklist", () => {
  const plan = submissionPlan({body: body(), config, trust});
  const comment = submissionComment(plan, {pullRequest: "PR #12"});
  assert.match(comment, /App submission report/);
  assert.match(comment, /PR #12/);
  assert.match(comment, /Trusted publisher key/);
  assert.match(comment, /Install, launch and uninstall the package/);
});

test("a new publisher key is pending, not blocking, for a new app", () => {
  const plan = submissionPlan({
    body: body({"App ID": "com.example.notes", "Source or package URL": "https://github.com/example/notes", "Signing key ID": "new-key-1"}),
    config,
    trust,
  });
  assert.equal(plan.action, "needs-listing");
  const check = plan.checks.find((item) => item.label === "Trusted publisher key");
  assert.equal(check.state, "pending");
  assert.match(submissionComment(plan), /⏳/);
  assert.match(submissionComment(plan), /Add the public signing key to `trust\/trust-store\.json`/);
});
