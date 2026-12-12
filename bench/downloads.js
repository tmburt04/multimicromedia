const ZIP_LIMIT = 0xffffffff;
const CHUNK_BYTES = 1024 * 1024;
const utf8 = new TextEncoder();
const crcTable = new Uint32Array(256);
for (let index = 0; index < crcTable.length; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    crcTable[index] = value;
}

export function safeName(value) {
    let name = String(value || 'result').split(/[/\\]/).pop().normalize('NFC')
        .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, '_').trim().replace(/[ .]+$/g, '');
    if (!name || /^\.+$/.test(name)) name = 'result';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\s*(?:\.|$)/i.test(name)) name = `_${name}`;
    return name;
}

function uniqueName(name, used) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let suffix = 2; used.has(candidate.toLowerCase()); suffix++) candidate = `${stem} (${suffix})${extension}`;
    used.add(candidate.toLowerCase());
    return candidate;
}

export function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeName(name);
    document.body.append(anchor);
    try { anchor.click(); }
    finally {
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
}

function header(bytes) {
    const buffer = new ArrayBuffer(bytes);
    return { bytes: new Uint8Array(buffer), view: new DataView(buffer) };
}

/** Download retained outputs; multiple files are packaged without recompression. */
export async function downloadResults(entries, onProgress) {
    if (!Array.isArray(entries) || !entries.length) throw new Error('No completed files are available to download.');
    if (entries.length >= 0xffff) throw new Error('Choose fewer than 65,535 files for one download.');
    const names = new Set();
    let localSize = 0;
    let centralSize = 0;
    let totalBytes = 0;
    const files = entries.map(entry => {
        if (!(entry.blob instanceof Blob)) throw new Error('A selected result is no longer available. Compress it again before downloading.');
        if (entry.blob.size >= ZIP_LIMIT) throw new Error('A file exceeds the ZIP size limit. Download it separately.');
        const name = uniqueName(safeName(entry.name), names);
        const nameBytes = utf8.encode(name);
        if (nameBytes.length > 0xffff) throw new Error('A filename is too long for a ZIP archive.');
        const offset = localSize;
        localSize += 30 + nameBytes.length + entry.blob.size;
        centralSize += 46 + nameBytes.length;
        totalBytes += entry.blob.size;
        if (localSize + centralSize + 22 >= ZIP_LIMIT) throw new Error('These results exceed the ZIP size limit. Download a smaller selection.');
        return { blob: entry.blob, name, nameBytes, offset };
    });
    if (files.length === 1) {
        downloadBlob(files[0].blob, files[0].name);
        onProgress?.(totalBytes, totalBytes);
        return { count: 1, name: files[0].name };
    }

    const now = new Date();
    const year = Math.min(2107, Math.max(1980, now.getFullYear()));
    const dosDate = ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >>> 1);
    const parts = [];
    const central = [];
    let doneBytes = 0;
    let lastUpdate = performance.now();
    onProgress?.(doneBytes, totalBytes);
    for (const file of files) {
        let crc = 0xffffffff;
        for (let offset = 0; offset < file.blob.size; offset += CHUNK_BYTES) {
            const chunk = new Uint8Array(await file.blob.slice(offset, offset + CHUNK_BYTES).arrayBuffer());
            for (let i = 0; i < chunk.length; i++) crc = crcTable[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
            doneBytes += chunk.length;
            if (performance.now() - lastUpdate >= 16) {
                onProgress?.(doneBytes, totalBytes);
                await new Promise(resolve => setTimeout(resolve, 0));
                lastUpdate = performance.now();
            }
        }
        crc = (crc ^ 0xffffffff) >>> 0;
        const local = header(30);
        local.view.setUint32(0, 0x04034b50, true);
        local.view.setUint16(4, 20, true);
        local.view.setUint16(6, 0x0800, true); // UTF-8 names; STORE method is zero.
        local.view.setUint16(10, dosTime, true);
        local.view.setUint16(12, dosDate, true);
        local.view.setUint32(14, crc, true);
        local.view.setUint32(18, file.blob.size, true);
        local.view.setUint32(22, file.blob.size, true);
        local.view.setUint16(26, file.nameBytes.length, true);
        parts.push(local.bytes, file.nameBytes, file.blob);

        const record = header(46);
        record.view.setUint32(0, 0x02014b50, true);
        record.view.setUint16(4, 20, true);
        record.view.setUint16(6, 20, true);
        record.view.setUint16(8, 0x0800, true);
        record.view.setUint16(12, dosTime, true);
        record.view.setUint16(14, dosDate, true);
        record.view.setUint32(16, crc, true);
        record.view.setUint32(20, file.blob.size, true);
        record.view.setUint32(24, file.blob.size, true);
        record.view.setUint16(28, file.nameBytes.length, true);
        record.view.setUint32(42, file.offset, true);
        central.push(record.bytes, file.nameBytes);
    }
    const end = header(22);
    end.view.setUint32(0, 0x06054b50, true);
    end.view.setUint16(8, files.length, true);
    end.view.setUint16(10, files.length, true);
    end.view.setUint32(12, centralSize, true);
    end.view.setUint32(16, localSize, true);
    onProgress?.(doneBytes, totalBytes);
    const name = 'multimicromedia-results.zip';
    downloadBlob(new Blob([...parts, ...central, end.bytes], { type: 'application/zip' }), name);
    return { count: files.length, name };
}
