/** Measure delivered bytes, decodability and fidelity on the local corpus. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { resolve, join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus } from 'node:os';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
// Match compression and reference decoding, even when ffmpeg-static is installed.
process.env.FFMPEG_PATH = ffmpeg;
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const require = createRequire(import.meta.url);
const canonical = format => ({ jpeg: 'jpg', tif: 'tiff', mpeg: 'mpg', heif: 'heic', gzip: 'gz', mpegts: 'ts', wavpack: 'wv', farbfeld: 'ff' })[format] || format;
function ff(command, commandArgs, binary = false) {
    const result = spawnSync(command, commandArgs, { windowsHide: true, timeout: 45_000,
        maxBuffer: 64 * 1024 * 1024, encoding: binary ? undefined : 'utf8' });
    if (result.status !== 0) throw new Error(String(result.error?.message || result.stderr || `exit ${result.status}`).slice(-3000));
    return result;
}
function decoderInput(path, data) {
    if (data.toString('latin1', 0, 8) !== 'farbfeld') return ['-i', path];
    // FFmpeg has no farbfeld demuxer. The header is followed by raw, big-endian RGBA16.
    const width = data.readUInt32BE(8), height = data.readUInt32BE(12);
    if (!width || !height || width * height * 8 !== data.length - 16) throw new Error('Invalid farbfeld dimensions or payload length');
    return ['-f', 'rawvideo', '-pixel_format', 'rgba64be', '-video_size', `${width}x${height}`, '-skip_initial_bytes', '16', '-i', path];
}
function probe(input) {
    return JSON.parse(ff(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', ...input]).stdout);
}
function decode(input) {
    ff(ffmpeg, ['-v', 'error', '-xerror', ...input, '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-']);
}
function restoreArchive(row, output, size) {
    if (row.unchanged) return output;
    if (row.outputFormat === 'gz') return gunzipSync(output, { maxOutputLength: size });
    if (row.outputFormat !== 'zip') throw new Error(`Expected an archive, got ${row.outputFormat}`);
    // Windows ships bsdtar with ZIP support. Other hosts use Info-ZIP.
    const windows = process.platform === 'win32' && !process.env.UNZIP_PATH;
    const command = process.env.UNZIP_PATH || (windows ? 'tar.exe' : 'unzip');
    const result = spawnSync(command, [windows ? '-xOf' : '-p', row.output], {
        windowsHide: true, timeout: 45_000, maxBuffer: size + 1024
    });
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr.toString() || 'ZIP extraction failed');
    return result.stdout;
}
function casesFor(asset, metadata, outputs) {
    if (outputs) return outputs.map(output_format => ({ name: output_format, config: { output_format } }));
    const cases = [{ name: 'default', config: {} }];
    const add = (name, config) => cases.push({ name, config });
    if (asset.category === 'svg' || canonical(asset.format) === 'svg') {
        add('preserve', { svg: { minify: false, compress_embedded_images: false } });
        add('embedded', { svg: { minify: true, compress_embedded_images: true } });
        return cases;
    }
    if (['image', 'animation'].includes(asset.category)) {
        for (const output_format of ['png', 'jpeg', 'webp', 'gif', 'tiff']) add(output_format, { output_format });
        add('jpeg95', { output_format: 'jpeg', quality: 95 });
        add('palette64', { output_format: 'png', png: { quantize: true, max_colors: 64 } });
        if (metadata.width > 1) add('resize', { resize: { width: Math.max(1, Math.floor(metadata.width / 2)) } });
    } else if (asset.category === 'audio') {
        for (const output_format of ['mp3', 'opus', 'flac', 'wav', 'aiff', 'm4a']) add(output_format, { output_format });
        add('trim', { trim: { duration_ms: 500 } });
    } else if (asset.category === 'video') {
        for (const output_format of ['mp4', 'webm', 'mp3']) add(output_format, { output_format });
        add('resize', { resize: { width: 128 } });
        add('trim', { trim: { duration_ms: 500 } });
        add('copy', { ffmpeg: { video_codec: 'copy', audio_codec: 'copy' } });
        add('frame', { output_format: 'jpg', trim: { start_ms: 250 } });
    } else if (asset.category === 'file') {
        add('zip', { output_format: 'zip' });
    }
    return cases;
}
function pixelHash(input, highDepth, data) {
    if (!highDepth && input.includes('rgba64be')) {
        // Avoid dithering during the 16→8 conversion. Exact 8-bit samples expand to v * 257.
        const digest = createHash('sha256');
        const block = Buffer.alloc(65536);
        for (let pos = 16; pos < data.length;) {
            const count = Math.min(block.length, (data.length - pos) / 2);
            for (let i = 0; i < count; i++, pos += 2) {
                if (data[pos] !== data[pos + 1]) return null;
                block[i] = data[pos];
            }
            digest.update(block.subarray(0, count));
        }
        return digest.digest('hex');
    }
    const result = ff(ffmpeg, ['-v', 'error', ...input, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'rawvideo',
        '-pix_fmt', highDepth ? 'rgba64be' : 'rgba', '-f', 'hash', '-hash', 'sha256', '-']);
    const sum = result.stdout.match(/SHA256=([a-f0-9]{64})/i)?.[1];
    if (!sum) throw new Error('Missing decoded pixel hash');
    return sum;
}
function ssim(input, output, still) {
    const result = ff(ffmpeg, ['-v', 'info', ...input, ...output, '-filter_complex',
        '[0:v:0]setpts=PTS-STARTPTS,format=gbrp[a];[1:v:0]setpts=PTS-STARTPTS,format=gbrp[b];[a][b]ssim=shortest=1',
        ...(still ? ['-frames:v', '1'] : []), '-an', '-f', 'null', '-']);
    const value = result.stderr.match(/All:([\d.]+)/)?.[1];
    if (!value) throw new Error('No SSIM metric returned');
    return Number(value);
}
function audioSamples(path, rate) {
    const data = ff(ffmpeg, ['-v', 'error', '-i', path, '-map', '0:a:0', '-t', '8', '-ar', String(rate), '-ac', '1', '-f', 'f32le', '-'], true).stdout;
    // Buffer byte offsets are not guaranteed to be Float32 aligned.
    const samples = new Float32Array(data.length / 4);
    for (let i = 0; i < samples.length; i++) samples[i] = data.readFloatLE(i * 4);
    return samples;
}
function decodedAudioDuration(path, rate) {
    // ADTS duration is often estimated from a few VBR packets. Count decoded
    // samples before diagnosing a truncated output from that estimate.
    const frames = ff(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_frames', '-show_entries', 'frame=nb_samples', '-of', 'csv=p=0', path]).stdout;
    return frames.split(/\r?\n/).reduce((sum, line) => sum + (Number(line.split(',')[0]) || 0), 0) / rate;
}
function audioMetric(reference, candidate) {
    const span = Math.min(reference.length, candidate.length, 96_000);
    if (span < 1024) return null;
    const maxLag = Math.min(2048, Math.floor(span / 4));
    const energy = reference.reduce((sum, value) => sum + value * value, 0);
    if (energy === 0) return { silentReference: true, candidateRms: Math.sqrt(candidate.reduce((sum, value) => sum + value * value, 0) / candidate.length) };
    let bestLag = 0, best = -Infinity;
    const score = lag => {
        let dot = 0, aa = 0, bb = 0;
        for (let i = maxLag + 16; i < span - maxLag - 16; i += 16) {
            const a = reference[i], b = candidate[i + lag];
            dot += a * b; aa += a * a; bb += b * b;
        }
        return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
    };
    for (let lag = -maxLag; lag <= maxLag; lag += 16) { const value = score(lag); if (value > best) { best = value; bestLag = lag; } }
    const coarse = bestLag;
    for (let lag = Math.max(-maxLag, coarse - 15); lag <= Math.min(maxLag, coarse + 15); lag++) { const value = score(lag); if (value > best) { best = value; bestLag = lag; } }
    let signal = 0, error = 0;
    const begin = Math.max(0, -bestLag), end = Math.min(reference.length, candidate.length - bestLag);
    for (let i = begin; i < end; i++) { signal += reference[i] ** 2; error += (reference[i] - candidate[i + bestLag]) ** 2; }
    return { alignedSnrDb: error === 0 ? null : signal > 0 ? 10 * Math.log10(signal / error) : null,
        exactSamples: error === 0, lagSamples: bestLag, comparedSamples: end - begin,
        note: 'Mono downmix, up to 8 seconds, delay-aligned numerical SNR; not a perceptual listening score.' };
}

async function measure(job) {
    const wasm = require(job.wasm);
    const formats = wasm.get_supported_formats();
    const audioFormats = new Set(formats.audio.map(f => f.extension));
    const frameFormats = new Set(formats.images.map(f => f.extension));
    if (job.asset.category !== 'file') {
        const bridge = await import('../bench/ffmpeg_node.mjs');
        if (!await bridge.initialize({ timeoutMs: 120_000, maxOutputBytes: 256 * 1024 * 1024 })) throw new Error('FFmpeg unavailable');
    }
    const input = await readFile(job.input);
    if (hash(input) !== job.asset.sha256) throw new Error('Corpus checksum mismatch');
    let metadata;
    try { metadata = wasm.analyze_file(input); }
    catch (error) { return { id: job.asset.id, inputError: error.message || String(error), observations: [] }; }
    const source = decoderInput(job.input, input);
    const rows = [], originalProbe = ['svg', 'file'].includes(job.asset.category) ? null : probe(source);
    let referenceDecodeError;
    if (originalProbe) { try { decode(source); } catch (error) { referenceDecodeError = error.message; } }
    const sourceVideo = originalProbe?.streams.find(stream => stream.codec_type === 'video');
    const sourceAudio = originalProbe?.streams.find(stream => stream.codec_type === 'audio');
    const still = job.asset.category === 'image' && !metadata.isAnimated && !(metadata.frameCount > 1);
    let sourcePixels, sourceSamples;
    for (const item of casesFor(job.asset, metadata, job.outputs)) {
        const requested = canonical(item.config.output_format);
        if (requested === 'zip') item.config.zip_name = basename(job.input);
        const frame = job.asset.category === 'video' && frameFormats.has(requested);
        const row = { asset: job.asset.id, format: canonical(job.asset.format), category: job.asset.category, name: item.name, config: item.config,
            inputBytes: input.length, issues: [] };
        try {
            const json = JSON.stringify(item.config);
            const buffer = new wasm.CompressionInput(input.length);
            let preflight;
            try {
                buffer.append(input);
                preflight = JSON.parse(buffer.validate_config(json));
            } catch (error) { buffer.free(); throw error; }
            row.warnings = preflight.warnings;
            if (!preflight.valid) { buffer.free(); row.status = 'rejected'; row.errors = preflight.errors; rows.push(row); continue; }
            const started = performance.now();
            const result = await buffer.compress(json);
            row.ms = performance.now() - started;
            row.warnings = result.warnings ?? row.warnings;
            row.outputFormat = result.format_out; row.unchanged = result.unchanged;
            const bytes = result.into_data();
            const output = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            row.outputBytes = output.length; row.outputSha256 = hash(output);
            row.sizeContract = output.length <= input.length;
            row.savedPct = 100 * (1 - output.length / input.length);
            row.status = row.unchanged ? 'retained' : 'encoded';
            if (!row.sizeContract) row.issues.push('Output exceeds input');
            if (row.unchanged !== output.equals(input)) row.issues.push('Incorrect unchanged flag');
            if (wasm.detect_file_type(output) !== row.outputFormat) row.issues.push('Output format metadata mismatch');
            if (item.config.output_format) row.requestedFormatDelivered = row.outputFormat === canonical(item.config.output_format);
            row.output = join(job.directory, `${job.asset.id}-${item.name}.${row.outputFormat}`);
            await writeFile(row.output, output);
            if (job.asset.category === 'file' || requested === 'gz' || requested === 'zip') {
                const restored = restoreArchive(row, output, input.length);
                row.restoredSha256 = hash(restored);
                row.decoded = row.restoredSha256 === job.asset.sha256;
                if (!row.decoded) row.issues.push('Original bytes could not be recovered');
            } else if (row.outputFormat !== 'svg') {
                const target = decoderInput(row.output, output);
                const outputProbe = probe(target);
                const targetVideo = outputProbe.streams.find(stream => stream.codec_type === 'video');
                const targetAudio = outputProbe.streams.find(stream => stream.codec_type === 'audio');
                row.streams = outputProbe.streams.map(({ codec_type, codec_name, width, height, sample_rate, channels, bits_per_raw_sample, bits_per_sample, duration, nb_frames, pix_fmt, color_space, color_transfer, color_primaries }) =>
                    ({ codec_type, codec_name, width, height, sample_rate, channels, bits_per_raw_sample, bits_per_sample, duration, nb_frames, pix_fmt, color_space, color_transfer, color_primaries }));
                try { decode(target); row.decoded = true; }
                catch (error) { row.decodeError = error.message; if (!(row.unchanged && referenceDecodeError)) row.issues.push('Independent decode failed'); }
                if (sourceAudio && !targetAudio && !frame) row.issues.push('Audio stream lost');
                if (sourceVideo && !targetVideo && !audioFormats.has(requested)) row.issues.push('Video/image stream lost');
                if (sourceAudio && targetAudio && sourceAudio.channels !== targetAudio.channels) {
                    row.channelChange = { input: sourceAudio.channels, output: targetAudio.channels };
                    const disclosed = row.warnings.some(warning => warning.includes('limited channel support'));
                    if (!disclosed) row.issues.push('Audio channel count changed without a warning');
                }
                if (!row.unchanged && targetVideo && ['image', 'animation'].includes(job.asset.category)) {
                    if (!item.config.resize && metadata.width && metadata.height && (targetVideo.width !== metadata.width || targetVideo.height !== metadata.height)) row.issues.push('Image display dimensions changed');
                    if (item.config.resize?.width && targetVideo.width !== item.config.resize.width) row.issues.push('Requested resize width not delivered');
                    if (item.config.resize?.width && metadata.width && metadata.height) {
                        const expectedHeight = Math.max(1, Math.round(metadata.height * item.config.resize.width / metadata.width));
                        if (Math.abs(targetVideo.height - expectedHeight) > 1) row.issues.push('Resize aspect ratio changed');
                    }
                }
                if (job.asset.category === 'video' && targetVideo && !row.unchanged && !frame) {
                    for (const type of ['audio', 'video']) {
                        const realStreams = streams => streams.filter(stream => stream.codec_type === type && !stream.disposition?.attached_pic).length;
                        if (realStreams(outputProbe.streams) < realStreams(originalProbe.streams)) row.issues.push(`${type} tracks lost`);
                    }
                    if (['smpte2084', 'arib-std-b67'].includes(sourceVideo.color_transfer) && targetVideo.color_transfer !== sourceVideo.color_transfer) row.issues.push('HDR transfer metadata lost');
                    const depth = stream => Number(stream.bits_per_raw_sample) || Number(stream.pix_fmt?.match(/p(10|12|14|16)(?:le|be)/)?.[1]) || 8;
                    if (depth(targetVideo) < depth(sourceVideo)) row.issues.push('Video sample precision reduced');
                }
                if (!frame && !item.config.trim && ['audio', 'video'].includes(job.asset.category) && !row.unchanged) {
                    const sourceDuration = Number(originalProbe.format.duration);
                    const targetDuration = Number(outputProbe.format.duration);
                    row.durationSeconds = { input: sourceDuration, output: targetDuration };
                    if (Number.isFinite(sourceDuration) && Number.isFinite(targetDuration) && targetDuration < sourceDuration - Math.max(0.15, sourceDuration * 0.02)) {
                        if (sourceAudio && targetAudio && !targetVideo) {
                            const actualSource = decodedAudioDuration(job.input, Number(sourceAudio.sample_rate));
                            const actualTarget = decodedAudioDuration(row.output, Number(targetAudio.sample_rate));
                            row.durationSeconds.decodedInput = actualSource; row.durationSeconds.decodedOutput = actualTarget;
                            if (actualTarget < actualSource - Math.max(0.15, actualSource * 0.02)) row.issues.push('Media duration truncated');
                        } else row.issues.push('Media duration truncated');
                    }
                }
                if (metadata.isAnimated && !row.unchanged && targetVideo?.nb_frames && sourceVideo?.nb_frames
                    && Number(targetVideo.nb_frames) !== Number(sourceVideo.nb_frames)) row.issues.push('Animation frame count changed');
                if (still && row.decoded && targetVideo && !item.config.resize && sourceVideo?.width === targetVideo.width && sourceVideo?.height === targetVideo.height) {
                    try {
                        sourcePixels ??= pixelHash(source, metadata.bitDepth > 8, input);
                        row.pixelsEqual = row.unchanged || pixelHash(target, metadata.bitDepth > 8, output) === sourcePixels;
                        if (metadata.hasAlpha && row.outputFormat === 'jpg') row.qualityNote = 'SSIM omitted: JPEG explicitly composites transparency over white, unlike the source hidden RGB.';
                        else row.ssim = row.pixelsEqual ? 1 : ssim(source, target, true);
                        // RGB hidden under transparent pixels may change; report equality rather than assert losslessness for cross-format inputs.
                        if (canonical(job.asset.format) === 'png' && row.outputFormat === 'png' && !item.config.png?.quantize && !row.pixelsEqual) row.issues.push('Lossless PNG pixels changed');
                    } catch (error) { row.qualityError = error.message; }
                } else if (job.asset.category === 'video' && !frame && row.decoded && !item.config.resize && !item.config.trim && sourceVideo && targetVideo
                    && sourceVideo.width === targetVideo.width && sourceVideo.height === targetVideo.height) {
                    try { row.ssim = row.unchanged ? 1 : ssim(source, target, false); } catch (error) { row.qualityError = error.message; }
                }
                if (job.asset.category === 'audio' && sourceAudio && targetAudio && !item.config.trim && row.decoded) {
                    try {
                        const rate = Number(sourceAudio.sample_rate);
                        sourceSamples ??= audioSamples(job.input, rate);
                        row.audioQuality = audioMetric(sourceSamples, audioSamples(row.output, rate));
                    } catch (error) { row.qualityError = error.message; }
                }
            } else row.svgParsed = wasm.analyze_file(output).format === 'svg';
        } catch (error) {
            row.status = 'error'; row.error = error.message || String(error); row.code = error.code;
            if (job.asset.category === 'video' && originalProbe && !sourceAudio && audioFormats.has(requested) &&
                /no audio stream to extract|matches no streams/i.test(row.error)) {
                row.status = 'unsupported'; row.capabilityReason = 'The source has no audio stream to extract (independently probed).';
            }
        }
        rows.push(row);
    }
    return { id: job.asset.id, format: canonical(job.asset.format), detection: metadata.format, metadata, referenceDecodeError,
        peakRssMiB: process.resourceUsage().maxRSS / 1024, observations: rows };
}

function render(report) {
    const rows = report.assets.flatMap(asset => asset.observations);
    const formats = [...new Set(report.assets.map(asset => asset.format))].sort();
    const count = status => rows.filter(row => row.status === status).length;
    const table = formats.map(format => {
        const entries = rows.filter(row => row.format === format);
        return `| ${format} | ${report.assets.filter(asset => asset.format === format).length} | ${entries.length} | ${entries.filter(row => row.status === 'encoded').length} | ${entries.filter(row => row.status === 'retained').length} | ${entries.filter(row => row.status === 'rejected').length} | ${entries.filter(row => row.status === 'error' || row.issues.length).length} |`;
    });
    const errors = rows.filter(row => row.status === 'error' || row.issues.length).map(row => `- ${row.asset}/${row.name}: ${row.error || row.issues.join('; ')}`);
    return `# Diverse media evaluation: ${report.label}\n\n${report.notes}\n\n${report.assets.length} measured assets; ${formats.length} formats; ${rows.length} operations. ${count('encoded')} encoded, ${count('retained')} retained, ${count('rejected')} rejected in preflight, ${count('unsupported')} impossible audio extractions from silent sources, ${count('error')} execution errors. ${rows.filter(row => row.issues.length).length} observations with integrity issues.\n\n${report.ffmpeg}; ${report.node}; ${report.cpu}.\n\n| Input | Assets | Operations | Encoded | Retained | Rejected | Errors/issues |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: |\n${table.join('\n')}\n\n## Findings\n\n${errors.join('\n') || 'No execution or integrity failures in this run.'}\n\nInput errors: ${report.assets.filter(asset => asset.inputError).map(asset => `${asset.id}: ${asset.inputError}`).join('; ') || 'none'}.\n\n## Interpretation\n\nRetained originals satisfy the size contract but may leave a requested conversion or transform unapplied. Preflight rejections are capability limits, not successful conversions. Native decoding checks complete outputs; unchanged sources unsupported by the reference decoder are recorded separately. SSIM is a full-reference RGB metric at equal dimensions; audio SNR uses delay alignment and a mono downmix and is not a perceptual score. Peak RSS covers each Node/WASM asset worker, excluding native FFmpeg child memory. Cold first-call timing is included. This is an exploratory evaluation, not a browser benchmark, universal quality proof, or test suite. Full configurations, warnings, hashes, metadata, timings and output paths are in report.json.\n`;
}

if (option('worker', null)) {
    try { console.log(JSON.stringify(await measure(JSON.parse(option('worker'))))); }
    catch (error) { console.log(JSON.stringify({ inputError: error.message || String(error), observations: [] })); process.exitCode = 1; }
} else {
    if (args.includes('--help')) {
        console.log('node scripts/eval-media.mjs [--label=current] [--manifest=target/media-corpus/manifest.json] [--wasm=pkg/nodejs/mmm-node.js] [--only=id-fragment,...] [--outputs=jpg,png,...]');
        process.exit(0);
    }
    if (args.some(arg => !/^--(label|manifest|wasm|only|outputs)=.+/.test(arg))) throw new Error('Unknown argument; use --help');
    const label = option('label', 'current');
    if (!/^[a-z0-9_-]+$/i.test(label)) throw new Error('Invalid label');
    const manifestPath = resolve(root, option('manifest', 'target/media-corpus/manifest.json'));
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const directory = join(root, 'target/media-evals', label);
    await mkdir(directory, { recursive: true });
    const wasm = resolve(root, option('wasm', 'pkg/nodejs/mmm-node.js'));
    const report = { label, measuredAt: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model,
        ffmpeg: ff(ffmpeg, ['-version']).stdout.split(/\r?\n/)[0], wasmSha256: hash(await readFile(wasm.replace(/\.js$/, '_bg.wasm'))),
        manifestSha256: hash(await readFile(manifestPath)), manifest: manifestPath, assets: [],
        notes: 'Retained originals and unsupported requests are not conversions. Archive fidelity uses SHA-256 after extraction. Compression timing excludes input staging and preflight. Files stay under target/.' };
    const only = option('only', '')?.split(',');
    const outputs = option('outputs', '') ? [...new Set(option('outputs').split(','))] : null;
    if (outputs?.some(name => !/^[a-z0-9]+$/.test(name))) throw new Error('Use comma-separated format names.');
    const selected = manifest.assets.filter(asset => asset.evaluate !== false && only.some(filter => asset.id.includes(filter)));
    if (!selected.length) throw new Error('No matching corpus assets.');
    for (const asset of selected) {
        if (!/^[a-z0-9_-]+$/i.test(asset.id)) throw new Error(`Unsafe asset id: ${asset.id}`);
        const input = resolve(dirname(manifestPath), asset.path);
        const { id, category, format, sha256 } = asset;
        const job = { asset: { id, category, format, sha256 }, input, directory, wasm, outputs };
        const result = await new Promise(resolveChild => {
            const child = spawn(process.execPath, [fileURLToPath(import.meta.url), `--worker=${JSON.stringify(job)}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            let stdout = '', stderr = '', timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                if (process.platform === 'win32' && child.pid) {
                    // Stop the worker and its codec children together; a killed
                    // Node worker cannot run its own FFmpeg watchdog anymore.
                    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
                }
                child.kill('SIGKILL');
            }, 360_000);
            child.stdout.on('data', data => { stdout += data; });
            child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096); });
            child.once('error', error => { clearTimeout(timer); resolveChild({ inputError: error.message, observations: [] }); });
            child.once('close', code => {
                clearTimeout(timer);
                try { const result = JSON.parse(stdout.trim().split('\n').at(-1)); if (code !== 0 && !result.inputError) result.inputError = stderr || `exit ${code}`; resolveChild(result); }
                catch { resolveChild({ inputError: timedOut ? 'Asset worker timeout' : stderr || `exit ${code}`, observations: [] }); }
            });
        });
        result.id ??= asset.id; result.format ??= canonical(asset.format);
        report.assets.push(result);
        console.log(`${report.assets.length}/${selected.length} ${asset.id}: ${result.inputError || result.observations.map(row => `${row.name}=${row.status}${row.issues.length ? '!' : ''}`).join(' ')}`);
    }
    await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2));
    await writeFile(join(directory, 'report.md'), render(report));
    if (report.assets.some(asset => asset.inputError || asset.observations.some(row => row.status === 'error' || row.issues.length))) process.exitCode = 1;
    console.log(join(directory, 'report.md'));
}
