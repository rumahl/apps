#!/usr/bin/env node
/**
 * Turns a submission issue into an import plan for the workflow.
 *
 * Usage: ISSUE_BODY_FILE=issue.md node scripts/submission-plan.mjs
 *
 * Writes plan.json and comment.md, and appends step outputs when GITHUB_OUTPUT
 * is set. Exit code 1 only on an internal failure; a blocked submission is a
 * normal result that the workflow reports on the issue.
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {readJson} from "./lib/util.mjs";
import {parseIssueForm, resolveAppId, submissionComment, submissionPlan} from "./submission.mjs";

const root = process.cwd();

async function readIssueBody() {
  const file = process.env.ISSUE_BODY_FILE;
  if (file) return fs.readFile(file, "utf8");
  return process.env.ISSUE_BODY ?? "";
}

function issueKind() {
  const title = process.env.ISSUE_TITLE ?? "";
  if (title.startsWith("[Theme]")) return "theme";
  if (title.startsWith("[App]")) return "app";
  return "";
}

async function existingVersions(kind, appId) {
  if (!appId) return [];
  const base = kind === "theme" ? "themes" : "apps";
  try {
    const entries = await fs.readdir(path.join(root, base, appId, "releases"), {withFileTypes: true});
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function main() {
  const kind = issueKind();
  if (!kind) throw new Error("the issue title must start with [App] or [Theme]");
  const body = await readIssueBody();
  const config = await readJson(path.join(root, "store.config.json"));
  const trust = await readJson(path.join(root, "trust", "trust-store.json"));
  const fields = parseIssueForm(body, kind);
  const appId = kind === "app" ? resolveAppId(fields, config) : String(fields.appId ?? "").trim();
  const versions = await existingVersions(kind, appId);
  const plan = submissionPlan({kind, body, config, trust, existingVersions: versions});
  const comment = submissionComment(plan);

  await fs.writeFile(path.join(root, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  await fs.writeFile(path.join(root, "comment.md"), `${comment}\n`);
  console.log(JSON.stringify(plan, null, 2));

  if (process.env.GITHUB_OUTPUT) {
    const outputs = {
      kind: plan.kind,
      action: plan.action,
      app: plan.appId,
      version: plan.version,
      repository: plan.repository,
      branch: plan.branch,
      title: plan.title,
    };
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${String(value).replace(/\n/g, " ")}`);
    await fs.appendFile(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
