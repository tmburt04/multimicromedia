/** Optional Node bridge; the Rust/WASM library has no native dependencies. */
import { spawn } from 'node:child_process';
import { writeFile, readFile, rm, mkdtemp, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { acceptOutput, createBridgeQueue, encodingArgs, errorMessage, jobError, remainingTime,
    streamCopyCheckArgs, validateArgs as validateOutputArgs } from './ffmpeg_args.js';

let ffmpegPath = null;
let encoders = null;
const { configure, inspect, execute, executeOwned, executeMultiInput } = createBridgeQueue(run);
async function initialize(options) {
    return configure(options, async () => {
        if (ffmpegPath) return true;
        const candidates = [process.env.FFMPEG_PATH];
        try { candidates.push((await import('ffmpeg-static')).default); } catch {}
        candidates.push('ffmpeg');
        for (const path of candidates.filter(Boolean)) {
            // Encoding uses a private working directory. Resolve relative binary
            // paths here while leaving bare commands available for PATH lookup.
            const candidate = /[\\/]/.test(path) ? resolve(path) : path;
            try {
                await execPromise(candidate, ['-version'], 10000);
                ffmpegPath = candidate;
                try {
                    const { stdout } = await execPromise(candidate, ['-hide_banner', '-encoders'], 10000);
                    // Discard a truncated inventory instead of falsely rejecting valid codecs.
                    if (stdout.length < 262144) {
                        const names = [...stdout.matchAll(/^\s*[VAS][A-Z.]{5}\s+(\S+)([^\r\n]*)/gm)]
                            .flatMap(match => [match[1], match[2].match(/\(codec ([^)]+)\)/)?.[1]])
                            .filter(name => name && name !== '=');
                        if (names.length) encoders = new Set(names);
                    }
                } catch { /* Inventory is optional; execution remains authoritative. */ }
                return true;
            } catch {}
        }
        return false;
    });
}
function execPromise(command, args, timeoutMs = 10000, cwd) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { windowsHide: true, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
        timer.unref();
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', data => { stdout = (stdout + data).slice(-262144); });
        child.stderr.on('data', data => { stderr = (stderr + data).slice(-16384); });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        // Wait for close, including after a timeout, before deleting job files.
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            if (timedOut) reject(new Error(`FFmpeg exceeded its ${timeoutMs} ms execution limit`));
            else if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(`FFmpeg exited with ${signal || `code ${code}`}: ${stderr}`));
        });
    });
}
function isAvailable() { return ffmpegPath !== null; }
function validateArgs(args) { return validateOutputArgs(args, encoders); }
async function run(job) {
    if (!isAvailable()) return { error: 'FFmpeg not available. Initialize the Node bridge with an installed FFmpeg binary and retry.' };
    const started = Date.now();
    const { inputs, limits } = job;
    const remaining = () => remainingTime(started, limits.timeoutMs);
    let directory;
    let phase = 'preparing temporary storage';
    try {
        directory = await mkdtemp(resolve(tmpdir(), 'mmm-ffmpeg-'));
        const outputFile = join(directory, `output.${job.extension}`);
        const paths = new Map();
        for (const [index, input] of inputs.entries()) {
            phase = `writing input ${index + 1} of ${inputs.length}`;
            const path = join(directory, `input-${index}-${input.name}`);
            paths.set(input.name, path);
            if (!input.data.byteLength) throw new Error('Input buffer was detached before encoding. Read the file again and retry.');
            await writeFile(path, input.data, { signal: AbortSignal.timeout(remaining()) });
            // Release our reference to WASM's private copy before encoding.
            input.data = null;
        }
        phase = 'encoding media';
        await execPromise(ffmpegPath, encodingArgs(job, paths, outputFile), remaining(), directory);
        phase = 'inspecting encoded output';
        const info = await stat(outputFile);
        if (!info.isFile()) throw new Error('Encoder output is not a regular file');
        if (!acceptOutput(job, info.size)) return { retained: true };
        if (job.codecs.includes('copy')) {
            phase = 'checking stream-copy output';
            try { await execPromise(ffmpegPath, streamCopyCheckArgs(outputFile), remaining(), directory); }
            catch (error) { throw new Error(`Stream-copy output failed its initial decode check: ${errorMessage(error)}`); }
        }
        // Buffer already extends Uint8Array; avoid duplicating the whole output.
        phase = 'reading encoded output';
        const data = await readFile(outputFile, { signal: AbortSignal.timeout(remaining()) });
        if (data.byteLength !== info.size) throw new Error('Encoded output changed while reading. Retry the operation.');
        return { data };
    } catch (error) {
        const detail = error?.cause?.name === 'TimeoutError'
            ? `FFmpeg exceeded its ${limits.timeoutMs} ms execution limit`
            : error;
        return { error: jobError(detail, phase, directory, job) };
    } finally {
        // directory comes directly from mkdtemp under the named mmm-ffmpeg prefix.
        if (directory) {
            try { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
        }
    }
}
function getVersion() {
    return inspect(async timeoutMs => {
        if (!isAvailable()) return 'FFmpeg not available';
        try { return (await execPromise(ffmpegPath, ['-version'], timeoutMs)).stdout.split(/\r?\n/, 1)[0]; }
        catch (error) { return `Version check failed: ${errorMessage(error)}`; }
    });
}
globalThis.__ffmpeg__ = { initialize, isAvailable, validateArgs, execute, executeOwned, executeMultiInput, getVersion };
export { initialize, isAvailable, validateArgs, execute, executeMultiInput, getVersion };
