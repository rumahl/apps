#!/usr/bin/env node
import {createPrivateKey, createPublicKey} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const [keyPath, ...rest] = process.argv.slice(2);
if (!keyPath) {
  console.error("Usage: node scripts/key-info.mjs PRIVATE_KEY.pem --key-id ID --publisher PUBLISHER");
  process.exit(2);
}
const options = {};
for (let index = 0; index < rest.length; index += 2) {
  if (!rest[index]?.startsWith("--") || rest[index + 1] === undefined) {
    console.error("key-info: invalid arguments");
    process.exit(2);
  }
  options[rest[index].slice(2)] = rest[index + 1];
}
if (!options["key-id"] || !options.publisher) {
  console.error("key-info: --key-id and --publisher are required");
  process.exit(2);
}
const privateKey = createPrivateKey(await fs.readFile(path.resolve(keyPath)));
const publicKey = createPublicKey(privateKey).export({format: "jwk"});
if (!publicKey.x) {
  console.error("key-info: not an Ed25519 key");
  process.exit(1);
}
console.log(JSON.stringify({
  keyId: options["key-id"],
  publisherId: options.publisher,
  publicKey: publicKey.x,
}, null, 2));
