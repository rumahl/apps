#!/usr/bin/env node
/**
 * Sign the store trust document with the offline root key.
 *
 * The root key authorizes publisher keys, catalog signing keys and revocations
 * for every rumahl OS device. It is never stored in CI. Run this on the signing
 * machine after editing trust/store-trust.json and bumping `version`.
 *
 * Usage:
 *   node scripts/sign-store-trust.mjs \
 *     --key /run/secrets/rumahl-store-root-2026-1.pem \
 *     --key-id rumahl-store-root-2026-1
 */
import {createPrivateKey, sign} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const args = {};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 2) {
  if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) {
    console.error("sign-store-trust: invalid arguments");
    process.exit(2);
  }
  args[argv[index].slice(2)] = argv[index + 1];
}
if (!args.key || !args["key-id"]) {
  console.error("Usage: node scripts/sign-store-trust.mjs --key ROOT.pem --key-id ROOT_KEY_ID");
  process.exit(2);
}

const file = path.join(root, "trust", "store-trust.json");
const document = JSON.parse(await fs.readFile(file, "utf8"));
if (document.formatVersion !== 1) throw new Error("store-trust.json: unsupported formatVersion");
if (!Number.isInteger(document.version) || document.version < 1) throw new Error("store-trust.json: version must be a positive integer");
if (typeof document.expires !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(document.expires)) {
  throw new Error("store-trust.json: expires must be an RFC 3339 UTC timestamp");
}
if (Date.parse(document.expires) <= Date.now()) throw new Error("store-trust.json: expires is in the past");
if (!Array.isArray(document.publisherKeys) || document.publisherKeys.length === 0) {
  throw new Error("store-trust.json: publisherKeys is empty");
}
if (!Array.isArray(document.catalogKeys) || document.catalogKeys.length === 0) {
  throw new Error("store-trust.json: catalogKeys is empty");
}

const key = createPrivateKey(await fs.readFile(path.resolve(args.key)));
const bytes = await fs.readFile(file);
const signature = sign(null, bytes, key);
const envelope = {
  formatVersion: 1,
  keyId: args["key-id"],
  signature: signature.toString("base64url"),
};
await fs.writeFile(path.join(root, "trust", "store-trust.sig.json"), `${JSON.stringify(envelope, null, 2)}\n`);
console.log(`Signed store-trust.json version ${document.version} with ${args["key-id"]}.`);
