# Contributing

This repository is curated storage, not an automatically published marketplace.
Every change reaches the public catalog through an issue and a pull request.
The Submission import workflow turns an App issue into a validated import pull
request when the app is already configured; see
[docs/submission-workflow.md](docs/submission-workflow.md).

## Before you open a pull request

- Open an **App submission** or **Theme submission** issue. For a new container
  app, provide the public GitHub repository and check the confirmations; the
  bot resolves the release and image, fills the listing/manifest/assets, signs
  the first package, adds `upstream.json` and opens a pull request. Optional
  hints (image, app id, name, version, summary, description, categories, test
  notes) override detection. Use `templates/app/` for a manual web/native
  listing. The bot never merges a new app.
- New app pull requests need the `App admission` check: a collaborator installs
  and tests the app in rumahl OS and comments `/approve-new-app <head-sha>` for
  the exact current commit before merging.
- Use a stable reverse-DNS app ID derived from the project's own domain, for
  example `io.home-assistant.app`, `org.jellyfin.server` or `net.pi-hole.server`.
  Do not use a generic `app.*` prefix. When left empty the bot derives
  `io.github.<owner>.<repo>`. Optionally provide the developer's GitHub
  account and organization; a maintainer verifies membership with the CLI and
  annotates the listing. Curated apps use the store as the signing
  publisher (`publisherId: com.rumahl`); the upstream project is the display
  name and `submittedBy` is the issue author.
- Curated packages are signed with the store key in CI while the onboarding or
  import workflow prepares the pull request. You do not need a signing key for
  the official store. The package is not published until a maintainer reviews,
  tests and approves the pull request and merges it. Unsigned releases are
  allowed; the catalog marks them and the device requires explicit consent to
  install. Independent publisher keys (the future verified-publisher tier and
  community stores) are described in
  [docs/signing-keys.md](docs/signing-keys.md).
- **Upcoming releases are curated, not submitted.** Only a maintainer adds a
  showcase entry, and only for a larger established project or a known,
  verified developer. Each entry needs `curatedBy: "rumahl"` and either an
  `availableAt` ISO timestamp or an `availabilityNote`; it is shown with a
  disabled install action until a package exists. There is no public
  upcoming-release submission path.
- Never commit a private key, keystore, signing seed, token or user data.
- Keep a release immutable. Publish a new version instead of replacing files in
  an existing version directory.

## Pull request contents

For an app:

```
apps/<app-id>/listing.json
apps/<app-id>/assets/...
apps/<app-id>/releases/<version>/package.json
apps/<app-id>/releases/<version>/package.sig.json
apps/<app-id>/releases/<version>/...
```

For a theme:

```
themes/<theme-id>/listing.json
themes/<theme-id>/assets/...
themes/<theme-id>/releases/<version>/theme.json
themes/<theme-id>/releases/<version>/...
```

For an independent publisher (not required for curated apps):

```
trust/trust-store.json
```

Do not edit `store.json`, `packages/`, or `theme-packages/` by hand. The
`Regenerate catalog` workflow owns those paths after merge.

## Review

A maintainer checks:

- the developer, submitter and (for curated apps) the store signing identity;
- the signed manifest and every digest;
- the listing copy, icon, screenshots and categories;
- the runtime and permission surface;
- that no private material is present;
- that the package can be installed in rumahl OS;
- that a removal or revocation is possible without breaking installed users.

The `Validate submissions` workflow must pass before merge, a maintainer
approves the pull request, and a new app additionally needs `App admission`
after testing in rumahl OS. A passing workflow does not mean the app is
certified, reviewed for safety, or supported by rumahl.

## Updates

Once an app is listed, later stable upstream releases publish automatically.
Onboarded apps use their `upstream.json` entry: the external update bot
dispatches `upstream-release`, the workflow resolves the image digest, runs the
compatibility gate, signs the package and catalog and pushes the release. Apps
configured in `store.config.json` with a signed `release.tar.gz` can instead
dispatch `app-release`; `Repository updater` imports the fixed asset, verifies
every digest and updates the listing. No pull request is needed for either
automatic release path.

For a third-party app with a signed release archive on the issue route:

- open an **App submission** issue with the new version; the Submission import
  workflow opens the import pull request, which a maintainer merges, or
- ask a maintainer to run `Repository updater` with `workflow_dispatch` and the
  app id plus version.

Either way:

- keep the same app/theme ID and publisher identity;
- publish a higher stable version; downgrades and prereleases are not imported
  into the stable catalog;
- permission or runtime changes are imported into a pull request for review,
  not directly on `main`;
- add a new release directory with a newer version;
- keep old releases in place so installations and rollback stay inspectable;
- a publisher or key revocation is a trust-store change and needs a separate
  review;
- Karu apps are owned by [`itskaru`](https://github.com/itskaru) and are
  published unsigned.

## Removal and revocation

Open an issue with the **Bug report** form or contact the maintainers privately
for a security problem. Removing a catalog entry does not uninstall an app from
a device. A revocation is a separate trust-store change and should explain the
affected publisher, key or package version.

## Security

Never open a public issue for a vulnerability. Use
<https://rumahl.com/security>.
