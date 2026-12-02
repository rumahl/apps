#!/usr/bin/env node
/**
 * Verify a developer's GitHub account and optional organization membership,
 * then annotate the listing. Run this on a maintainer machine with `gh`
 * authenticated; CI does not have organization membership access.
 *
 * Usage:
 *   node scripts/verify-developer.mjs \
 *     --listing apps/app.example/listing.json --user alice --org example-org
 */
import {execFileSync} from "node:child_process";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

function usage(message) {
  if (message) console.error(`verify-developer: ${message}`);
  console.error("Usage: node scripts/verify-developer.mjs (--listing PATH | --showcase PATH --app ID) --user LOGIN [--org ORG]");
  process.exit(2);
}

const argv = process.argv.slice(2);
const args = {};
for (let index = 0; index < argv.length; index += 2) {
  if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) usage("invalid arguments");
  args[argv[index].slice(2)] = argv[index + 1];
}
if ((!args.listing && !args.showcase) || !args.user) usage("--listing or --showcase and --user are required");
if (args.showcase && !args.app) usage("--app is required with --showcase");
if (!LOGIN.test(args.user)) usage("--user must be a GitHub login");
if (args.org && !LOGIN.test(args.org)) usage("--org must be a GitHub login");

function github(arguments_) {
  try {
    return execFileSync("gh", ["api", ...arguments_], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
  } catch (error) {
    const detail = String(error.stderr ?? "").trim().split("\n")[0];
    throw new Error(detail || "gh api failed");
  }
}

const user = JSON.parse(github([`users/${args.user}`]));
if (!user || (user.type !== "User" && user.type !== "Organization")) {
  throw new Error(`${args.user} is not a GitHub user or organization`);
}
console.log(`GitHub: ${user.login} (${user.type}${user.name ? `, ${user.name}` : ""})`);

let member = null;
if (args.org) {
  const org = JSON.parse(github([`orgs/${args.org}`]));
  if (!org || org.type !== "Organization") throw new Error(`${args.org} is not a GitHub organization`);
  try {
    github(["-X", "GET", `orgs/${args.org}/members/${args.user}`]);
    member = true;
  } catch {
    try {
      github(["-X", "GET", `orgs/${args.org}/public_members/${args.user}`]);
      member = true;
    } catch {
      member = false;
    }
  }
  if (!member) throw new Error(`${args.user} is not a member of ${args.org}`);
  console.log(`Membership: ${args.user} is a member of ${args.org}.`);
}

const targetPath = path.resolve(args.listing || args.showcase);
const document = JSON.parse(await fs.readFile(targetPath, "utf8"));
let target = document;
if (args.showcase) {
  target = document.apps?.find((app) => app.id === args.app);
  if (!target) throw new Error(`${args.app} is not in ${args.showcase}`);
}
target.developerGithub = args.user;
if (args.org) target.developerOrg = args.org;
else delete target.developerOrg;
target.developerVerified = {
  method: "github-cli",
  user: args.user,
  org: args.org || null,
  checkedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
};
await fs.writeFile(targetPath, `${JSON.stringify(document, null, 2)}\n`);
console.log(`Updated ${args.app ? `${args.app} in ` : ""}${path.relative(process.cwd(), targetPath)}.`);
