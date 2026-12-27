## Submission

- [ ] App
- [ ] Theme
- [ ] Publisher key
- [ ] Revocation / removal
- [ ] Catalog or repository change

## Summary

<!-- What is being added or changed? Link the submission issue. -->

Closes #

## Package checklist

- [ ] The release is signed with a key in `trust/trust-store.json`.
- [ ] `package.json`, `package.sig.json`, and the payload are in `apps/<id>/releases/<version>/`.
- [ ] No private key, keystore, secret, or user data is included.
- [ ] `listing.json` matches the signed app id, publisher id and version.
- [ ] Icons and screenshots are real and use a supported image format.
- [ ] The publisher owns the package and can be reached for security reports.

## Reviewer checklist for a new app

- [ ] The listing copy, icon, screenshots and categories are accurate.
- [ ] The runtime, HTTP port, volumes, environment and permissions are appropriate.
- [ ] I installed the app on rumahl OS and tested launch, the main flow and uninstall.
- [ ] I tested the permission surface and that no unexpected host access is used.
- [ ] I checked the upstream developer, license and security contact.
- [ ] I commented `/approve-new-app <head-sha>` on the pull request after testing; the bot never merges.

## Theme checklist

- [ ] `theme.json` is self-contained and has no remote URLs or network calls.
- [ ] `listing.json` matches the theme id and version.
- [ ] The preview image is a real screenshot, not a mockup of a missing feature.

## Notes for reviewers

<!-- Runtime, permissions, external services, support expectations, or anything a reviewer should test. -->
