import { useEffect, useRef, useState, type DragEvent } from "react";
import { createSample, samples, type SampleCategory } from "../lib/samples";
import {
  formatBytes,
  JOB_TIMEOUT_MS,
  MAX_FILE_BYTES,
  type CompressionOutcome,
  type OutputFormat,
  type SampleId,
  type WorkerMessage,
} from "../lib/compression";
import "./playground.css";

function FileIcon() {
  return (
    <svg
      width="28"
      height="32"
      viewBox="0 0 28 32"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M5 2h11l7 7v21H5z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M16 2v8h7M10 17h8M10 22h8"
        stroke="currentColor"
        strokeWidth="1.7"
      />
    </svg>
  );
}

export default function Playground() {
  const [file, setFile] = useState<File | null>(null);
  const [sample, setSample] = useState<SampleId | null>(null);
  const [sampleCategory, setSampleCategory] =
    useState<SampleCategory>("images");
  const [generating, setGenerating] = useState(false);
  const [output, setOutput] = useState<OutputFormat>("auto");
  const [quality, setQuality] = useState(80);
  const [result, setResult] = useState<CompressionOutcome | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(
    "Choose a sample or bring your own file.",
  );
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const worker = useRef<Worker | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragDepth = useRef(0);
  const generation = useRef<AbortController | null>(null);

  function stopWorker() {
    worker.current?.terminate();
    worker.current = null;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }

  useEffect(
    () => () => {
      generation.current?.abort();
      generation.current = null;
      stopWorker();
    },
    [],
  );
  useEffect(() => {
    if (!result) {
      setDownloadUrl(null);
      return;
    }
    const url = URL.createObjectURL(result.blob);
    setDownloadUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [result]);

  function chooseFile(next: File, sampleId: SampleId | null = null) {
    generation.current?.abort();
    generation.current = null;
    setGenerating(false);
    stopWorker();
    setBusy(false);
    setResult(null);
    setError("");
    if (next.size < 1 || next.size > MAX_FILE_BYTES) {
      setFile(null);
      setSample(null);
      setError(
        next.size === 0
          ? "That file is empty. Choose a file with some content."
          : "This demo accepts files up to 20 MiB. Choose a smaller file.",
      );
      setStatus("Choose another file to continue.");
      return;
    }
    setFile(next);
    setSample(sampleId);
    setStatus(`${next.name} is ready. Nothing has been uploaded.`);
  }

  async function selectSample(id: SampleId) {
    if (busy) return;
    generation.current?.abort();
    const controller = new AbortController();
    generation.current = controller;
    setBusy(true);
    setGenerating(true);
    setResult(null);
    setError("");
    setStatus("Creating your sample on this device…");
    try {
      const next = await createSample(id, controller.signal);
      if (generation.current !== controller || controller.signal.aborted)
        return;
      generation.current = null;
      chooseFile(next, id);
      setOutput(samples.find((item) => item.id === id)!.output);
    } catch (cause) {
      if (generation.current !== controller || controller.signal.aborted)
        return;
      generation.current = null;
      setGenerating(false);
      setBusy(false);
      setError(
        cause instanceof Error
          ? cause.message
          : "The sample could not be created.",
      );
      setStatus("Choose another sample or bring your own file.");
    }
  }

  function settingsChanged() {
    setResult(null);
    setError("");
    if (file) setStatus("Settings updated. Ready to compress locally.");
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (busy) return;
    const dropped = event.dataTransfer.files;
    if (dropped.length !== 1) {
      setError("Choose one file at a time for this playground.");
      return;
    }
    chooseFile(dropped[0]);
  }

  function cancel() {
    generation.current?.abort();
    generation.current = null;
    setGenerating(false);
    stopWorker();
    setBusy(false);
    setStatus("Cancelled. Your original file is unchanged.");
  }

  function compress() {
    if (!file || busy) return;
    setError("");
    setResult(null);
    setBusy(true);
    setStatus("Starting your local compression session…");
    try {
      const active = new Worker(
        new URL("../workers/compress.worker.ts", import.meta.url),
        { type: "module" },
      );
      worker.current = active;
      const fail = (message: string) => {
        if (worker.current !== active) return;
        stopWorker();
        setBusy(false);
        setError(message);
        setStatus("Your original file is unchanged.");
      };
      timer.current = setTimeout(
        () =>
          fail(
            "This run reached the 90-second demo limit. Try a smaller file or gzip.",
          ),
        JOB_TIMEOUT_MS,
      );
      active.onmessage = (event: MessageEvent<WorkerMessage>) => {
        if (worker.current !== active) return;
        const message = event.data;
        if (message.type === "stage") setStatus(message.message);
        if (message.type === "error") fail(message.message);
        if (message.type === "result") {
          stopWorker();
          setBusy(false);
          setResult(message.result);
          setStatus(
            message.result.unchanged
              ? "Already compact. The original was kept."
              : "Done. A smaller file, made entirely on your device.",
          );
        }
      };
      active.onerror = () =>
        fail(
          "The local engine could not run. Reload the page or try a smaller file in a current browser.",
        );
      active.onmessageerror = () =>
        fail(
          "The browser could not read the engine response. Try again with a smaller file.",
        );
      active.postMessage({ file, output, quality });
    } catch {
      stopWorker();
      setBusy(false);
      setError(
        "This browser could not start WebAssembly in a worker. Try a current browser.",
      );
    }
  }

  const selectedSample = samples.find((item) => item.id === sample);
  const savings = result
    ? Math.max(0, 100 * (1 - result.outputSize / result.originalSize))
    : 0;

  return (
    <div className="playground-shell">
      <div className="playground-topline">
        <span className="playground-kicker">THE LOCAL LAB</span>
        <span className="playground-local">
          <svg
            width="13"
            height="15"
            viewBox="0 0 13 15"
            fill="none"
            aria-hidden="true"
          >
            <rect
              x="1"
              y="6"
              width="11"
              height="8"
              rx="2"
              stroke="currentColor"
            />
            <path d="M3.5 6V4a3 3 0 0 1 6 0v2" stroke="currentColor" />
          </svg>
          Files stay on your device
        </span>
      </div>
      <div className="playground-workspace">
        <div className="playground-input">
          <div className="playground-field-heading">
            <h3>Give small a try.</h3>
            <span>One file at a time</span>
          </div>
          <div
            className={`playground-dropzone${dragging ? " is-dragging" : ""}${file ? " has-file" : ""}`}
            onDragEnter={(event) => {
              event.preventDefault();
              dragDepth.current++;
              if (!busy) setDragging(true);
            }}
            onDragLeave={(event) => {
              event.preventDefault();
              dragDepth.current--;
              if (dragDepth.current <= 0) setDragging(false);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = busy ? "none" : "copy";
            }}
            onDrop={onDrop}
          >
            <span className="playground-file-icon">
              <FileIcon />
            </span>
            {file ? (
              <>
                <strong className="playground-filename">{file.name}</strong>
                <span>
                  {formatBytes(file.size)}
                  {sample ? " · Generated sample" : " · Ready on your device"}
                </span>
              </>
            ) : (
              <>
                <strong>Drop a file. Keep it yours.</strong>
                <span>Images, SVG, or a file to archive · Up to 20 MiB</span>
              </>
            )}
            <button
              type="button"
              className="playground-browse"
              onClick={() => fileInput.current?.click()}
              disabled={busy}
            >
              {file ? "Choose another file" : "Choose a file"}
            </button>
            <input
              ref={fileInput}
              className="playground-file-input"
              type="file"
              tabIndex={-1}
              aria-label="Choose a file to compress"
              disabled={busy}
              onChange={(event) => {
                const next = event.target.files?.[0];
                if (next) chooseFile(next);
                event.target.value = "";
              }}
            />
          </div>
          <div className="playground-sample-header">
            <p className="playground-samples-label">TRY A GENERATED SAMPLE</p>
            <div
              className="playground-sample-categories"
              role="group"
              aria-label="Sample category"
            >
              <button
                type="button"
                aria-pressed={sampleCategory === "images"}
                disabled={busy}
                onClick={() => setSampleCategory("images")}
              >
                Images · 5
              </button>
              <button
                type="button"
                aria-pressed={sampleCategory === "files"}
                disabled={busy}
                onClick={() => setSampleCategory("files")}
              >
                Files · 3
              </button>
            </div>
          </div>
          <div className="playground-samples">
            {samples
              .filter((item) => item.category === sampleCategory)
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`playground-sample playground-sample-${item.id}${sample === item.id ? " is-selected" : ""}`}
                  onClick={() => selectSample(item.id)}
                  disabled={busy}
                  aria-pressed={sample === item.id}
                >
                  <span className="playground-sample-art" aria-hidden="true">
                    {item.glyph}
                  </span>
                  <span>
                    <strong>{item.title}</strong>
                    <small>{item.detail}</small>
                  </span>
                </button>
              ))}
          </div>
          {selectedSample && (
            <p className="playground-sample-description">
              {selectedSample.note}
            </p>
          )}
          <p className="playground-sample-note">
            All samples are original and generated on your device. They
            illustrate different formats; they are not benchmarks.
          </p>
        </div>
        <div className="playground-controls">
          <div className="playground-field-heading">
            <h3>A little less.</h3>
            <span>Real bytes. Real results.</span>
          </div>
          <label className="playground-label" htmlFor="compression-output">
            Output
          </label>
          <div className="playground-select-wrap">
            <select
              id="compression-output"
              value={output}
              disabled={busy}
              onChange={(event) => {
                setOutput(event.target.value as OutputFormat);
                settingsChanged();
              }}
            >
              <option value="auto">Auto · choose a compatible format</option>
              <option value="gz">gzip · lossless file archive</option>
              <option value="zip">ZIP · lossless single-file archive</option>
            </select>
            <span aria-hidden="true">⌄</span>
          </div>
          <div className="playground-quality-heading">
            <label className="playground-label" htmlFor="compression-quality">
              Quality / compression effort
            </label>
            <output htmlFor="compression-quality">{quality}</output>
          </div>
          <input
            id="compression-quality"
            className="playground-range"
            type="range"
            min="1"
            max="100"
            step="1"
            value={quality}
            disabled={busy || output !== "auto"}
            onChange={(event) => {
              setQuality(Number(event.target.value));
              settingsChanged();
            }}
          />
          <p className="playground-control-note">
            JPEG uses lossy quality. PNG uses compression effort; PNG and WebP
            stay lossless. Archives ignore this slider.
          </p>
          <div className="playground-actions">
            <button
              className="playground-compress"
              type="button"
              disabled={!file || busy}
              onClick={compress}
            >
              {generating
                ? "Creating sample…"
                : busy
                  ? "Working locally…"
                  : "Compress locally"}
              <svg
                width="18"
                height="18"
                viewBox="0 0 18 18"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M2 2h5v5M16 2h-5v5M2 16h5v-5M16 16h-5v-5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {busy && (
              <button
                type="button"
                className="playground-cancel"
                onClick={cancel}
              >
                Cancel
              </button>
            )}
          </div>
          <p
            className={`playground-status${busy ? " is-working" : ""}`}
            role="status"
            aria-live="polite"
          >
            {status}
          </p>
          {error && (
            <p className="playground-error" role="alert">
              {error}
            </p>
          )}
          {result ? (
            <div className="playground-result">
              <div className="playground-result-heading">
                <span>
                  {result.unchanged ? "ORIGINAL KEPT" : "BYTES WELL SPENT"}
                </span>
                <strong>
                  {savings.toFixed(1)}
                  <small>% smaller</small>
                </strong>
              </div>
              <dl className="playground-stats">
                <div>
                  <dt>Before</dt>
                  <dd>
                    {formatBytes(result.originalSize)}
                    <small>{result.formatIn.toUpperCase()}</small>
                  </dd>
                </div>
                <div>
                  <dt>After</dt>
                  <dd>
                    {formatBytes(result.outputSize)}
                    <small>{result.formatOut.toUpperCase()}</small>
                  </dd>
                </div>
              </dl>
              <progress
                className="playground-size-meter"
                max={result.originalSize}
                value={result.outputSize}
                aria-label="Output size compared with original"
              />
              <p className="playground-result-note">
                {result.unchanged
                  ? "A smaller output was not available, so these are your original bytes."
                  : `${formatBytes(result.originalSize - result.outputSize)} saved · ${(result.elapsedMs / 1000).toFixed(2)} seconds encoding`}
              </p>
              {downloadUrl && (
                <a
                  className="playground-download"
                  href={downloadUrl}
                  download={result.filename}
                >
                  {result.unchanged
                    ? "Download original"
                    : `Download .${result.formatOut}`}
                </a>
              )}
              {result.warnings.length > 0 && (
                <details className="playground-warnings">
                  <summary>
                    Notes from the engine ({result.warnings.length})
                  </summary>
                  <ul>
                    {result.warnings.map((warning, index) => (
                      <li key={index}>{warning}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          ) : (
            <div className="playground-result-placeholder" aria-hidden="true">
              <span>LESS FILE. SAME POSSIBILITIES.</span>
              <div className="playground-result-bars">
                <i />
                <i />
                <i />
                <i />
                <i />
                <i />
                <i />
                <i />
                <i />
              </div>
              <p>Your before &amp; after will appear here.</p>
            </div>
          )}
        </div>
      </div>
      <div className="playground-bottomline">
        <span>No uploads. No accounts. No file history.</span>
        <span>Demo: 20 MiB · 20 MP still images · 90-second limit</span>
      </div>
      <p className="playground-scope">
        This demo runs the repository’s Rust/WASM engine for images, SVG and
        archives. Audio, video, AVIF and HEIC need the optional FFmpeg bridge in
        the full library. Compression is not a metadata scrubber or a file
        sanitizer.
      </p>
      <noscript>
        <p className="playground-noscript">
          The local playground needs JavaScript and WebAssembly. The rest of
          this page and the source documentation remain readable without
          JavaScript.
        </p>
      </noscript>
    </div>
  );
}
