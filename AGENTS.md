# Agent instructions

## Architecture

```
src/
├── lib.rs            # WASM entry points
├── config/           # CompressionConfig, output formats, limits
├── detection/        # Magic bytes, MIME, FileFormat
├── analysis/         # Metadata only; no full decode for archives
├── validation/       # Config and conversion checks
├── compression/
│   ├── archive.rs    # gzip and single-file ZIP
│   ├── image/        # raster, SVG, AVIF/HEIC bridge
│   ├── audio/        # FFmpeg argument planning
│   └── video/        # FFmpeg argument planning
├── chunking/         # CompressionInput and separate chunk utilities
├── storage/          # OPFS / IndexedDB; not used by compress
├── error.rs
└── result.rs
```

## Patterns

1. No tests, mocks, or fixtures.
2. Pure Rust in the crate. No native C dependencies.
3. A successful result is never larger than the input. Report the detected `format_out` and `unchanged`.
4. Audio, video, AVIF, and HEIC go through the external JS FFmpeg bridge.
5. Prefer the existing corpus and 8K runners under `scripts/` for measurement. Do not add one-time scripts or committed sample media.

## Format extension

1. Add the variant to `FileFormat` and its magic-byte detection.
2. Add extension and MIME labels in `detection/mime.rs`.
3. Add an analyzer only when headers carry useful metadata.
4. Add an encoder under `compression/` and an `OutputFormat` variant when output is supported.
5. Wire `default_output`, `can_convert`, and the dispatcher in `compression/mod.rs`.

Detection without an encoder is valid. Those inputs use gzip, ZIP, or a conversion target.

## Build

```bash
npm run build:web    # pkg/mmm-js.js and WASM
npm run build:node   # pkg/mmm-node.js and WASM
npm run serve        # local bench at http://127.0.0.1:8080/
```

## Gotchas

- WASM `u64` becomes a JS BigInt. Expose sizes as `f64`.
- Do not add the native `webp` crate. The `image` encoder is lossless WebP.
- FFmpeg is not bundled. Bridges live in `bench/` and are copied into the npm package.
- Input limit is 200 MiB. Image allocation guards are separate and are not a process RSS cap.
- Untransformed 16-bit TIFF to PNG must stay on the strip path.
