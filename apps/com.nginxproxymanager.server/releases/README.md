# Nginx Proxy Manager releases

This directory is the release root for `com.nginxproxymanager.server`.

The signed release for `2.17.1` contains `package.json` and
`package.sig.json`. The manifest declares digest-pinned registry images under
`runtime.services`; there is no embedded `runtime/app.oci` archive.

Sign or re-sign with `rumahl-apps-2026-2`; see `docs/building-machine.md`.
