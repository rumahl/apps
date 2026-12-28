import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync, sign} from "node:crypto";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PUBLISHER_REGISTRATION_KIND,
  canonicalPublisherRegistration,
  validatePublisherRegistrations,
  validatePublisherRequestPath,
  verifyPublisherRegistration,
} from "./lib/publisher-registration.mjs";

function makeRegistration(overrides = {}) {
  const {publicKey, privateKey} = generateKeyPairSync("ed25519");
  const publicBytes = publicKey.export({format: "jwk"}).x;
  const fields = {
    publisherId: "com.example",
    keyId: "example-2026-1",
    publicKey: publicBytes,
    githubAccount: "alice",
    githubOrg: "example-org",
    createdAt: 1_800_000_000,
    ...overrides,
  };
  const canonical = canonicalPublisherRegistration(fields);
  const proof = sign(null, Buffer.from(canonical, "utf8"), privateKey).toString("base64url");
  return {
    formatVersion: 1,
    kind: PUBLISHER_REGISTRATION_KIND,
    publisherId: fields.publisherId,
    keyId: fields.keyId,
    publicKey: fields.publicKey,
    githubAccount: fields.githubAccount,
    ...(fields.githubOrg ? {githubOrg: fields.githubOrg} : {}),
    createdAt: fields.createdAt,
    proof,
  };
}

test("verifies a signed publisher registration and yields the trust-store entry", () => {
  const registration = makeRegistration();
  const verified = verifyPublisherRegistration(registration);
  assert.equal(verified.publisherId, "com.example");
  assert.equal(verified.keyId, "example-2026-1");
  assert.deepEqual(verified.trustEntry, {
    keyId: "example-2026-1",
    publisherId: "com.example",
    publicKey: registration.publicKey,
  });
});

test("rejects tampering, unknown fields and missing identity", () => {
  const registration = makeRegistration();
  assert.throws(() => verifyPublisherRegistration({...registration, publisherId: "com.other"}), /does not verify/);
  assert.throws(() => verifyPublisherRegistration({...registration, extra: true}), /not allowed/);
  assert.throws(() => verifyPublisherRegistration({...registration, githubAccount: "-bad-"}), /GitHub login/);
  assert.throws(() => verifyPublisherRegistration({...registration, createdAt: 0}), /Unix timestamp/);
});

test("validates repository paths and pending registrations", async () => {
  const registration = makeRegistration();
  validatePublisherRequestPath("publishers/com.example/example-2026-1.json", registration);
  assert.throws(() => validatePublisherRequestPath("publishers/com.other/example-2026-1.json", registration), /publisherId/);
  assert.throws(() => validatePublisherRequestPath("publishers/com.example/other.json", registration), /keyId/);
  assert.throws(() => validatePublisherRequestPath("uploads/com.example/example-2026-1.json", registration), /publishers/);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rumahl-publishers-"));
  try {
    await fs.mkdir(path.join(root, "trust"), {recursive: true});
    await fs.writeFile(path.join(root, "trust", "trust-store.json"), JSON.stringify({
      formatVersion: 1,
      keys: [{keyId: "existing-1", publisherId: "com.example", publicKey: "abc"}],
    }));
    await fs.mkdir(path.join(root, "publishers", "com.example"), {recursive: true});
    await fs.writeFile(
      path.join(root, "publishers", "com.example", "example-2026-1.json"),
      JSON.stringify(registration),
    );
    assert.deepEqual(await validatePublisherRegistrations(root), {files: 1, pending: 1});

    const conflicting = makeRegistration({keyId: "existing-1", publisherId: "com.example"});
    await fs.writeFile(
      path.join(root, "publishers", "com.example", "existing-1.json"),
      JSON.stringify(conflicting),
    );
    await assert.rejects(validatePublisherRegistrations(root), /conflicts with the registered key/);
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});
