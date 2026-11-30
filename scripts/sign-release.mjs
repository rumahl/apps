#!/usr/bin/env node
import {createPrivateKey, sign} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {listFiles, readJson, sha256, writeBytes, writeJson} from "./lib/util.mjs";
import {validateManifest} from "./lib/catalog.mjs";

function usage(message) {
  if (message) console.error(`sign-release: ${message}`);
  console.error(`Usage: node scripts/sign-release.mjs \\
  --release DIR \\
  --manifest TEMPLATE.json \\
  --key PRIVATE_KEY.pem \\
  --key-id KEY_ID`);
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
if (!args.release || !args.manifest || !args.key || !args["key-id"]) usage("missing required option");
const release = path.resolve(args.release);
const manifestTemplate = await readJson(path.resolve(args.manifest));
const files = await listFiles(release, {exclude: ["package.json", "package.sig.json"]});
const manifest = {
  ...manifestTemplate,
  files: files.map((file) => ({
    path: file.relative,
    size: 0,
    sha256: "",
  })),
};
for (const [index, file] of files.entries()) {
  const bytes = await fs.readFile(file.absolute);
  manifest.files[index] = {
    path: file.relative,
    size: bytes.length,
    sha256: sha256(bytes),
  };
}
validateManifest(manifest, path.join(release, "package.json"));
const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
const privateKey = createPrivateKey(await fs.readFile(path.resolve(args.key)));
const signature = sign(null, manifestBytes, privateKey);
await writeBytes(path.join(release, "package.json"), manifestBytes);
await writeJson(path.join(release, "package.sig.json"), {
  formatVersion: 1,
  algorithm: "ed25519",
  keyId: args["key-id"],
  signature: signature.toString("base64url"),
});
console.log(`Signed ${manifest.app.appId}@${manifest.app.version} with ${args["key-id"]}.`);
