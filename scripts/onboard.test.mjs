import assert from "node:assert/strict";
import test from "node:test";
import {validateManifest} from "./lib/catalog.mjs";
import {
  buildListing,
  buildManifestTemplate,
  buildUpstreamEntry,
  categoriesFromMetadata,
  chooseWebPort,
  deriveAppId,
  inferTagPattern,
  normalizeOnboardVersion,
  parseImageReference,
  readmeExcerpt,
  tagTemplateFor,
  titleFromRepo,
  versionTagCandidates,
  volumesFromImageConfig,
} from "./lib/onboard.mjs";

test("derives stable app ids and release versions", () => {
  assert.equal(deriveAppId("example/notes"), "io.github.example.notes");
  assert.equal(deriveAppId("Some_Org/My-App"), "io.github.some_org.my-app");
  assert.equal(normalizeOnboardVersion("v1.2.3"), "1.2.3");
  assert.equal(normalizeOnboardVersion("2026.12"), "2026.12.0");
  assert.equal(normalizeOnboardVersion("release"), "");
});

test("turns repository metadata into listing fields", () => {
  assert.equal(titleFromRepo("home-assistant"), "Home Assistant");
  assert.deepEqual(categoriesFromMetadata({topics: ["home-automation", "smart-home"], description: "Chat assistant", language: "Python"}), ["AI", "Automation", "Home"]);
  assert.deepEqual(categoriesFromMetadata({}), ["Utilities"]);
  const excerpt = readmeExcerpt("---\ntitle: x\n---\n# App\n\n![badge](https://img.shields.io/x)\n\nA **useful** app with [docs](https://example.com).\n\n```js\ncode\n```\n\nSecond paragraph.");
  assert.match(excerpt, /A useful app with docs\./);
  assert.match(excerpt, /Second paragraph\./);
  assert.doesNotMatch(excerpt, /badge|```/);
  const htmlReadme = readmeExcerpt("<p align=\"center\"><a href=\"https://example.com\"><img src=\"x\" alt=\"App\"></a><br><h3>a project</h3></p>\n<hr>\n<p>Caddy is a useful server platform with automatic HTTPS.</p>\n<p>Releases ·\nDocumentation ·</p>\n<hr>\n<h2>Features</h2>");
  assert.equal(htmlReadme, "Caddy is a useful server platform with automatic HTTPS.");
});

test("parses image references and derives tags and endpoints", () => {
  assert.deepEqual(parseImageReference("ghcr.io/owner/app:v1.2.3"), {repository: "ghcr.io/owner/app", tag: "v1.2.3"});
  assert.deepEqual(parseImageReference("docker.io/owner/app"), {repository: "docker.io/owner/app", tag: ""});
  assert.equal(tagTemplateFor("v1.2.3", "1.2.3"), "v{version}");
  assert.equal(tagTemplateFor("2026.12", "2026.12.0"), "{major}.{minor}");
  assert.equal(tagTemplateFor("v2026.12", "2026.12.0"), "v{major}.{minor}");
  assert.equal(tagTemplateFor("latest", "1.2.3"), "latest");
  assert.deepEqual(versionTagCandidates("2026.12.0"), ["2026.12.0", "v2026.12.0", "2026.12", "v2026.12"]);
  assert.deepEqual(inferTagPattern("v1.2.3", "1.2.3"), {tagPattern: "^v?\\d+\\.\\d+\\.\\d+$", versionSuffix: ""});
  assert.deepEqual(inferTagPattern("v2026.12", "2026.12.0"), {tagPattern: "^v?\\d+\\.\\d+$", versionSuffix: ".0"});
  assert.equal(chooseWebPort({ExposedPorts: {"8080/tcp": {}, "443/tcp": {}}}), 8080);
  assert.equal(chooseWebPort({ExposedPorts: {"9000/tcp": {}}}), 9000);
  assert.equal(chooseWebPort({}), null);
  assert.deepEqual(volumesFromImageConfig({Volumes: {"/var/lib/app/data": {}, "/config": {}}}), [
    {name: "data", path: "/var/lib/app/data"},
    {name: "config", path: "/config"},
  ]);
});

test("builds a manifest, listing and upstream entry from resolved data", () => {
  const manifest = buildManifestTemplate({
    appId: "io.github.example.notes",
    title: "Notes",
    version: "1.2.3",
    image: "ghcr.io/example/notes@sha256:" + "a".repeat(64),
    port: 8080,
    volumes: [{name: "data", path: "/data"}],
  });
  assert.equal(manifest.app.runtime.kind, "container");
  assert.equal(manifest.app.runtime.services[0].id, "main");
  assert.equal(manifest.app.runtime.entrypoints[0].port, 8080);
  assert.equal(manifest.app.permissions[0].id, "com.rumahl.os.network");
  assert.deepEqual(manifest.files, []);
  const validated = validateManifest(manifest, "package.json");
  assert.equal(validated.appId, "io.github.example.notes");
  assert.equal(validated.publisherId, "com.rumahl");

  const listing = buildListing({
    appId: "io.github.example.notes",
    title: "Notes",
    summary: "Notes app.",
    description: "A longer description.",
    version: "1.2.3",
    categories: ["Productivity"],
    icon: "assets/icon.png",
    source: "https://github.com/example/notes",
    developer: "Example",
    submittedBy: "octocat",
    releaseNotes: "Notes for 1.2.3",
    releaseDate: "2026-12-01",
    releaseUrl: "https://github.com/example/notes/releases/tag/v1.2.3",
    searchTags: ["notes"],
  });
  assert.equal(listing.publisherId, "com.rumahl");
  assert.equal(listing.release, "1.2.3");
  assert.equal(listing.releaseDates["1.2.3"], "2026-12-01");

  const upstream = buildUpstreamEntry({
    repository: "example/notes",
    version: "1.2.3",
    tagName: "v1.2.3",
    imageRepository: "ghcr.io/example/notes",
    tagTemplate: "v{version}",
  });
  assert.equal(upstream.source.repository, "example/notes");
  assert.equal(upstream.images.main.tag, "v{version}");
});
