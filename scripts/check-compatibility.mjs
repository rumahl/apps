#!/usr/bin/env node
/**
 * Static compatibility check for catalog apps.
 *
 * It inspects the pinned image manifests and configs without running them and
 * compares the image contract with the package manifest. It catches the most
 * common update breakages: a missing architecture, an image with no entrypoint,
 * a moved port, an unmounted data volume or a multi-service stack on an OS
 * without multi-service support.
 *
 * Usage:
 *   node scripts/check-compatibility.mjs
 *   node scripts/check-compatibility.mjs --app io.home-assistant.app
 *   node scripts/check-compatibility.mjs --json compatibility-report.json
 *   RUMAHL_OS_FEATURES=container node scripts/check-compatibility.mjs --strict
 */
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";
import {validateManifest} from "./lib/catalog.mjs";
import {checkManifest, printCompatibility} from "./lib/compatibility.mjs";
import {RegistryError} from "./lib/registry.mjs";
import {readJson, ValidationError} from "./lib/util.mjs";

const root = process.cwd();
const args = process.argv.slice(2);
const appFilter = (() => {
  const index = args.indexOf("--app");
  return index === -1 ? "" : args[index + 1] ?? "";
})();
const jsonPath = (() => {
  const index = args.indexOf("--json");
  return index === -1 ? "" : args[index + 1] ?? "";
})();
const strict = args.includes("--strict");
const platforms = (() => {
  const index = args.indexOf("--platforms");
  const value = index === -1 ? process.env.RUMAHL_REQUIRED_PLATFORMS : args[index + 1];
  return (value || "linux/amd64,linux/arm64").split(",").map((entry) => entry.trim()).filter(Boolean);
})();
const osFeatures = (() => {
  const index = args.indexOf("--os-features");
  const value = index === -1 ? process.env.RUMAHL_OS_FEATURES : args[index + 1];
  return new Set((value || "container,container-services").split(",").map((entry) => entry.trim()).filter(Boolean));
})();

async function checkApp(appId) {
  const appRoot = path.join(root, "apps", appId);
  const listing = await readJson(path.join(appRoot, "listing.json"));
  const manifestPath = path.join(appRoot, "releases", listing.release, "package.json");
  const manifest = await readJson(manifestPath);
  validateManifest(manifest, manifestPath);
  return checkManifest(manifest, {appId, platforms, osFeatures, strict});
}

async function main() {
  const appsRoot = path.join(root, "apps");
  let appIds;
  try {
    appIds = (await fs.readdir(appsRoot, {withFileTypes: true}))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((appId) => !appFilter || appId === appFilter)
      .sort();
  } catch (error) {
    throw new ValidationError(appsRoot, `cannot read apps directory: ${error.message}`);
  }
  if (appFilter && appIds.length === 0) throw new ValidationError(appFilter, "unknown app");

  const report = [];
  for (const appId of appIds) {
    try {
      report.push(await checkApp(appId));
    } catch (error) {
      report.push({appId, ok: false, errors: [error.message], warnings: [], info: [], services: []});
    }
  }
  for (const app of report) printCompatibility(app);

  if (jsonPath) {
    await fs.writeFile(path.resolve(jsonPath), `${JSON.stringify({
      formatVersion: 1,
      generatedAt: new Date().toISOString(),
      platforms,
      osFeatures: [...osFeatures],
      apps: report,
    }, null, 2)}\n`);
    console.log(`Report: ${path.resolve(jsonPath)}`);
  }

  const failed = report.filter((app) => !app.ok);
  if (failed.length) {
    console.error(`${failed.length} app(s) failed compatibility checks.`);
    process.exit(1);
  }
  console.log(`Compatibility ok for ${report.length} app(s).`);
}

try {
  await main();
} catch (error) {
  if (error instanceof ValidationError || error instanceof RegistryError) {
    console.error(`check-compatibility: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
