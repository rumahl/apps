# Self-hosted app update bot

This runs the upstream release check on your own home server. There are two
modes:

1. **Dispatch mode (recommended).** The server detects a new upstream release,
   runs the compatibility gate and sends a `repository_dispatch` to
   `rumahl/apps`. GitHub Actions resolves the exact version and digest, signs
   the package and catalog, validates and pushes. **No signing key is stored on
   the server.**
2. **Direct publish mode.** The server also signs and pushes the release. This
   keeps the whole release independent of GitHub Actions, but the signing keys
   live on the home server.

The rest of this file uses dispatch mode unless it says otherwise.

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

A blocked release writes `compatibility-report.json` and is not dispatched,
signed or pushed. Other apps can still update. Run the check alone with:

```sh
node scripts/check-compatibility.mjs
node scripts/check-compatibility.mjs --app io.home-assistant.app --strict
RUMAHL_OS_FEATURES=container node scripts/check-compatibility.mjs
```

This is a static gate. For a major upgrade, still install the package on a test
rumahl OS device before treating it as production-ready; a running container
can fail for reasons that no registry inspection sees.

## Recommended: dispatch mode

The server needs:

- Node.js 22.14 or newer
- `git` and `tar`
- a checkout at `/srv/rumahl/apps`
- a fine-grained token or GitHub App installation token with **Contents:
  write** on `rumahl/apps` (for `repository_dispatch`)
- network access to GitHub, Docker Hub and GHCR

To create the token: GitHub → Settings → Developer settings → Personal access
tokens → Fine-grained tokens → repository access only `rumahl/apps` →
**Contents: Read and write**. A 90-day expiry is enough.

It does **not** need the package-signing key or the catalog-signing key. The
`Upstream release` workflow uses the repository secrets
`CURATED_SIGNING_KEY` and `CATALOG_SIGNING_KEY`.

### Install

The bootstrap script creates the service account, clones the repository,
writes `/etc/rumahl/apps-dispatch.env` and enables the timer:

```sh
curl -fsSL https://raw.githubusercontent.com/rumahl/apps/main/deploy/home-server/bootstrap.sh -o bootstrap.sh
sudo bash bootstrap.sh
# paste the dispatch token at the hidden prompt
```

Passing `RUMAHL_DISPATCH_TOKEN=...` as an environment variable also works, but
then the token is in the shell history.

Or do it manually:

```sh
cd /srv/rumahl/apps
git pull --ff-only

sudo install -m 0600 deploy/home-server/apps-dispatch.env.example /etc/rumahl/apps-dispatch.env
sudo editor /etc/rumahl/apps-dispatch.env

sudo cp deploy/home-server/rumahl-apps-dispatch.service /etc/systemd/system/
sudo cp deploy/home-server/rumahl-apps-dispatch.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rumahl-apps-dispatch.timer
```

Adjust `User=`, `Group=` and `WorkingDirectory=` in the service if your checkout
or account uses different values. The service runs `git pull --ff-only` before
the check; remove that line if the checkout is read-only.

### Check and trigger manually

```sh
cd /srv/rumahl/apps
sudo -u rumahl env $(grep -v '^#' /etc/rumahl/apps-dispatch.env | xargs) \
  node scripts/auto-update.mjs --check

sudo systemctl start rumahl-apps-dispatch.service
journalctl -u rumahl-apps-dispatch.service -f
```

`--check` only resolves versions and image digests; it writes nothing.

A single app can be checked with `--app`:

```sh
node scripts/auto-update.mjs --check --app io.home-assistant.app
```

### What the server sends

For every accepted update the server calls:

```text
POST /repos/rumahl/apps/dispatches
event_type: upstream-release
client_payload: { app, version }
```

The workflow ignores caller-supplied image data. It reads `upstream.json` from
the trusted `main` branch and resolves the release and digest itself.

## Alternative: direct publish mode

Use this only if you accept signing keys on the home server. The server needs
an SSH deploy key with write access to `rumahl/apps` and:

```sh
sudo install -d -m 0700 /etc/rumahl/keys
sudo install -m 0600 rumahl-curated-2026-1.pem /etc/rumahl/keys/
sudo install -m 0600 rumahl-catalog-2026-1.pem /etc/rumahl/keys/

sudo install -m 0600 deploy/home-server/apps-update.env.example /etc/rumahl/apps-update.env
sudo editor /etc/rumahl/apps-update.env

sudo cp deploy/home-server/rumahl-apps-update.service /etc/systemd/system/
sudo cp deploy/home-server/rumahl-apps-update.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rumahl-apps-update.timer
```

In this mode the server signs the package and catalog, rebuilds the generated
files and pushes with `[skip catalog]`.

## Security notes

- Dispatch mode never puts the signing keys on the server.
- The dispatch token can trigger a workflow but cannot sign a package.
- The private keys must never be committed. Direct publish mode keeps them in
  `/etc/rumahl/keys` with mode `0600`.
- `ProtectSystem=strict` keeps the rest of the server read-only; only the
  checkout is writable.
- A GitHub App token is preferred over a long-lived personal token.

## Rotation

The updater uses the same keys as the manual release process. Rotate them with
the normal trust-store procedure; see `docs/signing-keys.md` and
`docs/release-automation.md`. In dispatch mode, only the GitHub Actions secrets
contain the signing keys; in direct publish mode, rotate
`/etc/rumahl/keys` as well.
