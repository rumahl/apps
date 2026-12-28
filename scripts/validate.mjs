#!/usr/bin/env node
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {buildCatalog, validatePackageDocuments} from "./lib/catalog.mjs";
import {readJson, ValidationError} from "./lib/util.mjs";
import {validatePublisherRegistrations} from "./lib/publisher-registration.mjs";

const root = process.cwd();

async function rejectPrivateKeys(directory) {
  const entries = await fs.readdir(directory, {withFileTypes: true});
  for (const entry of entries) {
    if (["node_modules", ".git", "packages", "theme-packages", "catalog"].includes(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await rejectPrivateKeys(absolute);
      continue;
    }
    if (/(\.pem|\.key|\.keystore|id_ed25519)$/i.test(entry.name)) {
      throw new ValidationError(path.relative(root, absolute), "private key material must not be committed");
    }
  }
}

try {
  const config = await readJson(path.join(root, "store.config.json"));
  const rawBaseUrl = process.env.STORE_RAW_BASE_URL || config.rawBaseUrl;
  if (typeof rawBaseUrl !== "string" || !/^https:\/\//.test(rawBaseUrl)) {
    throw new ValidationError("store.config.json:rawBaseUrl", "must be an HTTPS URL");
  }
  await rejectPrivateKeys(root);
  const {catalog} = await buildCatalog(root, {rawBaseUrl});
  await validatePackageDocuments(root, {rawBaseUrl});
  const registrations = await validatePublisherRegistrations(root);
  console.log(`Validated ${catalog.apps.length} app(s) and ${catalog.themes.length} theme(s).`);
  if (registrations.files > 0) {
    console.log(`Publisher registrations: ${registrations.files} file(s), ${registrations.pending} pending approval.`);
  }
  console.log(`Catalog: ${catalog.name}`);
} catch (error) {
  if (error instanceof ValidationError) {
    console.error(`FAILED ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
