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
  const catalog = await writePackages(root, {rawBaseUrl});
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
