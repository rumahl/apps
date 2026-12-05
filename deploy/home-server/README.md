# Self-hosted app updater

This runs the release check on your own home server instead of GitHub Actions.
Once a day it looks for newer stable upstream releases, pins the image digest,
signs the package, rebuilds and signs the catalog, then pushes the result to
`rumahl/apps`.

The storefront keeps reading the catalog from GitHub, so devices see the new
version without a store deployment. The OS app-update scheduler installs it
according to the device's update policy.

## What it updates

`upstream.json` decides which apps are checked and how their release tag maps to
the image tag. The default configuration covers Home Assistant, Immich,
AdGuard Home, Nextcloud, Nginx Proxy Manager, Hermes Agent, Ollama, Open WebUI,
Paperless-ngx, Tailscale, Mealie, Actual Budget, FreshRSS, linkding and
Jellyfin.

Pi-hole is deliberately disabled: its app version (`6.6.0`) and Docker image tag
(`2026.11.0`) use different release trains. Update that listing manually.

`allowMajor: false` keeps major upgrades out of the automatic path for apps
where a new major version can require a manual migration. The script logs the
skipped upgrade instead of publishing it.

## Compatibility gate

An upstream release is not published just because the image tag resolves. Before
a release is signed, the updater runs `scripts/check-compatibility.mjs` against
the new manifest:

- the image index must contain every platform in
  `RUMAHL_REQUIRED_PLATFORMS` (`linux/amd64` and `linux/arm64` by default);
- the image config must be Linux and match the requested architecture;
- the image must have an entrypoint or command, unless the manifest supplies
  one;
- the endpoint port and declared volumes are compared with the image config;
- the manifest must fit the runtime features declared in `RUMAHL_OS_FEATURES`.

`RUMAHL_OS_FEATURES=container,container-services` matches the multi-service
container stack runtime. `container-services` is the feature added on
`feat/app-runtime-external` (commit `510dfaf` or later). If the device still
runs a single-container-only image, set `RUMAHL_OS_FEATURES=container`; the
updater will then block stack updates instead of publishing an install that
cannot start.

A blocked release writes `compatibility-report.json` and is not signed or
pushed. Other apps can still update. Run the check alone with:

```sh
node scripts/check-compatibility.mjs
node scripts/check-compatibility.mjs --app io.home-assistant.app --strict
RUMAHL_OS_FEATURES=container node scripts/check-compatibility.mjs
```

This is a static gate. For a major upgrade, still install the package on a test
rumahl OS device before treating it as production-ready; a running container
can fail for reasons that no registry inspection sees.

## Prerequisites

- Node.js 22.14 or newer
- `git` and `tar`
- a checkout at `/srv/rumahl/apps`
- an SSH deploy key (or credential helper) with write access to
  `rumahl/apps`
- the curated package-signing key and the catalog-signing key
- a `GITHUB_TOKEN` for release metadata, so the anonymous GitHub API limit
  does not stop the run

The private keys must never be committed. Install them with mode `0600`:

```sh
sudo install -d -m 0700 /etc/rumahl/keys
sudo install -m 0600 rumahl-curated-2026-1.pem /etc/rumahl/keys/
sudo install -m 0600 rumahl-catalog-2026-1.pem /etc/rumahl/keys/
```

## Install

```sh
cd /srv/rumahl/apps
git pull --ff-only

sudo install -m 0600 deploy/home-server/apps-update.env.example /etc/rumahl/apps-update.env
sudo editor /etc/rumahl/apps-update.env

sudo cp deploy/home-server/rumahl-apps-update.service /etc/systemd/system/
sudo cp deploy/home-server/rumahl-apps-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rumahl-apps-update.timer
```

Change `User=`, `Group=` and `WorkingDirectory=` in the service if your checkout
or service account uses different values.

## Check before enabling

```sh
cd /srv/rumahl/apps
sudo -u rumahl env $(grep -v '^#' /etc/rumahl/apps-update.env | xargs) \
  node scripts/auto-update.mjs --check
```

`--check` only resolves versions and image digests; it writes nothing.

A single app can be checked with `--app`:

```sh
node scripts/auto-update.mjs --check --app io.home-assistant.app
```

Run the first publish manually and watch the output:

```sh
sudo systemctl start rumahl-apps-update.service
journalctl -u rumahl-apps-update.service -f
```

## How a pass works

1. `git pull --ff-only`.
2. Read `upstream.json` and the current listing/manifest.
3. Find the newest stable upstream release.
4. Resolve the immutable multi-architecture image digest.
5. Sign the new package with `RUMAHL_APP_SIGNING_KEY`.
6. Run `validate.mjs`, `build.mjs`, `sign-catalog.mjs` and the verifiers.
7. Commit and push to `main` with `[skip catalog]`, so GitHub does not rebuild
   the catalog a second time.

If a mapping is wrong, the script fails before writing the release. Nothing is
pushed unless the complete validation and catalog-signing chain succeeds.

## Rotation

The updater uses the same keys as the manual release process. Rotate them with
the normal trust-store procedure; see `docs/signing-keys.md` and
`docs/release-automation.md`.
