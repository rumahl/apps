# Submission workflow

```
Issue (request)
  └─ maintainer review
       └─ Pull request (signed package + listing)
            ├─ Validate submissions workflow
            ├─ code review
            └─ merge
                 └─ Regenerate catalog workflow
                      └─ store.json + packages/ + theme-packages/
                           └─ store.rumahl.com catalog API
```

## Why both an issue and a pull request?

The issue records the request, the publisher contact and the intent. The pull
request records the exact bytes and the review. A merged pull request can be
reverted; an issue alone cannot publish code.

## What the validator enforces

- Listing schema and display limits.
- Manifest schema and runtime declaration.
- Ed25519 signature over the exact manifest bytes.
- Publisher/key match against the trust store and revocation lists.
- Every payload size and SHA-256 digest.
- No unlisted files, symlinks, private keys or unsafe paths.
- Package document size against the rumahl OS store transport limit.
- Theme ids, versions, modes, self-contained assets and no remote resource use.

## What maintainers still decide

- Whether the app or theme is appropriate for the public catalog.
- Whether the listing and screenshots are honest.
- Whether the publisher can handle security reports.
- Whether a removal or revocation is warranted.

Automation verifies bytes. It does not certify behaviour, safety or support.
