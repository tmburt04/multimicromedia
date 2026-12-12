import { acceptOutput, createBridgeQueue, encodingArgs, errorMessage, jobError, remainingTime,
    streamCopyCheckArgs, validateArgs } from './ffmpeg_args.js';

let ffmpegInstance = null;
const { configure, inspect, execute, executeOwned, executeMultiInput } = createBridgeQueue(run);
let nextJob = 0;

async function initialize(ffmpeg, options) {
    const methods = ['exec', 'on', 'off', 'writeFile', 'readFile', 'deleteFile', 'createDir', 'deleteDir'];
    if (!ffmpeg || methods.some(method => typeof ffmpeg[method] !== 'function')) throw new TypeError('Invalid FFmpeg instance');
    if (ffmpeg.loaded === false) throw new Error('Load FFmpeg before initializing the bridge');
    await configure(options, () => { ffmpegInstance = ffmpeg; });
}
function isAvailable() { return ffmpegInstance !== null && ffmpegInstance.loaded !== false; }

async function run(job) {
    if (!isAvailable()) return { error: 'FFmpeg not available. Reload the media engine and retry.' };
    const ffmpeg = ffmpegInstance;
    const { inputs, limits } = job;
    const started = Date.now();
    const directory = `/mmm-${Date.now().toString(36)}-${++nextJob}`;
    const outputFile = `${directory}/output.${job.extension}`;
    const files = new Set();
    const logs = [];
    let created = false;
    let listening = false;
    let phase = 'preparing temporary storage';
    let expired = false;
    let timer;
    // FFmpeg's own execution timer cannot settle a lost worker message or a
    // stalled virtual-filesystem call. Bound the complete job, including cleanup.
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
            expired = true;
            if (ffmpegInstance === ffmpeg) ffmpegInstance = null;
            reject(new Error(`The ${limits.timeoutMs} ms job limit expired while ${phase}. Reload the media engine and try a shorter clip or smaller dimensions.`));
            try { ffmpeg.terminate?.(); } catch {}
        }, limits.timeoutMs);
    });
    const wait = operation => Promise.race([operation, deadline]);
    const removeFiles = paths => wait(Promise.allSettled(Array.from(paths, async path => {
        await ffmpeg.deleteFile(path);
        files.delete(path);
    })));
    const onLog = ({ message }) => { logs.push(String(message).slice(-2048)); if (logs.length > 20) logs.shift(); };
    try {
        await wait(ffmpeg.createDir(directory));
        created = true;
        files.add(outputFile);
        ffmpeg.on('log', onLog);
        listening = true;
        const paths = new Map();
        for (const [index, input] of inputs.entries()) {
            phase = `writing input ${index + 1} of ${inputs.length}`;
            const path = `${directory}/input-${index}-${input.name}`;
            paths.set(input.name, path);
            files.add(path);
            if (!input.data.byteLength) throw new Error('Input buffer was detached before encoding. Read the file again and retry.');
            // writeFile detaches the buffer. Only WASM's private copy can move.
            await wait(ffmpeg.writeFile(path, job.owned ? input.data : new Uint8Array(input.data)));
            input.data = null;
        }
        phase = 'encoding media';
        const code = await wait(ffmpeg.exec(encodingArgs(job, paths, outputFile), remainingTime(started, limits.timeoutMs)));
        if (code !== 0) throw new Error(`FFmpeg exited with code ${code}: ${logs.slice(-5).join(' | ')}`);
        // MEMFS keeps the full input until unlink. Release it before allocating
        // the readback buffer. Any failed deletes are retried in finally.
        phase = 'releasing input files';
        await removeFiles(paths.values());
        if (job.codecs.includes('copy')) {
            phase = 'checking stream-copy output';
            logs.length = 0;
            const check = await wait(ffmpeg.exec(streamCopyCheckArgs(outputFile), remainingTime(started, limits.timeoutMs)));
            if (check !== 0) throw new Error(`Stream-copy output failed its initial decode check: ${logs.slice(-5).join(' | ')}`);
        }
        phase = 'reading encoded output';
        const data = await wait(ffmpeg.readFile(outputFile));
        if (!(data instanceof Uint8Array)) throw new Error('Expected binary output from FFmpeg');
        return acceptOutput(job, data.byteLength) ? { data } : { retained: true };
    } catch (error) {
        return { error: jobError(error, phase, directory, job) };
    } finally {
        // Cleanup must not replace a successful result or the original error.
        if (listening) { try { ffmpeg.off('log', onLog); } catch {} }
        phase = 'cleaning up temporary files';
        if (!expired) {
            try {
                await removeFiles(files);
                if (created && !expired) await wait(ffmpeg.deleteDir(directory));
            } catch { /* The watchdog quarantines an unresponsive engine. */ }
        }
        clearTimeout(timer);
    }
}
function getVersion() {
    return inspect(async timeoutMs => {
        if (!isAvailable()) return 'FFmpeg not available';
        const ffmpeg = ffmpegInstance;
        const logs = [];
        let listening = false;
        let timer;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                if (ffmpegInstance === ffmpeg) ffmpegInstance = null;
                reject(new Error('Version check timed out; reload the media engine'));
                try { ffmpeg.terminate?.(); } catch {}
            }, timeoutMs);
        });
        const onLog = ({ message }) => { if (logs.length < 20) logs.push(String(message).slice(-2048)); };
        try {
            ffmpeg.on('log', onLog);
            listening = true;
            const code = await Promise.race([ffmpeg.exec(['-version'], timeoutMs), deadline]);
            return code === 0 ? logs.join('\n') : 'Version check failed';
        } catch (error) { return `Version check failed: ${errorMessage(error)}`; }
        finally {
            clearTimeout(timer);
            if (listening) { try { ffmpeg.off('log', onLog); } catch {} }
        }
    });
}
globalThis.__ffmpeg__ = { initialize, isAvailable, validateArgs, execute, executeOwned, executeMultiInput, getVersion };
export { initialize, isAvailable, validateArgs, execute, executeMultiInput, getVersion };
