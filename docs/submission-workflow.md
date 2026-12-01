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

## New app

```
Issue (App submission form)
  └─ Submission import workflow
       ├─ validates app id, publisher, key, version and source repository
       ├─ new app? → asks for a reviewed listing pull request
       └─ known app? → imports the signed release into a pull request
            └─ maintainer review
                 └─ merge
                      └─ Regenerate catalog workflow
                           └─ store.json + packages/
                                └─ store.rumahl.com (reads it at runtime)
```

A new app needs a listing before any release can be imported:

```
apps/<app-id>/listing.json
apps/<app-id>/assets/icon.png
apps/<app-id>/assets/screenshot-*.png
trust/trust-store.json          (new publisher key, separate review)
store.config.json               (add the source repository)
```

Add these in one pull request, link the issue, and let `Validate submissions`
pass. After merge, the version from the issue can be imported and later
releases are automatic.

## Updates

**Yes, listed apps update automatically** — through signed releases, not by
editing the catalog:

1. The app repository publishes a GitHub release with the signed
   `release.tar.gz` asset (`package.json`, `package.sig.json`, payload).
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

`.github/workflows/submission.yml` runs on every opened or edited App issue:

1. `scripts/submission.mjs` parses the issue form and builds a plan without
   executing anything from the issue.
2. Malformed fields, an untrusted key, a repository mismatch or an already
   imported version produce a comment listing the exact fixes and the
   `submission:blocked` label.
3. A new app gets the listing checklist and the `submission:needs-listing`
   label.
4. A known app is imported on a `submission/<app>-<version>` branch, validated,
   pushed and opened as a pull request with `submission:imported`.

The bot only imports and validates. Merging remains a human decision. If the
`rumahlos` GitHub App is configured (`RELEASE_BOT_APP_ID` /
`RELEASE_BOT_PRIVATE_KEY`), the created pull request also triggers the normal
`Validate submissions` workflow; otherwise the bot ran the same validator and a
maintainer can re-run it.

Themes are still handled manually through the Theme submission issue and a
pull request.
