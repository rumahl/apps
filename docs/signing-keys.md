# Signing keys and key IDs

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

## Register the public key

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
signature of every release.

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

There are two trust stores:

| Trust store | Used by | Contents |
| --- | --- | --- |
| `trust/trust-store.json` | The catalog validator, the submission bot and the storefront | Every key the public catalog accepts |
| `/etc/rumahl/package-trust-store.json` on the device | Installation and launch verification in rumahl OS | The keys the OS image was built with |

The catalog can list an app whose key is only in the repository trust store, but
a device installs it only if its image trusts the same key. The official image
is built with the curated publisher keys; a new third-party publisher key
therefore has to reach the device trust store as well.

Today that is a release decision:

- the maintainer adds the publisher key to the official image trust store and
  ships it in an OS image build (`--trust-store`), or
- the app stays installable only on devices whose trust store was updated.

A key rotation or revocation that must reach installed devices is an OS update,
not a catalog change. Keep old keys trusted until every supported image has the
new one.

This is a known limitation of third-party publishing: the catalog review and the
device trust are separate gates. Do not promise installation until the key is
in the device trust store.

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
