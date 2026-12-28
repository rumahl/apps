# Submission and update workflow

## One repository, not a separate submission repository

App and theme submissions live in **this repository**, not in a separate
`app-submissions` repository. The reasons:

- the trust store, the listing schema, the validator, the importer and the
  generated catalog already live here;
- a separate repository would add a manual copy step with no security benefit:
  the review and the signature check still happen here;
- the issue is a public intake form, and the pull request is the review
  boundary. Both belong next to the bytes they talk about.

A second repository would only make sense if submissions were accepted by a
different team with a different release cadence. Until then it is a hop, not a
control.

## Curated apps are signed by rumahl

The official store is curated. The **store is the signing publisher**
(`publisherId: com.rumahl`); the upstream project is the `developer`/publisher
display name and `submittedBy` names the submitter. Submitters do **not**
create a key and do not sign packages.

Curated packages are signed with the store's curated key (`com.rumahl`,
`rumahl-curated-2026-1`). The onboarding and import workflows sign the package
in CI while preparing a pull request; devices verify the store signature through
the root-signed trust metadata. A signed package in a pull request is **not**
published in the Store until a maintainer has reviewed, tested and approved the
pull request and merged it. This is the same model as a curated app store, but
with a verifiable package instead of an unverified Git tree.

Signing is optional. An unsigned release is listed as `signed: false`; the
Store warns and the device requires an explicit consent before installing it.
The curated CI key signs curated packages by default, including the first
release prepared by onboarding, so a deliberately unsigned curated package must
be committed without going through the importer.

Independent publisher keys (the future verified-publisher tier and community
stores) are still supported; see `docs/signing-keys.md`. They are not part of
the curated submission path.

## New app

```
Issue (App submission form: GitHub repository + confirmations; optional hints)
  └─ Submission import workflow
       ├─ validates the form and derives the app id from the repository
       ├─ new container app? → onboarding bot:
       │    ├─ resolves the latest stable GitHub release and matching image
       │    ├─ inspects the OCI image for exposed port and volumes
       │    ├─ scans the repository for icon/screenshots and README text
       │    ├─ writes listing.json, manifest.template.json, assets and the
       │    │  signed first package under apps/<id>/releases/<version>/
       │    ├─ adds the app to upstream.json for automatic updates
       │    ├─ runs scripts/validate.mjs
       │    └─ opens a pull request and reports every choice and warning
       │         └─ maintainer installs and tests the app in rumahl OS
       │              ├─ comments /approve-new-app <head-sha> (App admission)
       │              └─ approves and merges; the bot never merges
       │                   └─ Regenerate catalog → store.json + packages/
       └─ known app + version? → imports the signed release into a pull request
```

The public form asks for almost nothing. A submitter only has to provide the
public GitHub repository and check the three ownership/rights/review
confirmations. Container image, app id, display name, version, summary,
description, categories and reviewer test notes are optional hints; the bot
fills them from the repository, README, latest stable release, OCI config and
image metadata. Non-container web or native apps take the manual listing path
using `templates/app/`.

What onboarding writes into the pull request:

```
apps/<app-id>/listing.json
apps/<app-id>/manifest.template.json
apps/<app-id>/assets/icon.png                      (repository icon or placeholder)
apps/<app-id>/assets/screenshot-*.png              (when found in the repository)
apps/<app-id>/releases/<version>/package.json      (signed manifest)
apps/<app-id>/releases/<version>/package.sig.json
upstream.json                                      (automatic future updates)
```

The generated manifest pins the container image by `@sha256`, derives the HTTP
endpoint port from the image's exposed ports, maps declared image volumes and
requests the standard network permission. The bot reports warnings when the
placeholder icon or no screenshots were found, when the tag is not
release-versioned, or when the image config could not be inspected; a
maintainer corrects those in the pull request before testing.

Permission IDs are validated by the OS. Network access has three scopes; see
`docs/permissions.md` for what each one means for web and container apps.

If you provide a GitHub account and organization, a maintainer verifies the
membership with `node scripts/verify-developer.mjs` and annotates the listing.
See `docs/developer-verification.md`.

A new app is never merged or released automatically. A maintainer installs the
generated package on rumahl OS, tests launch, the main flow, permissions and
uninstall, comments `/approve-new-app <head-sha>` on the pull request, and only
then merges. After merge, later upstream releases are published automatically
from `upstream.json`.

## Updates

**Yes, listed apps update automatically once they are in the Store** — not by
editing the catalog. There are two automatic paths:

### Upstream releases (`upstream.json`)

Apps with an `upstream.json` entry (all onboarded container apps and the
existing upstream-tracked apps) follow every stable upstream release, including
major versions:

1. The external update bot detects a new stable upstream release and dispatches
   `upstream-release` with the app id.
2. `Upstream release` resolves the image digest from `upstream.json`, runs the
   compatibility gate, signs the new package and catalog and pushes the result.
3. `Regenerate catalog` rebuilds `store.json`, detail files and package
   documents.

Store publication is never gated by `allowMajor` or service `lines`; every
available upstream release is published. Major-upgrade consent belongs only to
rumahl OS automatic updates, where the scheduler skips `updateKind == "major"`
until the device user consents.

### Signed release archives (`store.config.json`)

App repositories that build their own signed `release.tar.gz`
(`package.json`, `package.sig.json`, payload) can dispatch `app-release`:

1. A workflow in the app repository dispatches `app-release` to this repository
   with the app id, version and source repository.
2. `Repository updater` looks up the fixed repository and asset in
   `store.config.json`, rejects unsafe archives, verifies the signature and every
   digest, runs the validator, commits the new release directory and updates
   `listing.json:release`.
3. `Regenerate catalog` rebuilds `store.json` and the package documents.
4. The storefront reads the catalog at runtime, so no store deployment is
   needed per release.

The importer never accepts a URL from the caller. `store.config.json` names the
only repository and asset it may read. Onboarded apps do not need a
`store.config.json` entry because their `upstream.json` entry already handles
updates; their repository is blocked from duplicate onboarding.

### Update policy

The importer refuses to publish a regression:

- a **lower version** than `listing.release` is rejected;
- a **prerelease** (`-beta`, `-rc`, …) is not imported into the stable catalog
  yet;
- a **publisher or app-id change** is rejected; a new identity is a new listing;
- a **runtime kind or permission change** is imported but lands in a pull
  request, never directly on `main`;
- after a rebase the validator runs again before the bot pushes.

The repository updater opens `update/<app>-<version>` with the reasons when a
maintainer must review the consent surface. The submission bot already opens a
pull request for issue-driven updates.

### Issue and maintainer routes

- **Issue route:** for an app already configured with a signed release archive in
  `store.config.json`, open an App submission issue with the new version. The
  Submission import workflow imports it into a pull request. A maintainer
  merges; the catalog regenerates. Apps that update through `upstream.json` do
  not need an issue for releases.
- **Maintainer route:** run `Repository updater` with `workflow_dispatch` and the
  app id plus version. The import is the same code path; the source repository
  must already be in `store.config.json`.

Nothing is auto-merged from a public issue. New apps always start as a pull
request and require the `App admission` approval tied to the exact head commit.
The trusted `Upstream release` pipeline is the only path that commits a release
directly to `main`, and it runs the validator, compatibility gate and signing
first.

## Publisher trust without an OS update

Independent publishers keep their own Ed25519 key and prove possession with a
signed registration request created by the downloadable `rumahl-package`
binary. The request is added as `publishers/<publisherId>/<keyId>.json`; a
maintainer verifies the proof and GitHub identity, adds the public key to both
trust files with `scripts/approve-publisher.mjs --apply`, and signs
`trust/store-trust.json` offline with the root key. The private key never
leaves the publisher.

`trust/store-trust.json` is signed by the offline root key and lists the
publisher keys, catalog keys and revocations. Devices verify the root signature,
reject rollbacks and expired documents, and merge the keys into their runtime
trust store. A new publisher key therefore becomes installable without a new OS
image; only a root key change needs one. See `docs/signing-keys.md` for the
complete flow, download links, rotation and revocation.

## Catalog signature

Every generated `store.json` is signed by an authorized catalog key
(`store.sig.json`, Ed25519 over the exact bytes) with a monotonic
`catalogVersion` and a 30-day expiry. CI signs with the `CATALOG_SIGNING_KEY`
secret and verifies the result; a weekly schedule renews the expiry. Devices
verify the signature for the official store and reject rollbacks or expired
catalogs. Community sources are not verified.

## What the validator enforces

- Listing schema and display limits.
- Manifest schema and runtime declaration.
- Ed25519 signature over the exact manifest bytes.
- Publisher/key match against the trust store and revocation lists.
- Every payload size and SHA-256 digest.
- No unlisted files, symlinks, private keys or unsafe paths.
- Package document size against the rumahl OS store transport limit.
- Theme ids, versions, modes, self-contained assets and no remote resource use.

## What maintainers still decide

- Whether the app or theme is appropriate for the public catalog.
- Whether the listing and screenshots are honest.
- Whether the publisher can handle security reports.
- Whether a removal or revocation is warranted.

Automation verifies bytes. It does not certify behaviour, safety or support.

## The submission workflow

`.github/workflows/submission.yml` is the primary handler for **App and Theme**
issues. It runs on every opened or edited submission:

1. `scripts/submission.mjs` parses the issue form and builds a plan without
   executing anything from the issue.
2. Every issue gets a bot report: the submitted fields, a pass/fail table, the
   verdict and a **maintainer approval checklist**. Labels:
   `submission:imported`, `submission:needs-listing`, `submission:review` or
   `submission:blocked`.
3. A known, trusted app is imported on a `submission/<app>-<version>` branch,
   validated, pushed and opened as a pull request.
4. A new container app runs `scripts/onboard-app.mjs` on a
   `submission/<app>-new` branch: it resolves the release/image, generates the
   listing, icon, manifest, signed first package and `upstream.json` entry,
   validates the result, pushes it and opens a pull request. The report lists
   the resolved image digest, port, volumes, categories, icon/screenshot source
   and any warnings, plus the reviewer test checklist. A failure reports the
   exact missing input or validation error on the issue.
5. Web or native app submissions get the listing checklist and the
   `submission:needs-listing` label; the pull request with the listing comes
   next.
6. A valid theme gets `submission:review` and the exact package layout for the
   pull request. Theme packages are committed, not imported from a release
   asset.

Malformed fields, an untrusted key, a repository mismatch, invalid theme modes,
an already listed app or an already imported version produce a
`submission:blocked` report listing the exact fixes.

### Approval

Upcoming releases are not part of this submission flow. They are maintainer-curated
entries for established projects or known, verified developers, with a `curatedBy`
identity and an availability date or note. They remain non-installable examples
until a package exists.

The bot prepares, validates and reports; it never merges and never releases a
new app. **A collaborator/maintainer tests and approves**: review the pull
request, the listing and the install behaviour, then merge. The maintainer
checklist is in every bot report and in the pull request.

A pull request that adds a new app id gets an `App admission` commit status
that starts as failed. After installing and testing the app in rumahl OS, a
collaborator with write, maintain or admin permission comments
`/approve-new-app <head-sha>` on the pull request. The command is accepted only
for the exact current head commit and the status turns green for that commit;
any new commit resets it. `App admission` is a required check on `main`.

The approval paths are:

- comment `/approve-new-app <head-sha>` after testing, then merge the pull
  request once `Validate submissions` and `App admission` are green, or
- comment `/bot merge` as an owner, member or collaborator after approval; the
  bot enables GitHub auto-merge, so every required check still has to pass
  first.

`/bot merge` asks GitHub for the commenter's **effective repository
permission** (`admin` or `maintain`) and checks that the current head commit has
a successful `Validate submissions` run. A stale label is not enough. A pull
request that changes publisher keys, the validator or the update configuration
additionally needs the `security-approved` label.

If the GitHub App is configured (`CATALOG_BOT_APP_ID` /
`CATALOG_BOT_PRIVATE_KEY`, or the `RELEASE_BOT_*` fallback), the created branch,
commit, pull request and report carry the bot identity and the pull request
also triggers the normal `Validate submissions` workflow; otherwise the bot ran
the same validator and a maintainer can re-run it. See `docs/bot.md`.
