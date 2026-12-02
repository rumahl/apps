# Release automation and the release identity

Short answer: **do not let a personal account own releases.** Use the `rumahl`
organization, a GitHub App for short-lived tokens and a per-repository deploy
key for the offline signing machine. You can name the GitHub App `rumahlos` so
its bot identity is `rumahlos[bot]`, or use a dedicated `rumahl-catalog` App
(`rumahl-catalog[bot]`) for the store automation. Both are real bot accounts;
the setup, identity and fallback are described in `bot.md`.

## Why not the `rumahlos` user account?

A separate user account needs a personal access token to do anything useful.
Those tokens are long-lived, work across every repository the account can see,
survive team changes, and are a phishing target. GitHub also treats automated
user accounts as a policy risk. A GitHub App is owned by the organization,
installed only on selected repositories, gets one-hour installation tokens, and
is visible in the audit log and the repository's "GitHub Apps" settings.

If `rumahlos` already exists and you want the name, create the GitHub App with
the slug `rumahlos`; its bot login becomes `rumahlos[bot]`. Delete or leave the
user account unused. Never store the package-signing key in either account.

## Recommended setup

### 1. GitHub App: `rumahlos` (owned by `rumahl`)

Repository permissions:

| Permission | Access | Used for |
| --- | --- | --- |
| Contents | Read and write | Import releases, commit the catalog, dispatch |
| Pull requests | Read and write | Store bot labels and `/bot merge` |
| Issues | Read and write | Health issue, labels |
| Actions | Read | Read validation runs |
| Packages | Read and write | Optional GHCR images for app repositories |
| Metadata | Read | Required |

Install it only on `rumahl/apps`, the app repositories and the store
repository. No webhook is required. Store the App ID and private key as
organization variables/secrets (`CATALOG_BOT_APP_ID`,
`CATALOG_BOT_PRIVATE_KEY`). The App ID may live in a variable or a secret. The workflows also accept
`RELEASE_BOT_APP_ID` / `RELEASE_BOT_PRIVATE_KEY` as a fallback, so an existing
`rumahlos` App keeps working.

Workflows mint a token per job:

```yaml
- uses: actions/create-github-app-token@v1
  id: app
  with:
    app-id: ${{ vars.RELEASE_BOT_APP_ID }}
    private-key: ${{ secrets.RELEASE_BOT_PRIVATE_KEY }}
    owner: rumahl
    repositories: apps
```

Pin third-party actions to a full commit SHA in production.

### 2. The offline signing machine

The machine that signs app releases must not use a GitHub user account. It
uploads the signed `release.tar.gz` to the **app repository's GitHub release**,
so give it a deploy key (or a GitHub App token) limited to that app repository.
It does not need write access to `rumahl/apps`; the updater imports the release
asset through the API.

The private signing key stays on that machine (or in an HSM/secure enclave).
CI and GitHub never see it. Upload the signed asset to a **draft** release and
publish it only after `release.tar.gz` is attached; the app workflow runs on
`release: published` and expects the asset to be there. If the machine also
pushes directly to a repository, set the commit identity to the bot account.
The numeric id is the bot user's id, not the App id:

```sh
git config user.name "rumahlos[bot]"
git config user.email "<bot-user-id>+rumahlos[bot]@users.noreply.github.com"
```

### 3. App repository: build, publish, dispatch

Each `rumahl/app-*` repository builds its container image with the repository
`GITHUB_TOKEN` (`packages: write`) and pushes it to GHCR. The signed manifest
references the image by `@sha256` digest. The signing machine signs the manifest
and uploads `release.tar.gz` (containing `package.json`, `package.sig.json` and
payload files). When the release is published, a small workflow dispatches to
this repository using the GitHub App token:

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
          APP: ${{ vars.APP_ID }}
          VERSION: ${{ github.event.release.tag_name }}
          REPOSITORY: ${{ github.repository }}
        run: |
          version="${VERSION#v}"
          jq -n \
            --arg app "$APP" \
            --arg version "$version" \
            --arg repository "$REPOSITORY" \
            '{event_type: "app-release", client_payload: {app: $app, version: $version, repository: $repository}}' \
            | gh api repos/rumahl/apps/dispatches --input -
```

A full template lives in `docs/app-release-workflow.yml`.

### 4. Store repository: deploy on Vercel

The store is a standard Next.js project hosted on Vercel. Import
`rumahl/store.rumahl.com`, keep the default `CATALOG_URL` (the public raw
catalog) or override it explicitly, and let Vercel deploy every push to the
production branch. The catalog is read at runtime, so app releases do not
trigger a store deployment. No container image or personal account is involved.

## If you insist on the `rumahlos` user

Then treat it as a machine user, not a maintainer:

- organization member, never owner;
- 2FA and a hardware key;
- fine-grained PATs only, scoped to `rumahl/apps`, `Contents: write`,
  90-day expiry, stored in the signing machine's secret store;
- rotate on every maintainer change; revoke immediately if the machine is lost;
- never give it a signing key or organization admin rights.

This works, but it is strictly worse than the GitHub App + deploy key model.

## Hardening checklist

- Organization base permission: **read**; workflows default to read-only and
  request `contents: write`, `packages: write` or `issues: write` explicitly.
- Ruleset on `main`: require a pull request, the `Validate submissions` check,
  no force push, no deletion.
- Protect release tags (`v*`) and require signed commits if the team uses
  signing keys.
- App installation: only the selected repositories, no organization
  administration, no members permission.
- Secrets: organization secrets restricted to the release repositories; rotate
  the App private key and deploy keys on maintainer changes.
- Pin third-party actions to a full commit SHA in production (our workflows use
  major tags for readability; the actions-lock pattern from
  `home-assistant/apps` can be adopted once the repository is public).
- Store deployment: Vercel production branch with its own access control; no
  SSH key or container registry credential is stored in Actions.
- Never add a package-signing key to GitHub, Actions, the bot account or the
  store deployment.
