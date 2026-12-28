#!/usr/bin/env node
/**
 * Verify one signed publisher registration request offline.
 *
 * Usage:
 *   node scripts/verify-publisher-registration.mjs --file publishers/com.example/example-1.json
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {MAX_PUBLISHER_REGISTRATION_BYTES, verifyPublisherRegistration} from "./lib/publisher-registration.mjs";
import {ValidationError} from "./lib/util.mjs";

const args = {};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 2) {
  if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) {
    console.error("Usage: node scripts/verify-publisher-registration.mjs --file REQUEST.json");
    process.exit(2);
  }
  args[argv[index].slice(2)] = argv[index + 1];
}
if (!args.file) {
  console.error("Usage: node scripts/verify-publisher-registration.mjs --file REQUEST.json");
  process.exit(2);
}
try {
  const file = path.resolve(args.file);
  const bytes = await fs.readFile(file);
  if (bytes.length > MAX_PUBLISHER_REGISTRATION_BYTES) {
    throw new ValidationError(args.file, "publisher registration exceeds 8 KiB");
  }
  const registration = verifyPublisherRegistration(JSON.parse(bytes.toString("utf8")), args.file);
  console.log(`Verified publisher registration for ${registration.publisherId}`);
  console.log(`Key ID: ${registration.keyId}`);
  console.log(`Public key: ${registration.publicKey}`);
  console.log(`GitHub: ${registration.githubAccount}${registration.githubOrg ? ` (${registration.githubOrg})` : ""}`);
  console.log(`Created at: ${registration.createdAt}`);
  console.log();
  console.log("Trust-store entry:");
  console.log(JSON.stringify(registration.trustEntry, null, 2));
} catch (error) {
  console.error(error instanceof ValidationError ? `FAILED ${error.message}` : error);
  process.exit(1);
}
