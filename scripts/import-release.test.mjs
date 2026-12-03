import assert from "node:assert/strict";
import test from "node:test";
import {
  appSource, compareVersions, isPrerelease, normalizeVersion, releaseNotes,
  releasePolicy, releaseTagCandidates, selectReleaseAsset, signManifest, validateArchive, UpdaterError
} from "./lib/release.mjs";

test("the source repository and asset come from the store config", () => {
  const config = {apps: {"net.pi-hole.server": {repository: "rumahl/app-pihole"}}};
  assert.deepEqual(appSource(config, "net.pi-hole.server"), {
    repository: "rumahl/app-pihole",
    asset: "release.tar.gz"
  });
  assert.equal(appSource({apps: {"app.x": {repository: "rumahl/app-x", asset: "bundle.tgz"}}}, "app.x").asset, "bundle.tgz");
  assert.throws(() => appSource(config, "app.unknown"), UpdaterError);
  assert.throws(() => appSource({apps: {"app.x": {repository: "../etc"}}}, "app.x"), UpdaterError);
});

test("versions and tags are fixed", () => {
  assert.equal(normalizeVersion("6.6.0"), "6.6.0");
  assert.throws(() => normalizeVersion("latest"), UpdaterError);
  assert.deepEqual(releaseTagCandidates("1.2.3"), ["1.2.3", "v1.2.3"]);
});

test("release assets are selected by exact name and bounded", () => {
  const assets = [{name: "release.tar.gz", url: "https://api.github.com/x", size: 100}];
  assert.equal(selectReleaseAsset(assets, "release.tar.gz").url, "https://api.github.com/x");
  assert.throws(() => selectReleaseAsset(assets, "other.tar.gz"), UpdaterError);
  assert.throws(() => selectReleaseAsset([{name: "release.tar.gz", url: "x", size: 999_999_999}], "release.tar.gz"), UpdaterError);
});

test("archives may only contain regular files and safe paths", () => {
  const names = ["package.json", "package.sig.json", "assets/", "assets/icon.png"];
  const verbose = "-rw-r--r-- 0 0 1 Jan 1 00:00 package.json\n" +
    "-rw-r--r-- 0 0 1 Jan 1 00:00 package.sig.json\n" +
    "drwxr-xr-x 0 0 0 Jan 1 00:00 assets/\n" +
    "-rw-r--r-- 0 0 1 Jan 1 00:00 assets/icon.png\n";
  assert.deepEqual(validateArchive(names, verbose).includes("package.json"), true);
  assert.throws(() => validateArchive(["../package.json"], verbose), UpdaterError);
  assert.throws(() => validateArchive(["./"], verbose), UpdaterError);
  assert.throws(() => validateArchive(names, verbose + "lrwxrwxrwx 0 0 1 Jan 1 00:00 link -> /etc\n"), UpdaterError);
  // An unsigned archive is allowed; the curated importer signs it.
  assert.doesNotThrow(() => validateArchive(["package.json"], verbose));
  assert.doesNotThrow(() => validateArchive(
    ["./", "package.json", "package.sig.json"],
    "drwxr-xr-x 0 0 0 Jan 1 00:00 ./\n-rw-r--r-- 0 0 0 Jan 1 00:00 package.json\n-rw-r--r-- 0 0 0 Jan 1 00:00 package.sig.json\n"
  ));
});

test("release notes are bounded plain text", () => {
  assert.equal(releaseNotes("  notes\n"), "notes");
  assert.equal(releaseNotes(undefined), "");
  assert.equal(releaseNotes("x".repeat(10_000)).length, 6000);
});

test("versions compare numerically and prereleases sort before stable", () => {
  assert.equal(compareVersions("1.10.0", "1.9.0"), 1);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.2.3-beta.1", "1.2.3"), -1);
  assert.equal(compareVersions("1.2.3-beta.2", "1.2.3-beta.1"), 1);
  assert.equal(compareVersions("v1.2", "1.2.0"), 0);
  assert.equal(isPrerelease("1.2.3-rc.1"), true);
  assert.equal(isPrerelease("1.2.3"), false);
});

test("an update policy blocks downgrades, prereleases and publisher changes", () => {
  const listing = {release: "1.2.0"};
  assert.equal(releasePolicy({listing, version: "1.1.0"}).reasons.length, 1);
  assert.equal(releasePolicy({listing, version: "1.2.0"}).noop, true);
  assert.equal(releasePolicy({listing, version: "1.3.0-beta.1"}).reasons.length, 1);

  const currentManifest = {publisherId: "com.rumahl", app: {appId: "app.x", runtime: {kind: "container"}, permissions: [{id: "a"}]}};
  const publisherChange = releasePolicy({
    listing,
    version: "1.3.0",
    currentManifest,
    nextManifest: {...currentManifest, publisherId: "com.other"},
  });
  assert.equal(publisherChange.reasons.length, 1);

  const permissionChange = releasePolicy({
    listing,
    version: "1.3.0",
    currentManifest,
    nextManifest: {...currentManifest, app: {...currentManifest.app, permissions: [{id: "a"}, {id: "b"}]}},
  });
  assert.equal(permissionChange.reasons.length, 0);
  assert.equal(permissionChange.review.length, 1);

  const runtimeChange = releasePolicy({
    listing,
    version: "1.3.0",
    currentManifest,
    nextManifest: {...currentManifest, app: {...currentManifest.app, runtime: {kind: "native"}}},
  });
  assert.equal(runtimeChange.review.length, 1);
});


test("the curated signing helper produces a verifiable envelope", async () => {
  const {generateKeyPairSync, verify} = await import("node:crypto");
  const {privateKey, publicKey} = generateKeyPairSync("ed25519");
  const pem = privateKey.export({format: "pem", type: "pkcs8"});
  const bytes = Buffer.from("{\"formatVersion\":1}\n");
  const envelope = signManifest(bytes, pem, "curated-1");
  assert.equal(envelope.keyId, "curated-1");
  assert.equal(verify(null, bytes, publicKey, Buffer.from(envelope.signature, "base64url")), true);
});
