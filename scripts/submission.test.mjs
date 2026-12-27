import assert from "node:assert/strict";
import test from "node:test";
import {
  checkedConfirmations,
  normalizeRepository,
  parseCategories,
  parseIssueForm,
  resolveAppId,
  submissionComment,
  submissionPlan,
} from "./submission.mjs";

const config = {
  apps: {
    "net.pi-hole.server": {repository: "rumahl/app-pihole"},
  },
};

const trust = {
  keys: [{keyId: "example-1", publisherId: "com.example"}],
};

function body(overrides = {}) {
  const values = {
    "App ID": "net.pi-hole.server",
    Developer: "Pi-hole",
    Version: "1.2.3",
    Runtime: "Container",
    "Source or package URL": "https://github.com/rumahl/app-pihole",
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
  assert.equal(fields.appId, "net.pi-hole.server");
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

test("a known app is imported and signed by the curated publisher", () => {
  const plan = submissionPlan({body: body(), config, trust});
  assert.equal(plan.action, "import");
  assert.equal(plan.branch, "submission/net.pi-hole.server-1.2.3");
  assert.equal(plan.publisherId, "com.rumahl");
  assert.equal(plan.errors.length, 0);
  const comment = submissionComment(plan);
  assert.match(comment, /Imported `net\.pi-hole\.server`/);
  assert.match(comment, /com\.rumahl/);
});

test("a new app is prepared automatically instead of imported", () => {
  const plan = submissionPlan({body: body({"App ID": "com.example.notes", "Source or package URL": "https://github.com/example/notes"}), config, trust});
  assert.equal(plan.action, "onboard");
  assert.match(submissionComment(plan), /ready for automated preparation/);
  assert.match(submissionComment(plan), /\/approve-new-app/);
});

test("the minimal form needs only a repository and confirmations", () => {
  const minimal = [
    "### GitHub repository\n\nhttps://github.com/example/notes",
    "### Confirmations\n\n- [x] I own or maintain this package and can respond to security reports.\n- [x] I have the right to distribute this package and it contains no private keys, credentials or user data.\n- [x] I understand a maintainer reviews and tests the app before it can appear in the store.",
  ].join("\n\n");
  const plan = submissionPlan({body: minimal, config, trust});
  assert.equal(plan.action, "onboard");
  assert.equal(plan.appId, "io.github.example.notes");
  assert.equal(plan.version, "");
  assert.equal(plan.branch, "submission/io.github.example.notes-new");
  assert.equal(plan.errors.length, 0);
});

test("configured repositories keep their app id and listed apps cannot be onboarded twice", () => {
  const fields = {"repository": "https://github.com/rumahl/app-pihole"};
  assert.equal(resolveAppId(fields, config), "net.pi-hole.server");
  const duplicate = submissionPlan({
    body: "### GitHub repository\n\nhttps://github.com/example/mealie\n\n### Confirmations\n\n- [x] one\n- [x] two\n- [x] three",
    config,
    trust,
    existingVersions: ["1.0.0"],
  });
  assert.equal(duplicate.action, "blocked");
  assert.ok(duplicate.errors.some((error) => error.includes("already listed")));
});

test("web and native app submissions fall back to a manual listing", () => {
  const plan = submissionPlan({body: body({"App ID": "com.example.notes", "Source or package URL": "https://github.com/example/notes", Runtime: "Web"}), config, trust});
  assert.equal(plan.action, "needs-listing");
  assert.match(submissionComment(plan), /needs a reviewed listing/);
});

test("mismatched repositories and duplicate versions block", () => {
  const mismatch = submissionPlan({body: body({"Source or package URL": "https://github.com/example/other"}), config, trust});
  assert.equal(mismatch.action, "blocked");
  assert.ok(mismatch.errors.some((error) => error.includes("configured for rumahl/app-pihole")));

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
  assert.match(comment, /Developer/);
  assert.match(comment, /Signing publisher/);
  assert.match(comment, /Install, launch and uninstall the package/);
});

test("a new app is signed by the store after review", () => {
  const plan = submissionPlan({
    body: body({"App ID": "com.example.notes", "Developer": "Example", "Source or package URL": "https://github.com/example/notes"}),
    config,
    trust,
  });
  assert.equal(plan.action, "onboard");
  const comment = submissionComment(plan);
  assert.match(comment, /signs the curated package as `com\.rumahl`/);
  assert.match(comment, /no submitter key is needed/);
  assert.doesNotMatch(comment, /Add the public signing key/);
});
