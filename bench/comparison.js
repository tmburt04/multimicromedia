/** One registered viewport for the selected file's original and compressed image. */
export function createComparison() {
    const get = id => document.getElementById(id);
    const host = get('preview-content');
    const stage = get('compare-stage');
    const canvas = get('compare-canvas');
    const reveal = get('compare-reveal');
    const divider = get('compare-divider');
    const labels = { original: get('compare-original-label'), output: get('compare-output-label') };
    const layers = { original: get('original-preview'), output: get('compressed-preview') };
    const controls = {
        original: get('compare-original-btn'), split: get('compare-split-btn'),
        output: get('compare-output-btn'), zoom: get('compare-zoom')
    };
    const records = { original: null, output: null };
    let mode = 'split';
    let split = 50;
    let generation = 0;
    let panDrag;
    let revealDrag;
    let visible;
    let geometryFrame = 0;

    const hasPair = () => records.original?.kind === 'image' && records.original.loaded && !records.original.animated
        && records.output?.kind === 'image' && records.output.loaded && !records.output.animated;
    const hasMedia = () => [records.original, records.output].some(record => record && record.kind !== 'image');
    const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));

    function clearLayer(which) {
        const record = records[which];
        records[which] = null;
        if (record?.element) {
            record.element.onload = null;
            record.element.onerror = null;
        }
        if (record?.element?.matches('video,audio')) {
            record.element.pause();
            record.element.removeAttribute('src');
            record.element.load();
        } else if (record?.kind === 'image') record.element.removeAttribute('src');
        if (record?.url && record.url !== records.original?.url && record.url !== records.output?.url) URL.revokeObjectURL(record.url);
        layers[which].replaceChildren();
    }

    function resetClips() {
        layers.original.style.clipPath = 'none';
        layers.output.style.clipPath = 'none';
    }

    function updateGeometry() {
        visible = null;
        if (!hasPair() || mode !== 'split' || hasMedia()) {
            reveal.hidden = true;
            resetClips();
            return;
        }
        const frame = canvas.getBoundingClientRect();
        const viewport = stage.getBoundingClientRect();
        const origin = host.getBoundingClientRect();
        const viewportLeft = viewport.left + stage.clientLeft;
        const viewportTop = viewport.top + stage.clientTop;
        const left = Math.max(frame.left, viewportLeft);
        const top = Math.max(frame.top, viewportTop);
        const right = Math.min(frame.right, viewportLeft + stage.clientWidth);
        const bottom = Math.min(frame.bottom, viewportTop + stage.clientHeight);
        if (right <= left || bottom <= top || frame.width <= 0) {
            reveal.hidden = true;
            return;
        }
        // Keep the divider inside the currently visible image, including when
        // the registered canvas is zoomed beyond the scroll viewport.
        const width = right - left;
        const x = left + width * split / 100;
        const cutoff = split === 0 ? 0 : split === 100 ? frame.width : clamp(x - frame.left, 0, frame.width);
        visible = { left, top, right, bottom, width, x };
        // Complementary clipping is essential: a transparent result must show
        // the checkerboard, never the original image underneath its right side.
        layers.original.style.clipPath = `inset(0 ${frame.width - cutoff}px 0 0)`;
        layers.output.style.clipPath = `inset(0 0 0 ${cutoff}px)`;
        const originX = origin.left + host.clientLeft;
        const originY = origin.top + host.clientTop;
        divider.style.left = `${x - originX}px`;
        divider.style.top = `${top - originY}px`;
        divider.style.height = `${bottom - top}px`;
        divider.setAttribute('aria-valuenow', String(Math.round(split)));
        divider.setAttribute('aria-valuetext', `${Math.round(split)}% original on the left, ${Math.round(100 - split)}% result on the right`);
        labels.original.style.left = `${left - originX + 12}px`;
        labels.original.style.right = 'auto';
        labels.original.style.top = `${top - originY + 12}px`;
        labels.output.style.left = 'auto';
        labels.output.style.right = `${host.clientWidth - (right - originX) + 12}px`;
        labels.output.style.top = `${top - originY + 12}px`;
        labels.original.hidden = width * split / 100 < 100;
        labels.output.hidden = width * (100 - split) / 100 < 100;
        reveal.hidden = false;
    }

    function scheduleGeometry() {
        if (geometryFrame) return;
        geometryFrame = requestAnimationFrame(() => {
            geometryFrame = 0;
            updateGeometry();
        });
    }

    function updateControls() {
        const original = records.original, output = records.output;
        const pair = hasPair();
        const hasImage = [original, output].some(record => record?.kind === 'image' && record.loaded);
        controls.original.disabled = !original?.loaded;
        controls.output.disabled = !output?.loaded;
        controls.split.disabled = !pair;
        get('compare-hint').hidden = !pair || mode !== 'split';
        controls.zoom.disabled = !hasImage;
        const media = hasMedia();
        stage.classList.toggle('is-media', media);
        layers.original.style.opacity = '1';
        layers.output.style.opacity = '1';
        if (media) {
            for (const name of ['original', 'split', 'output']) {
                controls[name].disabled = true;
                controls[name].setAttribute('aria-pressed', 'false');
            }
            controls.zoom.disabled = true;
            layers.original.hidden = !original;
            layers.output.hidden = !output;
            get('compare-dimensions-note').textContent = original?.kind === 'file' || output?.kind === 'file'
                ? 'Compare the sizes below. Non-media files are not opened in the preview.'
                : 'Review the original and result independently. The divider is available for still images.';
            updateGeometry();
            return;
        }
        const effective = pair ? mode
            : output?.loaded && (!original?.loaded || mode === 'output') ? 'output' : 'original';
        for (const name of ['original', 'split', 'output']) controls[name].setAttribute('aria-pressed', String(effective === name));
        layers.original.hidden = !original || effective === 'output';
        layers.output.hidden = !output || effective === 'original';
        let note = 'Drag the divider to compare the original on the left with the result on the right.';
        if (pair) {
            const dimensions = `${original.width.toLocaleString()} × ${original.height.toLocaleString()} → ${output.width.toLocaleString()} × ${output.height.toLocaleString()} px`;
            const same = original.width === output.width && original.height === output.height;
            note = same ? `${dimensions}. Both images share the same position and zoom.` : `${dimensions}. Result is fitted within the original frame without stretching; resizing or cropping can change alignment.`;
            if (controls.zoom.value !== 'fit') note += ' Drag the image to pan; drag the divider to compare.';
        } else if (original?.animated && original.loaded && output?.loaded) note = 'Animated previews play independently. Use Original or Result; the comparison divider is available for still images.';
        else if (original?.failed || output?.failed) note = 'This browser cannot preview this format. The original and any completed download remain available.';
        else if (original?.loaded) note = 'Original loaded. Compress this file to compare its result.';
        else if (output?.loaded) note = 'Result preview. The original preview will load when processing is idle.';
        else if (original || output) note = 'Decoding the image preview…';
        get('compare-dimensions-note').textContent = note;
        updateGeometry();
    }

    function layout() {
        const reference = records.original?.loaded ? records.original : records.output?.loaded ? records.output : null;
        if (!reference || hasMedia()) {
            canvas.style.width = '';
            canvas.style.height = '';
            stage.classList.remove('can-pan');
            updateGeometry();
            return;
        }
        const margin = 32;
        const availableWidth = Math.max(1, stage.clientWidth - margin);
        const availableHeight = Math.max(1, stage.clientHeight - margin);
        const scale = controls.zoom.value === 'fit'
            ? Math.min(availableWidth / reference.width, availableHeight / reference.height, 1)
            : Number(controls.zoom.value);
        canvas.style.width = `${Math.max(1, Math.round(reference.width * scale))}px`;
        canvas.style.height = `${Math.max(1, Math.round(reference.height * scale))}px`;
        stage.classList.toggle('can-pan', canvas.offsetWidth > stage.clientWidth || canvas.offsetHeight > stage.clientHeight);
        updateGeometry();
    }

    function setLayer(which, blob, mime, analysis = {}, unchanged = false) {
        // Repainting status or settings should not restart an 8K image decode.
        if (blob && records[which]?.blob === blob && records[which].mime === mime) return;
        clearLayer(which);
        const kind = mime?.split('/')[0];
        if (!(blob instanceof Blob)) {
            updateControls(); layout(); return;
        }
        if (!['image', 'audio', 'video'].includes(kind)) {
            const message = document.createElement('span');
            message.className = 'preview-placeholder';
            message.textContent = mime === 'application/gzip' ? 'Gzip archive'
                : mime === 'application/zip' ? 'ZIP archive' : 'No media preview';
            layers[which].append(message);
            records[which] = { kind: 'file', blob, mime };
            updateControls(); layout(); return;
        }
        const original = unchanged && records.original?.mime === mime ? records.original : null;
        const url = original?.url || URL.createObjectURL(blob.type === mime ? blob : blob.slice(0, blob.size, mime));
        const element = document.createElement(kind === 'image' ? 'img' : kind);
        const record = { url, blob, mime, element, kind, loaded: false, animated: original?.animated ?? Boolean(analysis.isAnimated), width: analysis.width, height: analysis.height, generation };
        records[which] = record;
        element.draggable = false;
        if (kind === 'image') {
            element.alt = which === 'original' ? 'Original image' : 'Compressed image';
            element.decoding = 'async';
            element.onload = () => {
                if (records[which] !== record || record.generation !== generation) return;
                record.width = element.naturalWidth;
                record.height = element.naturalHeight;
                record.loaded = Boolean(record.width && record.height);
                updateControls(); layout();
            };
        } else {
            element.controls = true;
            element.preload = 'metadata';
            element.setAttribute('aria-label', `${which === 'original' ? 'Original' : 'Compressed'} ${kind}`);
            record.loaded = true;
        }
        element.onerror = () => {
            if (records[which] !== record) return;
            record.failed = true;
            record.loaded = false;
            const message = document.createElement('span');
            message.className = 'preview-placeholder';
            message.textContent = `The browser cannot preview the ${which === 'original' ? 'original' : 'result'} format.`;
            layers[which].replaceChildren(message);
            updateControls(); layout();
        };
        element.src = url;
        layers[which].append(element);
        updateControls(); layout();
    }

    function setMode(next) { mode = next; updateControls(); }
    controls.original.onclick = () => setMode('original');
    controls.split.onclick = () => setMode('split');
    controls.output.onclick = () => setMode('output');
    controls.zoom.onchange = () => {
        layout();
        stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2);
        stage.scrollTop = Math.max(0, (stage.scrollHeight - stage.clientHeight) / 2);
        updateControls();
    };

    divider.setAttribute('aria-orientation', 'horizontal');
    divider.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !hasPair() || mode !== 'split') return;
        updateGeometry();
        if (!visible) return;
        event.stopPropagation();
        event.preventDefault();
        divider.focus({ preventScroll: true });
        revealDrag = { id: event.pointerId, offset: visible.x - event.clientX };
        divider.setPointerCapture(event.pointerId);
        divider.classList.add('is-dragging');
    });
    divider.addEventListener('pointermove', event => {
        if (!revealDrag || revealDrag.id !== event.pointerId || !visible) return;
        event.stopPropagation();
        event.preventDefault();
        split = clamp((event.clientX + revealDrag.offset - visible.left) / visible.width * 100, 0, 100);
        scheduleGeometry();
    });
    function stopRevealDrag(event) {
        if (!revealDrag || (event && event.pointerId !== revealDrag.id)) return;
        event?.stopPropagation();
        revealDrag = null;
        divider.classList.remove('is-dragging');
        updateGeometry();
    }
    divider.addEventListener('pointerup', stopRevealDrag);
    divider.addEventListener('pointercancel', stopRevealDrag);
    divider.addEventListener('lostpointercapture', stopRevealDrag);
    divider.addEventListener('keydown', event => {
        if (!hasPair() || mode !== 'split') return;
        const increment = event.shiftKey ? 10 : 1;
        const values = {
            ArrowLeft: split - increment, ArrowDown: split - increment,
            ArrowRight: split + increment, ArrowUp: split + increment,
            Home: 0, End: 100, PageDown: split - 10, PageUp: split + 10
        };
        if (!(event.key in values)) return;
        event.stopPropagation();
        event.preventDefault();
        split = clamp(values[event.key], 0, 100);
        updateGeometry();
    });

    stage.addEventListener('pointerdown', event => {
        if (event.button !== 0 || hasMedia() || !stage.classList.contains('can-pan')) return;
        panDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop };
        stage.setPointerCapture(event.pointerId);
        stage.classList.add('is-panning');
        event.preventDefault();
    });
    stage.addEventListener('pointermove', event => {
        if (!panDrag || event.pointerId !== panDrag.id) return;
        stage.scrollLeft = panDrag.left - (event.clientX - panDrag.x);
        stage.scrollTop = panDrag.top - (event.clientY - panDrag.y);
    });
    function stopPan() { panDrag = null; stage.classList.remove('is-panning'); }
    stage.addEventListener('pointerup', stopPan);
    stage.addEventListener('pointercancel', stopPan);
    stage.addEventListener('lostpointercapture', stopPan);
    stage.addEventListener('scroll', scheduleGeometry, { passive: true });
    const observer = new ResizeObserver(layout);
    observer.observe(stage);
    const canvasObserver = new ResizeObserver(scheduleGeometry);
    canvasObserver.observe(canvas);
    updateControls();

    return {
        setOriginal(blob, mime, analysis) { setLayer('original', blob, mime, analysis); },
        setOutput(blob, mime, unchanged) { setLayer('output', blob, mime, {}, unchanged); },
        clearOutput() { clearLayer('output'); updateControls(); layout(); },
        reset() {
            generation++;
            clearLayer('original'); clearLayer('output');
            stage.scrollLeft = 0; stage.scrollTop = 0;
            stage.classList.remove('can-pan', 'is-panning');
            divider.classList.remove('is-dragging');
            panDrag = null; revealDrag = null;
            mode = 'split'; split = 50;
            updateControls(); layout();
        },
        destroy() {
            observer.disconnect(); canvasObserver.disconnect();
            stage.removeEventListener('scroll', scheduleGeometry);
            if (geometryFrame) cancelAnimationFrame(geometryFrame);
            clearLayer('original'); clearLayer('output');
        }
    };
}
