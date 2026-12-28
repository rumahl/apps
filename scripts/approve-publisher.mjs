#!/usr/bin/env node
/**
 * Maintainer helper: verify a publisher registration and add its public key to
 * trust/trust-store.json and trust/store-trust.json.
 *
 * The script does NOT sign the trust document. After it succeeds, sign
 * trust/store-trust.json with the offline root key and run verify-store-trust:
 *
 *   node scripts/sign-store-trust.mjs --key ROOT.pem --key-id ROOT_KEY_ID
 *   node scripts/verify-store-trust.mjs
 *
 * Usage:
 *   node scripts/approve-publisher.mjs --request publishers/com.example/example-1.json [--apply]
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  MAX_PUBLISHER_REGISTRATION_BYTES,
  validatePublisherRequestPath,
  verifyPublisherRegistration,
} from "./lib/publisher-registration.mjs";
import {ValidationError} from "./lib/util.mjs";

const root = process.cwd();
const args = {};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const value = argv[index];
  if (value === "--apply") {
    args.apply = true;
  } else if (value.startsWith("--") && argv[index + 1] !== undefined) {
    args[value.slice(2)] = argv[index + 1];
    index += 1;
  } else {
    console.error("Usage: node scripts/approve-publisher.mjs --request FILE [--apply]");
    process.exit(2);
  }
}
if (!args.request) {
  console.error("Usage: node scripts/approve-publisher.mjs --request FILE [--apply]");
  process.exit(2);
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function writeJson(file, value) {
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

try {
  const requestPath = path.resolve(args.request);
  const relative = path.relative(root, requestPath).replaceAll(path.sep, "/");
  const bytes = await fs.readFile(requestPath);
  if (bytes.length > MAX_PUBLISHER_REGISTRATION_BYTES) {
    throw new ValidationError(relative, "publisher registration exceeds 8 KiB");
  }
  const registration = verifyPublisherRegistration(JSON.parse(bytes.toString("utf8")), relative);
  validatePublisherRequestPath(relative, registration);

  const trustPath = path.join(root, "trust", "trust-store.json");
  const documentPath = path.join(root, "trust", "store-trust.json");
  const trust = await readJson(trustPath);
  const document = await readJson(documentPath);
  const existing = (trust.keys ?? []).find((key) => key.keyId === registration.keyId);
  if (existing) {
    if (existing.publisherId !== registration.publisherId || existing.publicKey !== registration.publicKey) {
      throw new ValidationError(relative, "conflicts with an existing trust-store key id");
    }
    console.log(`Key ${registration.keyId} is already present in trust/trust-store.json.`);
  }
  const published = (document.publisherKeys ?? []).find((key) => key.keyId === registration.keyId);
  if (published && (published.publisherId !== registration.publisherId || published.publicKey !== registration.publicKey)) {
    throw new ValidationError(relative, "conflicts with an existing store-trust publisher key");
  }

  console.log(`Verified ${registration.publisherId} key ${registration.keyId}`);
  console.log(`GitHub identity: ${registration.githubAccount}${registration.githubOrg ? ` (${registration.githubOrg})` : ""}`);
  console.log(JSON.stringify(registration.trustEntry, null, 2));

  if (!args.apply) {
    console.log();
    console.log("Dry run only. Re-run with --apply to update trust/trust-store.json and trust/store-trust.json,");
    console.log("then sign trust/store-trust.json with the offline root key and run verify-store-trust.mjs.");
    process.exit(0);
  }

  let changed = false;
  if (!existing) {
    trust.keys = [...(trust.keys ?? []), registration.trustEntry];
    await writeJson(trustPath, trust);
    changed = true;
  }
  if (!published) {
    document.publisherKeys = [...(document.publisherKeys ?? []), registration.trustEntry];
    document.version = Number.isInteger(document.version) ? document.version + 1 : 1;
    await writeJson(documentPath, document);
    changed = true;
  }
  if (changed) {
    console.log();
    console.log("Updated trust/trust-store.json and trust/store-trust.json.");
    console.log("Next steps:");
    console.log("  1. node scripts/sign-store-trust.mjs --key ROOT.pem --key-id ROOT_KEY_ID");
    console.log("  2. node scripts/verify-store-trust.mjs");
    console.log("  3. node scripts/validate.mjs");
  } else {
    console.log("No trust-store changes were needed.");
  }
} catch (error) {
  console.error(error instanceof ValidationError ? `FAILED ${error.message}` : error);
  process.exit(1);
}
