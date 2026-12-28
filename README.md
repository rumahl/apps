# rumahl apps

Public app and theme storage for rumahl OS.

This repository is the package source behind the public storefront and catalog
API at <https://store.rumahl.com>. The storefront is a separate Next.js
application in `rumahl/store.rumahl.com`. Package downloads and updates resolve
to the files generated in this repository.

- **Catalog API:** `https://store.rumahl.com/api/catalog`
- **GitHub source:** `github:rumahl/apps`
- **Raw catalog:** `https://raw.githubusercontent.com/rumahl/apps/main/store.json`
- **Storefront:** <https://store.rumahl.com>

Apps and themes share the same store and the same catalog. The catalog also
carries the editorial discovery content used by the web storefront (RWDS) and
by the native Store in rumahl OS (RUI), so both presentations show the same
featured apps, hero and collections.

## Automation

The repository is maintained by small GitHub Actions instead of a separate
service. The workflows run as a **GitHub App bot** (`<slug>[bot]`, for example
`rumahl-catalog[bot]`), so comments, commits, labels and merges carry one real
bot identity with its own avatar. See `docs/bot.md`; without the App the
workflows fall back to `github-actions[bot]` and warn.

- **Validate submissions** (`pull_request`, read-only) runs the full validator,
  keeps `store.json`, `packages/` and `theme-packages/` out of pull requests and
  writes the output to the job summary.
- **Submission import** (`issues`) turns the minimal **App submission** form
  into a prepared pull request. For a new container app it resolves the latest
  stable release and container image, inspects the OCI config, fills the listing
  and manifest, adds a signed first package and an `upstream.json` entry, runs
  the validator and reports every choice and warning on the issue. The
  submitter only provides the GitHub repository and rights confirmations;
  optional hints override the detected metadata. The bot never merges.
- **App admission** (`pull_request_target` / `issue_comment`) sets the required
  `App admission` commit status. New app ids start blocked until a collaborator
  installs and tests the app in rumahl OS and comments
  `/approve-new-app <head-sha>` for the exact current commit. A new commit resets
  the approval. Existing app updates and theme PRs pass automatically.
- **Store bot** (`workflow_run`, after validation) posts one sticky report
  comment, adds `app`, `theme`, `trust-review`, `generated-files`,
  `validation-passed` or `validation-failed`, and links the validation run. It
  reads the pull request through the GitHub API and **never executes pull
  request code**, so fork submissions are safe.
- **`/bot merge`** is a maintainer command (`/bot help` lists the commands).
  It requires
  `validation-passed`, refuses generated files, and requires a separate
  `security-approved` label when `trust/trust-store.json`, `scripts/` or the
  workflow files changed. It enables GitHub auto-merge; every required check
  still has to pass.
- **Regenerate catalog** runs on every push to `main`, validates, builds the
  package documents and `store.json`, and commits them as the catalog bot with
  `[skip catalog]`. It rebases and retries if another merge landed during the
  build. The commit author is the App's bot account, so GitHub shows its avatar
  and keeps the action in the audit log.
- **Upcoming releases** are maintainer-curated showcase entries for established
  projects or known developers. They carry `curatedBy: "rumahl"` and an
  availability date or note, are not installable, and use a disabled install
  action in the storefront.
- **Store health** checks `https://store.rumahl.com/api/catalog`,
  `https://store.rumahl.com/api/health` and the raw catalog every 30 minutes.
  It opens one `store-health` issue while a target is down and closes it after
  recovery.
- **Repository updater** (`repository_dispatch` or manual) imports a signed
  release from an app's own repository, following the Home Assistant apps
  model. It only reads repositories listed in `store.config.json:apps`, never
  signs, and never accepts a URL from the caller.
- **Upstream release** (`repository_dispatch` from an external update bot)
  resolves the version and digest from `upstream.json`, runs the compatibility
  gate, signs the package and catalog and pushes the result. The external bot
  only sends an app id; signing keys stay in Actions. Deployment files for that
  bot are intentionally not part of this package repository.
- **Lint** validates the catalog, tests the updater helpers and lints the
  workflows with yamllint.
- **Stale** closes abandoned issues and pull requests after 30 + 7 days,
  except `pinned` and `security`.

New publisher keys and validator changes need a human review before
`/bot merge`; the bot only marks them, it never approves key material or
tooling.

## What lives here

```
apps/<app-id>/
  listing.json                  display metadata for the store
  assets/                       icon and screenshots (PNG, JPEG, WebP, GIF, AVIF)
  releases/<version>/           signed release directory
    package.json                signed manifest (registry services or embedded payload)
    package.sig.json            detached Ed25519 signature

themes/<theme-id>/
  listing.json                  display metadata for the store
  assets/                       preview image and screenshots
  releases/<version>/theme.json theme contract plus optional styles/code

packages/<app-id>/<version>.package.json      generated app package document
theme-packages/<id>/<version>.theme.json      generated inline theme package
catalog/apps/<app-id>/<sha256>.json           generated immutable app detail (history + advisories)
store.json                                    generated signed catalog index
store.config.json                             store name, raw base URL and app source repositories
upstream.json                                 upstream release and image mappings
editorial.json                                shared hero, featured apps, collections
editorial/                                    shared editorial artwork
trust/trust-store.json                        accepted publisher keys + revocations
```

`store.json`, `catalog/`, `packages/`, and `theme-packages/` are generated. Edit only
`apps/`, `themes/`, `editorial.json`, `editorial/`, `showcase.json`,
`showcase-editorial.json`, `showcase/`, and `trust/`, then let the catalog
workflow regenerate the rest.

## Version history

Every release directory under `apps/<app-id>/releases/<version>/` stays in the
repository. The catalog build validates and packages **all** releases, then
emits a `versionHistory` entry with an immutable `packageUrl` for each one. The
storefront and the OS Store can therefore show older versions, download their
package documents and install a specific version. A release is never rewritten
or removed by a later catalog build.

Release dates live in `listing.json` under `releaseDates`, for example
`{"1.2.3": "2026-12-04"}`. `auto-update.mjs` records the date of every new
upstream release; `scripts/backfill-release-dates.mjs` fills existing versions
from their GitHub releases. The catalog copies the dates into `versionHistory`
and also exposes the container services declared by the current signed runtime
manifest, so the storefront can show what an app installs.

## Release identity

Releases belong to the `rumahl` organization. The bot is a GitHub App
(`rumahlos[bot]`), not a user account with a personal token. The signing machine
uses a repository deploy key and keeps the private signing key offline. See
[release automation](docs/release-automation.md) and the
[app release workflow template](docs/app-release-workflow.yml).

## Source repositories and the updater

Each app may live in its own repository, like `home-assistant/apps` does. The
mapping is explicit in `store.config.json`:

```json
"apps": {
  "net.pi-hole.server": {
    "repository": "rumahl/app-pihole",
    "asset": "release.tar.gz"
  }
}
```

When that repository publishes a release, its workflow sends a
`repository_dispatch` event to this repository. The updater then:

1. Checks that the app and repository are listed in `store.config.json`.
2. Reads the fixed `release.tar.gz` asset through the GitHub API (no
   caller-supplied URLs).
3. Rejects symlinks, hardlinks, path traversal, oversized archives and
   releases that omit `package.json` or `package.sig.json`.
4. Extracts the signed release, updates `listing.json` and runs the normal
   validator.
5. Commits it as the repository bot (`<slug>[bot]`, for example
   `rumahl-catalog[bot]`); the catalog workflow regenerates `store.json` and
   the package documents.

The app repository only publishes the already signed files. Keep the private
signing key outside CI.

Example release workflow in the app repository (full template:
[`docs/app-release-workflow.yml`](docs/app-release-workflow.yml)):

```yaml
name: Notify rumahl apps
on:
  release:
    types: [published]
permissions:
  contents: read
jobs:
  dispatch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v1
        id: app
        with:
          app-id: ${{ vars.RELEASE_BOT_APP_ID }}
          private-key: ${{ secrets.RELEASE_BOT_PRIVATE_KEY }}
          owner: rumahl
          repositories: apps
      - name: Send signed release
        env:
          GH_TOKEN: ${{ steps.app.outputs.token }}
          APP: net.pi-hole.server
          VERSION: ${{ github.event.release.tag_name }}
          REPOSITORY: ${{ github.repository }}
        run: |
          version="${VERSION#v}"
          jq -n --arg app "$APP" --arg version "$version" --arg repository "$REPOSITORY" \
            '{event_type: "app-release", client_payload: {app: $app, version: $version, repository: $repository}}' \
            | gh api repos/rumahl/apps/dispatches --input -
```

The release token comes from the `rumahlos` GitHub App, not a personal
account. Setup and the hardening checklist are in
[`docs/release-automation.md`](docs/release-automation.md). If the source repository is private, add an `UPDATER_TOKEN` secret
here with read access to it; otherwise the updater uses the GitHub App bot
token. A
missing release or a failed signature check leaves the repository unchanged and
fails the updater run.

The release asset must be a gzipped tar of the release directory:

```
package.json
package.sig.json
<optional payload files>
```

Run the updater manually from **Actions → Repository updater → Run workflow**
with `app`, `version` and optionally `repository`.

## Submit an app or theme

1. Open an issue using the **App submission** or **Theme submission** form. For
   an app, the only required input is the public GitHub repository plus the
   ownership/rights/review confirmations; image, app id, name, version, summary,
   description, categories and test notes are optional hints.
2. The submission bot prepares a new container app automatically: it resolves
   the latest stable release and container image, inspects ports and volumes,
   searches the repository for an icon/screenshots and README text, writes
   `listing.json`, `manifest.template.json`, assets and a signed first package,
   adds `upstream.json` for future releases, validates everything and opens a
   pull request. The issue report lists the detected values, warnings and test
   checklist. Web/native apps and custom layouts can use `templates/app/` and a
   manual pull request instead.
3. A maintainer/collaborator installs the app in rumahl OS, tests launch, the
   main flow, permissions and uninstall, and comments
   `/approve-new-app <head-sha>` on the pull request. That sets the required
   `App admission` status for the exact current commit. The bot never merges or
   releases a new app automatically.
4. The `Validate submissions` workflow runs the local validator and the
   `Lint` workflow runs the tests. A pull request is mergeable only when every
   signature, digest, path, catalog field, required check and approval is valid.
5. After merge, the `Regenerate catalog` workflow rebuilds `store.json`,
   `catalog/`, `packages/`, and `theme-packages/` and commits the generated
   output. Later upstream releases publish automatically; see
   [`docs/submission-workflow.md`](docs/submission-workflow.md).

Use an issue for removal, revocation, ownership changes, or reports. A pull
request is the reviewable change; an issue is the request and discussion.

### Signing

Never commit a private key or a keystore. The repository stores only public
keys in `trust/trust-store.json`.

The curated official store signs reviewed packages as `com.rumahl`; submitters
do not need their own key. Independent publishers use the standalone
`rumahl-package` CLI from the
[`rumahl-package-v0.1.0` release](https://github.com/rumahl/rumahl-package/releases/tag/rumahl-package-v0.1.0)
(a single Linux binary for x86_64 or aarch64, with `SHA256SUMS`):

```sh
rumahl-package keygen \
  --key-id com.example-2026-1 --publisher com.example \
  --keystore ~/keys/com.example-2026-1.json

rumahl-package register \
  --keystore ~/keys/com.example-2026-1.json \
  --publisher com.example --github alice --github-org example-org \
  --out ~/keys/publisher-registration.json

rumahl-package verify-registration --file ~/keys/publisher-registration.json
```

Open a pull request that adds the signed request as
`publishers/<publisherId>/<keyId>.json`. A maintainer verifies the proof and
GitHub identity, runs `node scripts/approve-publisher.mjs --request … --apply`,
and signs `trust/store-trust.json` offline with the root key. Then sign a
release directory:

```sh
rumahl-package sign \
  --package apps/com.example.notes/releases/1.0.0 \
  --manifest apps/com.example.notes/manifest.template.json \
  --keystore ~/keys/com.example-2026-1.json
```

The signer writes `package.json` and `package.sig.json` into the release
directory and preserves all supported manifest fields. The release directory
must not contain a private key.

Read [docs/signing-keys.md](docs/signing-keys.md) for the registration,
approval, rotation, revocation and device trust flows. A catalog key that is
not in the device trust store can be reviewed and listed, but a device will
reject the install.

### Container services

A signed container manifest may declare `runtime.services` instead of a single
embedded `container-artifact`:

```json
{
  "kind": "container",
  "services": [
    {
      "id": "app",
      "image": "ghcr.io/example/app@sha256:…",
      "environment": [{"name": "DB_PASSWORD", "secret": "db-password"}],
      "volumes": [{"name": "data", "path": "/data"}],
      "dependsOn": ["database"],
      "user": "image"
    }
  ],
  "entrypoints": [
    {"id": "main", "kind": "endpoint", "service": "app", "endpoint": "web", "port": 8080, "path": "/"}
  ]
}
```

Each image is pinned by `@sha256:` digest. `secret` values are generated once
per installation and shared by services that use the same name. `volumes` map a
stable name to a persistent data directory. The optional `ports`, `capabilities`,
`devices`, `sysctls`, `network` and `readOnlyRootfs` fields are validated against
a small allowlist. The OS pulls the images at install time, so the generated
package document stays small.

A service can name the stable upstream kind it implements:

```json
{
  "id": "database",
  "serviceKind": "postgresql",
  "sharing": "optional",
  "image": "docker.io/library/postgres@sha256:…",
  "sharingEnv": {
    "host": "DB_HOSTNAME",
    "port": "DB_PORT",
    "database": "DB_DATABASE_NAME",
    "user": "DB_USERNAME",
    "password": "DB_PASSWORD"
  }
}
```

`sharing` is `optional` by default. An app that cannot run against a shared
provider sets it to `unsupported` and keeps its private service. The catalog
also verifies the exact upstream repository, so a fork such as Immich's
PostgreSQL image is never presented as the standard PostgreSQL service.
`sharingEnv` maps the app's environment variables for a future shared binding;
it is optional and does not change how the private service starts.

A standalone service app adds a signed provider block and a runtime service of
the same kind:

```json
{
  "appId": "service.postgresql",
  "service": {
    "kind": "postgresql",
    "isolation": "database"
  }
}
```

`isolation` is `database` for a database server that gives each app its own
database, or `keyspace` for a cache that gives each app its own namespace.
Service apps have no HTTP entrypoint, are always on and appear in the Store as
regular, installable listings. Their files live under `apps/service.<kind>/`
and follow the same release, signature and version-history rules as other
apps. Add them to `upstream.json` like any app; the default configuration
tracks PostgreSQL on its current major and Valkey releases automatically.

A consumer service can constrain the provider version:

```json
{
  "id": "database",
  "image": "docker.io/library/postgres@sha256:...",
  "serviceKind": "postgresql",
  "minVersion": "17.0.0"
}
```

`fixedVersion` requires exactly that release; `minVersion` accepts it or a newer
one. The two fields are mutually exclusive. Service providers may be installed
in several versions next to each other. Without a constraint the OS prefers a
compatible running provider, then the newest installed provider, and the Store
offers the newest release when none is installed. The catalog exposes the provider block as `service` and the per-service
kind/shareability as `kind` and `shareable`, so the storefront can show which
containers can be shared.

### Shared editorial content

`editorial.json` is the shared discovery layer for both storefronts:

- `hero` is the large editorial banner (copy, CTA, target, artwork). Hero and
  collection artwork references real screenshots from the showcase assets; the
  storefronts never substitute illustrations for app previews.
- `featured` orders the five apps in the featured row.
- `popular` and `recent` order the rank rows on the storefront home page.
- `feature` is the tinted editorial band with its own app icon set.
- `collections` describes the three rich category cards.

`showcase.json` and `showcase-editorial.json` power the web storefront's
real project listings: upstream apps with their own names, metadata and
artwork, not yet signed as rumahl packages and therefore never included in the
OS `apps` array. The current batch includes Home Assistant, Jellyfin, Immich,
Tailscale, AdGuard Home, Pi-hole, Nginx Proxy Manager, Hermes Agent, Ollama,
Open WebUI, Paperless-ngx and Nextcloud, all submitted by rumahl. Signed
releases are added under `apps/` as they are packaged. The native Store and the OS
installer ignore the `showcase` and `showcaseEditorial` fields; only the signed
`apps` array is installable. Add `"screenshotAspect": "portrait"` to a showcase
entry whose screenshots are phone captures; the storefront then uses the narrow
gallery layout.

`publisher` is the project or company behind an app. `submittedBy` is the
account that uploaded the listing; it defaults to `rumahl` and is shown
separately under the app icon. The storefront links both the publisher byline
and the developer row to a publisher page that lists every app from that
publisher.

The build validates every referenced image and app id and writes absolute media
URLs into `store.json`. The web storefront can rewrite those URLs through its
same-origin image proxy; the native Store loads them through the rumahl OS image
proxy. Custom stores can omit `editorial`; both presentations then derive a
hero and collections from the catalog.

### Themes

Theme packages are JSON documents. `theme.json` may name sibling `styles.css`,
`code.js`, and `preview.png`; the catalog build inlines CSS, code, and preview
assets into `theme-packages/<id>/<version>.theme.json`. Theme code is a separate
trust decision in rumahl OS. Themes use the same public store as apps.

## Signed registry-pull apps

All twelve apps under `apps/` are signed. Their manifests declare
`runtime.services` with digest-pinned registry images; the release document
contains only `package.json`, `package.sig.json`, and the signed manifest, so a
package download is a few kilobytes. rumahl OS pulls each declared image from
its registry at install time and verifies the immutable `sha256:` digest.

The current batch uses the `rumahl-apps-2026-2` signing key. The older
`rumahl-apps-2026-1` key stays in the trust store so previously signed releases
keep verifying. The private keys live outside this repository and must never be
committed. On this development machine the current key is:

```
C:\Users\kaima\.keys\rumahl-apps\rumahl-apps-2026-2.pem
```

Sign a registry release with:

```sh
node scripts/sign-release.mjs \
  --release apps/io.home-assistant.app/releases/2026.11.3 \
  --manifest apps/io.home-assistant.app/manifest.template.json \
  --key /path/to/rumahl-apps-2026-2.pem \
  --key-id rumahl-apps-2026-2
```

The release directory must contain only the signer output; the registry images
are named in the signed manifest, not embedded in the package.

## Building releases

See [docs/building-machine.md](docs/building-machine.md) for the build machine
guide: image mirroring, digest pinning, signing with `rumahl-apps-2026-2`,
validation and publishing. The embedded `container-artifact` path still exists
for very small single-container packages; the public catalog uses registry
references because real application images exceed the embedded transport limit.

## Validation

```sh
node scripts/validate.mjs
node scripts/build.mjs
```

Validation checks:

- every app and theme listing schema;
- every manifest signature against `trust/trust-store.json`;
- publisher/key revocations;
- container service ids, digest-pinned images, environment, volumes, ports,
  capabilities, devices and sysctls;
- every payload digest and file-size limit;
- package paths, symlinks, unlisted files, and missing files;
- generated package size against the rumahl OS package transport limit;
- theme ids, versions, modes, inline assets, and remote resource use.

The build regenerates `store.json`, `catalog/`, `packages/`, and `theme-packages/`. It is
deterministic; no timestamp is written.

Set `STORE_RAW_BASE_URL` when building for a fork or a preview branch:

```sh
STORE_RAW_BASE_URL=https://raw.githubusercontent.com/example/apps/my-branch \
  node scripts/build.mjs
```

## Catalog shape

The root `store.json` uses `storeVersion: 1` and `catalogFormat: 2`, so a
GitHub source can consume the index directly. It stays small (a few dozen KiB):
each app entry carries the listing fields plus a pointer to an immutable,
content-addressed detail file under `catalog/apps/<app-id>/<sha256>.json` that
contains the full `versionHistory`, `releaseNotes` and `securityAdvisories`.
`detailPath`, `detailUrl`, `detailSha256` and `detailBytes` let a client fetch
and verify the detail file on demand and cache it forever because its path
changes only when its content changes. The signed `store.json` covers every
detail hash.

The index contains the OS-compatible `apps` array plus a `themes` array used
by the storefront:

```json
{
  "storeVersion": 1,
  "name": "rumahl Apps",
  "description": "Apps and themes for rumahl OS.",
  "editorial": {
    "hero": {
      "eyebrow": "Featured",
      "title": "Build a more private, capable home server",
      "summary": "Essential apps for your rumahl OS, curated for your home, and life.",
      "cta": "Explore the collection",
      "target": "featured",
      "image": "https://raw.githubusercontent.com/rumahl/apps/main/showcase/jellyfin/screenshots/1.webp"
    },
    "featured": ["com.example.notes"],
    "collections": [
      {
        "id": "home",
        "title": "A better home server",
        "summary": "Core apps for a capable, private home.",
        "category": "All Apps",
        "image": "https://raw.githubusercontent.com/rumahl/apps/main/showcase/home-assistant/screenshots/1.webp"
      }
    ]
  },
  "apps": [
    {
      "id": "com.example.notes",
      "title": "Notes",
      "version": "1.0.0",
      "summary": "A quiet place for quick notes.",
      "publisher": "Example",
      "submittedBy": "rumahl",
      "packageUrl": "https://raw.githubusercontent.com/rumahl/apps/main/packages/com.example.notes/1.0.0.package.json",
      "detailPath": "catalog/apps/com.example.notes/<sha256>.json",
      "detailUrl": "https://raw.githubusercontent.com/rumahl/apps/main/catalog/apps/com.example.notes/<sha256>.json",
      "detailSha256": "<sha256>",
      "detailBytes": 12345,
      "sourceUrl": "https://github.com/example/notes",
      "categories": ["Productivity"],
      "iconUrl": "https://raw.githubusercontent.com/rumahl/apps/main/apps/com.example.notes/assets/icon.png",
      "screenshots": [
        "https://raw.githubusercontent.com/rumahl/apps/main/apps/com.example.notes/assets/screenshot-1.png"
      ],
      "permissions": [],
      "fullAccess": false
    }
  ],
  "themes": []
}
```

rumahl OS ignores the `themes` array when it installs apps. The storefront API
at `store.rumahl.com` exposes both lists plus `editorial` and rewrites media URLs
through its same-origin image proxy, because app-host media must share the
catalog origin.

## Current catalog

The catalog currently carries twelve signed registry-pull apps: Home Assistant,
Jellyfin, Immich, Tailscale, AdGuard Home, Pi-hole, Nginx Proxy Manager, Hermes
Agent, Ollama, Open WebUI, Paperless-ngx and Nextcloud. Each release pins its
upstream image digests; the packages are small and installable from the store.

## Store API contract

The storefront is expected to expose:

- `GET /api/catalog` — this repository's catalog, with same-origin media URLs;
- `GET /media?url=…` — an allowlisted proxy for repository media;
- `GET /api/health` — service health.

The catalog is not a certification. A valid signature proves publisher
identity and integrity, not safety, review, or support.

## Security

Report vulnerabilities through <https://rumahl.com/security>, never in a public
issue. Do not put secrets, private keys, license keys, or user data in this
repository.
