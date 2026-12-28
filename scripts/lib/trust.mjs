import {createPublicKey, verify} from "node:crypto";
import {promises as fs} from "node:fs";
import {array, text, ValidationError} from "./util.mjs";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_TRUST_STORE_BYTES = 1024 * 1024;

function validPublisherId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) return false;
  const segments = value.split(".");
  return segments.length >= 2 && segments.every((segment) =>
    segment.length > 0 &&
    segment.length <= 63 &&
    /^[A-Za-z0-9][A-Za-z0-9_-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(segment)
  );
}

function validAppId(value) {
  return validPublisherId(value);
}

function validKeyId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && /^[A-Za-z0-9._-]+$/.test(value);
}

export async function loadTrustStore(file) {
  let bytes;
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_TRUST_STORE_BYTES) throw new Error("trust store exceeds the size limit");
    bytes = await fs.readFile(file);
  } catch (error) {
    throw new ValidationError(file, `cannot read trust store: ${error.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new ValidationError(file, `invalid JSON: ${error.message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError(file, "must be an object");
  if (raw.formatVersion !== 1) throw new ValidationError(file, "formatVersion must be 1");
  if (!Array.isArray(raw.keys) || raw.keys.length === 0) throw new ValidationError(file, "keys must contain at least one key");
  const keys = new Map();
  for (const [index, value] of raw.keys.entries()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(file, `keys[${index}] is invalid`);
    const keyId = text(value.keyId, `keys[${index}].keyId`, 64);
    if (!validKeyId(keyId)) throw new ValidationError(file, `keys[${index}].keyId is invalid`);
    const publisherId = text(value.publisherId, `keys[${index}].publisherId`, 255);
    if (!validPublisherId(publisherId)) throw new ValidationError(file, `keys[${index}].publisherId is invalid`);
    const encoded = text(value.publicKey, `keys[${index}].publicKey`, 128);
    let rawKey;
    try {
      rawKey = Buffer.from(encoded, "base64url");
    } catch {
      throw new ValidationError(file, `keys[${index}].publicKey is not valid base64url`);
    }
    if (rawKey.length !== 32) throw new ValidationError(file, `keys[${index}].publicKey must decode to 32 bytes`);
    if (keys.has(keyId)) throw new ValidationError(file, `duplicate key id ${keyId}`);
    keys.set(keyId, {
      keyId,
      publisherId,
      publicKey: createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
        format: "der",
        type: "spki",
      }),
    });
  }
  const revokedPublishers = array(raw.revokedPublishers, `${file}:revokedPublishers`, {maximum: 4096});
  for (const [index, publisher] of revokedPublishers.entries()) {
    if (!validPublisherId(publisher)) throw new ValidationError(file, `revokedPublishers[${index}] is invalid`);
  }
  const revokedKeys = array(raw.revokedKeys, `${file}:revokedKeys`, {maximum: 4096});
  for (const [index, keyId] of revokedKeys.entries()) {
    if (!validKeyId(keyId)) throw new ValidationError(file, `revokedKeys[${index}] is invalid`);
  }
  return {
    keys,
    revokedPublishers: new Set(revokedPublishers),
    revokedKeys: new Set(revokedKeys),
  };
}

export function verifyWithTrust(trust, {manifestBytes, manifest, envelope, file}) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new ValidationError(file, "package.sig.json must be an object");
  }
  if (envelope.formatVersion !== 1) throw new ValidationError(file, "signature formatVersion must be 1");
  if (envelope.algorithm !== "ed25519") throw new ValidationError(file, "signature algorithm must be ed25519");
  if (!validKeyId(envelope.keyId)) throw new ValidationError(file, "signature keyId is invalid");
  if (typeof envelope.signature !== "string" || envelope.signature.length > 256) {
    throw new ValidationError(file, "signature is invalid");
  }
  let signature;
  try {
    signature = Buffer.from(envelope.signature, "base64url");
  } catch {
    throw new ValidationError(file, "signature is not valid base64url");
  }
  if (signature.length !== 64) throw new ValidationError(file, "signature must decode to 64 bytes");
  const trusted = trust.keys.get(envelope.keyId);
  if (!trusted) throw new ValidationError(file, `signing key ${envelope.keyId} is not in the trust store`);
  if (trusted.publisherId !== manifest.publisherId) {
    throw new ValidationError(file, `signing key ${envelope.keyId} belongs to ${trusted.publisherId}, not ${manifest.publisherId}`);
  }
  if (trust.revokedPublishers.has(manifest.publisherId)) {
    throw new ValidationError(file, `publisher ${manifest.publisherId} is revoked`);
  }
  if (trust.revokedKeys.has(envelope.keyId)) {
    throw new ValidationError(file, `signing key ${envelope.keyId} is revoked`);
  }
  if (!verify(null, manifestBytes, trusted.publicKey, Buffer.from(envelope.signature, "base64url"))) {
    throw new ValidationError(file, "manifest signature does not verify");
  }
  return envelope.keyId;
}

export {validAppId, validPublisherId, validKeyId};
