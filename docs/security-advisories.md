# Security advisories

The catalog marks published versions that are affected by a security advisory
and the releases that fix it. This is maintained by the updater, not by hand.

## Source of truth

`scripts/sync-security-advisories.mjs` reads the published GitHub security
advisories for every app repository. A repository comes from
`upstream.json`:

- `source.repository` when the source is a GitHub release;
- `securityRepository` for services that track Docker tags, for example
  `valkey-io/valkey` or `MariaDB/server`;
- `securityFeed` with type `home-assistant-alerts` for the official Home
  Assistant alerts feed. It covers library-level fixes that Home Assistant does
  not publish as repository advisories, such as the orjson replacement in
  `2026.12.2`. Non-security alerts (API shutdowns, for example) are ignored.

GitHub's per-line ranges are converted into the catalog model:

- `introduced` is the lowest version covered by the range;
- `fixed` and `fixedIn` are the versions listed in `patched_versions`, a
  release the updater already marked, or the existing listing. An advisory
  without a known fix (for example `patched_versions: "TBD"`) is kept with no
  fixed version, so every published version in its range is marked affected
  and the store says that no fixed release is known yet;
- `vulnerableRanges` keeps the original range so a release line that upstream
  never mentions is not marked as affected.

Two extra guards keep imprecise upstream data from creating false findings:

- Package names are matched against the images the app ships. An advisory for
  `@immich/cli` does not mark the Immich server.
- Explicit statements in the advisory text are honoured: "affects the 9.x
  line" raises the lower bound and "8.0.x and 8.1.x lines are not affected"
  excludes those lines.

## Store-bot interface

The updater does not need direct SQLite access. Security Scanner Plus exposes
an authenticated JSON endpoint on the store host:

```http
GET http://127.0.0.1:3100/api/store/security-advisories
Authorization: Bearer <RUMAHL_SSP_TOKEN>
```

The response is keyed by GitHub repository (`owner/repo`) and contains the
highest open finding with a known fix per repository. The updater maps
`upstream.json` (`source.repository` or `securityRepository`) to the
app id. Configure the bot with:

```text
RUMAHL_SSP_URL=http://127.0.0.1:3100/api/store/security-advisories
RUMAHL_SSP_TOKEN=<token from SSP settings or STORE_BOT_API_TOKEN>
# optional: RUMAHL_SSP_MIN_SEVERITY=high
```

When `RUMAHL_SSP_URL` is unset, the updater still accepts the legacy local
JSON file at `RUMAHL_SECURITY_FEED`.

## Automatic runs

- **Every release:** the `Upstream release` workflow refreshes the app's
  advisories before signing. A failure there is logged but does not block the
  release.
- **Every six hours:** the `Security advisories` workflow runs at 00:17, 06:17, 12:17 and 18:17 UTC. It fetches
  every repository, rewrites only changed listings, rebuilds the catalog,
  signs it with the catalog key and pushes the result.
- **On demand:** run the workflow manually, optionally with one app id.

The workflows share the release queue, retry transient GitHub failures and
exit non-zero when every request fails, so a broken run is visible instead of
looking like "no changes".

## Manual check

```bash
GITHUB_TOKEN=$(gh auth token) node scripts/sync-security-advisories.mjs --check
GITHUB_TOKEN=$(gh auth token) node scripts/sync-security-advisories.mjs --app service.valkey
```

`--check` prints the affected listings without writing. The script is
idempotent: a second run with unchanged upstream data writes nothing.

## Manual corrections

An entry can still be corrected in `apps/<id>/listing.json`. Entries that do
not come from GitHub (for example the local vulnerability feed) are kept, and
the next sync updates the GitHub entries in place instead of replacing the
whole list. Fix versions already recorded for an advisory are preserved when
GitHub does not publish `patched_versions`.

Tests for the range parser and the merge rules live in
`scripts/security-advisories.test.mjs` and run with `npm test`.
