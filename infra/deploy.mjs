#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, lstat } from "node:fs/promises";
import { dirname, extname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const options = {};
for (let i = 2; i < process.argv.length; i++) {
  const flag = process.argv[i];
  if (["--apply", "--plan", "--publish-only"].includes(flag))
    options[flag.slice(2)] = true;
  else if (
    [
      "--profile",
      "--stack",
      "--domain",
      "--zone",
      "--redirect-domain",
    ].includes(flag)
  ) {
    const value = process.argv[++i];
    if (
      value === undefined ||
      value.startsWith("--") ||
      (!value && flag !== "--redirect-domain")
    )
      throw new Error(`Missing value for ${flag}`);
    options[flag.slice(2)] = value;
  } else throw new Error(`Unknown option: ${flag}`);
}
if (!options.profile)
  throw new Error(
    "Pass --profile explicitly; credentials must come from AWS SSO or another external credential provider.",
  );
if (
  [options.apply, options.plan, options["publish-only"]].filter(Boolean)
    .length > 1
)
  throw new Error("Choose one of --plan, --apply, or --publish-only.");
const stack = options.stack || "multimicromedia-web";
if (!/^[A-Za-z][A-Za-z0-9-]{0,47}$/.test(stack))
  throw new Error("Use a stack name of 1–48 letters, numbers, and hyphens.");
const domain = options.domain || "";
if (!domain)
  throw new Error("Pass --domain with the intended public canonical hostname.");
const zone = (options.zone || "").replace(/^\/hostedzone\//, "");
const redirect = options["redirect-domain"] ?? (domain ? `www.${domain}` : "");
for (const host of [domain, redirect]) {
  if (host && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(host))
    throw new Error(
      "Hostnames must be lowercase DNS names, without protocol or path.",
    );
}
if (domain && !/^Z[A-Z0-9]+$/.test(zone))
  throw new Error(
    "A custom domain requires --zone with its existing public Route 53 hosted zone ID.",
  );
if (redirect && (!domain || redirect === domain))
  throw new Error(
    "The redirect hostname requires a different canonical domain.",
  );
const awsBase = [
  "--profile",
  options.profile,
  "--region",
  "us-east-1",
  "--no-cli-pager",
];
function command(
  program,
  args,
  { capture = false, allowFailure = false } = {},
) {
  const result = spawnSync(program, args, {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    env: { ...process.env, AWS_PAGER: "" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure)
    throw new Error(
      `${program} failed (${result.status}): ${capture ? result.stderr.trim() : "see output above"}`,
    );
  return result;
}
function aws(args, options) {
  return command("aws", [...awsBase, ...args], options);
}
function awsJson(args) {
  return JSON.parse(
    aws([...args, "--output", "json"], { capture: true }).stdout,
  );
}

const dist = join(root, "web", "dist");
const csp = (
  await readFile(join(root, "web", ".generated", "csp.txt"), "utf8")
).trim();
if (
  /[\r\n]/.test(csp) ||
  csp.length > 1783 ||
  csp.includes("'unsafe-inline'") ||
  /script-src[^;]*'unsafe-eval'/.test(csp)
)
  throw new Error(
    "Invalid generated CSP: keep scripts hash-authorized and WASM permission narrow.",
  );
for (const directive of [
  "default-src 'none'",
  "script-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
]) {
  if (!csp.includes(directive))
    throw new Error(`Generated CSP is missing ${directive}`);
}
const index = await readFile(join(dist, "index.html"), "utf8");
const canonicalTag = [...index.matchAll(/<link\b[^>]*>/gi)]
  .map((m) => m[0])
  .find((tag) => /\brel=["']canonical["']/i.test(tag));
const canonical = canonicalTag?.match(/\bhref=["']([^"']+)["']/i)?.[1];
if (
  !canonical ||
  !canonical.startsWith("https://") ||
  (domain && canonical !== `https://${domain}/`)
)
  throw new Error(
    "Build with VITE_SITE_URL matching the HTTPS canonical domain before deployment.",
  );
if (/name=["']robots["'][^>]*content=["'][^"']*noindex/i.test(index))
  throw new Error("Refusing to publish a noindex development build.");
const robots = await readFile(join(dist, "robots.txt"), "utf8");
if (/^Disallow:\s*\/\s*$/m.test(robots))
  throw new Error("robots.txt blocks indexing; rebuild for the public site.");
for (const match of index.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  if (/\bsrc\s*=/.test(match[1])) continue;
  const hash = `'sha256-${createHash("sha256").update(match[2]).digest("base64")}'`;
  if (!csp.includes(hash))
    throw new Error(
      "Generated CSP does not authorize an inline prerendered script. Rebuild the website.",
    );
}

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".json", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".woff2", "font/woff2"],
  [".webmanifest", "application/manifest+json"],
  [".tgz", "application/gzip"],
]);
async function collect(directory) {
  const files = [];
  for (const name of await readdir(directory)) {
    if (name.startsWith("."))
      throw new Error(`Unexpected hidden deployment artifact: ${name}`);
    const path = join(directory, name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink())
      throw new Error(`Refusing to deploy a symlink: ${path}`);
    if (stat.isDirectory()) files.push(...(await collect(path)));
    else if (stat.isFile() && contentTypes.has(extname(name))) files.push(path);
    else throw new Error(`Unexpected deployment artifact: ${path}`);
  }
  return files;
}
const files = await collect(dist);
if (!files.some((path) => relative(dist, path) === "404.html"))
  throw new Error("Build a real 404.html before deployment.");
if (!files.some((path) => path.endsWith(".wasm")))
  throw new Error("The compression WASM artifact is missing.");

// Do not write deployment parameters or credentials into the public checkout.
command("sam", [
  "validate",
  "--lint",
  "--template-file",
  join(root, "infra", "template.yaml"),
  "--region",
  "us-east-1",
]);
const identity = awsJson(["sts", "get-caller-identity"]);
console.log(
  `Target AWS account: ${identity.Account}; region: us-east-1; stack: ${stack}`,
);
let previous;
const lookup = aws(
  [
    "cloudformation",
    "describe-stacks",
    "--stack-name",
    stack,
    "--output",
    "json",
  ],
  { capture: true, allowFailure: true },
);
if (lookup.status === 0) previous = JSON.parse(lookup.stdout).Stacks[0];
else if (!lookup.stderr.includes("does not exist"))
  throw new Error(lookup.stderr.trim());
const desiredParameters = {
  DomainName: domain,
  RedirectDomainName: redirect,
  HostedZoneId: zone,
  ContentSecurityPolicy: csp,
};
if (options["publish-only"]) {
  if (!previous)
    throw new Error("The stack does not exist; run --apply first.");
  const deployed = Object.fromEntries(
    previous.Parameters.map(({ ParameterKey, ParameterValue }) => [
      ParameterKey,
      ParameterValue,
    ]),
  );
  if (
    Object.entries(desiredParameters).some(
      ([key, value]) => deployed[key] !== value,
    )
  )
    throw new Error(
      "Stack parameters or CSP changed. Run --apply before publishing this build.",
    );
} else {
  const name = `website-${Date.now()}`;
  const create = {
    StackName: stack,
    ChangeSetName: name,
    ChangeSetType:
      !previous || previous.StackStatus === "REVIEW_IN_PROGRESS"
        ? "CREATE"
        : "UPDATE",
    Description:
      "MultiMicroMedia static website infrastructure and build-specific security policy",
    TemplateBody: await readFile(join(root, "infra", "template.yaml"), "utf8"),
    Parameters: Object.entries(desiredParameters).map(
      ([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }),
    ),
    Capabilities: ["CAPABILITY_AUTO_EXPAND"],
    Tags: [{ Key: "Project", Value: "multimicromedia" }],
  };
  const created = awsJson([
    "cloudformation",
    "create-change-set",
    "--cli-input-json",
    JSON.stringify(create),
  ]);
  console.log(`Change set: ${created.Id}`);
  aws(
    [
      "cloudformation",
      "wait",
      "change-set-create-complete",
      "--change-set-name",
      created.Id,
    ],
    { capture: true, allowFailure: true },
  );
  const changeSet = awsJson([
    "cloudformation",
    "describe-change-set",
    "--change-set-name",
    created.Id,
  ]);
  if (changeSet.Status === "FAILED") {
    if (
      !/didn.t contain changes|No updates are to be performed/.test(
        changeSet.StatusReason || "",
      )
    )
      throw new Error(changeSet.StatusReason || "Change set creation failed.");
    console.log("Infrastructure is already current.");
    aws([
      "cloudformation",
      "delete-change-set",
      "--change-set-name",
      created.Id,
    ]);
    if (!options.apply) process.exit(0);
  } else {
    if (changeSet.Status !== "CREATE_COMPLETE")
      throw new Error(
        `Change set is ${changeSet.Status}; inspect it before retrying.`,
      );
    for (const change of changeSet.Changes || []) {
      const resource = change.ResourceChange;
      console.log(
        `${resource.Action}: ${resource.LogicalResourceId} (${resource.ResourceType}), replacement: ${resource.Replacement || "n/a"}`,
      );
    }
    if (!options.apply) {
      console.log(
        "Plan only: no resources deployed and no assets uploaded. Re-run with --apply to create and execute a fresh change set.",
      );
      process.exit(0);
    }
    aws([
      "cloudformation",
      "execute-change-set",
      "--change-set-name",
      created.Id,
    ]);
    aws([
      "cloudformation",
      "wait",
      create.ChangeSetType === "CREATE"
        ? "stack-create-complete"
        : "stack-update-complete",
      "--stack-name",
      stack,
    ]);
  }
}
const current = awsJson([
  "cloudformation",
  "describe-stacks",
  "--stack-name",
  stack,
]).Stacks[0];
const outputs = Object.fromEntries(
  current.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]),
);
if (canonical !== outputs.WebsiteUrl)
  throw new Error(
    `Build canonical ${canonical} does not match deployed origin ${outputs.WebsiteUrl}. Rebuild, then publish.`,
  );
// Content-addressed assets go first. HTML and discovery documents go last.
files.sort((a, b) => Number(a.endsWith(".html")) - Number(b.endsWith(".html")));
for (const path of files) {
  const key = relative(dist, path).split("\\").join("/");
  const immutable =
    key.startsWith("assets/") && /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(key);
  aws([
    "s3",
    "cp",
    path,
    `s3://${outputs.SiteBucketName}/${key}`,
    "--only-show-errors",
    "--content-type",
    contentTypes.get(extname(path)),
    "--cache-control",
    immutable
      ? "public,max-age=31536000,immutable"
      : "public,max-age=0,must-revalidate",
  ]);
}
// Keep old hashed assets so already-open pages can finish loading their version.
const invalidation = awsJson([
  "cloudfront",
  "create-invalidation",
  "--distribution-id",
  outputs.DistributionId,
  "--paths",
  "/*",
]);
aws([
  "cloudfront",
  "wait",
  "invalidation-completed",
  "--distribution-id",
  outputs.DistributionId,
  "--id",
  invalidation.Invalidation.Id,
]);
console.log(`Published ${files.length} files to ${outputs.WebsiteUrl}`);
