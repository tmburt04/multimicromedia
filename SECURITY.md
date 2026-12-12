# Security

MultiMicroMedia is public source. Treat all source, Git history, build outputs, issues, and browser-delivered configuration as public.

## Reporting a vulnerability

Use GitHub's **Report a vulnerability** option in the repository's Security tab if private reporting is available. Otherwise contact the maintainer through their published profile or [Limestone Labs](https://limestonelabs.io/) to arrange a private report. Do not put credentials, private media, personal information, or an exploitable unpublished vulnerability into a public issue.

Include the affected version, a concise description, impact, and safe reproduction details. Do not upload someone else's media or secrets. No response-time guarantee is implied.

## Website data handling

The public playground performs compression locally in a dedicated worker. File content is not sent to an application backend. It needs no account, API key, cloud storage permission, or payment. User-selected content is untrusted: keep size and decoded-dimension limits, worker termination, timeout handling, and output-size checks intact. Never inject uploaded SVG, HTML, filenames, or error messages as executable markup. Do not treat compression as malware scanning or a guarantee of metadata removal.

Static assets are served through HTTPS from CloudFront with a private S3 origin. Browsers still make ordinary requests for the site and its assets. Restrictive CSP, exact JSON-LD hashes, and self-hosted dependencies reduce the executable content surface. The deployment workflow is documented in [infra/README.md](infra/README.md).

## Contributors and maintainers

- Keep AWS credentials, SSO cache files, personal environment files, signing keys, and tokens outside the checkout. Do not put secrets in `VITE_` variables or generated assets.
- Commit reviewed dependency lockfiles. Do not add runtime third-party script/CDN loading to the playground without reviewing the privacy and CSP consequences.
- Use short-lived AWS SSO locally and narrowly scoped OIDC identities for any future CI publication. The included public pull-request workflow receives no deployment credentials and cannot deploy.
- Keep GitHub Actions pinned to immutable commit SHAs. Do not use `pull_request_target` to build or run contributor-controlled code with privileged credentials.
- Enable secret scanning and push protection in GitHub. If a credential leaks, revoke or rotate it immediately; removing a file or rewriting history alone does not invalidate it.
- Build and inspect the deployment artifact before publication. Only `web/dist` belongs on the public site; Rust source, repository metadata, environment files, local deployment parameters, and source maps do not.

The existing library contracts still apply: callers must inspect `format_out`, `unchanged`, and `warnings`. Unchanged output can preserve original metadata, and a requested conversion is not guaranteed when it would increase file size.
