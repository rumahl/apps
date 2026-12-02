#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import {writePackages} from "./lib/catalog.mjs";
import {readJson, ValidationError} from "./lib/util.mjs";

const root = process.cwd();
try {
  const config = await readJson(path.join(root, "store.config.json"));
  const rawBaseUrl = process.env.STORE_RAW_BASE_URL || config.rawBaseUrl;
  if (typeof rawBaseUrl !== "string" || !/^https:\/\//.test(rawBaseUrl)) {
    throw new ValidationError("store.config.json:rawBaseUrl", "must be an HTTPS URL");
  }
  let previousVersion = 0;
  try {
    const previous = await readJson(path.join(root, "store.json"));
    if (Number.isInteger(previous.catalogVersion) && previous.catalogVersion > 0) {
      previousVersion = previous.catalogVersion;
    }
  } catch {
    previousVersion = 0;
  }
  const trust = await readJson(path.join(root, "trust", "store-trust.json"));
  // 30 days: the catalog is rebuilt weekly and on every change. Devices reject
  // an expired or rolled-back catalog for the official store.
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const catalog = await writePackages(root, {
    rawBaseUrl,
    catalogVersion: previousVersion + 1,
    expires,
    trustVersion: Number.isInteger(trust.version) ? trust.version : undefined,
  });
  console.log(`Wrote ${catalog.apps.length} app(s) and ${catalog.themes.length} theme(s) to store.json.`);
  console.log(`Raw base: ${rawBaseUrl}`);
} catch (error) {
  if (error instanceof ValidationError) {
    console.error(`FAILED ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
