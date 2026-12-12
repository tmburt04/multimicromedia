import init, {
  CompressionInput,
  type CompressionResult,
} from "../../../pkg/mmm-js.js";
import wasmUrl from "../../../pkg/mmm-js_bg.wasm?url";
import {
  MAX_FILE_BYTES,
  MAX_IMAGE_PIXELS,
  outputFilename,
  safeFilename,
  type CompressionRequest,
  type WorkerMessage,
} from "../lib/compression";

interface Analysis {
  format: string;
  mime: string;
  width?: number;
  height?: number;
  isAnimated?: boolean;
  frameCount?: number;
  requiresFFmpeg?: boolean;
  hasEmbeddedImages?: boolean;
  defaultOutput?: string;
}

const send = (message: WorkerMessage) => globalThis.postMessage(message);
let busy = false;

globalThis.onmessage = async (event: MessageEvent<CompressionRequest>) => {
  if (busy) return;
  busy = true;
  let input: CompressionInput | undefined;
  let result: CompressionResult | undefined;
  try {
    const { file, output, quality } = event.data;
    if (
      !(file instanceof File) ||
      file.size < 1 ||
      file.size > MAX_FILE_BYTES
    ) {
      throw new Error("Choose a nonempty file no larger than 20 MiB.");
    }
    if (
      !["auto", "gz", "zip"].includes(output) ||
      !Number.isInteger(quality) ||
      quality < 1 ||
      quality > 100
    ) {
      throw new Error("The compression settings are invalid.");
    }
    send({ type: "stage", message: "Loading the local WebAssembly engine…" });
    await init({ module_or_path: wasmUrl });
    send({ type: "stage", message: "Reading your file on this device…" });
    input = new CompressionInput(file.size);
    const buffer = input;
    await file.stream().pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          buffer.append(chunk);
        },
      }),
    );
    const archive = output === "gz" || output === "zip";
    let compressionQuality = archive ? 80 : quality;
    if (!archive) {
      const analysis = input.analyze() as Analysis;
      if (analysis.defaultOutput === "gz" || analysis.defaultOutput === "zip")
        compressionQuality = 80;
      if (analysis.requiresFFmpeg) {
        throw new Error(
          "Audio, video, AVIF and HEIC need the optional FFmpeg bridge. This lightweight demo supports images and archives. Select gzip or ZIP to archive this file, or use the full library.",
        );
      }
      if (analysis.isAnimated || (analysis.frameCount ?? 1) > 1) {
        throw new Error(
          "Animated or multi-frame media is outside this demo’s memory limits. Select gzip or ZIP, or use the full library.",
        );
      }
      if (analysis.mime.startsWith("image/") && analysis.format !== "svg") {
        const pixels = (analysis.width ?? 0) * (analysis.height ?? 0);
        if (
          !Number.isSafeInteger(pixels) ||
          pixels <= 0 ||
          pixels > MAX_IMAGE_PIXELS
        ) {
          throw new Error(
            "This demo accepts still images up to 20 megapixels. Select gzip or ZIP to archive larger images without decoding.",
          );
        }
      }
    }
    const config = JSON.stringify({
      quality: compressionQuality,
      ...(archive ? { output_format: output } : {}),
      ...(output === "zip" ? { zip_name: safeFilename(file.name) } : {}),
      // Embedded rasters can exceed the demo's decoded-pixel guard; keep them intact.
      ...(!archive
        ? {
            svg: {
              minify: true,
              remove_comments: true,
              compress_embedded_images: false,
            },
          }
        : {}),
    });
    const validation = JSON.parse(input.validate_config(config)) as {
      valid: boolean;
      errors: { message: string }[];
    };
    if (!validation.valid)
      throw new Error(
        validation.errors.map((error) => error.message).join(" "),
      );
    send({
      type: "stage",
      message: "Compressing locally. Your original stays untouched…",
    });
    const started = performance.now();
    const ownedInput = input;
    input = undefined; // compress consumes this allocation, including when it rejects.
    result = await ownedInput.compress(config);
    const stats = {
      originalSize: result.original_size,
      outputSize: result.compressed_size,
      formatIn: result.format_in,
      formatOut: result.format_out,
      unchanged: result.unchanged,
      warnings: result.warnings,
      elapsedMs: performance.now() - started,
    };
    let blob: Blob = file.slice(0, file.size, "application/octet-stream");
    if (!stats.unchanged) {
      const ownedResult = result;
      result = undefined;
      // Download only. Do not interpret user-supplied HTML or SVG in this page.
      const bytes = ownedResult.into_data();
      blob = new Blob([new Uint8Array(bytes)], {
        type: "application/octet-stream",
      });
    }
    if (blob.size > file.size)
      throw new Error(
        "The output exceeded the original size. Your original file is unchanged.",
      );
    send({
      type: "result",
      result: {
        ...stats,
        blob,
        filename: outputFilename(file.name, stats.formatOut, stats.unchanged),
      },
    });
  } catch (error) {
    const message =
      error && typeof error === "object" && "message" in error
        ? String(error.message)
        : "Compression could not finish. Try another file or select gzip.";
    send({ type: "error", message });
  } finally {
    input?.free();
    result?.free();
    busy = false;
  }
};
