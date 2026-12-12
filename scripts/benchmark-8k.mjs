/** Isolated 8K measurements. Sources and results stay under target/. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, stat, rm, truncate } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus } from 'node:os';
import { acquire, chunks, fileHash, resolveFFmpeg, sources as catalog } from './media-corpus.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const option = (name, fallback) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const media = join(root, 'target/8k-media');
const sources = catalog.filter(source => source.category === '8k').map(({ id, ...source }) => ({ name: id, ...source }));
const modes = [
    ['default', {}],
    ['lossless', { png: { quantize: false, compression_level: 6 } }],
    ['palette64', { png: { quantize: true, max_colors: 64, compression_level: 6 } }],
    ['jpeg82', { output_format: 'jpeg', quality: 82 }],
    ['jpeg65', { output_format: 'jpeg', quality: 65 }],
    ['4k-jpeg82', { output_format: 'jpeg', quality: 82, resize: { width: 4096 } }],
    ['original-jpeg82', { output_format: 'jpeg', quality: 82 }, 'original'],
    ['rgb48-jpeg82', { output_format: 'jpeg', quality: 82 }, 'rgb48'],
    ['rgb48-png', { output_format: 'png' }, 'rgb48'],
    ['rgb48-tiff', { output_format: 'tiff' }, 'rgb48'],
    ['square-png', { output_format: 'png' }, 'square'],
    ['limit-png', { output_format: 'png' }, 'limit'],
];

// Each measured configuration gets its own process: a large WASM heap from an
// earlier encode cannot distort later peak-memory observations or crash the run.
if (option('case', null)) {
    const job = JSON.parse(option('case'));
    try {
        const wasm = require(job.wasm);
        const { size } = await stat(job.input);
        const input = job.inputMode === 'buffer' ? await readFile(job.input) : null;
        const configJson = JSON.stringify(job.config);
        const timesMs = [];
        let output, details;
        for (let i = 0; i < job.repeats; i++) {
            output = null;
            const start = performance.now();
            let result;
            if (input) {
                result = await wasm.compress(input, configJson);
            } else {
                const buffer = new wasm.CompressionInput(size);
                try {
                    for await (const chunk of chunks(job.input)) buffer.append(chunk);
                    buffer.analyze();
                } catch (error) {
                    buffer.free();
                    throw error;
                }
                result = await buffer.compress(configJson);
            }
            details = { format: result.format_out, unchanged: result.unchanged, warnings: result.warnings };
            output = result.into_data();
            timesMs.push(performance.now() - start);
        }
        const path = `${job.output}.${details.format}`;
        await writeFile(path, output);
        const peakRssMiB = process.resourceUsage().maxRSS / 1024;
        console.log(JSON.stringify({ ...details, path, timesMs, outputBytes: output.length,
            inputBytes: size, inputSha256: input ? hash(input) : await fileHash(job.input), outputSha256: hash(output),
            peakRssMiB, sizeContract: output.length <= size }));
    } catch (error) {
        console.log(JSON.stringify({ error: error.message || String(error), code: error.code }));
        process.exitCode = 1;
    }
} else {
    if (args.includes('--help')) {
        console.log(`node scripts/benchmark-8k.mjs [--download] [--label=current] [--wasm=pkg/nodejs/mmm-node.js] [--repeats=1] [--input=stream|buffer] [--only=moon-8k] [--modes=${modes.map(([name]) => name)}]`);
        process.exit(0);
    }
    if (args.some(arg => arg !== '--download' && !/^--(label|wasm|repeats|modes|only|input)=.+/.test(arg))) throw new Error('Unknown argument. Use --help.');
    const label = option('label', 'current');
    if (!/^[a-z0-9_-]+$/i.test(label)) throw new Error('Invalid label.');
    const repeats = Number(option('repeats', '1'));
    if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Repeats must be 1–10.');
    const inputMode = option('input', 'stream');
    if (!['stream', 'buffer'].includes(inputMode)) throw new Error('Input must be stream or buffer.');
    const chosen = sources.filter(source => !option('only') || source.name === option('only'));
    if (!chosen.length) throw new Error(`Choose a source: ${sources.map(source => source.name).join(', ')}`);
    const selected = option('modes', modes.filter(([, , kind]) => !kind || kind === 'original').map(([name]) => name).join(',')).split(',');
    if (selected.some(name => !modes.some(([known]) => known === name))) throw new Error('Unknown mode.');
    const wasm = resolve(root, option('wasm', 'pkg/nodejs/mmm-node.js'));
    await stat(wasm);
    const directory = join(root, 'target/8k-benchmarks', label);
    await mkdir(directory, { recursive: true });
    await mkdir(media, { recursive: true });
    const ffmpeg = resolveFFmpeg();
    function ff(args) {
        const result = spawnSync(ffmpeg, ['-hide_banner', ...args], { windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.error?.message || result.stderr || 'FFmpeg failed');
        return result;
    }
    const decoder = (file, depth) => ff(['-v', 'error', '-xerror', '-i', file, '-frames:v', '1', '-pix_fmt', depth, '-f', 'framemd5', '-']).stdout;
    function frameHash(output) {
        const frames = output.split(/\r?\n/).filter(line => line && !line.startsWith('#'));
        if (frames.length !== 1) throw new Error('Expected one decoded frame');
        return frames[0];
    }
    const observations = [];
    const report = { label, measuredAt: new Date().toISOString(), node: process.version, cpu: cpus()[0]?.model,
        platform: `${process.platform}/${process.arch}`, repeats, wasmSha256: hash(await readFile(wasm.replace(/\.js$/, '_bg.wasm'))),
        ffmpeg: ff(['-version']).stdout.split(/\r?\n/)[0], inputMode, sources: chosen, observations,
        notes: `Cold first call included. ${inputMode === 'stream' ? 'Stream timing includes file reads into WASM.' : 'Buffer timing starts after reading into JS.'} RSS is the isolated Node process peak. Inputs are RGB PNG derivatives unless marked original (download), rgb48 (uncompressed 16-bit RGB TIFF), square (8192 × 8192 RGB PNG at compression level 0), or limit (8192 × 8192 RGB TIFF with unused trailing bytes to exactly 200 MiB). SSIM compares decoded RGB at equal dimensions.` };
    const jobs = modes.filter(([name]) => selected.includes(name));
    for (const source of chosen) {
        await acquire(source, media, args.includes('--download'));
        const original = join(media, source.file);
        const input = join(media, `${source.name}.png`);
        if (jobs.some(([, , kind]) => !kind)) ff(['-v', 'error', '-y', '-i', original, '-frames:v', '1', '-pix_fmt', 'rgb24', '-compression_level', '6', input]);
        const references = new Map();
        function measure(mode, config, kind, measuredInput) {
            const highDepth = kind === 'rgb48';
            const job = { wasm, input: measuredInput, inputMode, config, repeats, output: join(directory, `${source.name}-${mode}`) };
            const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), `--case=${JSON.stringify(job)}`],
                { windowsHide: true, timeout: 600_000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
            let result;
            try { result = JSON.parse(child.stdout.trim().split('\n').at(-1)); }
            catch { result = { error: child.error?.message || child.stderr || `Worker exited ${child.status}` }; }
            if (child.status !== 0 && !result.error) result.error = child.error?.message || child.stderr || `Worker exited ${child.status} (${child.signal ?? 'no signal'})`;
            const row = { source: source.name, mode, inputFile: highDepth ? 'temporary RGB48 TIFF' : kind === 'square' ? 'temporary square PNG' : kind === 'limit' ? 'temporary 200 MiB RGB TIFF' : measuredInput, config, ...result };
            if (!row.error) {
                const sorted = [...row.timesMs].sort((a, b) => a - b);
                row.medianMs = sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
                row.savedPct = (1 - row.outputBytes / row.inputBytes) * 100;
                try {
                    const depth = highDepth ? 'rgb48le' : 'rgb24';
                    if (!references.has(kind)) references.set(kind, frameHash(decoder(measuredInput, depth)));
                    row.pixelsEqual = frameHash(decoder(row.path, depth)) === references.get(kind);
                    row.decoded = true;
                    if (row.unchanged !== (row.inputSha256 === row.outputSha256)) throw new Error('Incorrect unchanged flag');
                    if (!row.pixelsEqual && !config.png?.quantize && [undefined, 'png', 'tiff'].includes(config.output_format)) {
                        throw new Error('Lossless pixels changed');
                    }
                } catch (error) { row.decodeError = error.message; row.error = error.message; }
                try {
                    if (row.pixelsEqual) row.ssim = 1;
                    else if (row.decoded && !config.resize) {
                        const quality = ff(['-v', 'info', '-i', measuredInput, '-i', row.path, '-filter_complex', '[0:v]format=gbrp[a];[1:v]format=gbrp[b];[a][b]ssim', '-frames:v', '1', '-f', 'null', '-']);
                        const metric = quality.stderr.match(/All:([\d.]+)/)?.[1];
                        if (metric === undefined || !Number.isFinite(Number(metric))) throw new Error('FFmpeg did not return a finite SSIM metric');
                        row.ssim = Number(metric);
                    }
                } catch (error) { row.qualityError = error.message; }
            }
            observations.push(row);
            console.log(`${source.name} ${mode}: ${row.error || `${row.medianMs.toFixed(0)} ms, ${row.savedPct.toFixed(1)}% saved, ${row.peakRssMiB.toFixed(0)} MiB peak RSS`}`);
        }
        const raw = join(directory, `${source.name}-${process.pid}.tif`);
        const square = join(directory, `${source.name}-${process.pid}.png`);
        const limit = join(directory, `${source.name}-${process.pid}-limit.tif`);
        const useLimit = jobs.some(([, , kind]) => kind === 'limit');
        const useRaw = jobs.some(([, , kind]) => kind === 'rgb48');
        const useSquare = jobs.some(([, , kind]) => kind === 'square');
        try {
            if (useRaw) ff(['-v', 'error', '-y', '-i', original, '-frames:v', '1', '-pix_fmt', 'rgb48le', '-compression_algo', 'raw', raw]);
            if (useSquare) ff(['-v', 'error', '-y', '-i', original, '-vf', 'scale=8192:8192,setsar=1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-compression_level', '0', square]);
            if (useLimit) {
                // TIFF directories use offsets, so padding after the last referenced
                // byte exercises the inclusive cap without changing a single pixel.
                ff(['-v', 'error', '-y', '-i', original, '-vf', 'scale=8192:8192,setsar=1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-compression_algo', 'raw', limit]);
                const cap = 200 * 1024 * 1024;
                if ((await stat(limit)).size > cap) throw new Error('RGB TIFF already exceeds 200 MiB');
                await truncate(limit, cap);
            }
            const files = { rgb48: raw, original, square, limit };
            for (const [mode, config, kind] of jobs) {
                measure(mode, config, kind, files[kind] ?? input);
            }
        } finally {
            if (useRaw) await rm(raw, { force: true });
            if (useSquare) await rm(square, { force: true });
            if (useLimit) await rm(limit, { force: true });
        }
    }
    await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2));
    const rows = observations.map(row => `| ${row.source} | ${row.mode} | ${row.error ? 'error' : row.medianMs.toFixed(0)} | ${row.outputBytes ?? '—'} | ${row.savedPct?.toFixed(2) ?? '—'} | ${row.ssim ?? '—'} | ${row.peakRssMiB?.toFixed(0) ?? '—'} | ${row.decoded ?? false} | ${row.pixelsEqual ?? '—'} |`);
    await writeFile(join(directory, 'report.md'), `# 8K compression: ${label}\n\n${report.notes}\n\n${repeats} repetition(s); ${report.cpu}; ${report.node}; ${report.ffmpeg}.\n\nSources: ${chosen.map(source => `[${source.name}](${source.page}) — ${source.credit}`).join('; ')}.\n\n| Source | Mode | Median ms | Output bytes | Saved % | SSIM | Peak RSS MiB | Decoded | Exact pixels |\n| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |\n${rows.join('\n')}\n`);
    if (observations.some(row => row.error || row.qualityError || !row.decoded || !row.sizeContract)) process.exitCode = 1;
}
