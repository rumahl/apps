#!/usr/bin/env node
/**
 * Verify the catalog signature, its expiry and its version. CI runs this on
 * every pull request; the official store is the only source that needs it.
 */
import {createHash, createPublicKey, verify} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const read = async (name) => JSON.parse(await fs.readFile(path.join(root, name), "utf8"));

const trust = await read("trust/store-trust.json");
const envelope = await read("store.sig.json");
const bytes = await fs.readFile(path.join(root, "store.json"));
const catalog = JSON.parse(bytes.toString("utf8"));

if (!Number.isInteger(catalog.catalogVersion) || catalog.catalogVersion < 1) {
  throw new Error("store.json: catalogVersion is missing");
}
if (!(Date.parse(catalog.expires) > Date.now())) throw new Error("store.json: expired");
if (envelope.formatVersion !== 1) throw new Error("store.sig.json: unsupported formatVersion");
const key = (trust.catalogKeys ?? []).find((item) => item.keyId === envelope.keyId);
if (!key) throw new Error(`store.sig.json: catalog key ${envelope.keyId} is not authorized`);
const publicKey = createPublicKey({key: {kty: "OKP", crv: "Ed25519", x: key.publicKey}, format: "jwk"});
if (!verify(null, bytes, publicKey, Buffer.from(envelope.signature, "base64url"))) {
  throw new Error("store.json: invalid catalog signature");
}
if (catalog.catalogFormat !== 2) throw new Error("store.json: catalogFormat 2 is missing");
if (!Array.isArray(catalog.apps)) throw new Error("store.json: apps is missing");
const referenced = new Set();
for (const app of catalog.apps) {
  if (!app || typeof app !== "object") throw new Error("store.json: invalid app entry");
  if (typeof app.detailPath !== "string" || !/^catalog\/apps\/[A-Za-z0-9._-]+\/[0-9a-f]{64}\.json$/.test(app.detailPath)) {
    throw new Error(`store.json: ${app.id ?? "app"} has an invalid detailPath`);
  }
  if (typeof app.detailPath !== "string" || !app.detailPath.startsWith(`catalog/apps/${app.id}/`)) {
    throw new Error(`store.json: ${app.id ?? "app"} detailPath does not belong to the app`);
  }
  if (!/^[0-9a-f]{64}$/.test(app.detailSha256 ?? "")) {
    throw new Error(`store.json: ${app.id} detailSha256 is missing`);
  }
  const bytes = await fs.readFile(path.join(root, app.detailPath));
  if (bytes.length !== app.detailBytes) throw new Error(`${app.detailPath}: size mismatch`);
  if (createHash("sha256").update(bytes).digest("hex") !== app.detailSha256) {
    throw new Error(`${app.detailPath}: hash mismatch`);
  }
  const detail = JSON.parse(bytes.toString("utf8"));
  if (detail.id !== app.id) throw new Error(`${app.detailPath}: app id mismatch`);
  if (!Array.isArray(detail.versionHistory)) throw new Error(`${app.detailPath}: versionHistory is missing`);
  if (!Array.isArray(detail.securityAdvisories)) throw new Error(`${app.detailPath}: securityAdvisories is missing`);
  if (typeof detail.releaseNotes !== "string") throw new Error(`${app.detailPath}: releaseNotes is missing`);
  // Every listing field in the index must be byte-for-byte the same in the
  // detail file; only the heavy fields are removed from the index.
  for (const [key, value] of Object.entries(app)) {
    if (["detailPath", "detailUrl", "detailSha256", "detailBytes"].includes(key)) continue;
    if (JSON.stringify(detail[key]) !== JSON.stringify(value)) {
      throw new Error(`${app.detailPath}: index field ${key} differs from detail`);
    }
  }
  referenced.add(app.detailPath);
}
const catalogRoot = path.join(root, "catalog", "apps");
const present = [];
async function walk(directory) {
  let entries;
  try { entries = await fs.readdir(directory, {withFileTypes: true}); } catch { return; }
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(absolute);
    else present.push(path.relative(root, absolute).split(path.sep).join("/"));
  }
}
await walk(catalogRoot);
const extra = present.filter((file) => !referenced.has(file));
if (extra.length) throw new Error(`catalog: unreferenced file(s): ${extra.slice(0, 3).join(", ")}`);

console.log(`Catalog ok: version ${catalog.catalogVersion}, format ${catalog.catalogFormat}, ${catalog.apps.length} app detail file(s), signed by ${envelope.keyId}, expires ${catalog.expires}.`);
