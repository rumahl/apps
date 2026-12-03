# Developer and maintainer identity

Every curated listing shows two different people:

- **Developer** — the upstream project or author (`developer` in the listing).
- **Signed by** — the signing publisher, `rumahl` for curated apps.
- **Maintained by** — the GitHub account that packages and keeps the listing
  current (`submittedBy`).

## Developer pages and GitHub accounts

A developer can be a person or an organization. Optionally provide both:

```json
{
  "developer": "Example Project",
  "developerGithub": "alice",
  "developerOrg": "example-org",
  "developerVerified": {
    "method": "github-cli",
    "user": "alice",
    "org": "example-org",
    "checkedAt": "2026-12-02T11:55:11Z"
  }
}
```

The storefront groups listings by developer, links the verified GitHub account
and shows **GitHub account verified · member of example-org**. This is a
membership check, not a certification or a code review. It says the account
existed and belonged to the organization when the check ran.

## Verify with the CLI

Organization membership is usually private, so CI cannot check it. A maintainer
runs the command on a machine with `gh` authenticated:

```sh
node scripts/verify-developer.mjs \
  --listing apps/com.example.app/listing.json \
  --user alice --org example-org
```

The script:

1. reads the GitHub user/org (`gh api users/<login>`),
2. checks `orgs/<org>/members/<user>` and falls back to public membership,
3. refuses to write anything when the account or membership is not confirmed,
4. writes `developerGithub`, `developerOrg` and `developerVerified` with a UTC
   timestamp.

Without `--org` it verifies only that the GitHub account exists. Showcase
entries (projects that are not installable packages yet) use the same check:

```sh
node scripts/verify-developer.mjs \
  --showcase showcase.json --app dev.karu.home --user itskaru
```

Karu apps are owned by the GitHub organization
[`itskaru`](https://github.com/itskaru), are published unsigned, and carry that
annotation. Re-run the check after a developer or organization change; remove
the fields to withdraw the mark.

## Maintainer pages

`submittedBy` is the GitHub login of the maintainer. The storefront links it to
`https://github.com/<login>` and groups all listings by that login at
`/maintainers/<login>`. It does not prove organization membership; that is the
separate developer check above.

## Limits

- The check uses the CLI's token. A token without organization read access can
  only see public membership.
- The timestamp is an annotation, not a live check; CI validates its shape but
  cannot confirm private membership.
- A verified developer is not a certified publisher and does not imply support.
