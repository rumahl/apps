import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workflows = path.join(root, ".github", "workflows");

async function workflow(name) {
  return fs.readFile(path.join(workflows, name), "utf8");
}

const WRITING_WORKFLOWS = [
  "bot.yml",
  "merge-command.yml",
  "catalog.yml",
  "submission.yml",
  "repository-updater.yml",
  "health.yml",
  "stale.yml",
];

test("every writing workflow uses the GitHub App bot identity", async () => {
  for (const name of WRITING_WORKFLOWS) {
    const text = await workflow(name);
    assert.match(
      text,
      /uses: \.\/\.github\/actions\/bot-token/,
      `${name} must mint the bot token`,
    );
    assert.match(
      text,
      /CATALOG_BOT_APP_ID \|\| secrets\.CATALOG_BOT_APP_ID \|\| vars\.RELEASE_BOT_APP_ID/,
      `${name} must accept the catalog bot App id as a variable or secret and fall back to the release bot`,
    );
  }
});

test("workflows never impersonate the bot with a mail address", async () => {
  for (const name of WRITING_WORKFLOWS) {
    const text = await workflow(name);
    assert.doesNotMatch(
      text,
      /catalog@rumahl\.com|rumahl catalog bot|rumahl submission bot|rumahl repository bot/,
      `${name} still uses the old fake bot identity`,
    );
  }
});

test("commits are attributed to the bot account, not the App id", async () => {
  const action = await fs.readFile(
    path.join(root, ".github", "actions", "bot-token", "action.yml"),
    "utf8",
  );
  assert.match(action, /outputs:[\s\S]*login:/);
  assert.match(action, /outputs:[\s\S]*email:/);
  assert.match(action, /users\/\$\{login\}/);
  assert.match(action, /\$\{id\}\+\$\{login\}@users\.noreply\.github\.com/);
  assert.match(action, /github-actions\[bot\]/);
});

test("the catalog and submission commits use the minted identity", async () => {
  for (const name of ["catalog.yml", "submission.yml", "repository-updater.yml"]) {
    const text = await workflow(name);
    assert.match(text, /git config user\.name "\$LOGIN"/, `${name} must set the bot author`);
    assert.match(text, /git config user\.email "\$EMAIL"/, `${name} must set the bot email`);
  }
});

test("the store bot keeps one sticky comment across identities", async () => {
  const text = await workflow("bot.yml");
  assert.match(text, /comment\.user\?\.type === "Bot"/);
  assert.match(text, /BOT_LOGIN/);
  assert.match(text, /github-token: \$\{\{ steps\.bot\.outputs\.token \|\| secrets\.GITHUB_TOKEN \}\}/);
});

test("the comment bot answers help and unknown commands", async () => {
  const text = await workflow("merge-command.yml");
  assert.match(text, /command !== "\/bot merge"/);
  assert.match(text, /command === "\/bot help"/);
  assert.match(text, /Unknown command/);
  assert.match(text, /comment\.user\?\.type === "Bot"/);
});

test("new-app onboarding prepares a pull request and never merges it", async () => {
  const submission = await workflow("submission.yml");
  assert.match(submission, /node scripts\/onboard-app\.mjs/);
  assert.match(submission, /node scripts\/validate\.mjs/);
  assert.match(submission, /upstream\.json/);
  assert.match(submission, /approve-new-app/);
  assert.doesNotMatch(submission, /gh pr merge|--auto|auto-merge|pullRequestAutoMerge/);
});

test("new apps require remote collaborator approval for the exact commit", async () => {
  const admission = await workflow("app-admission.yml");
  assert.match(admission, /context: "App admission"/);
  assert.match(admission, /command\[1\] !== pr\.head\.sha/);
  assert.match(admission, /getCollaboratorPermissionLevel/);
  assert.match(admission, /\["admin", "maintain", "write"\]/);
  assert.match(admission, /publish\("failure"/);
});

test("the app submission form stays minimal", async () => {
  const form = await fs.readFile(path.join(root, ".github", "ISSUE_TEMPLATE", "app-submission.yml"), "utf8");
  assert.match(form, /label: GitHub repository/);
  assert.match(form, /label: Container image/);
  assert.match(form, /\/approve-new-app/);
  assert.match(form, /maintainer reviews and tests the app/);
  const required = form.match(/^\s+required: true$/gm) ?? [];
  // One required input (repository) plus the three required confirmations.
  assert.equal(required.length, 4);
});
