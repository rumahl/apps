# The store bot identity

The catalog, submission, health and triage automation run as a **GitHub App**.
That gives every action a real bot account — `<slug>[bot]` with its own avatar,
profile and audit-log entry — instead of the shared `github-actions[bot]`
identity or a fake `rumahl catalog bot` author.

The App is optional for local development. When it is not configured the
workflows fall back to `github-actions[bot]` and print a warning in the run
summary, so nothing breaks on a fork.

## What the identity is used for

| Workflow | Bot actions |
| --- | --- |
| `catalog.yml` | commits `store.json`, `packages/` and `theme-packages/` |
| `submission.yml` | branch, commit, pull request, issue report and new-app onboarding |
| `repository-updater.yml` | imported release commit and review pull request |
| `bot.yml` | sticky validation report and labels |
| `merge-command.yml` | `/bot merge`, `/bot help`, auto-merge |
| `health.yml` | `store-health` issue |
| `stale.yml` | stale labels and close messages |

Commits are authored with the bot's **user id** noreply address, so GitHub
attributes them to the App account (avatar included):

```text
Author: rumahl-catalog[bot] <123456789+rumahl-catalog[bot]@users.noreply.github.com>
```

The id is the bot user's numeric id (`GET /users/<slug>[bot]`), not the App id.
`.github/actions/bot-token/action.yml` looks it up once per job and every
workflow uses the same `login`/`email`/`token` outputs.

## One-time setup

1. Create a GitHub App owned by the `rumahl` organization. Name it
   `rumahl-catalog` for a dedicated catalog bot, or reuse the existing
   `rumahlos` App (bot login `rumahlos[bot]`). The name becomes the bot login:
   `<slug>[bot]`.
2. Repository permissions:

   | Permission | Access | Used for |
   | --- | --- | --- |
   | Contents | Read and write | commit the catalog, import releases |
   | Pull requests | Read and write | reports, labels, auto-merge |
   | Issues | Read and write | submission and health issues |
   | Actions | Read | bind `/bot merge` to the validated commit |
   | Metadata | Read | required |

   No webhook and no user authorization are needed.
3. Install the App on `rumahl/apps` (and on the app repositories if it also
   dispatches releases). Limit the installation to the repositories above.
4. Store the credentials as organization variables and secrets:

   ```text
   CATALOG_BOT_APP_ID       (variable or secret)
   CATALOG_BOT_PRIVATE_KEY  (secret)
   ```

   The App id is not sensitive, so the workflows accept it from either the
   variables or the secrets context. `RELEASE_BOT_APP_ID` /
   `RELEASE_BOT_PRIVATE_KEY` are used as a fallback, so an existing `rumahlos`
   App keeps working without renaming anything.
5. If the App must push the generated catalog to a protected `main`, add it to
   the branch ruleset's bypass list. Without a ruleset the normal write
   permission is enough.

The private key is a credential. Rotate it in the App settings, update the
secret, and delete the old key. The GitHub App private key never signs packages;
curated package signing uses the separate `CURATED_SIGNING_KEY` CI secret and
offline keys described in `signing-keys.md`.

GitHub blocks `pull_request_target` on public repositories by default. The
repository Actions policy `Allow app admission pull_request_target` (id `42248`)
allows only `.github/workflows/app-admission.yml` to use `pull_request_target`
and `issue_comment`, so the required `App admission` check can run for pull
requests without opening that trigger to other workflows. Recreate this policy
if the repository is recreated or the policy is removed.

## Verify

After the first run, the bot's identity is visible in three places:

- the sticky pull request report says `**Identity:** rumahl-catalog[bot]`;
- `git log -1 --format='%an <%ae>'` on a catalog commit shows the bot user
  and its numeric noreply address;
- the commit and comments on GitHub show the App avatar, not the Actions logo.

The `Lint` workflow runs `scripts/bot-workflows.test.mjs`, which fails if a
writing workflow stops using the shared bot action or falls back to one of the
old fake identities.

## Limits

- A bot is still not a maintainer. `/bot merge` checks the **commenter's**
  effective repository permission; a bot comment cannot approve itself.
- Publisher keys, the trust store, the validator and workflow changes still
  need a human `security-approved` label.
- New app pull requests additionally need the required `App admission` check: a
  collaborator installs and tests the app in rumahl OS and comments
  `/approve-new-app <head-sha>` for the exact commit. The bot never merges or
  releases a new app without that human approval.
- An installation token lives for one hour and only covers the installed
  repositories. It cannot read organization membership, so developer
  verification stays a maintainer CLI step (`developer-verification.md`).
