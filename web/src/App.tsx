import { useState } from "react";
import { Helmet } from "react-helmet-async";
import Playground from "./components/Playground";
import { version as packageVersion } from "../../package.json";

export const siteUrl = (
  import.meta.env.VITE_SITE_URL || "https://multimicromedia.com"
).replace(/\/$/, "");
const repoUrl = "https://github.com/tmburt04/multimicromedia";
const packagePath = `/downloads/multimicromedia-${packageVersion}.tgz`;
const packageUrl = `${siteUrl}${packagePath}`;
const installCommand = `npm install ${packageUrl}`;
const title =
  "MultiMicroMedia — Local file compression, powered by WebAssembly";
const description =
  "Compress images and files on your device with MultiMicroMedia. An open-source Rust and WebAssembly toolkit with a private, browser-based playground. No file uploads.";
const faq = [
  [
    "What is MultiMicroMedia?",
    "MultiMicroMedia is an MIT-licensed toolkit for local file compression and media conversion. Rust and WebAssembly handle images, SVG, gzip, and ZIP. Audio, video, AVIF, and HEIC use an optional external FFmpeg bridge.",
  ],
  [
    "Do my files leave my device?",
    "The playground processes your files in a worker inside your browser. It does not upload them, store them on a server, or use analytics. Your browser downloads the site and its compression engine; file contents stay local.",
  ],
  [
    "Is the compression lossless?",
    "It depends on the format. PNG and the Rust WebP encoder are lossless by default; JPEG is lossy. Gzip and ZIP preserve the input bytes. SVG optimization removes comments. Always inspect the actual result and its warnings.",
  ],
  [
    "Why did my file stay the same size?",
    "Some files are already compressed well. If a candidate is larger, MultiMicroMedia returns the original bytes. An unchanged result keeps its original format and metadata, even if a conversion was requested.",
  ],
  [
    "Which files can I try here?",
    "This playground accepts still images including PNG, JPEG, WebP, BMP, SVG, and general files for gzip or ZIP. The generated WAV sample demonstrates lossless archiving, not audio transcoding. It limits inputs to 20 MiB and decoded still images to 20 megapixels. Audio and video transcoding are available through the library’s FFmpeg integration, outside this demo.",
  ],
];
const code = `import init, { compress } from 'multimicromedia/web';

await init();
const bytes = new Uint8Array(await file.arrayBuffer());
const result = await compress(bytes, '{}');

// Read metadata before into_data() consumes the result.
const { format_out, unchanged, warnings } = result;
const output = result.into_data();`;

function Mark({ small = false }: { small?: boolean }) {
  return (
    <svg
      className={small ? "brand-mark small" : "brand-mark"}
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
    >
      <rect x="0" y="0" width="36" height="36" rx="10" fill="currentColor" />
      <path d="M8 24V12h5l5 7 5-7h5v12h-5v-5l-5 6-5-6v5H8Z" fill="#d7fb6b" />
    </svg>
  );
}

function CompressionArt() {
  return (
    <div
      className="compression-art"
      aria-label="Abstract illustration of a large file becoming a smaller file"
      role="img"
    >
      <div className="art-top">
        <span>THE ART OF LESS</span>
        <span className="art-symbol">✳</span>
      </div>
      <div className="art-grid" aria-hidden="true" />
      <div className="file-stack stack-back" aria-hidden="true" />
      <div className="file-stack stack-mid" aria-hidden="true" />
      <div className="file-stack stack-front" aria-hidden="true">
        <div className="poster-word">
          keep
          <br />
          the good
          <br />
          <em>stuff.</em>
        </div>
        <div className="poster-flower">
          <i />
          <i />
          <i />
          <i />
          <b />
        </div>
        <span className="poster-caption">LESS WEIGHT. SAME POSSIBILITY.</span>
      </div>
      <div className="micro-file" aria-hidden="true">
        <div className="micro-flower">✳</div>
        <span>
          micro
          <br />
          by design.
        </span>
      </div>
      <div className="art-bottom">
        <span>BIG IDEAS. SMALLER FOOTPRINT.</span>
        <div className="art-meter">
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
          <i />
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  async function copyInstall() {
    try {
      await navigator.clipboard.writeText(installCommand);
      setCopied(true);
      setCopyError(false);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopyError(true);
    }
  }
  const schema = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${siteUrl}/#website`,
        name: "MultiMicroMedia",
        url: `${siteUrl}/`,
        description,
      },
      {
        "@type": "SoftwareSourceCode",
        "@id": `${siteUrl}/#library`,
        name: "MultiMicroMedia",
        description: faq[0][1],
        codeRepository: repoUrl,
        programmingLanguage: ["Rust", "JavaScript", "WebAssembly"],
        license: "https://opensource.org/license/mit",
        version: packageVersion,
        runtimePlatform: ["WebAssembly", "Node.js"],
        url: `${siteUrl}/`,
      },
      {
        "@type": "WebApplication",
        "@id": `${siteUrl}/#playground`,
        name: "MultiMicroMedia Compression Playground",
        url: `${siteUrl}/#playground`,
        applicationCategory: "UtilitiesApplication",
        operatingSystem: "Modern web browser",
        browserRequirements: "Requires JavaScript and WebAssembly",
        isAccessibleForFree: true,
        description: faq[4][1],
      },
      {
        "@type": "FAQPage",
        "@id": `${siteUrl}/#questions`,
        mainEntity: faq.map(([question, answer]) => ({
          "@type": "Question",
          name: question,
          acceptedAnswer: { "@type": "Answer", text: answer },
        })),
      },
    ],
  };
  return (
    <>
      <Helmet>
        <title>{title}</title>
        <meta name="description" content={description} />
        <meta name="robots" content="index,follow,max-image-preview:large" />
        <link rel="canonical" href={`${siteUrl}/`} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="MultiMicroMedia" />
        <meta property="og:title" content="Small files. Big possibilities." />
        <meta property="og:description" content={description} />
        <meta property="og:url" content={`${siteUrl}/`} />
        <meta property="og:image" content={`${siteUrl}/social.png`} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta
          property="og:image:alt"
          content="MultiMicroMedia. Small files. Big possibilities. Local compression with Rust and WebAssembly."
        />
        <meta name="twitter:card" content="summary_large_image" />
        <meta
          name="twitter:title"
          content="MultiMicroMedia — Small files. Big possibilities."
        />
        <meta name="twitter:description" content={description} />
        <meta name="twitter:image" content={`${siteUrl}/social.png`} />
        <script type="application/ld+json">
          {JSON.stringify(schema).replace(/</g, "\\u003c")}
        </script>
      </Helmet>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header wrap">
        <a className="brand" href="/" aria-label="MultiMicroMedia home">
          <Mark />
          <span>
            multi<span className="brand-light">micro</span>media
          </span>
        </a>
        <nav aria-label="Main navigation">
          <a href="#playground">Playground</a>
          <a href="#how-it-works">The idea</a>
          <a href="#developers">For developers</a>
        </nav>
        <a
          className="repo-link"
          href={repoUrl}
          aria-label="View MultiMicroMedia on GitHub"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 .9a11.1 11.1 0 0 0-3.5 21.6c.6.1.8-.2.8-.5v-2.1c-3.4.7-4.1-1.4-4.1-1.4-.5-1.3-1.3-1.6-1.3-1.6-1.1-.8.1-.8.1-.8 1.2.1 1.9 1.2 1.9 1.2 1.1 1.9 2.8 1.4 3.5 1 .1-.8.4-1.4.8-1.7-2.7-.3-5.6-1.4-5.6-6.2 0-1.4.5-2.5 1.2-3.3-.1-.3-.5-1.6.2-3.3 0 0 1-.3 3.4 1.3a11.9 11.9 0 0 1 6.2 0C18 3.5 19 3.8 19 3.8c.7 1.7.3 3 .2 3.3.8.8 1.2 1.9 1.2 3.3 0 4.8-2.9 5.9-5.6 6.2.5.4.8 1.2.8 2.3V22c0 .3.2.6.8.5A11.1 11.1 0 0 0 12 .9Z" />
          </svg>
          <span>GitHub</span>
        </a>
      </header>
      <main id="main">
        <section className="hero wrap" aria-labelledby="hero-title">
          <div className="hero-copy">
            <div className="eyebrow">
              <span className="tiny-square" /> OPEN SOURCE. LOCALLY POWERED.
            </div>
            <h1 id="hero-title">
              Small files.
              <br />
              Big{" "}
              <span className="possibilities">
                possibilities<span className="period">.</span>
              </span>
            </h1>
            <p className="hero-description">
              Keep what matters. Lose the weight.
              <br />
              Compress images and files right on your device, with a little Rust
              and a lot of possibility.
            </p>
            <div className="hero-actions">
              <a className="button button-dark" href="#playground">
                Try the playground <span aria-hidden="true">⌘</span>
              </a>
              <a className="text-link" href="#developers">
                Build with it
              </a>
            </div>
            <div className="hero-note">
              <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <rect
                  x="4.5"
                  y="8"
                  width="11"
                  height="8.5"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <path
                  d="M7 8V5a3 3 0 0 1 6 0v3"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <circle cx="10" cy="12" r="1" fill="currentColor" />
              </svg>
              No uploads. No sign-up. Your files stay yours.
            </div>
          </div>
          <CompressionArt />
        </section>
        <div className="principle-strip wrap" aria-label="Project principles">
          <span>BUILT TO DO MORE WITH LESS</span>
          <p>Rust + WebAssembly</p>
          <i aria-hidden="true">✳</i>
          <p>On-device processing</p>
          <i aria-hidden="true">✳</i>
          <p>MIT licensed</p>
        </div>

        <section
          className="playground-section wrap"
          id="playground"
          aria-labelledby="playground-title"
        >
          <div className="section-heading">
            <div>
              <div className="eyebrow">A LITTLE LESS, IN REAL TIME</div>
              <h2 id="playground-title">
                Meet your new
                <br className="desktop-break" /> lightweight workflow.
              </h2>
            </div>
            <p>
              Bring a file. Or borrow one of ours.
              <br />
              See what the engine can do, right here in your browser.
            </p>
          </div>
          <Playground />
          <noscript>
            <p className="noscript">
              The playground needs JavaScript and WebAssembly. The project
              guide, format information, and source links below remain available
              without JavaScript.
            </p>
          </noscript>
        </section>

        <section
          className="idea-section"
          id="how-it-works"
          aria-labelledby="idea-title"
        >
          <div className="wrap idea-grid">
            <div className="idea-intro">
              <div className="eyebrow">SMALLER BY PRINCIPLE</div>
              <h2 id="idea-title">
                Good things.
                <br />
                Less baggage.
              </h2>
              <p>
                The web doesn’t need more weight. It needs tools that do their
                job, respect your files, and get out of the way.
              </p>
              <div className="idea-stamp" aria-hidden="true">
                <span>multi</span>
                <span>micro</span>
                <span>
                  media<span className="stamp-star">✳</span>
                </span>
              </div>
            </div>
            <div className="principles">
              <article>
                <span className="principle-icon" aria-hidden="true">
                  ⌁
                </span>
                <div>
                  <h3>Local is a feature.</h3>
                  <p>
                    Compression happens on your device. No upload queue, no
                    file-processing server, no handing over your originals.
                  </p>
                </div>
              </article>
              <article>
                <span className="principle-icon" aria-hidden="true">
                  ≤
                </span>
                <div>
                  <h3>Smaller. Or your original.</h3>
                  <p>
                    If an encode makes a file bigger, the engine keeps the
                    original. The result tells you what actually changed.
                  </p>
                </div>
              </article>
              <article>
                <span className="principle-icon code-icon" aria-hidden="true">
                  {"{ }"}
                </span>
                <div>
                  <h3>Open all the way down.</h3>
                  <p>
                    MIT-licensed code. Rust at the core. WebAssembly for the
                    browser. Use it, inspect it, and make it part of your own
                    work.
                  </p>
                </div>
              </article>
            </div>
          </div>
        </section>

        <section
          className="formats-section wrap"
          aria-labelledby="formats-title"
        >
          <div className="section-heading">
            <div>
              <div className="eyebrow">ONE TOOLKIT. MANY POSSIBILITIES.</div>
              <h2 id="formats-title">
                A small engine.
                <br />A broad vocabulary.
              </h2>
            </div>
            <p>
              Start with images and archives in the playground. Add the FFmpeg
              bridge when your project needs audio and video.
            </p>
          </div>
          <div className="format-grid">
            <article className="format-card">
              <div className="format-symbol" aria-hidden="true">
                ▧
              </div>
              <h3>Images</h3>
              <p>Raster compression and SVG optimization, powered by Rust.</p>
              <div className="format-tags">
                <span>PNG</span>
                <span>JPEG</span>
                <span>WebP</span>
                <span>SVG</span>
              </div>
              <span className="format-note">Try them in the playground</span>
            </article>
            <article className="format-card">
              <div className="format-symbol" aria-hidden="true">
                ≋
              </div>
              <h3>Files & archives</h3>
              <p>
                Wrap any file in gzip or a single-file ZIP, when it saves space.
              </p>
              <div className="format-tags">
                <span>gzip</span>
                <span>ZIP</span>
                <span>Any input</span>
              </div>
              <span className="format-note">Lossless byte compression</span>
            </article>
            <article className="format-card format-card-dark">
              <div className="format-symbol" aria-hidden="true">
                ◧
              </div>
              <h3>Audio & video</h3>
              <p>
                Extend the library with an external FFmpeg bridge for media
                conversion.
              </p>
              <div className="format-tags">
                <span>MP3</span>
                <span>MP4</span>
                <span>WebM</span>
                <span>+ more</span>
              </div>
              <a className="format-note" href={`${repoUrl}#ffmpeg-bridge`}>
                Explore the FFmpeg integration
              </a>
            </article>
          </div>
          <p className="format-footnote">
            Format support depends on the operation and installed codecs.{" "}
            <a href={`${repoUrl}#formats`}>Read the complete format guide.</a>
          </p>
        </section>

        <section
          className="developer-section wrap"
          id="developers"
          aria-labelledby="developer-title"
        >
          <div className="developer-copy">
            <div className="eyebrow">MADE TO BE BUILT WITH</div>
            <h2 id="developer-title">
              A little package.
              <br />A lot you can do.
            </h2>
            <p>
              Add local compression to your next idea. The release archive
              includes prebuilt WebAssembly for browsers, Node.js, and bundlers.
            </p>
            <button
              className="install-command"
              onClick={copyInstall}
              aria-label="Copy package install command"
            >
              <span>
                <b>$</b> npm install{" "}
                <span className="install-url">{packageUrl}</span>
              </span>
              <span className="copy-icon" aria-hidden="true">
                {copied ? "✓" : "▢"}
              </span>
            </button>
            <span className="copy-feedback" role="status">
              {copied
                ? "Copied to clipboard."
                : copyError
                  ? "Select and copy the command above."
                  : "Install directly from the release archive."}
            </span>
            <div className="developer-links">
              <a className="text-link" href={repoUrl}>
                Read the docs
              </a>
              <a className="text-link" href={packagePath} download>
                Download package
              </a>
            </div>
          </div>
          <div className="code-window">
            <div className="code-window-header">
              <span>your-next-idea.js</span>
              <span>WEBASSEMBLY, INCLUDED</span>
            </div>
            <pre>
              <code>{code}</code>
            </pre>
            <div className="code-window-footer">
              Real bytes in. Smaller bytes out. <span>Simple by design.</span>
            </div>
          </div>
        </section>

        <section
          className="faq-section wrap"
          id="questions"
          aria-labelledby="faq-title"
        >
          <div>
            <div className="eyebrow">THE SMALL PRINT, MADE CLEAR</div>
            <h2 id="faq-title">
              A few good
              <br />
              questions.
            </h2>
            <p>
              Curious about the details?
              <br />
              <a href={`${repoUrl}#contract`}>The source is an open book.</a>
            </p>
          </div>
          <div className="faq-list">
            {faq.map(([question, answer]) => (
              <details key={question}>
                <summary>
                  {question}
                  <span aria-hidden="true">+</span>
                </summary>
                <p>{answer}</p>
              </details>
            ))}
          </div>
        </section>
        <section className="closing wrap">
          <div>
            <span className="eyebrow">MAKE ROOM FOR WHAT’S NEXT</span>
            <h2>
              A smaller file.
              <br />A lighter web.
            </h2>
          </div>
          <a className="button button-dark" href="#playground">
            Make something smaller <span aria-hidden="true">✳</span>
          </a>
          <span className="closing-star" aria-hidden="true">
            ✳
          </span>
        </section>
      </main>
      <footer className="site-footer wrap">
        <div className="footer-top">
          <a className="brand" href="/" aria-label="MultiMicroMedia home">
            <Mark small />
            <span>
              multi<span className="brand-light">micro</span>media
            </span>
          </a>
          <p>A little less can do a lot.</p>
          <a href={repoUrl}>Source code</a>
          <a href="/licenses.txt">MIT + notices</a>
        </div>
        <div className="footer-bottom">
          <span>Built for the open web.</span>
          <span>
            Supported by <a href="https://limestonelabs.io">Limestone Labs</a>.
          </span>
        </div>
      </footer>
    </>
  );
}
