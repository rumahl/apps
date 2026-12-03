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
display name and `submittedBy` names the maintainer. Submitters do **not**
create a key and do not sign packages.

After review, a maintainer builds the package and signs it with the store's
offline publisher key. Devices verify the store signature through the root-signed
trust metadata. This is the same model as a curated app store, but with a
verifiable package instead of an unverified Git tree.

Signing is optional. An unsigned release is listed as `signed: false`; the
Store warns and the device requires an explicit consent before installing it.
The curated CI key signs unsigned release archives by default, so a deliberately
unsigned curated package must be committed without going through the importer.

Independent publisher keys (the future verified-publisher tier and community
stores) are still supported; see `docs/signing-keys.md`. They are not part of
the curated submission path.

## New app

```
Issue (App submission form: id, developer, version, runtime, source, listing)
  └─ Submission import workflow
       ├─ validates the form and the source repository
       ├─ new app? → asks for a reviewed listing pull request
       └─ known app? → imports the signed release into a pull request
            └─ maintainer review
                 ├─ build and sign the curated package as com.rumahl
                 └─ merge
                      └─ Regenerate catalog workflow
                           └─ store.json + packages/
                                └─ store.rumahl.com (reads it at runtime)
```

A new app needs a listing and the package source before anything can be
imported:

```
apps/<app-id>/listing.json
apps/<app-id>/assets/icon.png
apps/<app-id>/assets/screenshot-*.png
store.config.json               (add the source repository)
```

Permission IDs are validated by the OS. Network access has three scopes; see
`docs/permissions.md` for what each one means for web and container apps.

If you provide a GitHub account and organization, a maintainer verifies the
membership with `node scripts/verify-developer.mjs` and annotates the listing.
See `docs/developer-verification.md`.

Add these in one pull request, link the issue, and let `Validate submissions`
pass. A maintainer signs the package after approval (or CI signs an unsigned
release archive with the curated key). After merge, later releases are
imported automatically once they carry the store signature.

## Updates

**Yes, listed apps update automatically once the release is signed by the
store** — not by editing the catalog:

1. The app package is built and signed with the store key. For repositories
   controlled by rumahl this happens in the app repository; for a curated
   third-party app a maintainer signs it after review, or the importer signs
   an unsigned archive with the curated CI key. The signed `release.tar.gz`
   (`package.json`, `package.sig.json`, payload) is published.
2. A workflow in the app repository dispatches `app-release` to this repository
   with the app id, version and source repository.
3. `Repository updater` imports the fixed asset, verifies the signature and
   every digest, runs the validator, commits the new release directory and
   updates `listing.json:release`.
4. `Regenerate catalog` rebuilds `store.json` and the package documents.
5. The storefront reads the catalog at runtime, so no store deployment is
   needed per release.

The importer never accepts a URL from the caller and never signs anything.
`store.config.json` names the only repository and asset it may read.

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

### Apps that cannot use the dispatch

- **Issue route (default):** open an App submission issue with the new version.
  The Submission import workflow imports it into a pull request. A maintainer
  merges; the catalog regenerates.
- **Maintainer route:** run `Repository updater` with `workflow_dispatch` and the
  app id plus version. The import is the same code path; the source repository
  must already be in `store.config.json`.

Nothing is auto-merged from a public issue. The dispatch route (a trusted app
repository with a working signature) is the only path that commits to `main`
without a pull request, and it still runs the validator first.

## Publisher trust without an OS update

`trust/store-trust.json` is signed by the offline root key and lists the
publisher keys, catalog keys and revocations. Devices verify the root signature,
reject rollbacks and expired documents, and merge the keys into their runtime
trust store. A new publisher key therefore becomes installable without a new OS
image; only a root key change needs one. See `docs/signing-keys.md` and
`docs/store-trust.md` here and in the OS repository.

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
4. A new app gets the listing checklist and the `submission:needs-listing`
   label; the pull request with the listing comes next.
5. A valid theme gets `submission:review` and the exact package layout for the
   pull request. Theme packages are committed, not imported from a release
   asset.

Malformed fields, an untrusted key, a repository mismatch, invalid theme modes
or an already imported version produce a `submission:blocked` report listing
the exact fixes.

### Approval

Upcoming releases are not part of this submission flow. They are maintainer-curated
entries for established projects or known, verified developers, with a `curatedBy`
identity and an availability date or note. They remain non-installable examples
until a package exists.

The bot only imports, validates and reports. **A maintainer approves**: review
the pull request, the listing and the install behaviour, then merge. The
maintainer checklist is in every bot report and in the pull request. The bot
never merges and never signs.

The approval paths are:

- merge the pull request after `Validate submissions` is green, or
- comment `/bot merge` as an owner, member or collaborator; the bot enables
  GitHub auto-merge, so every required check still has to pass first.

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
