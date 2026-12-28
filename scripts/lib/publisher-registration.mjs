/**
 * Signed publisher-key registration requests.
 *
 * A developer signs a bounded JSON request with the private key they want the
 * store to trust. The public key and proof are reviewed and added to the
 * root-signed store trust document; the private key never leaves the developer.
 *
 * Canonical bytes (UTF-8) covered by the Ed25519 proof:
 *
 *   rumahl.publisher-registration.v1
 *   publisherId=<publisher>
 *   keyId=<key id>
 *   publicKey=<base64url 32-byte Ed25519 public key>
 *   githubAccount=<login>
 *   githubOrg=<org or empty>
 *   createdAt=<unix seconds>
 *
 * A trailing newline is included. The canonical form is shared with
 * rumahl-package in the rumahl repository.
 */
import {createPublicKey, verify} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import {text, ValidationError} from "./util.mjs";
import {validKeyId, validPublisherId} from "./trust.mjs";

export const PUBLISHER_REGISTRATION_KIND = "rumahl.publisher-registration.v1";
export const MAX_PUBLISHER_REGISTRATION_BYTES = 8 * 1024;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PUBLIC_KEY_LENGTH = 32;
const ED25519_SIGNATURE_LENGTH = 64;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

export function validGithubLogin(value) {
  return typeof value === "string" && GITHUB_LOGIN.test(value);
}

export function canonicalPublisherRegistration({
  publisherId,
  keyId,
  publicKey,
  githubAccount,
  githubOrg = null,
  createdAt,
}) {
  return `${PUBLISHER_REGISTRATION_KIND}\npublisherId=${publisherId}\nkeyId=${keyId}\npublicKey=${publicKey}\ngithubAccount=${githubAccount}\ngithubOrg=${githubOrg ?? ""}\ncreatedAt=${createdAt}\n`;
}

function decodeBase64Url(value, field) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || !BASE64URL.test(value)) {
    throw new ValidationError(field, "must be base64url without padding");
  }
  return Buffer.from(value, "base64url");
}

function exactKeys(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(label, "must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ValidationError(`${label}.${key}`, "is not allowed");
  }
}

/**
 * Verifies a publisher registration document and its proof-of-possession.
 * Returns the normalized registration plus its trust-store key entry.
 */
export function verifyPublisherRegistration(value, label = "publisher registration") {
  const allowed = new Set([
    "formatVersion",
    "kind",
    "publisherId",
    "keyId",
    "publicKey",
    "githubAccount",
    "githubOrg",
    "createdAt",
    "proof",
  ]);
  exactKeys(value, allowed, label);
  if (value.formatVersion !== 1) {
    throw new ValidationError(`${label}.formatVersion`, "must be 1");
  }
  if (value.kind !== PUBLISHER_REGISTRATION_KIND) {
    throw new ValidationError(`${label}.kind`, `must be ${PUBLISHER_REGISTRATION_KIND}`);
  }
  const publisherId = text(value.publisherId, `${label}.publisherId`, 255);
  if (!validPublisherId(publisherId)) {
    throw new ValidationError(`${label}.publisherId`, "is invalid");
  }
  const keyId = text(value.keyId, `${label}.keyId`, 64);
  if (!validKeyId(keyId)) {
    throw new ValidationError(`${label}.keyId`, "is invalid");
  }
  const publicKey = text(value.publicKey, `${label}.publicKey`, 128);
  const publicKeyBytes = decodeBase64Url(publicKey, `${label}.publicKey`);
  if (publicKeyBytes.length !== ED25519_PUBLIC_KEY_LENGTH) {
    throw new ValidationError(`${label}.publicKey`, "must decode to 32 bytes");
  }
  const githubAccount = text(value.githubAccount, `${label}.githubAccount`, 39);
  if (!validGithubLogin(githubAccount)) {
    throw new ValidationError(`${label}.githubAccount`, "is not a valid GitHub login");
  }
  let githubOrg = null;
  if (value.githubOrg !== undefined) {
    githubOrg = text(value.githubOrg, `${label}.githubOrg`, 39);
    if (!validGithubLogin(githubOrg)) {
      throw new ValidationError(`${label}.githubOrg`, "is not a valid GitHub organization");
    }
  }
  if (!Number.isSafeInteger(value.createdAt) || value.createdAt <= 0) {
    throw new ValidationError(`${label}.createdAt`, "must be a positive Unix timestamp in seconds");
  }
  const proof = text(value.proof, `${label}.proof`, 256);
  const proofBytes = decodeBase64Url(proof, `${label}.proof`);
  if (proofBytes.length !== ED25519_SIGNATURE_LENGTH) {
    throw new ValidationError(`${label}.proof`, "must decode to 64 bytes");
  }
  let key;
  try {
    key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKeyBytes]),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new ValidationError(`${label}.publicKey`, "is not a valid Ed25519 public key");
  }
  const canonical = Buffer.from(canonicalPublisherRegistration({
    publisherId,
    keyId,
    publicKey,
    githubAccount,
    githubOrg,
    createdAt: value.createdAt,
  }), "utf8");
  if (!verify(null, canonical, key, proofBytes)) {
    throw new ValidationError(`${label}.proof`, "does not verify for this public key");
  }
  return {
    formatVersion: 1,
    kind: PUBLISHER_REGISTRATION_KIND,
    publisherId,
    keyId,
    publicKey,
    githubAccount,
    githubOrg,
    createdAt: value.createdAt,
    proof,
    trustEntry: {keyId, publisherId, publicKey},
  };
}

/** Validates the repository-relative request path publishers/<publisher>/<key>.json. */
export function validatePublisherRequestPath(relativePath, registration) {
  const normalized = String(relativePath ?? "").replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (
    parts.length !== 3 ||
    parts[0] !== "publishers" ||
    !parts[2].endsWith(".json") ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new ValidationError(normalized, "publisher registration must live at publishers/<publisherId>/<keyId>.json");
  }
  const [, directoryPublisher, filename] = parts;
  const fileKey = filename.slice(0, -".json".length);
  if (directoryPublisher !== registration.publisherId) {
    throw new ValidationError(normalized, `directory does not match publisherId ${registration.publisherId}`);
  }
  if (fileKey !== registration.keyId) {
    throw new ValidationError(normalized, `filename does not match keyId ${registration.keyId}`);
  }
}

async function collectJsonFiles(directory) {
  const files = [];
  let entries;
  try {
    entries = await fs.readdir(directory, {withFileTypes: true});
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectJsonFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith(".json")) files.push(absolute);
  }
  return files.sort();
}

/**
 * Validates every publishers/<publisherId>/<keyId>.json request in the
 * repository. A registered key must match the trust store entry exactly; an
 * unregistered request is a pending registration and is allowed.
 */
export async function validatePublisherRegistrations(root) {
  const directory = path.join(root, "publishers");
  const files = await collectJsonFiles(directory);
  const trustPath = path.join(root, "trust", "trust-store.json");
  let trust;
  try {
    trust = JSON.parse(await fs.readFile(trustPath, "utf8"));
  } catch (error) {
    throw new ValidationError("trust/trust-store.json", `cannot read: ${error.message}`);
  }
  const trustKeys = new Map((trust.keys ?? []).map((key) => [key.keyId, key]));
  const seen = new Map();
  for (const absolute of files) {
    const relative = path.relative(root, absolute).replaceAll(path.sep, "/");
    let value;
    try {
      const bytes = await fs.readFile(absolute);
      if (bytes.length > MAX_PUBLISHER_REGISTRATION_BYTES) {
        throw new ValidationError(relative, "publisher registration exceeds 8 KiB");
      }
      value = JSON.parse(bytes.toString("utf8"));
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw new ValidationError(relative, `invalid JSON: ${error.message}`);
    }
    const registration = verifyPublisherRegistration(value, relative);
    validatePublisherRequestPath(relative, registration);
    if (seen.has(registration.keyId)) {
      throw new ValidationError(relative, `duplicate keyId; already declared in ${seen.get(registration.keyId)}`);
    }
    seen.set(registration.keyId, relative);
    const registered = trustKeys.get(registration.keyId);
    if (registered) {
      if (registered.publisherId !== registration.publisherId || registered.publicKey !== registration.publicKey) {
        throw new ValidationError(relative, "conflicts with the registered key in trust/trust-store.json");
      }
    }
  }
  return {files: files.length, pending: [...seen.keys()].filter((keyId) => !trustKeys.has(keyId)).length};
}
