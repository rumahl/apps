#!/usr/bin/env node
/**
 * Sign the generated catalog with a catalog key authorized by the store trust
 * metadata. CI runs this with the CATALOG_SIGNING_KEY secret; the key never
 * appears in the repository.
 *
 * Usage:
 *   node scripts/sign-catalog.mjs --key CATALOG.pem --key-id rumahl-catalog-2026-1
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
    console.error("sign-catalog: invalid arguments");
    process.exit(2);
  }
  args[argv[index].slice(2)] = argv[index + 1];
}
if (!args.key || !args["key-id"]) {
  console.error("Usage: node scripts/sign-catalog.mjs --key CATALOG.pem --key-id KEY_ID");
  process.exit(2);
}

const catalogPath = path.join(root, "store.json");
const catalog = JSON.parse(await fs.readFile(catalogPath, "utf8"));
if (!Number.isInteger(catalog.catalogVersion) || catalog.catalogVersion < 1) {
  throw new Error("store.json: catalogVersion is missing");
}
if (typeof catalog.expires !== "string" || !(Date.parse(catalog.expires) > Date.now())) {
  throw new Error("store.json: expires is missing or in the past");
}
const key = createPrivateKey(await fs.readFile(path.resolve(args.key)));
const bytes = await fs.readFile(catalogPath);
const signature = sign(null, bytes, key);
await fs.writeFile(path.join(root, "store.sig.json"), `${JSON.stringify({
  formatVersion: 1,
  keyId: args["key-id"],
  signature: signature.toString("base64url"),
}, null, 2)}\n`);
console.log(`Signed store.json catalogVersion ${catalog.catalogVersion} with ${args["key-id"]}.`);
