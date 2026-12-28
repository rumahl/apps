# Publisher registrations

This directory holds signed requests from independent publishers who want their
own Ed25519 signing key trusted by rumahl OS.

Create the request with the standalone [`rumahl-package`](https://github.com/rumahl/rumahl-package/releases)
tool, then add it as:

```text
publishers/<publisherId>/<keyId>.json
```

The document proves possession of the private key and binds the public key to a
GitHub account (and optional organization). The private key never belongs in
this repository, a PR or an issue.

Maintainer approval is a separate trust step:

```sh
node scripts/verify-publisher-registration.mjs --file publishers/<publisherId>/<keyId>.json
node scripts/approve-publisher.mjs --request publishers/<publisherId>/<keyId>.json --apply
# Sign trust/store-trust.json with the offline root key, then verify:
node scripts/sign-store-trust.mjs --key ROOT.pem --key-id ROOT_KEY_ID
node scripts/verify-store-trust.mjs
```

See [`../docs/signing-keys.md`](../docs/signing-keys.md) for key generation,
signing, rotation, revocation and the device trust update flow.
