#!/usr/bin/env node
/**
 * Verify the root signature, expiry and publisher-key sync of the store trust
 * document. CI runs this on every pull request.
 */
import {createPublicKey, verify} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const read = async (name) => JSON.parse(await fs.readFile(path.join(root, name), "utf8"));

const roots = await read("trust/root-keys.json");
const document = await read("trust/store-trust.json");
const envelope = await read("trust/store-trust.sig.json");
const trust = await read("trust/trust-store.json");

if (roots.formatVersion !== 1 || !Array.isArray(roots.rootKeys)) throw new Error("root-keys.json: invalid format");
if (document.formatVersion !== 1) throw new Error("store-trust.json: unsupported formatVersion");
if (!Number.isInteger(document.version) || document.version < 1) throw new Error("store-trust.json: invalid version");
if (!(Date.parse(document.expires) > Date.now())) throw new Error("store-trust.json: expired");
if (envelope.formatVersion !== 1) throw new Error("store-trust.sig.json: unsupported formatVersion");
const rootKey = roots.rootKeys.find((key) => key.keyId === envelope.keyId);
if (!rootKey) throw new Error(`store-trust.sig.json: root key ${envelope.keyId} is not trusted`);
const publicKey = createPublicKey({key: {kty: "OKP", crv: "Ed25519", x: rootKey.publicKey}, format: "jwk"});
const bytes = await fs.readFile(path.join(root, "trust/store-trust.json"));
if (!verify(null, bytes, publicKey, Buffer.from(envelope.signature, "base64url"))) {
  throw new Error("store-trust.json: invalid root signature");
}

const normalize = (keys) => keys
  .map((key) => `${key.keyId}\u0000${key.publisherId}\u0000${key.publicKey}`)
  .sort();
if (JSON.stringify(normalize(document.publisherKeys)) !== JSON.stringify(normalize(trust.keys))) {
  throw new Error("store-trust.json: publisherKeys do not match trust/trust-store.json; re-sign after changing the trust store");
}
if (JSON.stringify([...(document.revokedKeys ?? [])].sort()) !== JSON.stringify([...(trust.revokedKeys ?? [])].sort())) {
  throw new Error("store-trust.json: revokedKeys do not match trust/trust-store.json");
}
if (JSON.stringify([...(document.revokedPublishers ?? [])].sort()) !== JSON.stringify([...(trust.revokedPublishers ?? [])].sort())) {
  throw new Error("store-trust.json: revokedPublishers do not match trust/trust-store.json");
}
if (!Array.isArray(document.catalogKeys) || document.catalogKeys.length === 0) {
  throw new Error("store-trust.json: no catalog signing key");
}
console.log(`store trust ok: version ${document.version}, ${document.publisherKeys.length} publisher key(s), ${document.catalogKeys.length} catalog key(s).`);
