# Security

Do not report vulnerabilities in a public issue, pull request, discussion or
store listing.

Use <https://rumahl.com/security>.

Include:

- the affected app, theme, version and publisher;
- the affected catalog URL or commit;
- a reproduction against a clean rumahl OS profile;
- whether the report concerns a signature, package boundary, storefront,
  workflow, or a runtime;
- a safe contact for follow-up.

Do not include private keys, session tokens or user data. If a signing key may
have leaked, say so explicitly and do not reuse the key. The maintainers can
revoke a publisher or key in the trust store; that blocks installation, updates
and launch after the platform reloads the store.
