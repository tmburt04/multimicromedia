# Website hosting

The SAM template deploys the prerendered React/Vite site through CloudFront and a private S3 bucket. Compression runs in the visitor's browser. There is no upload endpoint, application server, database, browser AWS SDK, or runtime secret.

## Resources and boundaries

- S3 blocks all public access, enforces TLS, uses AES-256 encryption and bucket-owner ownership, and retains version history for 30 days. The bucket is retained if the stack is deleted.
- CloudFront signs origin requests with Origin Access Control. The bucket policy grants read access only to this distribution.
- HTTPS is enforced. Custom-domain certificates use DNS validation and TLS 1.2 or later. Deploy this stack in **us-east-1**, as required by CloudFront's ACM integration.
- A restrictive CSP authorizes only self-hosted assets, WebAssembly compilation, and exact hashes of prerendered JSON-LD. It does not allow arbitrary inline JavaScript or `unsafe-eval`. The generated policy lives at ignored `web/.generated/csp.txt` and is passed as a stack parameter.
- CloudFront adds HSTS, `nosniff`, frame denial, referrer policy, and browser capability restrictions. HSTS intentionally does not cover unrelated subdomains or request preload registration.
- The optional secondary hostname (normally `www`) and `/index.html` redirect to the canonical URL. Unknown paths return **404**, not the homepage with a success status.
- Requests carry no cookies or arbitrary query strings to S3. Hashed Vite assets receive one-year immutable caching; HTML and discovery documents revalidate. Existing hashed assets are preserved during release to support already-open pages.

## Prerequisites

Install Node.js 22.12+, Rust with the `wasm32-unknown-unknown` target, `wasm-pack`, AWS CLI v2, and AWS SAM CLI. Authenticate outside the checkout using an AWS SSO profile. The existing public Route 53 zone must be delegated by the domain registrar; the template creates the certificate and DNS aliases, not a registration or a replacement zone.

Keep profile names, zone IDs, account IDs, role ARNs, deployment outputs and change-set records in your local environment or deployment system. They do not need to be committed. A public domain name is not a secret. Never store AWS keys, SSO cache files, GitHub tokens, `.env` files, or private certificates in this repository.

Build from the repository root:

```sh
npm ci --prefix web --ignore-scripts
npm run build:all -- release -- --locked
VITE_SITE_URL=https://multimicromedia.com npm --prefix web run build
sam validate --lint --template-file infra/template.yaml --region us-east-1
```

`VITE_SITE_URL` is public build configuration. Any value prefixed `VITE_` can appear in the browser bundle; never use it for a secret. The build requires a bare HTTPS origin; the deployment helper rejects a canonical URL that differs from the selected domain. Local previews retain the production canonical URL.

## Review and publish

Set these non-secret values in your shell, substituting your actual profile and public hosted zone:

```sh
export SITE_AWS_PROFILE='your-sso-profile'
export SITE_HOSTED_ZONE_ID='your-public-zone-id'
aws sso login --profile "$SITE_AWS_PROFILE"
node infra/deploy.mjs \
  --profile "$SITE_AWS_PROFILE" \
  --domain multimicromedia.com \
  --zone "$SITE_HOSTED_ZONE_ID" \
  --plan
```

The default is plan-only. It creates a reviewable CloudFormation change set from the SAM template, prints the resource changes, and uploads no website files. A new stack may remain in `REVIEW_IN_PROGRESS` after a plan; the next run supports that state. The helper uses the AWS CLI to pass structured parameters without shell evaluation.

After reviewing the plan, run the same command with `--apply` instead of `--plan`. This creates and executes a fresh change set, waits for the stack, uploads only recognized static build artifacts from `web/dist`, and waits for CloudFront invalidation. It verifies the built canonical URL, indexing directives, WASM asset, real 404 page, script hashes, and generated CSP before AWS mutation.

`--stack` changes the stack name (default `multimicromedia-web`). `--redirect-domain` changes the secondary hostname; pass an empty string to omit it. Both hostnames must belong to the supplied hosted zone. The template itself can also be used without custom domains, but the helper deliberately requires the intended public domain.

For an asset-only release with identical infrastructure parameters and CSP, `--publish-only` skips the change set and verifies the deployed parameters match. A JSON-LD change normally changes its CSP hash, so use `--apply` in that case. During a CSP update, the previous JSON-LD may briefly be blocked until the new HTML is uploaded; application scripts remain external. Failed or interrupted uploads can be resumed by rerunning the helper.

The build includes the installable npm archive under `web/dist/downloads/` with a SHA-256 checksum. This archive contains the library’s explicit publish allowlist, including prebuilt WASM and dependency notices.

The helper does not synchronize the repository, upload source maps, follow symlinks, delete old assets, or publish credentials. Do not replace it with `aws s3 sync . ...`.

## IAM and automation

Local deployment uses the explicitly selected SSO identity. Restrict deployment access to the intended CloudFormation stack and its S3, CloudFront, ACM, and Route 53 resources. Initial provisioning may need create permissions before resource ARNs exist. The website has no IAM role or browser credentials.

The included pull-request workflow only validates and builds. It uses read-only repository permissions, commit-pinned actions, no deployment secrets, no OIDC token permission, and no `pull_request_target` event. It cannot deploy untrusted contributions. If adding automated publication later, use GitHub OIDC with a trust policy constrained to the exact repository and protected deployment environment, environment approval rules, and a scoped AWS role. Do not introduce long-lived AWS access keys.

Enable GitHub secret scanning, push protection and branch protection on the public repository. Keep dependency lockfiles reviewed. Security updates are proposed by Dependabot; no dependency update is auto-merged.

## Verification and rollback

After publication, check the canonical URL, the `www` redirect, an unknown path's 404 status, CSP/security headers, cache headers, and a real compression/download flow. Check the bucket's public-access block and confirm an anonymous direct S3 request cannot read the site. Browser files must generate no outbound upload requests.

To roll back, rebuild a known commit with its matching canonical URL and rerun `--apply`; the matching CSP and assets are deployed together. S3 versioning is an additional recovery mechanism, not a substitute for reproducible builds. Stack deletion retains the bucket and its contents, which continue to incur storage costs until deliberately cleaned up.

References: [AWS OAC guidance](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html), [CloudFront response headers](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/adding-response-headers.html), and [CloudFront certificate requirements](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html).
