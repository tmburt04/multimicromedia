/** A local compression studio. WASM and file reads live in compression_worker.js. */
import { createComparison } from './comparison.js';
import { downloadBlob, downloadResults, safeName } from './downloads.js';

const $ = id => document.getElementById(id);
const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_RETAINED_OUTPUT_BYTES = 200 * 1024 * 1024;
const BUILD_TOKEN = Date.now().toString(36);
const comparison = createComparison();
const pending = new Map();
const samples = [];
let worker;
let enginePromise;
let ready = false;
const formats = new Map();
let requestId = 0;
let fileId = 0;
let selected;
let output;
let operation;
let queue = [];
let selectionVersion = 0;
const checkedFiles = new Set();
let downloading = false;

const itemFor = source => queue.find(item => item.source.key === source?.key);
const archiveLabels = new Map([['gz', 'Gzip'], ['zip', 'ZIP']]);

function setHidden(id, hidden) { $(id).classList.toggle('hidden', hidden); }
function text(id, value) { $(id).textContent = value; }
function bytes(value) {
    if (!value) return '0 B';
    const power = Math.min(3, Math.floor(Math.log(value) / Math.log(1024)));
    return `${Number((value / 1024 ** power).toFixed(power ? 2 : 0))} ${['B', 'KiB', 'MiB', 'GiB'][power]}`;
}
const duration = ms => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
const abortError = () => Object.assign(new Error('Processing cancelled.'), { name: 'AbortError', code: 'E_CANCELLED' });
function showNotice(title, message, error, info = false) {
    $('notice').className = `notice${info ? ' info' : ''}`;
    text('notice-title', title);
    text('notice-message', message);
    setHidden('notice-details', !error);
    $('notice-details').open = false;
    text('notice-code', error ? JSON.stringify({ code: error.code, message: error.message, field: error.field, recoverable: error.recoverable }, null, 2) : '');
}
function reportError(title, error) {
    const fallback = /memory|allocation|unreachable/i.test(error?.message || '')
        ? 'The browser could not allocate enough working memory. Close memory-heavy tabs, or use a smaller source file. The original is unchanged.'
        : 'Check the source and selected settings, then try again. Your original file is unchanged.';
    showNotice(title, `${error?.message || String(error)} ${error?.hint || fallback}`, error);
}
function engineState(state) {
    ready = state === 'ready';
    $('wasm-status').className = `status-dot ${state === 'loading' ? 'loading' : ready ? 'ready' : ''}`;
    text('wasm-status-text', ready ? 'Engine ready' : state === 'idle' ? 'Engine idle' : state === 'loading' ? 'Starting engine' : 'Engine unavailable');
    setHidden('retry-engine', state !== 'error');
    updateButtons();
}
function resetEngine(error = abortError()) {
    worker?.terminate();
    worker = null;
    enginePromise = null;
    ready = false;
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
    text('ffmpeg-status-text', 'Audio/video engine loads when needed');
}
function rawRequest(action, payload = {}, timeoutMs = 600_000) {
    const id = ++requestId;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            const error = Object.assign(new Error(`${action === 'init' ? 'The engine' : 'This operation'} exceeded its time limit.`), { code: 'E_TIMEOUT', hint: 'The worker was stopped. Retry, choose faster PNG effort, or use a smaller source.' });
            resetEngine(error);
            engineState('error');
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try { worker.postMessage({ id, action, ...payload }); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
}
async function ensureEngine() {
    if (enginePromise) return enginePromise;
    engineState('loading');
    const url = new URL('./compression_worker.js', import.meta.url);
    url.searchParams.set('build', BUILD_TOKEN);
    let instance;
    try { instance = new Worker(url, { type: 'module', name: 'multimicromedia-compression' }); }
    catch (error) { engineState('error'); throw error; }
    worker = instance;
    enginePromise = (async () => {
        instance.onmessage = ({ data }) => {
            if (instance !== worker) return;
            const job = pending.get(data.id);
            if (!job) return;
            if (data.type === 'stage') {
                updateProgress(data);
                return;
            }
            if (data.type === 'ffmpeg') {
                text('ffmpeg-status-text', data.status === 'ready' ? 'Audio/video engine ready' : data.status === 'loading' ? 'Loading audio/video engine…' : 'Audio/video engine needs a retry');
                return;
            }
            pending.delete(data.id);
            clearTimeout(job.timer);
            if (data.type === 'error') {
                job.reject(data.error);
                if (data.error?.fatal) { resetEngine(); engineState('error'); }
            } else job.resolve(data.value);
        };
        instance.onerror = event => {
            event.preventDefault();
            if (instance !== worker) return;
            const error = Object.assign(new Error(event.message || 'The compression worker stopped unexpectedly.'), { code: 'E_WORKER_CRASH', hint: 'Retry the engine to start with fresh memory. For large sources, close other tabs or use a smaller file.' });
            resetEngine(error);
            engineState('error');
        };
        instance.onmessageerror = () => {
            if (instance !== worker) return;
            resetEngine(Object.assign(new Error('The worker could not transfer its result.'), { code: 'E_WORKER_TRANSFER' }));
            engineState('error');
        };
        try {
            const info = await rawRequest('init', {}, 45_000);
            formats.clear();
            for (const format of Object.values(info.formats).flat()) formats.set(format.extension, format);
            text('version', `v${info.version}`);
            engineState('ready');
            return info;
        } catch (error) {
            if (instance === worker) { resetEngine(error); engineState('error'); }
            throw error;
        }
    })();
    return enginePromise;
}
async function request(action, payload, op) {
    await ensureEngine();
    if (op?.cancelled) throw abortError();
    return rawRequest(action, payload);
}
function beginOperation(kind) {
    const op = { kind, cancelled: false, started: performance.now(), stageStarted: performance.now(), stages: [] };
    operation = op;
    setHidden('notice', true);
    setHidden('processing', false);
    text('processing-stage', 'Preparing file');
    text('processing-file', kind === 'batch' ? 'Preparing files' : selected?.name || 'Preparing file');
    text('processing-detail', 'You can stop at any time.');
    text('processing-time', '0.0 s');
    $('operation-progress').removeAttribute('value');
    text('progress-value', 'Waiting for the engine');
    $('processing-phase-list')?.replaceChildren();
    op.timer = setInterval(() => {
        const now = performance.now();
        text('processing-time', `${duration(now - op.started)} elapsed · ${duration(now - op.stageStarted)} in this phase`);
    }, 250);
    updateButtons();
    return op;
}
function setActiveItem(op, item) {
    op.activeItem = item;
    text('processing-file', item.source.name);
}
function updateProgress(data) {
    text('processing-stage', data.stage);
    text('processing-detail', data.detail || 'Working on this phase.');
    const op = operation;
    if (op && op.stageKey !== data.stageKey) {
        op.stageKey = data.stageKey;
        op.stageStarted = performance.now();
        const previous = op.stages.at(-1);
        if (previous !== data.stage) {
            op.stages.push(data.stage);
            op.stages = op.stages.slice(-5);
            const list = $('processing-phase-list');
            if (list) {
                list.replaceChildren(...op.stages.map((label, index) => {
                    const node = document.createElement('li');
                    node.textContent = label;
                    if (index === op.stages.length - 1) node.setAttribute('aria-current', 'step');
                    return node;
                }));
            }
        }
    }
    const progress = $('operation-progress');
    const finite = Number.isFinite(data.completed) && Number.isFinite(data.total) && data.total > 0;
    if (finite) {
        const completed = Math.max(0, Math.min(data.completed, data.total));
        progress.max = data.total;
        progress.value = completed;
        const percent = Math.round(completed / data.total * 100);
        const amount = data.unit === 'bytes'
            ? `${bytes(completed)} / ${bytes(data.total)}`
            : `${Math.round(completed).toLocaleString()} / ${Math.round(data.total).toLocaleString()} ${data.unit || 'items'}`;
        text('progress-value', `${amount} · ${percent}% of this phase`);
        progress.setAttribute('aria-valuetext', `${data.stage}: ${percent}% of this phase`);
    } else {
        progress.removeAttribute('value');
        progress.removeAttribute('aria-valuetext');
        const mediaTime = data.unit === 'microseconds' && Number.isFinite(data.completed)
            ? `${(data.completed / 1_000_000).toFixed(1)} s of media encoded`
            : 'Phase progress unavailable';
        text('progress-value', mediaTime);
    }
    if (op?.activeItem) {
        op.activeItem.phase = data.stage;
        const state = document.querySelector(`[data-file-key="${CSS.escape(op.activeItem.source.key)}"] .row-status`);
        if (state) state.textContent = data.stage;
    }
}
function endOperation(op) {
    clearInterval(op.timer);
    if (operation !== op) return;
    operation = null;
    setHidden('processing', true);
    updateButtons();
}
function updateRowButtons(root, busy) {
    root.querySelectorAll('.row-select').forEach(button => { button.disabled = downloading || Boolean(operation && operation.kind !== 'batch'); });
    root.querySelectorAll('.row-actions button, .file-checkbox').forEach(control => { control.disabled = busy; });
    root.querySelectorAll('.row-compress').forEach(button => { button.disabled = busy || !ready; });
}
function updateButtons() {
    const busy = Boolean(operation) || downloading;
    $('compress-btn').disabled = busy || !selected?.analysis || !ready;
    $('run-all-btn').disabled = busy || !ready || !queue.length;
    $('config-form').disabled = busy;
    $('drop-zone').disabled = busy;
    $('file-input').disabled = busy;
    $('clear-results-btn').disabled = busy || !queue.length;
    $('add-samples-btn').disabled = busy || !samples.length;
    $('retry-engine').disabled = busy;
    document.querySelectorAll('.sample-button').forEach(button => { button.disabled = busy; });
    updateRowButtons(document, busy);
    if ($('add-files-empty')) $('add-files-empty').disabled = busy;
    $('export-batch-btn').disabled = busy || !queue.some(item => item.stats || item.error);
    $('download-btn').disabled = busy || !output;
    updateSelectionControls();
}

function updateSelectionControls(refreshRows = true) {
    const busy = Boolean(operation) || downloading;
    const chosen = queue.filter(item => checkedFiles.has(item.source.key));
    const available = chosen.filter(item => item.result).length;
    const allAvailable = queue.filter(item => item.result).length;
    const all = $('select-all-files');
    all.checked = queue.length > 0 && chosen.length === queue.length;
    all.indeterminate = chosen.length > 0 && chosen.length < queue.length;
    all.disabled = busy || !queue.length;
    text('selection-count', `${chosen.length} selected${chosen.length ? ` · ${available} ready to download` : ''}`);
    $('compress-selection-btn').disabled = busy || !ready || !chosen.length;
    $('download-selection-btn').disabled = busy || !available;
    $('download-all-btn').disabled = busy || !allAvailable;
    $('remove-selection-btn').disabled = busy || !chosen.length;
    $('clear-selection-btn').disabled = busy || !chosen.length;
    if (!downloading) {
        text('download-selection-btn', available ? `Download selected (${available})` : 'Download selected');
        text('download-all-btn', allAvailable ? `Download all (${allAvailable})` : 'Download all');
    }
    if (!refreshRows) return;
    for (const checkbox of document.querySelectorAll('.file-checkbox')) {
        checkbox.checked = checkedFiles.has(checkbox.dataset.fileKey);
        checkbox.disabled = busy;
        checkbox.closest('tr').classList.toggle('row-selected', checkbox.checked);
    }
}

function clearOutput() {
    output = null;
    comparison.clearOutput();
    setHidden('results-content', true);
    $('download-btn').disabled = true;
    $('copy-stats-btn').disabled = true;
    text('compressed-size-badge', '—');
    text('output-type', '');
    text('result-status', 'No result');
    $('result-status').classList.remove('success');
}
function sourcePayload(source) { return { key: source.key, file: source.file || source.previewBlob, path: source.path }; }
function restoreSettings(settings) {
    if (!settings) return;
    for (const [id, value] of Object.entries(settings)) {
        const control = $(id);
        if (!control) continue;
        if (control.type === 'checkbox') control.checked = Boolean(value);
        else if (control.tagName !== 'SELECT' || [...control.options].some(option => option.value === value)) control.value = value;
    }
    text('quality-value', $('quality').value);
    updateFormatHelp();
}
function renderSelected(item, changedRows = queue) {
    const source = item.source;
    if (!item.result) clearOutput();
    setHidden('compare-empty', false);
    setHidden('results-empty', true);
    setHidden('file-info', false);
    const analysis = source.analysis;
    text('selected-file-label', source.name);
    text('file-name', source.name);
    text('file-type', analysis ? analysis.format.toUpperCase() : item.error ? 'Could not read' : 'Awaiting analysis');
    text('file-size', analysis ? bytes(analysis.size) : source.file ? bytes(source.file.size) : 'Local sample');
    text('file-dimensions', analysis?.width && analysis.height ? `${analysis.width.toLocaleString()} × ${analysis.height.toLocaleString()}` : '');
    text('original-size-badge', analysis ? bytes(analysis.size) : source.file ? bytes(source.file.size) : '—');
    const blob = source.file || source.previewBlob;
    if (blob && analysis) {
        setHidden('compare-empty', true);
        comparison.setOriginal(blob, analysis.mime, analysis);
    }
    if (analysis) { updateFormatOptions(); restoreSettings(item.settings); }
    if (item.result) {
        setHidden('compare-empty', true);
        displayOutput(item.result);
    } else if (item.stats) {
        text('result-status', 'Result released');
        text('outcome-note', 'The saved output was released to keep memory bounded. Compress this file again to compare or download it.');
        setHidden('results-content', false);
        text('stats-savings', `${(item.stats.compression_ratio * 100).toFixed(1)}%`);
        text('stats-compressed', bytes(item.stats.compressed_size));
        text('stats-saved', bytes(item.stats.original_size - item.stats.compressed_size));
        text('stats-time', duration(item.stats.elapsed_ms));
    } else if (item.state === 'Processing') text('result-status', item.phase || 'Processing');
    if (item.error && !item.result) {
        text('result-status', 'Needs attention');
        reportError('Could not process this file', item.error);
    } else if (item.result && item.error) {
        text('result-status', 'Previous result · needs attention');
        $('result-status').classList.remove('success');
        text('outcome-note', `${$('outcome-note').textContent} Showing the previous successful output; the latest attempt failed.`);
        reportError('The latest attempt could not finish', item.error);
    } else if (item.result && ['Processing', 'Stopped'].includes(item.state)) {
        text('result-status', item.state === 'Processing' ? 'Processing · previous result' : 'Stopped · previous result');
        $('result-status').classList.remove('success');
    }
    renderQueue(changedRows);
}
async function selectFile(source) {
    if (downloading || (operation && operation.kind !== 'batch')) return false;
    const previous = itemFor(selected);
    if (previous?.source.analysis) previous.settings = readSettings();
    if (!itemFor(source)) addToQueue([source]);
    const item = itemFor(source);
    if (!item) return false;
    source = item.source;
    if (selected !== source) {
        if (selected) selected.previewBlob = null;
        comparison.reset();
    }
    selected = source;
    const version = ++selectionVersion;
    if (!item.settings) item.settings = readSettings();
    setHidden('notice', true);
    renderSelected(item);
    if (operation) return true; // A completed row can be inspected while the batch continues.
    if (source.analysis && (source.file || source.previewBlob)) return true;
    const op = beginOperation('analyze');
    setActiveItem(op, item);
    try {
        const result = await request('analyze', { source: sourcePayload(source), preview: true }, op);
        if (op.cancelled || version !== selectionVersion) return false;
        // Failed compression settings need a retry; successful input analysis
        // should not erase that diagnostic or a previously completed result.
        if (!source.analysis || item.error?.code === 'E_SAMPLE_LOAD') {
            item.error = null;
            if (item.state === 'Failed') item.state = 'Queued';
        }
        source.analysis = result.analysis;
        if (result.blob) source.previewBlob = result.blob;
        renderSelected(item);
        return true;
    } catch (error) {
        if (!op.cancelled) {
            item.error = error;
            item.state = 'Failed';
            text('file-type', 'Could not read');
            text('result-status', 'Needs attention');
            setHidden('compare-empty', false);
            setHidden('results-empty', false);
            text('selected-file-label', source.name);
            reportError('Could not open this file', error);
        }
        return false;
    } finally { endOperation(op); renderQueue(); }
}
async function inspectFile(source) {
    // Only an explicit list selection moves focus and the viewport. Background
    // completion and automatic file selection leave the reader's position alone.
    if (downloading || (operation && operation.kind !== 'batch')) return;
    await selectFile(source);
    if (selected?.key !== source.key) return;
    const heading = $('result-title');
    heading.focus({ preventScroll: true });
    heading.closest('.comparison-workspace')?.scrollIntoView({
        block: 'start',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
    });
}
function updateFormatOptions() {
    const analysis = selected.analysis;
    const control = $('output-format');
    const previous = control.value;
    const auto = analysis.decodeError ? 'Choose an output' : analysis.preserveOriginal ? 'Auto · keep original' : `Auto · ${analysis.defaultOutput.toUpperCase()}`;
    control.replaceChildren(new Option(auto, ''));
    const video = analysis.mime.startsWith('video/');
    for (const ext of analysis.outputFormats) {
        const format = formats.get(ext);
        if (!format?.canEncode) continue;
        const label = archiveLabels.has(ext) ? `${archiveLabels.get(ext)} · lossless archive` : ext.toUpperCase();
        const suffix = video && format.mime.startsWith('image/') ? ' · one frame'
            : video && format.mime.startsWith('audio/') ? ' · audio only' : '';
        control.add(new Option(label + suffix, ext));
    }
    if (analysis.outputFormats.includes(previous)) control.value = previous;
    updateFormatHelp();
}
function outputPlan(analysis, chosen) {
    const target = chosen || analysis?.defaultOutput;
    const mime = formats.get(target)?.mime || '';
    const video = analysis?.mime.startsWith('video/');
    const frame = video && mime.startsWith('image/');
    const archive = archiveLabels.has(target);
    const preserve = analysis?.preserveOriginal && !chosen;
    const resize = !preserve && target !== 'svg' && /^(image|video)\//.test(mime);
    const trim = !archive && (video || analysis?.mime.startsWith('audio/'));
    return { target, frame, archive, preserve, resize, trim };
}
function updateFormatHelp() {
    const analysis = selected?.analysis;
    const chosen = $('output-format').value;
    const { target, frame, archive, preserve, resize, trim } = outputPlan(analysis, chosen);
    const png = resize && target === 'png';
    setHidden('image-options', !resize);
    setHidden('png-options', !png);
    setHidden('png-detail-options', !png);
    setHidden('metadata-options', archive || preserve || !target);
    setHidden('audio-video-options', !trim);
    setHidden('trim-end-group', frame);
    setHidden('bitrate-group', frame);
    text('trim-label', frame ? 'Frame position' : 'Audio & trim');
    const gzipSource = analysis?.format === 'gz' && target === 'gz';
    const effort = archive || target === 'tiff';
    setHidden('quality-options', !target || preserve || gzipSource ||
        (formats.get(target)?.mime.startsWith('image/') && !['jpg', 'avif', 'tiff'].includes(target)) ||
        ['wav', 'aiff', 'au', 'caf', 'flac', 'wv', 'tta'].includes(target));
    text('quality-label', effort ? 'Compression effort' : 'Quality');
    text('quality-low', effort ? 'Faster' : 'Smaller file');
    text('quality-high', effort ? 'More effort' : 'More detail');
    $('png-colors').disabled = $('png-mode').value === 'lossless';
    text('png-help', $('png-mode').value === 'lossless' ? 'Keeps pixel samples unless you resize.' : 'Fewer colors can save space but change gradients and transparency.');
    const help = {
        gz: 'Gzip preserves every byte, including metadata. Extract the .gz file to recover the original.',
        zip: 'ZIP stores one file with its name and metadata. Extract the archive to recover the original.',
        tiff: 'Lossless TIFF uses compressed strips and keeps the sample depth.',
        ico: 'Icons must fit within 256 × 256 pixels. Set both resize dimensions to 256 and choose Fit.',
        webp: 'Lossless WebP uses 8-bit samples.',
        jpg: 'Lossy JPEG composites transparency over white.',
        avif: 'Lossy AVIF requires libaom in the media engine. Use PNG or WebP for transparency.',
        pgm: 'PGM converts the image to grayscale.',
        svg: 'Optimize the SVG without rasterizing it.',
        gif: 'GIF uses a limited palette and one transparent color.'
    };
    let note = help[target] || 'The original is kept if the selected output would be larger.';
    if (frame) note = `Save one frame at Start (default 0 ms), without audio. ${note}`;
    if (gzipSource) note = 'Already gzip-compressed. The original will be returned.';
    else if (preserve) note = 'Auto keeps the complete file. Choose gzip or ZIP to compress it without losing content.';
    else if (analysis?.decodeError && !archive) note = `${analysis.decodeError} Choose gzip or ZIP to archive the original bytes.`;
    text('format-help', note);
}
function settingsSnapshot() {
    for (const control of $('config-form').querySelectorAll('input[type=number]')) {
        if (control.closest('.hidden')) continue;
        if (!control.checkValidity()) { control.reportValidity(); throw Object.assign(new Error(`Check the value for ${document.querySelector(`label[for="${control.id}"]`)?.textContent || control.id}.`), { code: 'E_INVALID_CONFIG' }); }
    }
    return readSettings();
}
function readSettings() {
    // Hidden values from a previous selection must not silently transform a mixed batch.
    const settings = {};
    for (const control of $('config-form').querySelectorAll('input, select')) {
        const hidden = control.closest('.hidden');
        if (control.type === 'checkbox') settings[control.id] = hidden ? control.defaultChecked : control.checked;
        else if (!hidden) settings[control.id] = control.value;
        else if (control.options) settings[control.id] = ([...control.options].find(option => option.defaultSelected) || control.options[0]).value;
        else settings[control.id] = control.defaultValue;
    }
    return settings;
}
function buildConfig(settings, { analysis, name }) {
    const chosen = settings['output-format'];
    if (analysis.decodeError && !archiveLabels.has(chosen)) throw Object.assign(new Error(analysis.decodeError), { code: 'E_DECODE_FAILED', hint: 'Choose gzip or ZIP to archive the original bytes.' });
    if (chosen && !analysis.outputFormats.includes(chosen)) throw Object.assign(new Error(`${analysis.format.toUpperCase()} cannot be converted to ${chosen.toUpperCase()}.`), { code: 'E_INVALID_CONFIG', hint: 'Use Auto for mixed batches or choose an archive.' });
    const config = { quality: Number(settings.quality) };
    if (chosen) config.output_format = chosen;
    if (chosen === 'zip') config.zip_name = safeName(name);
    const { target, frame, archive, preserve, resize, trim } = outputPlan(analysis, chosen);
    if (archive || preserve) return config;
    config.preserve_metadata = settings['preserve-metadata'];
    if (target === 'png') {
        config.png = { quantize: settings['png-mode'] === 'quantize', max_colors: Number(settings['png-colors']), compression_level: Number(settings['png-effort']) };
    }
    if (resize && (settings['resize-width'] || settings['resize-height'])) {
        config.resize = { width: settings['resize-width'] ? Number(settings['resize-width']) : null, height: settings['resize-height'] ? Number(settings['resize-height']) : null, mode: settings['resize-mode'], preserve_aspect: settings['resize-mode'] !== 'exact' };
    }
    if (trim) {
        const end = !frame && settings['trim-end'];
        if (settings['trim-start'] || end) config.trim = { start_ms: settings['trim-start'] ? Number(settings['trim-start']) : null, end_ms: end ? Number(end) : null };
        if (!frame && settings['audio-bitrate']) config.ffmpeg = { audio_bitrate: settings['audio-bitrate'] };
    }
    return config;
}
function makeOutput(result, source, config) {
    const { stats } = result;
    const ext = stats.format_out;
    const type = formats.get(ext)?.mime || 'application/octet-stream';
    const blob = result.blob.slice(0, result.blob.size, type);
    const name = stats.unchanged ? source.name : archiveLabels.has(ext) ? `${source.name}.${ext}`
        : `${source.name.replace(/\.[^.]+$/, '')}_compressed.${ext}`;
    return { blob, stats, name, source: source.name, config };
}
function displayOutput(result) {
    output = result;
    const { stats, blob } = result;
    comparison.setOutput(blob, blob.type, stats.unchanged);
    text('compressed-size-badge', bytes(stats.compressed_size));
    text('output-type', stats.format_out);
    text('stats-savings', `${(stats.compression_ratio * 100).toFixed(1)}%`);
    text('stats-compressed', bytes(stats.compressed_size));
    text('stats-saved', bytes(stats.original_size - stats.compressed_size));
    text('stats-time', duration(stats.elapsed_ms));
    text('savings-label', stats.unchanged ? 'Original retained' : 'Saved');
    text('result-status', stats.unchanged ? 'Unchanged' : stats.compressed_size < stats.original_size ? 'Compressed' : 'Same size · changed');
    $('result-status').classList.toggle('success', !stats.unchanged);
    const requested = result.config.output_format;
    const target = requested === 'jpeg' ? 'jpg' : requested;
    let note = stats.unchanged ? 'The original file was retained.' : archiveLabels.has(stats.format_out)
        ? `Lossless ${archiveLabels.get(stats.format_out)}. Extract the download to recover the original file.`
        : `Returned ${stats.format_out.toUpperCase()} · ${bytes(stats.original_size - stats.compressed_size)} saved.`;
    if (stats.warnings?.length) note += ` ${stats.warnings.join(' ')}`;
    if (target && target !== stats.format_out) note += ` Requested ${requested.toUpperCase()}; returned ${stats.format_out.toUpperCase()}.`;
    if (!stats.unchanged && stats.format_out === 'png' && result.config.png?.quantize) note += ` Color reduction was allowed, up to ${result.config.png.max_colors} colors.`;
    text('outcome-note', note);
    setHidden('results-content', false);
    $('download-btn').disabled = Boolean(operation) || downloading;
    $('copy-stats-btn').disabled = false;
}
async function compressSelected() {
    if (operation || downloading || !selected?.analysis) return;
    if (!itemFor(selected)) addToQueue([selected]);
    let settings;
    try { settings = settingsSnapshot(); } catch (error) { reportError('Check your settings', error); return; }
    const source = selected;
    const item = itemFor(source);
    if (!item) return;
    item.settings = settings;
    item.error = null;
    item.state = 'Processing';
    const op = beginOperation('compress');
    setActiveItem(op, item);
    clearOutput();
    text('result-status', 'Processing');
    renderQueue();
    try {
        const config = buildConfig(settings, source);
        item.config = config;
        const result = await request('compress', { source: sourcePayload(source), config }, op);
        if (!op.cancelled) {
            item.stats = result.stats;
            item.state = result.stats.unchanged ? 'Unchanged' : 'Complete';
            retainBatchOutput(item, makeOutput(result, source, config));
            renderSelected(item);
        }
    } catch (error) {
        item.state = op.cancelled ? 'Stopped' : 'Failed';
        if (!op.cancelled) item.error = error;
        if (item.result) displayOutput(item.result);
        text('result-status', op.cancelled ? 'Stopped' : 'Needs attention');
        if (!op.cancelled) reportError('Compression could not finish', error);
    } finally { endOperation(op); renderQueue(); updateBatchSummary(); }
}

function addToQueue(sources) {
    for (const source of sources) {
        if (itemFor(source)) continue;
        if (queue.length >= 200) {
            showNotice('File limit reached', 'The list holds up to 200 files. Clear it before adding more.', null, true);
            break;
        }
        queue.push({ source, state: 'Queued', settings: null, result: null, stats: null, error: null });
    }
    renderQueue();
    updateBatchSummary();
}
function renderQueue(changedRows = queue) {
    text('queue-count', queue.length);
    const body = $('dashboard-tbody');
    // The batch owns the list until it finishes. Keep all other rows (including
    // their focus and event handlers) intact while a file changes state.
    if (changedRows === queue) body.replaceChildren();
    if (!queue.length) {
        const row = body.insertRow();
        const cell = row.insertCell();
        cell.colSpan = 8;
        cell.className = 'table-empty';
        cell.textContent = 'Add files to inspect them here. Check files to take actions, or click a filename to compare.';
        updateButtons();
        return;
    }
    for (const item of changedRows) {
        const source = item.source;
        const index = changedRows === queue ? -1 : queue.indexOf(item);
        if (index >= 0) body.deleteRow(index);
        const row = body.insertRow(index);
        row.dataset.fileKey = source.key;
        row.classList.toggle('row-preview', source.key === selected?.key);
        row.classList.toggle('row-selected', checkedFiles.has(source.key));
        const selectionCell = row.insertCell();
        selectionCell.className = 'row-select-cell';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'file-checkbox';
        checkbox.dataset.fileKey = source.key;
        checkbox.setAttribute('aria-label', `Select ${source.name}`);
        checkbox.checked = checkedFiles.has(source.key);
        checkbox.onchange = () => {
            if (checkbox.checked) checkedFiles.add(source.key);
            else checkedFiles.delete(source.key);
            updateSelectionControls();
        };
        selectionCell.append(checkbox);
        const nameCell = row.insertCell();
        const name = document.createElement('button');
        name.type = 'button';
        name.className = 'row-name row-select text-button';
        name.textContent = source.name;
        name.title = `Compare ${source.name}`;
        name.disabled = downloading || Boolean(operation && operation.kind !== 'batch');
        if (source.key === selected?.key) name.setAttribute('aria-current', 'true');
        name.onclick = () => inspectFile(source);
        nameCell.append(name);
        const dimensions = document.createElement('span');
        dimensions.className = 'row-dimensions';
        dimensions.textContent = source.analysis?.width && source.analysis.height
            ? `${source.analysis.width.toLocaleString()} × ${source.analysis.height.toLocaleString()} px${source.analysis.isAnimated ? ' · animated' : ''}`
            : source.analysis?.mime?.startsWith('audio/') ? 'Audio' : source.analysis?.mime?.startsWith('video/') ? 'Video' : source.analysis ? 'File' : 'Not analyzed';
        nameCell.append(dimensions);
        const status = document.createElement('span');
        status.className = `row-status ${item.state === 'Processing' ? 'processing' : item.error ? 'failed' : item.stats ? 'done' : ''}`;
        status.textContent = item.state === 'Processing' ? item.phase || 'Processing'
            : item.error ? `${item.error.message || item.error}${item.error.hint ? ` ${item.error.hint}` : ''}`
            : item.state === 'Queued' || item.state === 'Stopped' ? item.state
            : item.stats ? item.stats.unchanged ? 'Original retained' : 'Complete' : item.state;
        nameCell.append(status);
        const formatIn = source.analysis?.format?.toUpperCase();
        row.insertCell().textContent = item.stats ? `${item.stats.format_in.toUpperCase()} → ${item.stats.format_out.toUpperCase()}` : formatIn || '—';
        row.insertCell().textContent = item.stats ? bytes(item.stats.original_size) : source.analysis ? bytes(source.analysis.size) : source.file ? bytes(source.file.size) : '—';
        row.insertCell().textContent = item.stats ? bytes(item.stats.compressed_size) : '—';
        row.insertCell().textContent = item.stats ? `${(item.stats.compression_ratio * 100).toFixed(1)}%` : '—';
        row.insertCell().textContent = item.stats ? duration(item.stats.elapsed_ms) : '—';
        const action = document.createElement('div');
        action.className = 'row-actions';
        row.insertCell().append(action);
        const compress = document.createElement('button');
        compress.type = 'button';
        compress.className = 'row-compress text-button';
        compress.textContent = item.stats ? 'Recompress' : item.error ? 'Retry' : 'Compress';
        compress.setAttribute('aria-label', `${compress.textContent} ${source.name}`);
        compress.onclick = async () => {
            if (operation || downloading) return;
            const opened = await selectFile(source);
            if (opened && selected?.key === source.key && selected.analysis) await compressSelected();
        };
        action.append(compress);
        if (item.result) {
            const download = document.createElement('button');
            download.type = 'button';
            download.className = 'row-download text-button';
            download.textContent = 'Download';
            download.setAttribute('aria-label', `Download ${source.name}`);
            download.onclick = () => downloadItems([item], download);
            action.append(download);
        } else if (item.stats) {
            const expired = document.createElement('span');
            expired.className = 'row-status';
            expired.textContent = 'Output released';
            expired.title = 'Compress this file again to compare or download its output.';
            action.append(expired);
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'row-remove text-button';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', `Remove ${source.name} from list`);
        remove.onclick = () => removeItems([item]);
        action.append(remove);
        row.onclick = event => {
            if (!event.target.closest('button,a,input,select')) inspectFile(source);
        };
        if (changedRows !== queue) updateRowButtons(row, Boolean(operation) || downloading);
    }
    if (changedRows === queue) updateButtons();
    else updateSelectionControls(false);
}
function retainBatchOutput(item, result) {
    const changedRows = [item];
    item.result = result;
    let retained = queue.reduce((sum, row) => sum + (row.result?.blob.size || 0), 0);
    for (const previous of queue) {
        if (retained <= MAX_RETAINED_OUTPUT_BYTES) break;
        if (previous === item || !previous.result) continue;
        retained -= previous.result.blob.size;
        if (output === previous.result) clearOutput();
        previous.result = null;
        changedRows.push(previous);
    }
    return changedRows;
}
function updateBatchSummary() {
    const completed = queue.filter(item => item.state === 'Complete' || item.state === 'Unchanged');
    const failed = queue.filter(item => item.error).length;
    const unchanged = completed.filter(item => item.stats.unchanged).length;
    const input = completed.reduce((sum, item) => sum + item.stats.original_size, 0);
    const outputBytes = completed.reduce((sum, item) => sum + item.stats.compressed_size, 0);
    text('batch-summary', `${completed.length}/${queue.length} completed · ${failed} failed · ${unchanged} unchanged · ${bytes(input - outputBytes)} saved across completed files. Downloads retained up to 200 MiB.`);
}
async function runBatch(items = queue) {
    if (operation || downloading || !items.length) return;
    const targets = [...items];
    let settings;
    try { settings = settingsSnapshot(); } catch (error) { reportError('Check your settings', error); return; }
    const op = beginOperation('batch');
    for (const item of targets) { item.error = null; item.state = 'Queued'; item.phase = ''; }
    renderQueue();
    setHidden('batch-progress', false);
    $('batch-progress-bar').max = targets.length;
    $('batch-progress-bar').value = 0;
    let completed = 0;
    try {
        for (const item of targets) {
            if (op.cancelled) break;
            setActiveItem(op, item);
            item.settings = { ...settings };
            text('batch-progress-text', item.source.name);
            text('batch-progress-count', `${completed} / ${targets.length}`);
            item.state = 'Processing';
            item.phase = 'Reading file';
            renderQueue([item]);
            try {
                const loaded = await request('analyze', {
                    source: sourcePayload(item.source),
                    preview: selected === item.source && !item.source.file && !item.source.previewBlob
                }, op);
                item.source.analysis = loaded.analysis;
                if (loaded.blob && selected === item.source) item.source.previewBlob = loaded.blob;
                if (selected === item.source) {
                    renderSelected(item, [item]);
                    text('result-status', 'Processing');
                } else renderQueue([item]);
                const config = buildConfig(settings, item.source);
                item.config = config;
                const result = await request('compress', { source: sourcePayload(item.source), config }, op);
                if (op.cancelled) { item.state = 'Stopped'; break; }
                item.stats = result.stats;
                item.state = result.stats.unchanged ? 'Unchanged' : 'Complete';
                const changedRows = retainBatchOutput(item, makeOutput(result, item.source, config));
                const focused = itemFor(selected);
                if (changedRows.includes(focused)) renderSelected(focused, changedRows);
                else renderQueue(changedRows);
            } catch (error) {
                if (op.cancelled) { item.state = 'Stopped'; break; }
                item.error = error;
                item.state = 'Failed';
                if (selected === item.source) {
                    if (item.result) displayOutput(item.result);
                    text('result-status', 'Needs attention');
                    reportError('This file could not finish', error);
                }
                renderQueue([item]);
            }
            completed++;
            $('batch-progress-bar').value = completed;
            text('batch-progress-count', `${completed} / ${targets.length}`);
            updateBatchSummary();
        }
    } finally {
        for (const item of targets) if (op.cancelled && ['Queued', 'Processing'].includes(item.state)) item.state = 'Stopped';
        text('batch-progress-text', op.cancelled ? 'Batch stopped' : 'Batch finished');
        renderQueue(); updateBatchSummary(); endOperation(op);
        // Selecting a sample during a busy job never sends a competing worker
        // request. Recover its original preview once the serialized batch ends.
        if (!op.cancelled && selected && !itemFor(selected)?.error &&
            (!selected.analysis || (!selected.file && !selected.previewBlob))) await selectFile(selected);
    }
}
function cancel() {
    if (!operation) return;
    operation.cancelled = true;
    resetEngine();
    showNotice('Processing stopped', 'The active worker was terminated. Completed batch results and your original files are still available.', null, true);
    // Restart only after the old operation settles; no delayed results can replace the UI.
    setTimeout(() => ensureEngine().catch(error => reportError('Engine could not restart', error)), 0);
}
async function downloadItems(items, button) {
    if (operation || downloading) return;
    const results = items.filter(item => item.result).map(item => item.result);
    if (!results.length) return;
    const unavailable = items.length - results.length;
    const label = button.textContent;
    downloading = true;
    setHidden('notice', true);
    updateButtons();
    try {
        const result = await downloadResults(results, (done, total) => {
            button.textContent = `Preparing download${total ? ` · ${Math.round(done / total * 100)}%` : ''}`;
        });
        showNotice('Download started', `${result.count} ${result.count === 1 ? 'result' : 'results'} in ${result.name}.${unavailable ? ` ${unavailable} ${unavailable === 1 ? 'file has' : 'files have'} no available result and ${unavailable === 1 ? 'was' : 'were'} not included. Compress those files to download them.` : ''}`, null, true);
    } catch (error) { reportError('Could not prepare the download', error); }
    finally {
        downloading = false;
        button.textContent = label;
        updateButtons();
    }
}
function resetPreview() {
    selected = null;
    selectionVersion++;
    comparison.reset();
    clearOutput();
    setHidden('file-info', true);
    setHidden('compare-empty', false);
    setHidden('results-empty', false);
    text('selected-file-label', 'Select a file from the list');
    text('original-size-badge', '—');
    text('compare-dimensions-note', 'Drag the divider to compare the original on the left with the result on the right.');
}
async function removeItems(items) {
    if (operation || downloading || !items.length) return;
    const removed = new Set(items.map(item => item.source.key));
    const removedPreview = removed.has(selected?.key);
    const previousIndex = queue.findIndex(item => item.source.key === selected?.key);
    for (const item of items) {
        checkedFiles.delete(item.source.key);
        item.source.previewBlob = null;
        item.result = null;
    }
    queue = queue.filter(item => !removed.has(item.source.key));
    if (removedPreview) resetPreview();
    // WASM can reuse freed allocations but cannot shrink its linear memory.
    // Clearing the queue releases the high-water mark and any cached input.
    if (!queue.length && ready) {
        resetEngine();
        engineState('idle');
    } else if (ready) worker.postMessage({ action: 'release', keys: [...removed] });
    setHidden('batch-progress', true);
    setHidden('notice', true);
    renderQueue();
    if (queue.length) updateBatchSummary();
    else text('batch-summary', 'Files are processed one at a time to keep memory use manageable.');
    updateButtons();
    if (removedPreview && queue.length) await selectFile(queue[Math.min(Math.max(previousIndex, 0), queue.length - 1)].source);
    (queue.length ? $('select-all-files') : $('drop-zone')).focus({ preventScroll: true });
}
async function acceptFiles(files) {
    if (operation || downloading) return;
    const sources = [];
    const rejected = [];
    for (const file of files) {
        if (!file.size || file.size > MAX_INPUT_BYTES) rejected.push(file.name);
        else sources.push({ key: `local-${++fileId}`, name: file.name, file });
    }
    addToQueue(sources);
    if (sources.length) await selectFile(sources[0]);
    if (rejected.length) showNotice('Some files could not be added', `${rejected.join(', ')}: each file must be nonempty and at most 200 MiB.`);
}
function addSampleGroup(title, entries) {
    const group = document.createElement('details'); group.className = 'sample-category';
    const summary = document.createElement('summary'); summary.textContent = `${title} · ${entries.length}`; group.append(summary);
    const list = document.createElement('div'); list.className = 'sample-list';
    const credits = new Map();
    for (const source of entries) {
        samples.push(source);
        const button = document.createElement('button'); button.type = 'button'; button.className = 'sample-button'; button.textContent = source.label || source.name; button.disabled = Boolean(operation); button.onclick = () => selectFile(source); list.append(button);
        if (source.credit && source.page?.startsWith('https://')) {
            button.title = `${source.credit} · ${source.license}`;
            credits.set(`${source.credit} ${source.page}`, source);
        }
    }
    group.append(list);
    if (credits.size) {
        const credit = document.createElement('p'); credit.className = 'sample-credit'; credit.append('Sources: ');
        for (const source of credits.values()) {
            const link = document.createElement('a');
            link.textContent = source.credit; link.href = source.page; link.title = source.license;
            link.target = '_blank'; link.rel = 'noopener noreferrer'; credit.append(link, ' ');
        }
        group.append(credit);
    }
    $('testdata-content').append(group);
}
async function loadSamples() {
    try {
        const response = await fetch('./samples/manifest.json');
        if (response.ok) {
            const manifest = await response.json();
            const catalog = Array.isArray(manifest.catalog) ? manifest.catalog : [];
            for (const [category, title] of Object.entries({ '8k': '8K reference images', image: 'Image examples', audio: 'Audio examples', video: 'Video examples', file: 'Documents & archives' })) {
                const entries = catalog.filter(item => item.category === category).map(item => ({
                    key: `catalog-${item.file}`, name: item.file, path: item.path, page: item.source,
                    label: item.width ? `${item.name} · ${item.width} × ${item.height}` : item.name,
                    credit: item.credit, license: item.license
                }));
                if (entries.length) addSampleGroup(title, entries);
            }
            for (const category of ['images', 'audio', 'video', 'files']) {
                const names = Array.isArray(manifest[category]) ? manifest[category].filter(name => typeof name === 'string') : [];
                if (names.length) addSampleGroup(category[0].toUpperCase() + category.slice(1), names.map(name => ({ name, key: `sample-${category}-${name}`, path: `./testdata/${category}/${encodeURIComponent(name)}` })));
            }
        }
    } catch { /* A static deployment may have no local sample catalog. */ }
    if (!samples.length) {
        const note = document.createElement('p'); note.className = 'help'; note.textContent = 'No local samples are available. Browse your own files, or use npm run serve after preparing sample media.'; $('testdata-content').append(note);
    }
    updateButtons();
}

$('quality').oninput = () => text('quality-value', $('quality').value);
$('png-mode').onchange = updateFormatHelp;
$('output-format').onchange = updateFormatHelp;
$('compress-btn').onclick = compressSelected;
$('cancel-btn').onclick = cancel;
$('run-all-btn').onclick = () => runBatch();
$('compress-selection-btn').onclick = () => runBatch(queue.filter(item => checkedFiles.has(item.source.key)));
$('download-selection-btn').onclick = () => downloadItems(queue.filter(item => checkedFiles.has(item.source.key)), $('download-selection-btn'));
$('download-all-btn').onclick = () => downloadItems([...queue], $('download-all-btn'));
$('remove-selection-btn').onclick = () => removeItems(queue.filter(item => checkedFiles.has(item.source.key)));
$('clear-selection-btn').onclick = () => { checkedFiles.clear(); updateSelectionControls(); };
$('select-all-files').onchange = event => {
    for (const item of queue) {
        if (event.target.checked) checkedFiles.add(item.source.key);
        else checkedFiles.delete(item.source.key);
    }
    updateSelectionControls();
};
$('download-btn').onclick = () => { if (output) downloadBlob(output.blob, output.name); };
$('copy-stats-btn').onclick = async () => {
    if (!output) return;
    try { await navigator.clipboard.writeText(JSON.stringify({ file: output.source, ...output.stats, config: output.config }, null, 2)); showNotice('Details copied', 'Compression settings and measured results are on your clipboard.', null, true); }
    catch (error) { reportError('Could not copy details', error); }
};
$('dismiss-notice').onclick = () => setHidden('notice', true);
$('retry-engine').onclick = () => { resetEngine(); ensureEngine().catch(error => reportError('Engine could not start', error)); };
$('clear-results-btn').onclick = () => removeItems([...queue]);
$('add-samples-btn').onclick = () => {
    if (operation || downloading) return;
    addToQueue(samples);
    if (!selected && queue.length) selectFile(queue[0].source);
};
$('export-batch-btn').onclick = () => downloadBlob(new Blob([JSON.stringify(queue.map(item => ({ file: item.source.name, state: item.state, stats: item.stats, error: item.error, config: item.config })), null, 2)], { type: 'application/json' }), 'compression-report.json');
for (const id of ['drop-zone', 'add-files-empty']) $(id).onclick = () => { if (!operation && !downloading) $('file-input').click(); };
$('file-input').onchange = event => { const files = [...event.target.files]; event.target.value = ''; acceptFiles(files); };
for (const target of [$('drop-zone'), $('compare-stage')]) {
    target.ondragover = event => {
        event.preventDefault();
        event.stopPropagation();
        if (!operation && !downloading) target.classList.add('dragover');
    };
    target.ondragleave = event => {
        if (!target.contains(event.relatedTarget)) target.classList.remove('dragover');
    };
    target.ondrop = event => {
        event.preventDefault();
        event.stopPropagation();
        target.classList.remove('dragover');
        acceptFiles([...event.dataTransfer.files]);
    };
}
// Prevent a missed drop from navigating away and losing the current comparisons.
window.addEventListener('dragover', event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); });
window.addEventListener('drop', event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); });
window.addEventListener('beforeunload', () => { worker?.terminate(); comparison.destroy(); });
loadSamples();
ensureEngine().catch(error => reportError('Engine could not start', error));
