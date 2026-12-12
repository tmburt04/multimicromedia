import init, { compress, type CompressionResult } from "../../../pkg/mmm-js.js";
import wasmUrl from "../../../pkg/mmm-js_bg.wasm?url";

// Safari does not encode canvas WebP. Use the same local Rust encoder everywhere.
// Only the app's bounded original BMP composition is sent to this worker.
let started = false;
globalThis.onmessage = async (event: MessageEvent<File>) => {
  if (started) return;
  started = true;
  let result: CompressionResult | undefined;
  try {
    const file = event.data;
    if (
      !(file instanceof File) ||
      file.size < 54 ||
      file.size > 2 * 1024 * 1024
    )
      throw new Error("Invalid sample bitmap.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const header = new DataView(bytes.buffer);
    if (
      bytes[0] !== 0x42 ||
      bytes[1] !== 0x4d ||
      header.getInt32(18, true) !== 960 ||
      header.getInt32(22, true) !== 640 ||
      header.getUint16(28, true) !== 24
    ) {
      throw new Error("The sample bitmap dimensions or format are invalid.");
    }
    await init({ module_or_path: wasmUrl });
    result = await compress(bytes, JSON.stringify({ output_format: "webp" }));
    if (result.unchanged || result.format_out !== "webp")
      throw new Error("The sample could not be encoded as WebP.");
    const owned = result;
    result = undefined;
    const output = new Uint8Array(owned.into_data());
    if (output.length > file.size)
      throw new Error("Unexpected WebP sample size.");
    globalThis.postMessage({
      file: new File([output], "color-study.webp", { type: "image/webp" }),
    });
  } catch (error) {
    globalThis.postMessage({
      error:
        error instanceof Error
          ? error.message
          : "The WebP sample could not be created.",
    });
  } finally {
    result?.free();
  }
};
