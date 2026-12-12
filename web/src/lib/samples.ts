import type { OutputFormat, SampleId } from "./compression";

export type SampleCategory = "images" | "files";
export interface SampleDefinition {
  id: SampleId;
  title: string;
  detail: string;
  glyph: string;
  category: SampleCategory;
  output: OutputFormat;
  note: string;
}

export const samples: SampleDefinition[] = [
  {
    id: "poster",
    title: "A small poster",
    detail: "BMP · convert to PNG",
    glyph: "m",
    category: "images",
    output: "auto",
    note: "An uncompressed bitmap shows what a lossless PNG encoder can do.",
  },
  {
    id: "landscape",
    title: "Landscape study",
    detail: "JPEG · texture & detail",
    glyph: "◒",
    category: "images",
    output: "auto",
    note: "An original generated landscape with gradients and grain. Try different JPEG quality settings.",
  },
  {
    id: "diagram",
    title: "A transparent diagram",
    detail: "PNG · alpha & sharp edges",
    glyph: "◇",
    category: "images",
    output: "auto",
    note: "Transparent pixels, fine lines, and text. PNG stays lossless; an already compact image may be kept.",
  },
  {
    id: "webp",
    title: "A color study",
    detail: "WebP · lossless illustration",
    glyph: "◉",
    category: "images",
    output: "auto",
    note: "Generated as a genuine lossless WebP with this engine. It may already be as small as the encoder can make it.",
  },
  {
    id: "vector",
    title: "A little geometry",
    detail: "SVG · editable artwork",
    glyph: "+",
    category: "images",
    output: "auto",
    note: "A vector icon sheet with design comments. SVG optimization removes the comments while keeping the artwork.",
  },
  {
    id: "text",
    title: "A stack of records",
    detail: "JSONL · structured events",
    glyph: "{ }",
    category: "files",
    output: "auto",
    note: "Generated event records with varied IDs, formats, sizes, and timings. Auto packages the text in gzip.",
  },
  {
    id: "csv",
    title: "A field notebook",
    detail: "CSV · tabular readings",
    glyph: "▦",
    category: "files",
    output: "auto",
    note: "Synthetic weather-station readings. Try gzip and ZIP; both preserve every input byte.",
  },
  {
    id: "audio",
    title: "A little melody",
    detail: "WAV · gzip archive",
    glyph: "≋",
    category: "files",
    output: "gz",
    note: "A generated PCM melody, archived losslessly with gzip. This example does not transcode audio.",
  },
];

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return (seed >>> 0) / 4294967296;
  };
}

function makeCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context)
    throw new Error(
      "This browser cannot create an image sample. Try a file sample instead.",
    );
  return { canvas, context };
}

function bitmap(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  filename: string,
): File {
  const { width, height } = canvas;
  const { data } = context.getImageData(0, 0, width, height);
  const stride = Math.ceil((width * 3) / 4) * 4;
  const buffer = new ArrayBuffer(54 + stride * height);
  const view = new DataView(buffer),
    bytes = new Uint8Array(buffer);
  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  view.setUint32(2, buffer.byteLength, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, stride * height, true);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const source = (y * width + x) * 4,
        target = 54 + (height - 1 - y) * stride + x * 3;
      bytes[target] = data[source + 2];
      bytes[target + 1] = data[source + 1];
      bytes[target + 2] = data[source];
    }
  return new File([buffer], filename, { type: "image/bmp" });
}

async function encodedCanvas(
  canvas: HTMLCanvasElement,
  type: "image/jpeg" | "image/png",
  name: string,
  signal?: AbortSignal,
) {
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) => {
        if (!value || value.type !== type)
          reject(
            new Error(
              `This browser could not generate the ${type.split("/")[1].toUpperCase()} sample.`,
            ),
          );
        else resolve(value);
      },
      type,
      0.98,
    ),
  );
  signal?.throwIfAborted();
  return new File([blob], name, { type });
}

function webpFromBitmap(file: File, signal?: AbortSignal): Promise<File> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./sample.worker.ts", import.meta.url), {
      type: "module",
    });
    const cleanup = () => {
      worker.terminate();
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(new DOMException("Sample creation cancelled.", "AbortError"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          "The WebP sample took too long to create. Try another sample.",
        ),
      );
    }, 30_000);
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = (
      event: MessageEvent<{ file?: File; error?: string }>,
    ) => {
      cleanup();
      if (event.data.file instanceof File) resolve(event.data.file);
      else
        reject(
          new Error(
            event.data.error || "The WebP sample could not be created.",
          ),
        );
    };
    worker.onerror = () => {
      cleanup();
      reject(
        new Error(
          "The local engine could not create the WebP sample. Try another sample.",
        ),
      );
    };
    worker.onmessageerror = () => {
      cleanup();
      reject(new Error("The browser could not read the generated WebP."));
    };
    worker.postMessage(file);
  });
}

function audioSample() {
  const rate = 22050,
    length = rate * 4;
  const buffer = new ArrayBuffer(44 + length * 2),
    view = new DataView(buffer);
  const ascii = (offset: number, value: string) =>
    [...value].forEach((character, index) =>
      view.setUint8(offset + index, character.charCodeAt(0)),
    );
  ascii(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, length * 2, true);
  const notes = [261.63, 329.63, 392, 523.25, 392, 329.63, 293.66, 261.63];
  for (let i = 0; i < length; i++) {
    const time = i / rate,
      beat = Math.floor(time * 2),
      within = time % 0.5;
    const envelope =
      within < 0.36
        ? Math.min(1, within / 0.015) * Math.pow(1 - within / 0.36, 2)
        : 0;
    const frequency = notes[beat];
    const value =
      envelope *
      (Math.sin(time * frequency * Math.PI * 2) +
        0.18 * Math.sin(time * frequency * Math.PI * 4));
    view.setInt16(44 + i * 2, Math.round(value * 18000), true);
  }
  return new File([buffer], "little-melody.wav", { type: "audio/wav" });
}

// Original compositions are generated locally on demand, never downloaded.
// They demonstrate different inputs and tradeoffs, not compression benchmarks.
export async function createSample(
  id: SampleId,
  signal?: AbortSignal,
): Promise<File> {
  signal?.throwIfAborted();
  if (id === "text") {
    const formats = ["png", "jpeg", "webp", "svg"],
      rng = random(42);
    const rows = Array.from({ length: 700 }, (_, sequence) =>
      JSON.stringify({
        event: "media.processed",
        sequence,
        collection: ["field-notes", "web-assets", "posters"][sequence % 3],
        format: formats[sequence % formats.length],
        bytes: Math.round(2000 + rng() * 800000),
        duration_ms: Math.round(8 + rng() * 450),
        engine: "multimicromedia",
        local: true,
        status: "ready",
      }),
    );
    return new File([rows.join("\n") + "\n"], "small-things.jsonl", {
      type: "text/plain",
    });
  }
  if (id === "csv") {
    const rng = random(310),
      rows = [
        "station,date,hour,temperature_c,humidity_percent,wind_kmh,condition",
      ];
    for (let day = 1; day <= 14; day++)
      for (let hour = 0; hour < 24; hour++)
        for (let station = 1; station <= 3; station++) {
          const temperature = (
            12 +
            station +
            Math.sin(((hour - 8) * Math.PI) / 12) * 7 +
            rng() * 2
          ).toFixed(1);
          rows.push(
            `station-${station},2026-06-${String(day).padStart(2, "0")},${hour},${temperature},${Math.round(45 + rng() * 40)},${(rng() * 20).toFixed(1)},${["clear", "cloudy", "light-rain"][(day + station) % 3]}`,
          );
        }
    return new File([rows.join("\n") + "\n"], "field-notebook.csv", {
      type: "text/csv",
    });
  }
  if (id === "audio") return audioSample();
  if (id === "vector") {
    const tiles = Array.from({ length: 48 }, (_, index) => {
      const x = 40 + (index % 8) * 110,
        y = 50 + Math.floor(index / 8) * 100;
      return `<!-- Tile ${index + 1}: editable geometric mark, centered at ${x + 40},${y + 35}; preserve spacing and the original palette. -->\n<g transform="translate(${x} ${y})"><rect width="80" height="70" rx="14" fill="${index % 2 ? "#d7fb6b" : "#e7eddc"}"/><circle cx="40" cy="35" r="${12 + (index % 15)}" fill="#17251e"/><path d="M26 35h28M40 21v28" stroke="#d7fb6b" stroke-width="3"/></g>`;
    });
    return new File(
      [
        `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="680" viewBox="0 0 960 680">\n<!-- Original editable icon sheet, generated by MultiMicroMedia. -->\n${tiles.join("\n")}\n</svg>`,
      ],
      "little-geometry.svg",
      { type: "image/svg+xml" },
    );
  }

  const width = id === "landscape" ? 1280 : 960,
    height = id === "landscape" ? 800 : 640;
  const { canvas, context: ctx } = makeCanvas(width, height);
  try {
    if (id === "poster") {
      ctx.fillStyle = "#d7fb6b";
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#17251e";
      ctx.beginPath();
      ctx.arc(710, 330, 250, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#f6f7f2";
      ctx.fillRect(590, 160, 80, 340);
      ctx.fillRect(710, 240, 80, 260);
      ctx.fillRect(830, 320, 80, 180);
      ctx.fillStyle = "#17251e";
      ctx.font = "bold 80px sans-serif";
      ctx.fillText("small", 55, 160);
      ctx.fillText("is a", 55, 245);
      ctx.fillText("big deal.", 55, 330);
      ctx.font = "20px monospace";
      ctx.fillText("MADE HERE. STAYS HERE.", 55, 570);
      return bitmap(canvas, ctx, "small-things.bmp");
    }
    if (id === "landscape") {
      const rng = random(2026),
        sky = ctx.createLinearGradient(0, 0, 0, height);
      sky.addColorStop(0, "#bedbe3");
      sky.addColorStop(0.52, "#f6dfb3");
      sky.addColorStop(1, "#58736b");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#fff1c4";
      ctx.beginPath();
      ctx.arc(870, 220, 66, 0, Math.PI * 2);
      ctx.fill();
      for (let layer = 0; layer < 5; layer++) {
        ctx.fillStyle = ["#adbbb2", "#8ba39b", "#65897e", "#406f5b", "#254e3d"][
          layer
        ];
        ctx.beginPath();
        ctx.moveTo(0, height);
        for (let x = 0; x <= width; x += 5)
          ctx.lineTo(
            x,
            350 +
              layer * 67 +
              Math.sin(x / (150 - layer * 15) + layer * 1.8) *
                (65 - layer * 6) +
              Math.sin(x / 37 + layer) * 8,
          );
        ctx.lineTo(width, height);
        ctx.closePath();
        ctx.fill();
      }
      for (let i = 0; i < 2600; i++) {
        const x = rng() * width,
          y = 460 + rng() * 340,
          size = 1 + rng() * 3;
        ctx.fillStyle = `rgba(${90 + Math.round(rng() * 60)},${110 + Math.round(rng() * 65)},${60 + Math.round(rng() * 50)},.35)`;
        ctx.fillRect(x, y, size, size * 2);
      }
      const image = ctx.getImageData(0, 0, width, height);
      for (let i = 0; i < image.data.length; i += 4) {
        const grain = Math.round((rng() - 0.5) * 15);
        image.data[i] += grain;
        image.data[i + 1] += grain;
        image.data[i + 2] += grain;
      }
      ctx.putImageData(image, 0, 0);
      return await encodedCanvas(
        canvas,
        "image/jpeg",
        "landscape-study.jpg",
        signal,
      );
    }
    if (id === "diagram") {
      ctx.clearRect(0, 0, width, height);
      ctx.strokeStyle = "#819374";
      ctx.lineWidth = 3;
      for (let i = 0; i < 3; i++) {
        ctx.beginPath();
        ctx.moveTo(480, 240);
        ctx.lineTo(220 + i * 260, 390);
        ctx.stroke();
      }
      const boxes = [
        { x: 350, y: 100, label: "LOCAL ENGINE", color: "#d7fb6b" },
        { x: 90, y: 390, label: "IMAGE", color: "#e9efdF" },
        { x: 350, y: 390, label: "VECTOR", color: "#dfe9df" },
        { x: 610, y: 390, label: "ARCHIVE", color: "#e5edd1" },
      ];
      for (const box of boxes) {
        ctx.fillStyle = box.color;
        ctx.strokeStyle = "#45613c";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(box.x, box.y, 260, 140, 18);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#17251e";
        ctx.font = "bold 24px monospace";
        ctx.textAlign = "center";
        ctx.fillText(box.label, box.x + 130, box.y + 65);
        ctx.fillStyle = "#526a48";
        ctx.font = "16px monospace";
        ctx.fillText("on your device", box.x + 130, box.y + 98);
      }
      ctx.fillStyle = "#45613c";
      ctx.font = "18px monospace";
      ctx.textAlign = "center";
      ctx.fillText("Transparent background · lossless pixels", 480, 595);
      return await encodedCanvas(
        canvas,
        "image/png",
        "transparent-diagram.png",
        signal,
      );
    }
    if (id !== "webp") throw new Error("That sample is unavailable.");
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, "#f0e9cf");
    gradient.addColorStop(0.5, "#d7fb6b");
    gradient.addColorStop(1, "#809e69");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i % 2 ? "#17251e" : "#e7efdd";
      ctx.beginPath();
      ctx.arc(
        140 + (i % 4) * 220,
        175 + Math.floor(i / 4) * 280,
        90 - i * 3,
        0,
        Math.PI * 2,
      );
      ctx.fill();
      ctx.fillStyle = "#d7fb6b";
      ctx.beginPath();
      ctx.arc(
        140 + (i % 4) * 220,
        175 + Math.floor(i / 4) * 280,
        28 + i * 2,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    const source = bitmap(canvas, ctx, "color-study.bmp");
    signal?.throwIfAborted();
    return await webpFromBitmap(source, signal);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
