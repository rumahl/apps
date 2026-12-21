import test from "node:test";
import assert from "node:assert/strict";
import {
  advisoryFromGithub,
  advisoryFromHomeAssistantAlert,
  advisoryRelevantTo,
  affectsRelease,
  mergeSecurityAdvisories,
  parseLowerBound,
  parsePatchedVersions,
  parseSecurityRanges,
} from "./lib/security-advisories.mjs";

test("parses the lower bound from GitHub advisory ranges", () => {
  assert.equal(parseLowerBound(">= 8.1.0, <= 9.2.0-rc2"), "8.1.0");
  assert.equal(parseLowerBound("<= 9.2.0-rc2, <= 9.1.3, <= 9.0.7, <= 8.1.11"), "0.0.0");
  assert.equal(parseLowerBound("10.6.1-10.6.25, 11.4.1-11.4.10"), "10.6.1");
  assert.equal(parseLowerBound(">= 7.2"), "7.2.0");
  assert.equal(parseLowerBound("7.2.10 and below, 8.0.5 and below"), "0.0.0");
  assert.equal(parseLowerBound("=>9.0.0, <= 9.0.2"), "9.0.0");
  assert.equal(parseLowerBound("All"), "0.0.0");
});

test("parses comparator and hyphen ranges per line", () => {
  assert.deepEqual(parseSecurityRanges(">= 8.1.0, <= 9.2.0-rc2"), [{lower: "8.1.0", upper: "9.2.0"}]);
  assert.deepEqual(parseSecurityRanges("<= 9.1.3, <= 9.0.7"), [
    {lower: null, upper: "9.1.3"},
    {lower: null, upper: "9.0.7"},
  ]);
  assert.deepEqual(parseSecurityRanges("10.6.1-10.6.25, 11.4.1-11.4.10"), [
    {lower: "10.6.1", upper: "10.6.25"},
    {lower: "11.4.1", upper: "11.4.10"},
  ]);
});

test("parses patched versions and ignores prose", () => {
  assert.deepEqual(parsePatchedVersions("9.2.2, 9.1.5, 8.1.13"), ["8.1.13", "9.1.5", "9.2.2"]);
  assert.deepEqual(parsePatchedVersions("TBD"), []);
  assert.deepEqual(parsePatchedVersions(">= 0.11.1"), ["0.11.1"]);
});

test("keeps backports and excludes the 8.0 line from CVE-2026-125941", () => {
  const advisory = advisoryFromGithub({
    cve_id: "CVE-2026-125941",
    ghsa_id: "GHSA-7vjv-4h8c-pg64",
    severity: "high",
    summary: "Heap buffer overflow in the argument splitter",
    published_at: "2026-12-08T19:49:11Z",
    html_url: "https://github.com/valkey-io/valkey/security/advisories/GHSA-7vjv-4h8c-pg64",
    vulnerabilities: [{
      package: {name: "valkey-server"},
      vulnerable_version_range: ">= 8.1.0, <= 9.2.0-rc2",
      patched_versions: null,
    }],
  }, {
    existing: {id: "CVE-2026-125941", fixed: "9.2.2", fixedIn: ["8.1.13", "9.0.9", "9.1.5"]},
    packageHints: ["valkey"],
  });
  assert.equal(advisory.introduced, "8.1.0");
  assert.equal(advisory.fixed, "8.1.13");
  assert.deepEqual(advisory.fixedIn, ["9.0.9", "9.1.5", "9.2.2"]);
  assert.equal(affectsRelease("8.0.14", advisory), false);
  assert.equal(affectsRelease("8.1.0", advisory), true);
  assert.equal(affectsRelease("8.1.12", advisory), true);
  assert.equal(affectsRelease("8.1.13", advisory), false);
  assert.equal(affectsRelease("9.2.1", advisory), true);
  assert.equal(affectsRelease("9.2.2", advisory), false);
});

test("uses the advisory description to exclude unaffected lines", () => {
  const advisory = advisoryFromGithub({
    cve_id: "CVE-2026-136155",
    severity: "high",
    summary: "Use-after-free in the Lua interpreter state",
    description: "This issue affects the 9.x line. The 8.0.x and 8.1.x lines use the previous non-module debugger and are not affected.",
    published_at: "2026-08-31T23:36:20Z",
    html_url: "https://github.com/valkey-io/valkey/security/advisories/GHSA-fq2f-crmw-q97r",
    vulnerabilities: [{
      package: {name: "valkey-server"},
      vulnerable_version_range: "<=9.1.1",
      patched_versions: "9.1.2",
    }],
  });
  assert.equal(advisory.introduced, "9.0.0");
  assert.deepEqual(advisory.excludedLines, ["8.0", "8.1"]);
  assert.equal(affectsRelease("7.2.15", advisory), false);
  assert.equal(affectsRelease("8.0.14", advisory), false);
  assert.equal(affectsRelease("8.1.13", advisory), false);
  assert.equal(affectsRelease("9.0.9", advisory), true);
  assert.equal(affectsRelease("9.1.2", advisory), false);
});

test("does not apply an old open-ended range to a newer line", () => {
  const advisory = advisoryFromGithub({
    cve_id: "CVE-2025-21605",
    severity: "high",
    summary: "Unbounded output buffers",
    published_at: "2025-04-28T04:51:07Z",
    html_url: "https://github.com/valkey-io/valkey/security/advisories/GHSA-24vm-hv6g-2mj5",
    vulnerabilities: [{
      package: {name: "valkey-server"},
      vulnerable_version_range: ">= 7.2",
      patched_versions: "7.2.9, 8.0.3, 8.1.1",
    }],
  });
  assert.equal(affectsRelease("7.2.8", advisory), true);
  assert.equal(affectsRelease("8.0.14", advisory), false);
  assert.equal(affectsRelease("8.1.5", advisory), false);
  assert.equal(affectsRelease("9.2.2", advisory), false);
});

test("ignores advisories for another package in the same repository", () => {
  const advisory = advisoryFromGithub({
    cve_id: "CVE-2026-99999",
    severity: "medium",
    summary: "CLI only",
    vulnerabilities: [{
      package: {name: "@immich/cli"},
      vulnerable_version_range: "<= 3.3.6",
      patched_versions: "3.4.0",
    }],
  }, {packageHints: ["immichserver"]});
  assert.equal(advisory, null);
});

test("keeps an advisory without a known fix and marks its range affected", () => {
  const advisory = advisoryFromGithub({
    cve_id: "CVE-2026-23631",
    severity: "medium",
    summary: "Lua use-after-free",
    published_at: "2026-05-05T13:58:51Z",
    html_url: "https://github.com/redis/redis/security/advisories/GHSA-8ghh-qpmp-7826",
    vulnerabilities: [{
      package: {ecosystem: "other", name: "redis-server"},
      vulnerable_version_range: ">= 7.0.0",
      patched_versions: "TBD",
    }],
  }, {packageHints: ["redis"]});
  assert.equal(advisory.fixed, undefined);
  assert.equal(affectsRelease("7.4.12", advisory), true);
  assert.equal(affectsRelease("8.12.2", advisory), true);
  assert.equal(advisoryRelevantTo(advisory, ["8.12.2"]), true);
});

test("converts a security alert from the Home Assistant feed", () => {
  const advisory = advisoryFromHomeAssistantAlert({
    id: "orjson",
    title: "Update Home Assistant Core to address orjson vulnerabilities",
    created: "2026-12-11T00:06:59.000Z",
    alert_url: "https://alerts.home-assistant.io/alerts/orjson/",
    filename: "orjson.md",
    homeassistant: {package: "homeassistant", resolved_in_version: "2026.12.2", max: "2026.12.2"},
  }, "If you run Home Assistant Core 2026.12.1 or earlier, update to 2026.12.2. Version 2026.12.2 replaces orjson, a library affected by critical security vulnerabilities.");
  assert.equal(advisory.id, "HA-ALERT-orjson");
  assert.equal(advisory.severity, "critical");
  assert.equal(advisory.fixed, "2026.12.2");
  assert.equal(affectsRelease("2026.12.1", advisory), true);
  assert.equal(affectsRelease("2026.12.2", advisory), false);
  assert.equal(advisoryRelevantTo(advisory, ["2026.12.3", "2026.12.2", "2026.12.1"]), true);

  const outage = advisoryFromHomeAssistantAlert({
    id: "bmw_connected_drive",
    title: "BMW APIs blocked",
    homeassistant: {package: "homeassistant", min: "2024.1.0"},
  }, "BMW enforced additional security checks within the MyBMW app.");
  assert.equal(outage, null);
});

test("keeps an advisory when a published release is its fix", () => {
  const advisory = {id: "CVE-2026-91131", introduced: "0.0.0", fixed: "2026.8.0", fixedIn: [], vulnerableRanges: ["< 2026.8.0"]};
  assert.equal(advisoryRelevantTo(advisory, ["2026.12.3", "2026.8.0"]), true);
  assert.equal(advisoryRelevantTo(advisory, ["2026.12.3"]), false);
  assert.equal(advisoryRelevantTo(advisory, []), true);
});

test("ignores mobile companion advisories for a server image", () => {
  const advisory = advisoryFromGithub({
    cve_id: "CVE-2026-66061",
    severity: "high",
    summary: "Companion app NFC scan",
    published_at: "2026-07-31T11:33:29Z",
    html_url: "https://github.com/advisories/GHSA-j23v-9672-677j",
    vulnerabilities: [{
      package: {ecosystem: "ios", name: "Home Assistant Companion app"},
      vulnerable_version_range: "< 2026.5.0",
      patched_versions: "2026.5.0",
    }],
  }, {packageHints: ["homeassistant"]});
  assert.equal(advisory, null);
});

test("merges synced advisories and keeps feed-only entries", () => {
  const merged = mergeSecurityAdvisories(
    [
      {id: "CVE-2026-1", severity: "high", introduced: "1.0.0", fixed: "1.2.0"},
      {id: "CVE-2026-2", severity: "medium", introduced: "0.0.0", fixed: "1.1.0"},
    ],
    [
      {id: "CVE-2026-1", severity: "critical", introduced: "1.1.0", fixed: "1.2.0", publishedAt: "2026-12-01"},
      {id: "CVE-2026-3", severity: "low", introduced: "1.0.0", fixed: "1.3.0", publishedAt: "2026-12-02"},
    ],
  );
  assert.deepEqual(merged.map((entry) => entry.id), ["CVE-2026-3", "CVE-2026-1", "CVE-2026-2"]);
  assert.equal(merged.find((entry) => entry.id === "CVE-2026-1").severity, "critical");

  const deduped = mergeSecurityAdvisories([], [
    {id: "CVE-2026-1", severity: "high", introduced: "1.0.0", fixed: "1.2.0"},
    {id: "CVE-2026-1", severity: "high", introduced: "1.0.0", fixed: "1.2.0"},
  ]);
  assert.equal(deduped.length, 1);
});
