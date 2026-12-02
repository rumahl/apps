# Signing keys and key IDs

## Curated apps (default)

The official store is **curated and signed by rumahl**. For a curated app you
do **not** create or submit a signing key:

- the store is the signing publisher (`publisherId: com.rumahl`),
- the upstream project is the `publisher` display name,
- the person or team that packages the app is `submittedBy` (shown as the
  maintainer).

After review, the package is signed as `com.rumahl` with the store signing key
(`rumahl-apps-*` or the curated CI key below). The store trust metadata
authorises that key for devices, so users can verify the package without
knowing who submitted it.

The curated CI key `rumahl-curated-2026-1` lives in the GitHub Actions secret
`CURATED_SIGNING_KEY`. The importer signs an unsigned release archive with it
before validation when the source repository is trusted. This is the same
trade-off as the catalog signing key: a CI compromise can sign curated
packages, but it cannot add publisher keys or change the root of trust. The
root key stays offline. Rotate the key by replacing the secret and adding the
new public key to `trust/trust-store.json`, then bumping and re-signing
`store-trust.json`.

Signing is optional. An unsigned release is allowed: the catalog marks it as
unsigned, the Store shows an "Unsigned package" warning, and the device asks
for explicit consent before installing it. OS updates stay signature-only.

The rest of this page is for **independent publishers** — the future verified
publisher tier and community stores. The official curated store does not need
it.

## What a key ID is

A key ID is a **short, stable label you choose** for one Ed25519 key pair, for
example `example-1`, `com.example-2026-1` or `rumahl-apps-2026-2`. It is not
derived from the key. The public key is registered under that ID in the trust
store, and the same ID appears in the signed package and in the submission
form.

You do not apply for a key ID. You create a key pair, pick the ID, and a
maintainer adds the public key to `trust/trust-store.json`.

## Create a key

```sh
node scripts/new-signing-key.mjs \
  --key-id example-1 \
  --publisher com.example \
  --out ~/keys/example-1.pem
```

The script:

- refuses to overwrite an existing file;
- writes the private key with mode `0600`;
- prints the trust-store entry:

```json
{
  "keyId": "example-1",
  "publisherId": "com.example",
  "publicKey": "…"
}
```

`node scripts/key-info.mjs ~/keys/example-1.pem --key-id example-1 --publisher com.example`
prints the same entry for a key you already have.

Back up the private key and keep it outside the repository and CI. `.pem` files
are ignored, and the validator rejects private key material anywhere in the
repository.

## Register the public key (independent publishers)

Add the printed entry to `trust/trust-store.json` in the pull request that adds
your listing:

```json
{
  "formatVersion": 1,
  "keys": [
    { "keyId": "example-1", "publisherId": "com.example", "publicKey": "…" }
  ]
}
```

A maintainer reviews the publisher identity before merge. Once merged, the
submission bot accepts the key ID, and `Validate submissions` verifies the
signature of every release. This path is for the future verified-publisher
tier and for community stores; curated apps use the store key.

An unregistered key is not an error in the first submission of a new app: the
bot shows it as **pending** and the listing pull request is where it gets added.
An update for an already listed app with an unknown key is blocked until the
key is registered or rotated.

## Sign a release

```sh
node scripts/sign-release.mjs \
  --release apps/com.example.notes/releases/1.0.0 \
  --manifest apps/com.example.notes/manifest.template.json \
  --key ~/keys/example-1.pem \
  --key-id example-1
```

Enter the same key ID in the **Signing key ID** field of the submission form.

## The device trust store

Devices do not need a new OS image for a new publisher key. The device ships a
small **root of trust** and fetches a **root-signed store trust document**:

| Document | Where | Signed by | Contents |
| --- | --- | --- | --- |
| `trust/root-keys.json` | Apps repo and OS image | — | Offline root public keys |
| `trust/store-trust.json` | Apps repo, served at `/api/trust` | Root key | Publisher keys, catalog keys, revocations, version, expiry |
| `/etc/rumahl/package-trust-store.json` | OS image | — | Built-in fallback keys |

A device verifies the root signature, checks the version and expiry, merges the
publisher keys with its built-in store and writes a runtime trust store that
installation uses. New keys therefore reach devices **without an OS update**,
typically within the refresh interval (about six hours). A compromised
storefront cannot add keys because it cannot sign the document.

What still needs an OS image:

- a **root key** change or compromise (the root keys live in the image), and
- images that predate this mechanism.

What needs a **root signature**, not an OS update:

- a new publisher key,
- a key or publisher revocation,
- a new catalog signing key.

The maintainer updates `trust/store-trust.json`, bumps `version`, and signs it
offline:

```sh
node scripts/sign-store-trust.mjs \
  --key /run/secrets/rumahl-store-root-2026-1.pem \
  --key-id rumahl-store-root-2026-1
node scripts/verify-store-trust.mjs
```

`trust/trust-store.json` (used by the validator and the storefront) must stay in
sync; the verifier fails otherwise. The signed document is served byte-for-byte
at `https://store.rumahl.com/api/trust` with its signature at
`/api/trust-signature`.

Revocations propagate the same way. A device that never reaches the store keeps
its last verified trust document; expired or rolled-back documents are rejected.

## Rotation and revocation

- Create a new key pair with a **new key ID**; never reuse an ID for a different
  key.
- Sign the next release with the new ID and add it to
  `trust/trust-store.json` in the same pull request.
- Keep the old key in the trust store while older releases are installable.
- Remove the old key only after those releases no longer need to verify.
- A compromised key goes into `revokedKeys`; that invalidates every package
  signed with it and needs the same treatment in the device trust store.

## Checklist

- [ ] Key pair created with `new-signing-key.mjs`, private key backed up with
      mode `0600` and never committed.
- [ ] Public key added to `trust/trust-store.json` in the listing pull request.
- [ ] The key ID in the submission form, `package.sig.json` and the trust store
      are identical.
- [ ] The device trust store is updated or the release note says the app is not
      installable on current images yet.
