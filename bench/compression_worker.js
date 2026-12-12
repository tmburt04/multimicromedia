/* Keep synchronous WASM work and media buffers off the page's event loop. */
const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const BUILD_TOKEN = new URL(import.meta.url).searchParams.get('build') || Date.now().toString(36);
let wasm;
let ffmpeg;
let input;
let activeId = null;
const send = (type, detail = {}) => postMessage({ type, id: activeId, ...detail });
const stage = (stageKey, title, detail, counts = {}) => send('stage', { stageKey, stage: title, detail, ...counts });

// Called synchronously from WASM while its own event loop is occupied. Each
// message is delivered to the page independently, so the UI can keep updating.
globalThis.__mmm_progress__ = event => {
    if (activeId !== null) send('stage', event);
};

function serializeError(error) {
    return {
        message: error?.message || String(error || 'Unknown error'),
        code: error?.code || (error instanceof WebAssembly.RuntimeError ? 'E_WORKER_CRASH' : 'E_OPERATION'),
        field: error?.field,
        hint: error?.hint,
        recoverable: Boolean(error?.recoverable),
        fatal: error instanceof WebAssembly.RuntimeError || /out of memory|allocation failed/i.test(error?.message || '')
    };
}

async function initialize() {
    if (wasm) return;
    stage('engine', 'Loading compression engine', 'Downloading and preparing the local WebAssembly engine.');
    let failure;
    for (const path of ['./pkg/mmm-js.js', './pkg/web/mmm-js.js']) {
        try {
            const url = new URL(path, import.meta.url);
            url.searchParams.set('build', BUILD_TOKEN);
            const module = await import(url.href);
            if (typeof module.default !== 'function') throw new Error('A browser WASM build is required. Run npm run build:web.');
            const binary = new URL('mmm-js_bg.wasm', url);
            binary.searchParams.set('build', BUILD_TOKEN);
            const response = await fetch(binary, { cache: 'no-store' });
            if (!response.ok) throw new Error(`WASM download failed (${response.status}). Run npm run build:web, then reload.`);
            await module.default({ module_or_path: response });
            module.init_panic_hook();
            if (!module.CompressionInput?.prototype.validate_config) throw new Error('Rebuild the WASM module to enable file-aware input validation.');
            wasm = module;
            return;
        } catch (error) { failure = error; }
    }
    throw Object.assign(new Error(failure?.message || 'Could not load compression engine.'), { code: 'E_ENGINE_LOAD', hint: 'Run npm run build:web and npm run serve, then retry the engine.' });
}

function checkSize(size) {
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_INPUT_BYTES) {
        throw Object.assign(new Error(size === 0 ? 'The file is empty.' : 'This file exceeds the 200 MiB input limit.'), { code: 'E_INPUT_SIZE', hint: 'Choose a nonempty file at or below 200 MiB.' });
    }
}

async function fetchInput(path) {
    // Sample sources must be local to this bench, never arbitrary remote URLs.
    const url = new URL(path, import.meta.url);
    if (url.origin !== location.origin) throw new Error('Sample media must use the same origin as this workspace.');
    const response = await fetch(url, { mode: 'same-origin', redirect: 'error' });
    if (!response.ok) throw Object.assign(new Error(`Sample download failed (${response.status} ${response.statusText}).`), { code: 'E_SAMPLE_LOAD', hint: 'Choose a local file, or add this sample to the project sample folder.' });
    // A compressed HTTP response advertises the wire size, not its decoded size.
    const length = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length'));
    if (length > MAX_INPUT_BYTES) {
        await response.body?.cancel().catch(() => {});
        checkSize(length);
    }
    return { stream: response.body, size: Number.isSafeInteger(length) && length > 0 ? length : undefined };
}

function trackRead(total, detail, buffer) {
    let size = 0, lastUpdate = 0;
    stage('read', 'Reading file', detail, { completed: 0, total, unit: 'bytes' });
    return chunk => {
        if (!chunk.byteLength) return;
        size += chunk.byteLength;
        checkSize(size);
        buffer?.append(chunk);
        if (performance.now() - lastUpdate >= 100) {
            stage('read', 'Reading file', detail, { completed: size, total, unit: 'bytes' });
            lastUpdate = performance.now();
        }
    };
}

function releaseInput() {
    input?.buffer.free();
    input = null;
}

async function readInput(source) {
    if (input?.key === source.key) return input;
    releaseInput();
    let file = source.file;
    let buffer;
    try {
        if (!(file instanceof Blob)) {
            if (!source.path) throw new Error('No input file was supplied.');
            const { stream, size } = await fetchInput(source.path);
            if (!stream) throw Object.assign(new Error('The sample has no content.'), { code: 'E_SAMPLE_LOAD' });
            // Feed known-length samples into WASM as they arrive. Keep the browser's
            // Blob for preview or fallback without retaining a JS array of chunks.
            if (size) {
                try { buffer = new wasm.CompressionInput(size); }
                catch (error) { await stream.cancel().catch(() => {}); throw error; }
            }
            const append = trackRead(size, 'Loading the local example.', buffer);
            file = await new Response(stream.pipeThrough(new TransformStream({
                transform(chunk, controller) { append(chunk); controller.enqueue(chunk); }
            }))).blob();
        }
        checkSize(file.size);
        if (!buffer) {
            buffer = new wasm.CompressionInput(file.size);
            const write = trackRead(file.size, 'Reading directly into the compression engine.', buffer);
            await file.stream().pipeTo(new WritableStream({ write }));
        }
        stage('read', 'File read', 'Source bytes are ready.', { completed: file.size, total: file.size, unit: 'bytes' });
        stage('analyze', 'Reading file details', 'Checking format and available metadata.');
        let analysis;
        try {
            analysis = buffer.analyze();
        } catch (error) {
            // Let the user explicitly archive unreadable media without claiming a successful decode.
            if (error?.code !== 'E_DECODE_FAILED') throw error;
            analysis = { format: 'bin', mime: 'application/octet-stream', size: file.size, outputFormats: ['gz', 'zip'], decodeError: error.message };
        }
        input = { key: source.key, file, buffer, analysis };
        return input;
    } catch (error) {
        buffer?.free();
        throw error;
    }
}

async function loadFFmpeg() {
    if (ffmpeg?.loaded && globalThis.__ffmpeg__?.isAvailable()) return;
    ffmpeg?.terminate();
    ffmpeg = null;
    stage('media-engine', 'Loading audio/video engine', 'The optional engine is downloaded once per worker.');
    send('ffmpeg', { status: 'loading' });
    let instance;
    let timer;
    let expired = false;
    try {
        const loaded = (async () => {
            const [{ FFmpeg }, bridge] = await Promise.all([import('./ffmpeg/index.js'), import('./ffmpeg_bridge.js')]);
            if (expired) throw new Error('Audio/video engine loading was cancelled.');
            instance = new FFmpeg();
            await instance.load({ coreURL: new URL('./ffmpeg/ffmpeg-core.js', import.meta.url).href, wasmURL: new URL('./ffmpeg/ffmpeg-core.wasm', import.meta.url).href });
            if (expired) { instance.terminate(); throw new Error('Audio/video engine loading was cancelled.'); }
            await bridge.initialize(instance);
            return instance;
        })();
        ffmpeg = await Promise.race([loaded, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('The audio/video engine took longer than 90 seconds to load.')); }, 90_000); })]);
        send('ffmpeg', { status: 'ready' });
    } catch (error) {
        expired = true;
        instance?.terminate();
        send('ffmpeg', { status: 'error' });
        throw Object.assign(new Error(error?.message || 'Audio/video engine could not load.'), { code: 'E_FFMPEG_LOAD', hint: 'Run npm install and npm run serve, then retry. Images other than AVIF and HEIC can run without this engine.' });
    } finally { clearTimeout(timer); }
}

self.onmessage = async ({ data: message }) => {
    if (activeId !== null) { postMessage({ id: message.id, type: 'error', error: { code: 'E_BUSY', message: 'The engine is already processing a file.' } }); return; }
    if (message.action === 'release') {
        if (input && message.keys.includes(input.key)) releaseInput();
        return;
    }
    activeId = message.id;
    let result;
    try {
        await initialize();
        if (message.action === 'init') {
            send('result', { value: { version: wasm.get_version(), formats: wasm.get_supported_formats() } });
        } else {
            const source = await readInput(message.source);
            if (message.action === 'analyze') {
                send('result', { value: { analysis: source.analysis, blob: message.preview && message.source.path ? source.file.slice(0, source.file.size, source.analysis.mime) : undefined } });
            } else if (message.action === 'compress') {
                const configJson = JSON.stringify(message.config);
                stage('validate', 'Checking settings', 'Validating compression settings before encoding.');
                const validation = JSON.parse(source.buffer.validate_config(configJson));
                if (!validation.valid) {
                    const first = validation.errors[0];
                    throw Object.assign(new Error(validation.errors.map(error => `${error.field}: ${error.message}`).join('; ')), { code: 'E_INVALID_CONFIG', field: first?.field, hint: 'Correct the indicated setting, then retry. Your original file is unchanged.' });
                }
                const target = message.config.output_format;
                const archive = target === 'gz' || target === 'gzip' || target === 'zip';
                if (!archive && (target === 'avif' || source.analysis.requiresFFmpeg)) await loadFFmpeg();
                stage('encode', 'Compressing file', 'Encoding the selected output. Detailed stages appear when the encoder reports them.');
                const started = performance.now();
                let lastMediaUpdate = 0;
                const onMediaProgress = event => {
                    if (performance.now() - lastMediaUpdate < 150) return;
                    const seconds = Number(event.time) / 1_000_000;
                    if (!Number.isFinite(seconds) || seconds < 0) return;
                    lastMediaUpdate = performance.now();
                    stage('encode-media', 'Encoding audio/video', `Encoder timestamp: ${seconds.toFixed(1)} seconds. Trimming and stream-copy operations can change timestamps; no overall percentage is available.`);
                };
                const mediaEngine = ffmpeg;
                mediaEngine?.on('progress', onMediaProgress);
                input = null; // compress consumes the WASM allocation, including on rejection.
                try { result = await source.buffer.compress(configJson); }
                finally { mediaEngine?.off('progress', onMediaProgress); }
                stage('transfer', 'Preparing result', 'The size check is complete. Transferring the result to the comparison view.');
                const stats = { ...JSON.parse(result.stats_json()), warnings: result.warnings, unchanged: result.unchanged, elapsed_ms: performance.now() - started };
                // Snapshot the output off the UI thread. Unchanged files already
                // have an immutable Blob and never need a copy back from WASM.
                let blob = source.file;
                if (!stats.unchanged) {
                    const owned = result;
                    result = null;
                    blob = new Blob([owned.into_data()]);
                }
                send('result', { value: { stats, blob } });
            } else throw new Error(`Unknown action: ${message.action}`);
        }
    } catch (error) { send('error', { error: serializeError(error) }); }
    finally { result?.free(); activeId = null; }
};
