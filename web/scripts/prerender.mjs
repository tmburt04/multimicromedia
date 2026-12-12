import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { render } from "../.prerender/entry-server.js";
import { writeNotices } from "./notices.mjs";
import { writePackage } from "./package.mjs";

const { html, head, siteUrl } = render();
const origin = new URL(siteUrl);
if (
  origin.protocol !== "https:" ||
  origin.pathname !== "/" ||
  origin.search ||
  origin.hash ||
  origin.username ||
  origin.password
) {
  throw new Error("VITE_SITE_URL must be a bare HTTPS origin.");
}
const template = await readFile(
  new URL("../dist/index.html", import.meta.url),
  "utf8",
);
let page = template
  .replace("<!--app-head-->", head)
  .replace("<!--app-html-->", html);
const assets = await readdir(new URL("../dist/assets/", import.meta.url));
const font = assets.find(
  (name) =>
    name.startsWith("manrope-latin-wght-normal-") && name.endsWith(".woff2"),
);
if (font)
  page = page.replace(
    "</head>",
    `<link rel="preload" href="/assets/${font}" as="font" type="font/woff2" crossorigin>\n</head>`,
  );
if (
  !page.includes("<h1") ||
  !page.includes("application/ld+json") ||
  !page.includes('rel="canonical"')
) {
  throw new Error("Prerender is missing required page content or metadata.");
}
await writeFile(new URL("../dist/index.html", import.meta.url), page);
const csp = [
  "default-src 'none'",
  `script-src 'self' 'wasm-unsafe-eval' ${[
    ...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g),
  ]
    .filter((match) => match[1].trim())
    .map(
      (match) =>
        `'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`,
    )
    .join(" ")}`.trim(),
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "upgrade-insecure-requests",
].join("; ");
await mkdir(new URL("../.generated/", import.meta.url), { recursive: true });
await writeFile(new URL("../.generated/csp.txt", import.meta.url), `${csp}\n`);
await writeFile(
  new URL("../dist/robots.txt", import.meta.url),
  `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`,
);
await writeFile(
  new URL("../dist/sitemap.xml", import.meta.url),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${siteUrl}/</loc></url></urlset>\n`,
);
await writeFile(
  new URL("../dist/llms.txt", import.meta.url),
  `# MultiMicroMedia\n\n> Open-source local file compression and media conversion using Rust and WebAssembly. MIT licensed.\n\n## Project\n- [Home and browser playground](${siteUrl}/): The playground runs on-device with no file uploads.\n- [Source and API reference](https://github.com/tmburt04/multimicromedia): Source of truth for supported formats and configuration.\n- [Package downloads](${siteUrl}/#developers): Prebuilt WebAssembly archive for browser, Node.js, and bundlers. Install directly from the archive linked on the page.\n\n## Behavior\nThe playground supports still PNG, JPEG, WebP, SVG and gzip/ZIP, with 20 MiB input and 20MP still-image limits. Audio/video transcoding and AVIF/HEIC need the library's external FFmpeg bridge and are not enabled here. Successful output never exceeds input size; unchanged output preserves original bytes, format, and metadata. PNG and Rust WebP are lossless by default; JPEG is lossy. Savings depend on the input.\n\n## Privacy\nSelected files remain in the browser. No analytics, cookies, file upload service, or remote file fetching is used by the playground. The host receives ordinary requests for the website and engine assets.\n`,
);
await writeFile(
  new URL("../dist/404.html", import.meta.url),
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Page not found — MultiMicroMedia</title><link rel="icon" href="/favicon.svg"></head><body><main><h1>This page got a little too small.</h1><p>We couldn’t find that address.</p><a href="/">Back to MultiMicroMedia</a></main></body></html>\n',
);
await writeNotices();
await writePackage();
console.log(
  `Prerendered ${siteUrl}/ with complete Helmet metadata, structured data, discovery files, and a hashed CSP.`,
);
