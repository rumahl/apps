# App submission template

A new app normally starts from the **App submission** issue form. The
submission bot does the repetitive work:

1. resolves the latest stable GitHub release and a matching container image;
2. derives the app id (`io.github.<owner>.<repo>` unless supplied);
3. creates `listing.json`, `manifest.template.json`, an icon (from the
   repository or the placeholder in this directory) and a signed first release;
4. adds the app to `upstream.json` so later upstream releases update automatically;
5. opens a pull request with the generated files.

A maintainer then installs and tests the app in rumahl OS and comments
`/approve-new-app <head-sha>` on the pull request. The bot never merges.

Use these files as a manual reference when automatic onboarding cannot finish
(for example a web or native app, or an image with a non-standard tag):

- `icon.png` — neutral placeholder used when the repository has no icon.
- `listing.template.json` — minimum listing shape.
- `manifest.template.json` — minimum container manifest shape.

Replace the example values, keep the signed release under
`apps/<app-id>/releases/<version>/`, and link the submission issue in the pull
request.
