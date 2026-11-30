import assert from "node:assert/strict";
import test from "node:test";
import {
  appSource, normalizeVersion, releaseNotes, releaseTagCandidates,
  selectReleaseAsset, validateArchive, UpdaterError
} from "./lib/release.mjs";

test("the source repository and asset come from the store config", () => {
  const config = {apps: {"app.pihole": {repository: "rumahl/app-pihole"}}};
  assert.deepEqual(appSource(config, "app.pihole"), {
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
  assert.throws(() => validateArchive(["package.json"], verbose), UpdaterError);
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
