# multimicromedia

Local file compression and media conversion. Raster, SVG, gzip, and ZIP run in Rust/WebAssembly. Audio, video, AVIF, and HEIC use an external FFmpeg bridge.

[Website and playground](https://multimicromedia.com)

## Install

```bash
npm install https://multimicromedia.com/downloads/multimicromedia-0.2.1.tgz
```

Release archives include prebuilt WASM. The package name is not currently published on the npm registry; install the hosted archive or build and pack this repository locally. Raster and archive compression need no Rust toolchain and no FFmpeg.

```javascript
import { readFile, writeFile } from 'node:fs/promises';
import { compress } from 'multimicromedia';

const result = await compress(await readFile('input.png'), JSON.stringify({ quality: 80 }));
await writeFile(`output.${result.format_out}`, result.into_data());
```

```javascript
import init, { CompressionInput } from 'multimicromedia/web';

await init();

async function compressFile(file) {
  const input = new CompressionInput(file.size);
  try {
    await file.stream().pipeTo(new WritableStream({
      write(chunk) { input.append(chunk); }
    }));
  } catch (error) {
    input.free();
    throw error;
  }
  const result = await input.compress('{}');
  const { format_out, unchanged, warnings } = result;
  if (unchanged) {
    result.free();
    return { blob: file, format_out, unchanged, warnings };
  }
  return { blob: new Blob([result.into_data()]), format_out, unchanged, warnings };
}
```

`CompressionInput` reserves one WASM buffer for the complete encoded file. Append chunks in order. In Node, use `for await (const chunk of createReadStream(path)) input.append(chunk)` inside the same error handler. This avoids holding a second full input in JavaScript. Calling `input.compress('{}')` consumes the input even if compression fails.

Read `format_out`, `unchanged`, and `warnings` before `into_data()`, which consumes the result. The `result.data` getter copies the bytes and leaves the result alive. Call `result.free()` when finished with that form.

The root export selects Node in Node and the browser initializer elsewhere. `multimicromedia/web`, `/node`, and `/bundler` select a target. Pass `init({ module_or_path })` when a bundler moves the WASM file; `multimicromedia/wasm` is that asset.

For audio, video, AVIF, or HEIC, import `initialize` from `multimicromedia/ffmpeg/node` or `multimicromedia/ffmpeg/browser`. Node tries `FFMPEG_PATH`, then `ffmpeg-static`, then `ffmpeg` on `PATH`. The browser bridge takes a loaded FFmpeg.wasm instance. Either import installs `globalThis.__ffmpeg__`.

## Build

Rust, `wasm-pack`, and Node.js 22+ are required. `npm run serve` is a local static server on Windows, macOS, and Linux.

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack --locked
npm run build:all
npm run serve
```

| Target | Command | Output |
| --- | --- | --- |
| Browser | `npm run build:web` | `pkg/mmm-js.js` and WASM |
| Node | `npm run build:node` | `pkg/mmm-node.js` and WASM |
| Bundler | `node scripts/build.mjs bundler` | `pkg/mmm-js.js` and WASM |
| All | `npm run build:all` | `pkg/web`, `pkg/nodejs`, `pkg/bundler` |

The optional second build argument is `release` (default) or `dev`. A single target replaces `pkg/`; `all` keeps targets separate and refreshes the browser bench entry.

## Contract

- Input must be nonempty and at most **200 MiB** (209,715,200 bytes).
- A successful result is never larger than the input. If the encode grows, the original bytes are returned.
- `unchanged` means the returned bytes are identical to the input. A requested conversion may therefore be absent.
- `format_out` is the detected extension of the returned bytes. `warnings` explains retention, substitutions, and best-effort behavior.
- Decode and encode failures reject the call. Library errors include `code`, `message` and `recoverable`. Check `field` and `hint` for details when present.
- Unknown configuration fields are rejected.

When a transformation is mandatory, check the actual result before using it. An unchanged file still contains its original metadata. Compression alone cannot guarantee metadata removal.

`create_config().quality(80).output_format('jpeg').resize(1200, null).build()` produces the same JSON.

| API | Returns |
| --- | --- |
| `compress` / `compress_with_defaults` | Promise of `CompressionResult` |
| `CompressionInput` | One reserved buffer: `append`, `analyze`, `validate_config`, `compress` |
| `analyze_file` | Metadata. Missing fields are omitted. `defaultOutput` and `outputFormats` describe this file. |
| `detect_file_type` / `detect_file_mime` | Extension / MIME from bytes |
| `validate_config` / `validate_config_for_file` / `input.validate_config` | JSON string with `valid`, `errors` and `warnings`. Parse with `JSON.parse()`. |
| `get_supported_formats` | Registry. `canEncode` is an encoder, not an installed FFmpeg codec. |
| `get_config_schema` | Form fields. File-aware validation still applies. |
| `estimate_output_size` | Legacy heuristic, capped at the input size. |
| `is_ffmpeg_available` | Whether the installed bridge reports ready. |

## Formats

Detection uses file signatures. Auto selects a compatible encoder. The size ceiling applies to all output formats.

| Input | Auto | Notes |
| --- | --- | --- |
| PNG, JPEG, WebP, GIF, BMP, TIFF, ICO, QOI, TGA, Farbfeld, Netpbm | PNG for BMP, single-entry ICO, Netpbm, QOI, TGA, Farbfeld, and TIFF up to 16-bit; otherwise the same family | Lossless PNG by default. JPEG is lossy. WebP from the Rust encoder is lossless. |
| Animated GIF | GIF | Indexed frames, rectangles, disposal, delay, and loop are kept. Transforms composite frames and may quantize. |
| Animated PNG/WebP, multipage TIFF, multi-entry ICO | Original | A resize, crop, or conversion that would drop frames, pages, or sizes is rejected. |
| AVIF | WebP | FFmpeg decode and still encode. Needs `libaom-av1` and the AVIF muxer. No transparent AVIF output. |
| HEIC/HEIF | JPEG | FFmpeg decode. Grids, sequences, and alpha stay intact unless the operation preserves them. HEIC encode is unavailable. |
| SVG | SVG | Removes parsed comments when minify and comment removal are both on, and can recompress supported embedded rasters. No rasterization. |
| MP3, WAV, FLAC, Ogg, AAC, Opus, AC3, E-AC-3, AIFF, AMR, WMA, M4A, MP2, AU, CAF, WavPack, TTA | MP3, Ogg, M4A, and WebM stay; Opus/AMR become Opus; otherwise AAC | FFmpeg. APE is decode-only. Channel and PCM limits are rejected unless an explicit downmix or sample format is set. |
| MP4, WebM, MOV, AVI, MKV, WMV, FLV, MPEG, MPEG-TS, Ogg/Theora, 3GP | WebM stays; otherwise MP4 | Compatible audio and video tracks are mapped. Subtitles, attachments, and data streams are not. IVF is decode-only. |
| Video to audio or still | Selected audio codec, or one PNG/JPEG/WebP/AVIF frame | A still uses `trim.start_ms` (default 0) and includes no audio. |
| PDF, ZIP, TAR, gzip, bzip2, xz, Zstd, 7z, RAR, or unrecognized bytes | gzip when smaller | `output_format: "gz"` or `"zip"` archives any input without decoding it. ZIP stores one validated filename (`zip_name`). |

Already-compressed media and gzip often come back unchanged.

Image crop and resize use displayed orientation. JPEG/WebP/PNG can keep supported ICC and normalized EXIF. Transparent resize uses premultiplied alpha. JPEG composites transparency on white. CMYK becomes approximate RGB. Metadata across other conversions is best effort.

At quality 80, stereo AAC targets 160 kb/s, Opus 96 kb/s, and MP3 uses LAME VBR quality 2. Header metadata adjusts known channel count, sample rate, and PCM width. Float or wider-than-24-bit PCM is not sent to FLAC unless quantization is explicit. Video quality 80 uses CRF 23 for H.264 and VP9's good deadline. Encoders negotiate pixel format; high bit depth and HDR signaling depend on the installed codecs and the player.

The current encoders ignore `input_hint`, `png.interlaced`, `jpeg.progressive`, `webp.quality` / `lossless` / `method`, `gif.lossy` / `optimize_frames`, and `svg.precision`. `gif.max_colors` applies to the static GIF candidate.

PNG stays lossless by default. Without a `png` object, `quality` controls compression effort. Quality 80 selects level 6. Use `png: { compression_level: 9 }` to spend more CPU on compression. The following example explicitly allows **lossy** palette reduction.

```javascript
await compress(bytes, JSON.stringify({
  output_format: 'png',
  png: { quantize: true, max_colors: 256, compression_level: 9 }
}));
```

## FFmpeg bridge

A custom bridge provides `isAvailable()` and `execute(args, bytes)`, returning `{ data: Uint8Array }` or `{ error }`. Arguments are output options; the bridge adds input probing. Optional `executeOwned(args, bytes, outputBudget)` can skip reading an output that already exceeds the budget. Optional `validateArgs(args)` returns `null` or a diagnostic string.

Both supplied bridges serialize jobs. Node accepts the options below. In a browser, call `initialize(loadedFFmpeg, options)`.

```javascript
await initialize({
  timeoutMs: 600_000,
  maxQueuedJobs: 16,
  maxQueuedBytes: 512 * 1024 * 1024,
  maxOutputBytes: 512 * 1024 * 1024
});
```

Limits are positive safe integers. `timeoutMs` cannot exceed 2,147,483,647. The output limit is not a cap on FFmpeg's own memory. Filter expressions are trusted application configuration. Nonzero video trim starts cannot be combined with video stream copy. Stream-copy output is probed for one decodable video or audio frame before it is returned.

## Large files and memory

Process **one large file per worker at a time**. Start with `CompressionInput`, read the result once and reuse the source file when `unchanged` is true. Terminate the worker after large batches to release its WASM memory.

An 8192 × 8192 RGBA8 frame alone uses 256 MiB. Eligible non-interlaced PNGs encode row by row. Untransformed packed 8-bit and 16-bit TIFFs can feed the PNG encoder one strip at a time. If an exact palette or fewer channels could save space, the encoder can use a full frame. Other conversions, interlacing, quantization and transforms may also need full frames. Cover resizing filters only the visible output region.

Image allocation guards allow up to 512 MiB for decoded buffers, 1024 MiB for resize workspace and 2048 MiB of estimated working memory. The quantization limit is 8192 × 8192 pixels. Actual process memory also includes JavaScript, WASM runtime, output and any FFmpeg instance. Device and browser limits can be lower. The 200 MiB limit applies to encoded input only.

`chunk_size_mb` does not split a codec stream. The chunk, OPFS and IndexedDB APIs are separate utilities.

## Bench

`npm run serve` opens `http://127.0.0.1:8080/`. Rebuild browser WASM after Rust changes. The page analyzes and compresses in a worker, cancels by terminating that worker, and runs batch files one at a time. Audio and video load FFmpeg only when needed. Samples come from the local corpus and 8K derivatives; nothing is fetched from an arbitrary URL. Retained results are bounded to 200 MiB.

## Measurement

See [measurement results and source credits](eval/README.md) for measured time, memory and output-size tradeoffs.

```bash
npm run corpus -- --download
npm run build:all
npm run eval:media -- --label=current
npm run benchmark:8k -- --download --label=current
npm run benchmark:8k -- --only=moon-8k --modes=square-png,limit-png --label=large
```

Reports stay under ignored `target/`. `npm run corpus -- --reuse` checks recorded hashes without downloading. Set `FFMPEG_PATH` and `FFPROBE_PATH` to compare runs with the same tools.

## License

MIT. Supported by [Limestone Labs](https://limestonelabs.io).

## Website

The landing page and local compression playground live in `web/`. They use TypeScript, React, Vite, and Helmet with build-time prerendering. The real Rust/WASM engine runs in a disposable browser worker; selected files never upload. Samples are generated in the browser. The lightweight demo has 20 MiB input and 20-megapixel still-image limits, and does not load FFmpeg.

```bash
npm ci --prefix web --ignore-scripts
npm run build:all -- release -- --locked
npm --prefix web run build
npm --prefix web run preview
```

Open the printed localhost address. `npm --prefix web run dev` enables live development after building the browser WASM. When Homebrew Rust shadows Rustup on macOS, put `$HOME/.cargo/bin` first on `PATH` so `wasm-pack` can find the installed WASM target.

Production builds emit complete HTML, canonical and social metadata, structured data, a sitemap, robots.txt, an informational llms.txt, and an exact-hash CSP. Fonts and engine assets are self-hosted; no analytics or remote script CDN is used. `llms.txt` is a convenience for machine readers, not a ranking mechanism. The content and metadata describe actual library behavior, including unchanged results and FFmpeg requirements.

AWS SAM infrastructure and deployment instructions are in [infra/README.md](infra/README.md). Public-repository and file-handling boundaries are in [SECURITY.md](SECURITY.md). The frontend is private in npm and is not included in the library's publish allowlist.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and release checks.
