# Signing keys and publisher registration

Every package in the Store is signed with Ed25519 over the exact manifest bytes.
The Store offers two publisher paths:

- **Curated apps (default):** rumahl signs the package after review as
  `publisherId: com.rumahl`. Submitters do not create or upload a key.
- **Verified publisher:** an independent developer or organization keeps its
  own Ed25519 private key, registers the public key with a signed request, and
  signs its releases. The private key never leaves the publisher.

Both paths end in the same device verification: a signed manifest, SHA-256
payload digests, an explicit publisher key in the root-signed store trust
document, and revocation support.

## Curated apps

For a curated app you do **not** create or submit a signing key:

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

The rest of this page is for **verified publishers** and community stores.

## 1. Download `rumahl-package`

`rumahl-package` is the standalone signing CLI. It is a single Linux binary per
architecture and needs no Rust toolchain, Node.js or source checkout.

Download the binary and checksums from the
[`rumahl-package-v0.1.0` release](https://github.com/rumahl/rumahl-package/releases/tag/rumahl-package-v0.1.0):

```sh
# Linux x86_64 (use rumahl-package-linux-aarch64 on ARM64)
curl --fail --location --output rumahl-package-linux-x86_64 \
  https://github.com/rumahl/rumahl-package/releases/download/rumahl-package-v0.1.0/rumahl-package-linux-x86_64
curl --fail --location --output SHA256SUMS \
  https://github.com/rumahl/rumahl-package/releases/download/rumahl-package-v0.1.0/SHA256SUMS
sha256sum --check SHA256SUMS --ignore-missing
chmod +x rumahl-package-linux-x86_64
mv rumahl-package-linux-x86_64 rumahl-package
./rumahl-package --version
```

Put the binary somewhere on your `PATH`, for example `~/.local/bin/rumahl-package`.
Keep the release tag and checksum with your build record. Repository
contributors can also build the same tool from a checkout:

```sh
cargo build --release -p rumahl-app-packages --bin rumahl-package
```

## 2. Create your key

A key ID is a short, stable label for one Ed25519 key pair, for example
`example-2026-1` or `com.example-2026-1`. It is not derived from the key. Never
reuse a key ID for another key.

```sh
rumahl-package keygen \
  --key-id com.example-2026-1 \
  --publisher com.example \
  --keystore ~/keys/com.example-2026-1.json
```

The command refuses to overwrite an existing keystore and writes it with mode
`0600`. Back it up securely and keep it out of the repository, CI logs and
issues. The keystore contains the private seed; anyone with the file can sign
packages as your publisher identity.

The public key is derived from the keystore during registration and signing.
You never copy the private key into the Store, a PR or a workflow.

## 3. Create a signed publisher registration

A registration request proves that you control the private key and binds it to
your GitHub account and optional organization.

```sh
rumahl-package register \
  --keystore ~/keys/com.example-2026-1.json \
  --publisher com.example \
  --github alice \
  --github-org example-org \
  --out ~/keys/publisher-registration.json
```

Omit `--github-org` if the publisher is a personal account. The resulting
document is safe to share:

```json
{
  "formatVersion": 1,
  "kind": "rumahl.publisher-registration.v1",
  "publisherId": "com.example",
  "keyId": "com.example-2026-1",
  "publicKey": "…32-byte Ed25519 key, base64url…",
  "githubAccount": "alice",
  "githubOrg": "example-org",
  "createdAt": 1800000000,
  "proof": "…Ed25519 signature over the canonical request…"
}
```

The proof signs these exact UTF-8 lines with the publisher key:

```text
rumahl.publisher-registration.v1
publisherId=com.example
keyId=com.example-2026-1
publicKey=<base64url public key>
githubAccount=alice
githubOrg=example-org
createdAt=1800000000
```

A trailing newline is included. `githubOrg` is empty when no organization was
provided. The registration contains no private key material and expires with
your key revocation, not a timestamp.

Verify the request locally before opening a PR:

```sh
rumahl-package verify-registration --file ~/keys/publisher-registration.json
```

## 4. Open the registration pull request

Add the request to this repository at:

```text
publishers/<publisherId>/<keyId>.json
```

For example `publishers/com.example/com.example-2026-1.json`.

The pull request must be opened from the GitHub account named in
`githubAccount` (or a maintainer must confirm organization membership in
review). The automated validation checks:

- the JSON schema and limits (8 KiB maximum, unknown fields rejected),
- the publisher ID and key ID format and path match,
- the Ed25519 proof of possession against the public key,
- no duplicate key ID,
- no conflict with a key already registered in `trust/trust-store.json`.

Automation proves key possession and integrity only. A maintainer verifies the
GitHub identity and organization membership, reviews the publisher request and
keeps the trust store change reviewable. Never commit a private keystore or
`.pem` file; the validator rejects private key names anywhere in the repository.

## 5. Maintainer approval and root signing

Maintainers verify the request and update both trust files:

```sh
# Check proof, path and identity; dry run by default.
node scripts/verify-publisher-registration.mjs \
  --file publishers/com.example/com.example-2026-1.json
node scripts/approve-publisher.mjs \
  --request publishers/com.example/com.example-2026-1.json --apply
```

`approve-publisher.mjs` adds the public key to `trust/trust-store.json` and
`trust/store-trust.json` and increments `version`. It deliberately does **not**
sign the trust document. The offline root key does that:

```sh
node scripts/sign-store-trust.mjs \
  --key /run/secrets/rumahl-store-root-2026-1.pem \
  --key-id rumahl-store-root-2026-1
node scripts/verify-store-trust.mjs
node scripts/validate.mjs
```

The root-signed `trust/store-trust.json` is served byte-for-byte at
`https://store.rumahl.com/api/trust` with its signature at
`/api/trust-signature`. Devices verify the root signature, reject rollbacks
and expired documents, and merge the publisher keys into their runtime trust
store. New publisher keys therefore reach devices **without an OS update**,
typically within the refresh interval (about six hours). A compromised
storefront cannot add keys because it cannot sign the document.

## 6. Sign a release

Sign the package manifest with the publisher key:

```sh
rumahl-package sign \
  --package dist/notes \
  --manifest manifest.template.json \
  --keystore ~/keys/com.example-2026-1.json
```

The signer reads the template, hashes every payload file in `--package`, writes
the signed `package.json` and `package.sig.json`, and never writes the private
key into the package. It preserves the complete supported manifest, including
container `runtime.services[]`, `app.service`, settings `env`/`default`, shell
`surfaces[]`, `streamPresentation` preferences and `distribution` metadata.
Verify the exact files before publishing:

```sh
rumahl-package verify --package dist/notes --trust-store trust.json
```

`trust.json` may be the device trust store or a local file containing the
matching public key entry, for example:

```json
{
  "formatVersion": 1,
  "keys": [
    {
      "keyId": "com.example-2026-1",
      "publisherId": "com.example",
      "publicKey": "…"
    }
  ]
}
```

For an independent publisher, the release must be signed with the key ID
registered above. The Store validator and rumahl OS both verify the manifest
signature and payload digests against the root-signed trust document.

The existing JavaScript helper scripts remain available for repository
maintenance and legacy keys, but the standalone `rumahl-package` binary is the
recommended publisher path.

## 7. Rotation and revocation

- Create a new key pair with a **new key ID**; never reuse an ID for a different
  key.
- Create and submit a registration request for the new key exactly like a first
  registration. The old key can stay trusted while older releases remain
  installable.
- Sign the next release with the new key ID. Remove the old key from the trust
  store only after no installable version depends on it.
- A compromised key goes into `revokedKeys`; a compromised publisher identity
  goes into `revokedPublishers`. Both lists live in `trust/trust-store.json` and
  the root-signed `trust/store-trust.json`; bump `version`, sign offline and
  verify.
- Revocation blocks install, update, launch and start. Already-running processes
  can still be stopped and the app can be uninstalled.
- Back up the publisher keystore and protect it with owner-only permissions. A
  lost key cannot be recovered; register a new key before the old one is
  revoked if continuity matters.

## Device trust documents

| Document | Where | Signed by | Contents |
| --- | --- | --- | --- |
| `trust/root-keys.json` | Apps repo and OS image | — | Offline root public keys |
| `trust/store-trust.json` | Apps repo, served at `/api/trust` | Root key | Publisher keys, catalog keys, revocations, version, expiry |
| `/etc/rumahl/package-trust-store.json` | OS image | — | Built-in fallback keys |

What still needs an OS image:

- a **root key** change or compromise (the root keys live in the image), and
- images that predate this mechanism.

What needs a **root signature**, not an OS update:

- a new publisher key,
- a key or publisher revocation,
- a new catalog signing key.

## Checklist

- [ ] `rumahl-package` downloaded from the release and `SHA256SUMS` verified.
- [ ] Private keystore created with mode `0600` and backed up outside the repo.
- [ ] Registration created with `rumahl-package register` and locally verified.
- [ ] `publishers/<publisherId>/<keyId>.json` added from the matching GitHub
      account.
- [ ] Maintainer verified proof and identity, ran `approve-publisher.mjs --apply`,
      signed `store-trust.json` offline and ran `verify-store-trust.mjs`.
- [ ] Release signed with `rumahl-package sign` and verified against the
      matching trust store.
- [ ] No private key, keystore or `.pem` committed or posted publicly.
