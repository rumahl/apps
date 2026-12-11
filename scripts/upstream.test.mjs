import assert from "node:assert/strict";
import test from "node:test";
import {
  expandTag,
  normalizeTagVersion,
  parseImageRepository,
  pinnedImage,
  selectDockerTags,
  selectGithubReleases,
  selectLatestDockerTag,
  selectLatestGithubRelease,
  UpstreamError,
  validateUpstreamApp,
} from "./lib/upstream.mjs";
import {parsePinnedImage} from "./lib/registry.mjs";

test("normalizes v-prefixed tags and applies a suffix", () => {
  assert.equal(normalizeTagVersion("v1.2.3"), "1.2.3");
  assert.equal(normalizeTagVersion("v12.4", ".0"), "12.4.0");
  assert.throws(() => normalizeTagVersion("latest"), UpstreamError);
});

test("expands image tag placeholders", () => {
  assert.equal(expandTag("{version}", "3.32.0"), "3.32.0");
  assert.equal(expandTag("v{version}", "3.32.0"), "v3.32.0");
  assert.equal(expandTag("{version}-apache", "35.0.3"), "35.0.3-apache");
  assert.equal(expandTag("{major}.{minor}", "12.4.0"), "12.4");
});

test("selects the newest stable release that matches the tag pattern", () => {
  const latest = selectLatestGithubRelease([
    {tag_name: "2026.12.0", draft: false, prerelease: false, body: "new"},
    {tag_name: "2026.12.0b1", draft: false, prerelease: false, body: "beta"},
    {tag_name: "2026.11.3", draft: false, prerelease: false, body: "old"},
    {tag_name: "2026.13.0", draft: true, prerelease: false},
  ], {tagPattern: "^\\d{4}\\.\\d+\\.\\d+$"});
  assert.equal(latest.version, "2026.12.0");
  assert.equal(latest.notes, "new");
});

test("selects a two-part release with a suffix", () => {
  const latest = selectLatestGithubRelease([
    {tag_name: "v12.4", draft: false, prerelease: false},
    {tag_name: "v12.3", draft: false, prerelease: false},
  ], {tagPattern: "^v\\d+\\.\\d+$", versionSuffix: ".0"});
  assert.equal(latest.version, "12.4.0");
  assert.equal(latest.tag, "v12.4");
});

test("selects the newest stable Docker tag", () => {
  const latest = selectLatestDockerTag(["1.47.0", "latest", "1.46.2", "v1.48.0"], {
    tagPattern: "^v?\\d+\\.\\d+\\.\\d+$",
  });
  assert.equal(latest.version, "1.48.0");
});

test("lists every stable release once, newest first", () => {
  const releases = selectGithubReleases([
    {tag_name: "2026.11.3", draft: false, prerelease: false},
    {tag_name: "2026.12.0", draft: false, prerelease: false},
    {tag_name: "2026.12.0", draft: false, prerelease: false},
    {tag_name: "2026.12.0b1", draft: false, prerelease: false},
    {tag_name: "2026.13.0", draft: true, prerelease: false},
    {tag_name: "2026.10.1", draft: false, prerelease: true},
  ], {tagPattern: "^\\d{4}\\.\\d+\\.\\d+$"});
  assert.deepEqual(releases.map((release) => release.version), ["2026.12.0", "2026.11.3"]);
});

test("lists every stable Docker tag once, newest first", () => {
  const releases = selectDockerTags(["1.47.0", "latest", "1.46.2", "v1.48.0", "1.47.0"], {
    tagPattern: "^v?\\d+\\.\\d+\\.\\d+$",
  });
  assert.deepEqual(releases.map((release) => release.version), ["1.48.0", "1.47.0", "1.46.2"]);
});

test("splits Docker Hub and GHCR image names", () => {
  assert.deepEqual(parseImageRepository("ghcr.io/home-assistant/home-assistant"), {
    registry: "ghcr.io",
    repository: "home-assistant/home-assistant",
  });
  assert.deepEqual(parseImageRepository("docker.io/freshrss/freshrss"), {
    registry: "docker.io",
    repository: "freshrss/freshrss",
  });
  assert.deepEqual(parseImageRepository("postgres"), {
    registry: "docker.io",
    repository: "library/postgres",
  });
  assert.throws(() => parseImageRepository("ghcr.io/x/y:latest"), UpstreamError);
});

test("formats digest-pinned images", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  assert.equal(pinnedImage("ghcr.io/example/app", digest), `ghcr.io/example/app@${digest}`);
  assert.throws(() => pinnedImage("ghcr.io/example/app", "sha256:short"), UpstreamError);
});

test("validates upstream entries and allows disabled apps", () => {
  assert.equal(validateUpstreamApp("net.pi-hole.server", {enabled: false}), null);
  assert.throws(() => validateUpstreamApp("io.home-assistant.app", {
    source: {type: "github-release", repository: "home-assistant/core"},
    images: {},
  }), UpstreamError);
  const entry = validateUpstreamApp("io.home-assistant.app", {
    source: {type: "github-release", repository: "home-assistant/core"},
    images: {main: {repository: "ghcr.io/home-assistant/home-assistant", tag: "{version}"}},
  });
  assert.equal(entry.source.repository, "home-assistant/core");
});

test("splits a digest-pinned image without losing the registry", () => {
  const pinned = parsePinnedImage(
    `ghcr.io/mealie-recipes/mealie@sha256:${"b".repeat(64)}`,
  );
  assert.equal(pinned.registry, "ghcr.io");
  assert.equal(pinned.repository, "mealie-recipes/mealie");
  assert.equal(pinned.digest, `sha256:${"b".repeat(64)}`);
  assert.throws(() => parsePinnedImage("ghcr.io/mealie-recipes/mealie:latest"), Error);
});
