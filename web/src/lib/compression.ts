export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 20_000_000;
export const JOB_TIMEOUT_MS = 90_000;

export type OutputFormat = "auto" | "gz" | "zip";
export type SampleId =
  | "poster"
  | "landscape"
  | "diagram"
  | "webp"
  | "vector"
  | "text"
  | "csv"
  | "audio";

export interface CompressionRequest {
  file: File;
  output: OutputFormat;
  quality: number;
}

export interface CompressionOutcome {
  blob: Blob;
  filename: string;
  originalSize: number;
  outputSize: number;
  formatIn: string;
  formatOut: string;
  unchanged: boolean;
  warnings: string[];
  elapsedMs: number;
}

export type WorkerMessage =
  | { type: "stage"; message: string }
  | { type: "result"; result: CompressionOutcome }
  | { type: "error"; message: string };

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function safeFilename(name: string): string {
  let clean = name
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069/\\:<>"|?*]/gu, "_")
    .replace(/^\.+/, "")
    .trim();
  // ZIP entries and desktop filesystems have byte and reserved-name constraints.
  const encoder = new TextEncoder();
  let bounded = "";
  let length = 0;
  for (const character of clean) {
    const bytes = encoder.encode(character).length;
    if (length + bytes > 180) break;
    bounded += character;
    length += bytes;
  }
  clean = bounded.replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(clean.split(".")[0].trim()))
    clean = `file-${clean}`;
  return clean || "file";
}

export function outputFilename(
  name: string,
  format: string,
  unchanged: boolean,
): string {
  const safe = safeFilename(name);
  if (unchanged) return safe;
  const extension = format.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  if (extension === "gz" || extension === "zip") return `${safe}.${extension}`;
  return `${safe.replace(/\.[^.]+$/, "")}.compressed.${extension}`;
}
