/** Dependency-free local bench server; works on Windows, macOS and Linux. */
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, realpath, readdir } from 'node:fs/promises';
import { resolve, relative, sep, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sources } from './media-corpus.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.argv[2] ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be 1–65535.');
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
// Only registered sample names are addressable, never arbitrary target/ artifacts.
const samples = new Map();
for (const source of sources.filter(item => item.evaluate !== false)) {
    const { id, category, label, credit, page, license } = source;
    const large = category === '8k';
    const file = large ? `${id}.png` : source.file;
    const path = `/samples/${large ? '8k' : 'corpus'}/${file}`;
    const directory = resolve(root, large ? 'target/8k-media' : 'target/media-corpus/originals');
    samples.set(path, { directory, file, category, name: label || file, credit, source: page, license, path: `.${path}` });
}
async function availableSamples(largeOnly) {
    const available = [];
    for (const { directory, ...item } of samples.values()) {
        if (largeOnly && item.category !== '8k') continue;
        try {
            const info = await stat(resolve(directory, item.file));
            if (item.category === '8k') Object.assign(item, { width: 8192, height: 4096 });
            if (info.isFile()) available.push({ ...item, bytes: info.size });
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return available;
}
const inside = (base, path) => { const rel = relative(base, path); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`); };
const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-cache');
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    try {
        const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        if (pathname === '/samples/manifest.json') {
            const manifest = { catalog: await availableSamples(false) };
            for (const category of ['images', 'audio', 'video', 'files']) {
                try {
                    const entries = await readdir(resolve(root, 'testdata', category), { withFileTypes: true });
                    manifest[category] = entries.filter(entry => entry.isFile() && !entry.name.startsWith('.')).map(entry => entry.name).sort();
                } catch (error) { if (error.code !== 'ENOENT') throw error; manifest[category] = []; }
            }
            res.writeHead(200, { 'Content-Type': mime['.json'] }).end(req.method === 'HEAD' ? undefined : JSON.stringify(manifest));
            return;
        }
        if (pathname === '/samples/8k/manifest.json') {
            const available = await availableSamples(true);
            res.writeHead(200, { 'Content-Type': mime['.json'] }).end(req.method === 'HEAD' ? undefined : JSON.stringify(available));
            return;
        }
        let directory = resolve(root, 'bench'), name = pathname.slice(1) || 'index.html';
        if (pathname.startsWith('/pkg/')) { directory = resolve(root, 'pkg'); name = pathname.slice(5); }
        else if (pathname.startsWith('/testdata/')) { directory = resolve(root, 'testdata'); name = pathname.slice(10); }
        else if (pathname.startsWith('/samples/')) {
            const item = samples.get(pathname);
            if (!item) { res.writeHead(404).end(); return; }
            directory = item.directory; name = item.file;
        } else if (pathname.startsWith('/ffmpeg/')) {
            name = pathname.slice(8);
            directory = resolve(root, name.startsWith('ffmpeg-core.') ? 'node_modules/@ffmpeg/core/dist/esm' : 'node_modules/@ffmpeg/ffmpeg/dist/esm');
        }
        const path = resolve(directory, name);
        if (!inside(directory, path) || name.includes('\\') || name.split('/').some(part => part.startsWith('.'))) { res.writeHead(403).end(); return; }
        const canonical = await realpath(path);
        // Resolve symlinks as well as lexical traversal before serving bytes.
        if (!inside(await realpath(directory), canonical)) { res.writeHead(403).end(); return; }
        const info = await stat(canonical);
        if (!info.isFile()) { res.writeHead(404).end(); return; }
        const headers = { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Accept-Ranges': 'bytes' };
        let start = 0, end = info.size - 1, status = 200;
        if (req.headers.range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
            if (!match || !(match[1] || match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end(); return; }
            start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2]));
            end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.size) { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end(); return; }
            status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
        }
        headers['Content-Length'] = Math.max(0, end - start + 1);
        res.writeHead(status, headers);
        if (req.method === 'HEAD' || info.size === 0) { res.end(); return; }
        const stream = createReadStream(canonical, { start, end });
        res.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy());
        stream.pipe(res);
    } catch (error) {
        res.writeHead(error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 404 : error instanceof URIError ? 400 : 500).end('Unable to serve this file.');
    }
});
server.on('error', error => { console.error(`Unable to start the bench: ${error.message}`); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => console.log(`Compression bench: http://127.0.0.1:${port}/\nBuild the browser module with npm run build:web if the engine is unavailable. Ctrl+C stops the server.`));
