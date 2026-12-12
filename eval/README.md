# Compression measurements

Measured on December 12, 2026 with Windows x64, Ryzen 7 7800X3D, Node 24.14.1 and FFmpeg 8.1. The release Node WASM SHA-256 starts with `8c1657706c07`. The runners record full hashes, configuration, warnings and results locally under `target/`.

## Large images

Each row represents one cold call in a separate Node process. The time includes reading the source into WASM and returning the output bytes. Peak resident memory covers the whole process. FFmpeg runs separately to prepare inputs and verify outputs.

| Input | Output | Input bytes | Output bytes | Time | Peak memory |
| --- | --- | ---: | ---: | ---: | ---: |
| 8192 × 8192 RGB PNG, earlier default | PNG | 201,946,136 | 77,672,125 | 40.85 s | 615 MiB |
| Same PNG, row encoding at the earlier effort | PNG | 201,946,136 | 77,672,125 | 39.35 s | 426 MiB |
| Same PNG, current default | PNG | 201,946,136 | 79,173,639 | 18.05 s | 429 MiB |
| 8192 × 8192 RGB TIFF at the input limit | PNG | 209,715,200 | 79,172,743 | 17.48 s | 434 MiB |
| 8192 × 4096 RGB PNG | PNG | 50,309,225 | 45,476,136 | 8.51 s | 223 MiB |
| 8192 × 4096 RGB PNG | 4096 × 2048 JPEG, quality 82 | 50,309,225 | 1,392,789 | 1.64 s | 238 MiB |
| 8192 × 4096 RGB48 TIFF | PNG | 201,359,578 | 97,366,003 | 10.06 s | 463 MiB |
| Same RGB48 TIFF | JPEG, quality 82 | 201,359,578 | 5,362,620 | 1.73 s | 454 MiB |
| Same RGB48 TIFF | TIFF | 201,359,578 | 86,960,000 | 8.29 s | 635 MiB |

Row encoding preserved the earlier square PNG's output SHA-256. Default quality 80 now selects lossless level 6. Its output here was 1.93% larger than the earlier default and took 56% less time. Select `png.compression_level` 9 for maximum effort. The full-frame TIFF encoder still needs substantially more memory than strip conversion to PNG.

The inputs above use NASA's lunar map. The square PNG uses FFmpeg level 0 to generate a large encoded image. For the exact boundary case, FFmpeg produced a square uncompressed RGB TIFF and the runner extended the unused tail with zeros to 200 MiB. There are 192 MiB of pixel data. A separate input reservation of 209,715,201 bytes returned `E_INVALID_CONFIG` for `input`.

All 20 current cases decoded independently and respected the size ceiling. Lossless output pixels matched the source. Two requests retained the original bytes, including the grid's 4K JPEG request where the JPEG would have been larger. These observations cover one machine. A browser, mobile device or concurrent workload can have substantially different memory limits.

## Media coverage

The local run measured **100 assets across 41 detected formats**. Of 800 operations, 446 encoded new output, 300 returned the original, 50 failed validation before encoding and 4 requested audio from videos with no audio track. There were zero unexpected execution errors and zero integrity issues.

The runner checks sizes, compares `unchanged` with the actual bytes, extracts archives and compares SHA-256, reparses SVG and uses native FFmpeg for media checks. FFmpeg could not decode the animated WebP source or its two byte-identical returns. Their byte identity was verified. RGB SSIM uses equal-size images. Audio comparisons use delay-aligned mono samples. No browser UI timing, device memory ceiling or exhaustive codec coverage is implied.

## Running the measurements

Build the release targets with Node 22+, Rust and wasm-pack. Install FFmpeg and ffprobe. The ZIP check uses Windows `tar.exe` or Info-ZIP `unzip` on other systems. Set `FFMPEG_PATH`, `FFPROBE_PATH` or `UNZIP_PATH` to choose specific binaries. An explicit `UNZIP_PATH` must accept Info-ZIP arguments.

```sh
npm run build:all
npm run corpus -- --download
npm run corpus -- --reuse
npm run eval:media -- --label=current
npm run benchmark:8k -- --download --label=current --modes=lossless,4k-jpeg82,original-jpeg82,rgb48-png,rgb48-jpeg82,rgb48-tiff
npm run benchmark:8k -- --label=large --only=moon-8k --modes=square-png,limit-png
```

The [source catalog](media-corpus-sources.json) pins URLs, credits, licenses and SHA-256 values. A fresh corpus downloads 40 originals and prepares five excerpts. Four full-length sources are excluded from routine evaluation. The run above also used previously cached local inputs, including synthetic edge cases. A fresh checkout therefore measures fewer assets. No sample media ships with the library.

Use `--reuse` to verify the local manifest without downloading or transcoding. Use `--append-sources --download` to add new pinned entries. Filter the media run with `--only=id-fragment` or `--outputs=jpg,png`. The 8K runner accepts `--repeats` and `--input=buffer` for comparisons. Buffer timing starts after the JavaScript read.

## Source credits

- NASA Scientific Visualization Studio, LRO/LROC and Ernie Wright supplied the [lunar color map](https://svs.gsfc.nasa.gov/4720/). Ernie Wright and Tom Bridgman supplied the [star map and celestial grid](https://svs.gsfc.nasa.gov/3895/) through NASA/GSFC SVS.
- [WebP gallery 1](https://developers.google.com/speed/webp/gallery1) includes work by Benjamin Gimmel, Luc Viatour, Kjetil Birkeland Moe and Lars Haglund / SVT. Individual terms vary. Use locally for evaluation.
- [WebP gallery 2](https://developers.google.com/speed/webp/gallery2) includes public-domain work by Jon Sullivan and Fizyplankton, plus the POV-Ray demonstration and Denelson83 under CC BY-SA 3.0.
- John Burkardt provides the [Netpbm collection](https://people.sc.fsu.edu/~jburkardt/data/ppma/ppma.html) under the listed GNU LGPL terms.
- [Hello](https://commons.wikimedia.org/wiki/File:En-us-hello.ogg) by Dvortygirl is public domain. [Example](https://commons.wikimedia.org/wiki/File:Example.ogg) by JesseW is CC BY-SA 3.0. [Für Elise](https://commons.wikimedia.org/wiki/File:FurElise.ogg) by V Gao/Gaodifan is public domain or CC0.
- The Blender Foundation provides Sintel and Big Buck Bunny under CC BY 3.0 via the W3C media mirror and durian.blender.org.
- [FFmpeg samples](https://samples.ffmpeg.org/) include HE-AAC and Lucky Night excerpts. Jody Marie Gnant is credited for Lucky Night. The listings omit media licenses. Use locally for evaluation.
- The libheif and Pillow-Heif samples are pinned by repository revision. Their software licenses do not establish redistribution rights for the photographs.
- See the RFC Editor notices for RFC 1952 and RFC 9110. IANA maintains the media-type registries. Natural Earth's country data is public domain.
