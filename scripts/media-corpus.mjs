/** Download pinned originals on demand. The bench and 8K runner share this catalog. */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = join(root, 'target/media-corpus');
const manifestPath = join(directory, 'manifest.json');
const lock = JSON.parse(await readFile(join(root, 'eval/media-corpus-sources.json'), 'utf8'));
const names = new Set();
export const sources = Object.entries(lock).map(([id, source]) => {
    const { file, sha256, category, url, page, credit, license } = source;
    if (!/^[a-z0-9_-]+$/i.test(id) || !/^[a-z0-9][a-z0-9_.-]*$/i.test(file) || names.has(file.toLowerCase())
        || !['8k', 'image', 'audio', 'video', 'file', 'svg'].includes(category) || !/^[a-f0-9]{64}$/.test(sha256)
        || !url?.startsWith('https://') || !page?.startsWith('https://') || !credit || !license) {
        throw new Error(`Incomplete or duplicate source: ${id}`);
    }
    names.add(file.toLowerCase());
    return { ...source, id };
});

const MiB = 1024 * 1024;
export const chunks = file => createReadStream(file, { highWaterMark: MiB });
export async function fileHash(file) {
    const digest = createHash('sha256');
    for await (const chunk of chunks(file)) digest.update(chunk);
    return digest.digest('hex');
}

let downloaded = 0;
export async function acquire(source, destination, download) {
    const path = join(destination, source.file);
    const large = source.category === '8k';
    const limit = (large ? 64 : 32) * MiB;
    const verify = hash => {
        if (hash !== source.sha256) throw new Error(`${source.file}: SHA-256 ${hash} differs from the catalog. Review the source before replacing it.`);
    };
    try {
        const info = await stat(path);
        if (!info.isFile() || !info.size || info.size > limit) throw new Error(`Invalid cached file: ${source.file}`);
        verify(await fileHash(path));
        return info.size;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!download) throw new Error(`Missing ${source.file}. Run with --download.`);
    }
    console.log(`Downloading ${source.file}`);
    const response = await fetch(source.url, { signal: AbortSignal.timeout(large ? 180_000 : 60_000) });
    if (!response.ok || !response.body || response.headers.get('content-type')?.includes('text/html')) {
        throw new Error(`${source.file}: expected file bytes, received HTTP ${response.status} ${response.headers.get('content-type') || ''}`);
    }
    const part = `${path}.${process.pid}.part`;
    const digest = createHash('sha256');
    let size = 0;
    try {
        await pipeline(Readable.fromWeb(response.body), new Transform({ transform(chunk, _, done) {
            size += chunk.length;
            downloaded += chunk.length;
            if (size > limit || downloaded > 150 * MiB) return done(new Error(`${source.file}: download budget exceeded`));
            digest.update(chunk);
            done(null, chunk);
        } }), createWriteStream(part, { flags: 'wx' }));
        verify(digest.digest('hex'));
        await rename(part, path);
        return size;
    } finally { await rm(part, { force: true }); }
}

export function resolveFFmpeg() {
    if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
    if (spawnSync('ffmpeg', ['-version'], { windowsHide: true, timeout: 10_000 }).status === 0) return 'ffmpeg';
    return createRequire(import.meta.url)('ffmpeg-static');
}

// Short excerpts avoid retranscoding entire films or performances on each run.
const excerpts = [
    ['sintel-original', 'sintel-excerpt.mp4', ['-ss', '12', '-t', '4', '-vf', 'scale=480:-2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac']],
    ['bunny-original', 'bunny-excerpt.webm', ['-ss', '8', '-t', '4', '-vf', 'scale=480:-2', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '6', '-crf', '20', '-b:v', '0', '-c:a', 'libopus']],
    ['piano-original', 'piano-excerpt.flac', ['-ss', '20', '-t', '6', '-c:a', 'flac']],
    ['speech-example', 'speech-excerpt.wav', ['-c:a', 'pcm_s16le']],
    ['he-aac-original', 'heaac-excerpt.aac', ['-t', '3', '-c:a', 'copy', '-f', 'adts']],
];
const formatOf = file => extname(file).slice(1).toLowerCase();

async function verifyAsset(asset) {
    if (!/^(originals|generated)\/[a-z0-9][a-z0-9_.-]*$/i.test(asset.path)) throw new Error(`Invalid local path for ${asset.id}`);
    const source = lock[asset.id];
    if (asset.origin === 'download' && (source?.sha256 !== asset.sha256 || asset.path !== `originals/${source.file}`)) {
        throw new Error(`Source changed: ${asset.id}`);
    }
    if (await fileHash(join(directory, asset.path)) !== asset.sha256) throw new Error(`Local file changed: ${asset.id}`);
}

async function prepare(args) {
    if (args.includes('--help')) {
        console.log('node scripts/media-corpus.mjs [--download] [--append-sources] | --reuse');
        return;
    }
    const reuse = args.includes('--reuse');
    if ((reuse && args.length !== 1) || args.some(arg => !['--download', '--reuse', '--append-sources'].includes(arg))) {
        throw new Error('Invalid options; use --help.');
    }
    const originals = sources.filter(source => source.category !== '8k');
    let previous = [];
    try { previous = JSON.parse(await readFile(manifestPath, 'utf8')).assets; }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (reuse || args.includes('--append-sources')) throw new Error('No local manifest. Prepare the corpus with --download first.');
    }
    if (reuse) {
        for (const asset of previous) await verifyAsset(asset);
        for (const source of originals) {
            if (!previous.some(asset => asset.id === source.id && asset.origin === 'download')) {
                throw new Error(`Missing ${source.id}; run with --download --append-sources.`);
            }
        }
        console.log(`Verified ${previous.length} local files, including ${originals.length} pinned downloads.`);
        return;
    }

    const assets = [];
    const originalDir = join(directory, 'originals');
    const generatedDir = join(directory, 'generated');
    await mkdir(originalDir, { recursive: true });
    await mkdir(generatedDir, { recursive: true });
    for (const source of originals) {
        const bytes = await acquire(source, originalDir, args.includes('--download'));
        const { id, file, category, sha256, evaluate = true } = source;
        assets.push({ id, path: `originals/${file}`, category, format: formatOf(file), origin: 'download', bytes, sha256, evaluate });
    }
    for (const asset of previous.filter(item => item.origin !== 'download')) {
        await verifyAsset(asset);
        const { id, path, category, origin, bytes, sha256, evaluate, generator } = asset;
        assets.push({ id, path, category, format: formatOf(path), origin, bytes, sha256, evaluate, sourceIds: generator?.sourceIds ?? asset.sourceIds });
    }

    let ffmpeg;
    for (const [sourceId, file, options] of excerpts) {
        const id = file.replaceAll('.', '-');
        if (assets.some(asset => asset.id === id)) continue;
        const source = lock[sourceId];
        const part = join(generatedDir, `${process.pid}-${file}`);
        const path = `generated/${file}`;
        ffmpeg ??= resolveFFmpeg();
        try {
            const result = spawnSync(ffmpeg, ['-v', 'error', '-nostdin', '-n', '-threads', '2', '-i', join(originalDir, source.file), ...options, part],
                { windowsHide: true, timeout: 60_000, encoding: 'utf8' });
            if (result.status !== 0) throw new Error(result.error?.message || result.stderr || `Failed to prepare ${file}`);
            const { size: bytes } = await stat(part);
            if (!bytes) throw new Error(`Empty excerpt: ${file}`);
            const sha256 = await fileHash(part);
            await rename(part, join(directory, path));
            assets.push({ id, path, category: source.category, format: formatOf(file), origin: 'derived', sourceIds: [sourceId], bytes, sha256 });
        } finally { await rm(part, { force: true }); }
    }
    const pending = `${manifestPath}.${process.pid}.pending`;
    try {
        await writeFile(pending, JSON.stringify({ version: 2, assets }, null, 2) + '\n', { flag: 'wx' });
        await rename(pending, manifestPath);
    } finally { await rm(pending, { force: true }); }
    console.log(`${assets.length} files, ${assets.filter(a => a.evaluate !== false).length} selected, ${downloaded} bytes downloaded. ${manifestPath}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await prepare(process.argv.slice(2));
