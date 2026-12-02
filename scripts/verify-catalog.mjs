#!/usr/bin/env node
/**
 * Verify the catalog signature, its expiry and its version. CI runs this on
 * every pull request; the official store is the only source that needs it.
 */
import {createPublicKey, verify} from "node:crypto";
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
console.log(`Catalog ok: version ${catalog.catalogVersion}, signed by ${envelope.keyId}, expires ${catalog.expires}.`);
