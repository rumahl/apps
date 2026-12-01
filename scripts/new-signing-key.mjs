#!/usr/bin/env node
/**
 * Create a new Ed25519 publishing key and print the trust-store entry.
 *
 * The key ID is a short, stable label the publisher chooses (for example
 * `example-1`). It is not derived from the key: the public key is registered
 * under that ID in trust/trust-store.json by a maintainer, and the same ID is
 * used in the submission form and in sign-release.mjs.
 *
 * Usage:
 *   node scripts/new-signing-key.mjs \
 *     --key-id example-1 --publisher com.example --out publisher.pem
 */
import {createPrivateKey, createPublicKey, generateKeyPairSync} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PUBLISHER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function usage(message) {
  if (message) console.error(`new-signing-key: ${message}`);
  console.error(`Usage: node scripts/new-signing-key.mjs \\
  --key-id ID --publisher PUBLISHER --out PRIVATE_KEY.pem

  --key-id      Short, stable label you choose, for example example-1.
  --publisher   Your publisher ID, for example com.example.
  --out         Where to write the private key. Never commit this file.`);
  process.exit(2);
}

function options(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined) usage("invalid arguments");
    result[name.slice(2)] = value;
  }
  return result;
}

const args = options(process.argv.slice(2));
if (!args["key-id"] || !args.publisher || !args.out) usage("missing required option");
if (!KEY_ID.test(args["key-id"])) usage("the key id must be 1-64 characters: letters, digits, dot, underscore or hyphen");
if (!PUBLISHER_ID.test(args.publisher)) usage("the publisher id must look like com.example");

const target = path.resolve(args.out);
try {
  await fs.access(target);
  console.error(`new-signing-key: refusing to overwrite ${target}`);
  process.exit(1);
} catch {
  // The file must not exist yet.
}

const {privateKey} = generateKeyPairSync("ed25519", {
  publicKeyEncoding: {type: "spki", format: "der"},
  privateKeyEncoding: {type: "pkcs8", format: "pem"},
});
await fs.writeFile(target, privateKey, {mode: 0o600, flag: "wx"});

// Derive the same value key-info.mjs prints, so both tools agree.
const loaded = createPrivateKey(privateKey);
const publicKey = createPublicKey(loaded).export({format: "jwk"});
if (!publicKey.x) {
  await fs.rm(target, {force: true});
  console.error("new-signing-key: generated key is not Ed25519");
  process.exit(1);
}

console.log(`Wrote the private key to ${target} (mode 0600).`);
console.log("Back it up somewhere safe and never commit it or copy it into CI.");
console.log();
console.log("Add this entry to trust/trust-store.json in your listing pull request:");
console.log();
console.log(JSON.stringify({
  keyId: args["key-id"],
  publisherId: args.publisher,
  publicKey: publicKey.x,
}, null, 2));
console.log();
console.log(`Then sign releases with --key-id ${args["key-id"]} and enter the same key ID in the submission form.`);
console.log("See docs/signing-keys.md for registration, rotation and the device trust store.");
