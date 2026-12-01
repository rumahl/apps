import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, statSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

function run(args) {
  return execFileSync(process.execPath, args, {encoding: "utf8", env: {...process.env, LC_ALL: "C"}});
}

test("a generated key prints a trust entry that key-info reproduces", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "rumahl-key-"));
  const key = path.join(directory, "publisher.pem");
  try {
    const output = run([
      "scripts/new-signing-key.mjs",
      "--key-id", "example-test-1",
      "--publisher", "com.example",
      "--out", key,
    ]);
    const entry = JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1));
    assert.deepEqual(entry, {
      keyId: "example-test-1",
      publisherId: "com.example",
      publicKey: entry.publicKey,
    });
    assert.match(entry.publicKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(statSync(key).mode & 0o777, 0o600);

    const info = JSON.parse(run([
      "scripts/key-info.mjs", key,
      "--key-id", "example-test-1",
      "--publisher", "com.example",
    ]));
    assert.deepEqual(info, entry);

    assert.throws(() => run([
      "scripts/new-signing-key.mjs",
      "--key-id", "example-test-1",
      "--publisher", "com.example",
      "--out", key,
    ]));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test("key ids and publishers are validated", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "rumahl-key-"));
  try {
    assert.throws(() => run([
      "scripts/new-signing-key.mjs",
      "--key-id", "not a key id",
      "--publisher", "com.example",
      "--out", path.join(directory, "bad.pem"),
    ]));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
