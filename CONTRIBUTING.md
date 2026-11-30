# Contributing

This repository is curated storage, not an automatically published marketplace.
Every change reaches the public catalog through an issue and a pull request.

## Before you open a pull request

- Open an **App submission** or **Theme submission** issue.
- Use a stable app or theme ID and publisher ID.
- Sign the release with a key that is already in `trust/trust-store.json`, or add
  the public key in the same pull request.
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

For a new publisher:

```
trust/trust-store.json
```

Do not edit `store.json`, `packages/`, or `theme-packages/` by hand. The
`Regenerate catalog` workflow owns those paths after merge.

## Review

A maintainer checks:

- the publisher identity and signing key;
- the signed manifest and every digest;
- the listing copy, icon, screenshots and categories;
- the runtime and permission surface;
- that no private material is present;
- that the package can be installed in rumahl OS;
- that a removal or revocation is possible without breaking installed users.

The `Validate submissions` workflow must pass before merge. A passing workflow
does not mean the app is certified, reviewed for safety, or supported by rumahl.

## Updates

- Keep the same app/theme ID and publisher identity for an update.
- Add a new release directory with a newer version.
- Update `listing.json` to point at the new release.
- Keep old releases in place so existing installations and rollback are
  inspectable.
- A publisher or key revocation is a trust-store change and needs a separate
  review.

## Removal and revocation

Open an issue with the **Bug report** form or contact the maintainers privately
for a security problem. Removing a catalog entry does not uninstall an app from
a device. A revocation is a separate trust-store change and should explain the
affected publisher, key or package version.

## Security

Never open a public issue for a vulnerability. Use
<https://rumahl.com/security>.
