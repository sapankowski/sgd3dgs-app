// Browser check of how the editor handles spherical harmonics (SH) when a selection or layer
// is rotated, on the LERF-Mask ramen scene (degree-3 SH). Drives a real Chrome through the
// editor's WebMCP tools, so it needs WebGPU and a built editor:
//
//   npm run build
//   node scripts/browser-sh-rotation.mjs <point_cloud.ply> <out-dir>
//
// CHROME_PATH overrides the browser. It reports (1) whether rotating the object equals orbiting
// the camera the other way, which holds only if SH turns with the object, for the layer path
// and the per-instance palette path; (2) how much of the picture SH contributes in a 164K
// Gaussian region around the bowl, before and after rotation; (3) selection, transform and
// undo latency. The default camera, pivot and region are for the ramen bowl.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [plyPath, outDir] = process.argv.slice(2);
if (!plyPath || !outDir) {
    console.error('usage: browser-sh-rotation.mjs <point_cloud.ply> <out-dir>');
    process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };

const server = http.createServer(async (req, res) => {
    try {
        const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        if (pathname === '/scene.ply') {
            res.setHeader('Content-Length', fs.statSync(plyPath).size);
            fs.createReadStream(plyPath).pipe(res);
            return;
        }
        const file = path.resolve(root, 'dist', `.${pathname === '/' ? '/index.html' : pathname}`);
        if (!file.startsWith(path.join(root, 'dist'))) throw new Error('outside dist');
        res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream');
        res.end(await fsp.readFile(file));
    } catch {
        res.writeHead(404).end();
    }
});

const experiment = async (params) => {
    const provider = document.modelContext ?? navigator.modelContext;
    const tools = await provider.getTools();
    const call = async (name, input = {}) => {
        const raw = await provider.executeTool(tools.find((t) => t.name === name), input);
        const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r)}`);
        return r;
    };
    const W = 640, H = 480;
    const findImage = (o) => {
        if (!o || typeof o !== 'object') return null;
        if (o.type === 'image' && o.data) return o.data;
        for (const v of Object.values(o)) { const f = findImage(v); if (f) return f; }
        return null;
    };
    const decode = async (b64) => {
        const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const g = new OffscreenCanvas(W, H).getContext('2d');
        g.drawImage(bmp, 0, 0);
        return g.getImageData(0, 0, W, H);
    };
    // mean absolute RGB difference in 0-255 units, optionally over a pixel mask
    const diff = (a, b, mask) => {
        let sum = 0, n = 0, max = 0;
        for (let i = 0; i < a.data.length; i += 4) {
            if (mask && !mask[i >> 2]) continue;
            for (let k = 0; k < 3; k++) { const d = Math.abs(a.data[i + k] - b.data[i + k]); sum += d; if (d > max) max = d; }
            n += 3;
        }
        return { mean: +(sum / n).toFixed(3), max };
    };
    const render = async (pose, extra = {}) => {
        const b64 = findImage(await call('render_view', { width: W, height: H, format: 'png', ...pose, ...extra }));
        return { img: await decode(b64), b64 };
    };
    // the first frames after an edit are still converging (stochastic culling, sort):
    // return only once two consecutive frames agree
    const settle = async (pose, extra) => {
        let previous = await render(pose, extra);
        for (let i = 0; i < 40; i++) {
            const current = await render(pose, extra);
            if (diff(previous.img, current.img).mean < 0.05) return current;
            previous = current;
        }
        throw new Error('Render did not converge within 40 comparisons');
    };
    const time = async (fn) => { const t = performance.now(); const r = await fn(); return [+(performance.now() - t).toFixed(1), r]; };
    const rotY = (v, p, deg) => {
        const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
        const d = [v[0] - p[0], v[1] - p[1], v[2] - p[2]];
        return [p[0] + d[0] * c + d[2] * s, p[1] + d[1], p[2] - d[0] * s + d[2] * c];
    };
    const diffPng = async (a, b, gain) => {
        const c = new OffscreenCanvas(W, H), g = c.getContext('2d'), o = g.createImageData(W, H);
        for (let i = 0; i < a.data.length; i += 4) { for (let k = 0; k < 3; k++) o.data[i + k] = Math.min(255, Math.abs(a.data[i + k] - b.data[i + k]) * gain); o.data[i + 3] = 255; }
        g.putImageData(o, 0, 0);
        const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
        let s = ''; for (const x of bytes) s += String.fromCharCode(x); return btoa(s);
    };
    const orangeMask = (img) => { const m = new Uint8Array(W * H); for (let i = 0; i < m.length; i++) m[i] = img.data[i * 4] - img.data[i * 4 + 2] > 60 ? 1 : 0; return m; };

    const { camera: C, target: T, region } = params;
    const P = T;
    const pose = { position: C, target: T, fov: 85 };
    const out = { consistency: {}, subset: {}, timing: {} };
    const images = [];

    const loadStart = performance.now();
    await call('import_url', { url: params.url });
    out.timing.importMs = +(performance.now() - loadStart).toFixed(0);
    const layer = (await call('get_scene')).layers[0].id;
    out.gaussians = (await call('get_scene')).layers[0].total;
    await call('set_view', { shBands: 3 });

    // wait until two frames a moment apart agree: the scene finishes post-load work shortly after import
    let stable = false;
    for (let i = 0; i < 40 && !stable; i++) {
        const a = await settle(pose);
        await new Promise((r) => setTimeout(r, 1000));
        stable = diff(a.img, (await settle(pose)).img).mean < 0.05;
    }
    out.stable = stable;

    for (const bands of [3, 0]) {
        await call('set_view', { shBands: bands });
        const I0 = await settle(pose);
        out.consistency[`bands${bands}`] = {};
        for (const theta of [45, 90, 180]) {
            const B = await settle({ position: rotY(C, P, -theta), target: rotY(T, P, -theta), fov: 85 });
            await call('transform', { layer, scope: 'layer', rotate: [0, theta, 0], center: P });
            const Al = await settle(pose);
            await call('undo');
            await call('set_selection', { layer, mode: 'all' });
            await call('transform', { layer, scope: 'selection', rotate: [0, theta, 0], center: P });
            const As = await settle(pose);
            await call('undo');
            await call('undo');
            const R = await settle(pose);
            out.consistency[`bands${bands}`][theta] = { layerVsOrbit: diff(Al.img, B.img).mean, selectionVsOrbit: diff(As.img, B.img).mean, layerVsSelection: diff(Al.img, As.img).mean, undoRestores: diff(R.img, I0.img).mean };
        }
    }

    await call('set_view', { shBands: 3 });
    await call('set_selection', { layer, mode: 'none' });
    const selectMs = [];
    for (const [i, axis] of ['x', 'y', 'z'].entries()) {
        const [ms] = await time(() => call('select_property', { layer, property: axis, min: region[axis][0], max: region[axis][1], op: i ? 'intersect' : 'replace' }));
        selectMs.push(ms);
    }
    out.timing.selectPropertyMs = selectMs;
    out.subset.selected = (await call('get_scene')).layers[0].selected;
    const kept = {};
    for (const theta of [0, 90, 180]) {
        if (theta) await call('transform', { layer, scope: 'selection', rotate: [0, theta, 0] });
        const m = orangeMask((await settle(pose, { mode: 'selection' })).img);
        await call('set_view', { shBands: 3 });
        const I3 = await settle(pose);
        await call('set_view', { shBands: 0 });
        const I0 = await settle(pose);
        await call('set_view', { shBands: 3 });
        const contribution = diff(I3.img, I0.img, m);
        out.subset[`rotation${theta}`] = { maskPixels: m.reduce((s, v) => s + v, 0), shMean: contribution.mean, shMax: contribution.max, shMeanWholeImage: diff(I3.img, I0.img).mean };
        images.push({ name: `subset_${theta}_sh3.png`, b64: I3.b64 }, { name: `subset_${theta}_sh0.png`, b64: I0.b64 }, { name: `subset_${theta}_sh_diff_x6.png`, b64: await diffPng(I3.img, I0.img, 6) });
        kept[theta] = I3;
        if (theta) await call('undo');
    }
    out.subset.rotation90VsUnrotatedMean = diff(kept[0].img, kept[90].img).mean;

    const t = { selection: [], undo: [], selectionAll: [], layer: [] };
    for (let i = 0; i < 5; i++) {
        t.selection.push((await time(() => call('transform', { layer, scope: 'selection', rotate: [0, 30, 0] })))[0]);
        t.undo.push((await time(() => call('undo')))[0]);
    }
    await call('set_selection', { layer, mode: 'all' });
    for (let i = 0; i < 5; i++) { t.selectionAll.push((await time(() => call('transform', { layer, scope: 'selection', rotate: [0, 30, 0] })))[0]); await call('undo'); }
    await call('undo');
    for (let i = 0; i < 5; i++) { t.layer.push((await time(() => call('transform', { layer, scope: 'layer', rotate: [0, 30, 0] })))[0]); await call('undo'); }
    out.timing.transformMs = t;
    return { out, images };
};

const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'sh-rotation-'));
let chrome;
let ws;
try {
    await fsp.mkdir(outDir, { recursive: true });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    chrome = spawn(chromePath, [`--user-data-dir=${path.join(temporary, 'profile')}`, '--remote-debugging-port=0', '--enable-blink-features=WebMCP,WebMCPTesting', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--window-size=1100,800', 'about:blank'], { stdio: 'ignore' });
    let port;
    for (let i = 0; i < 100 && !port; i++) {
        try { port = (await fsp.readFile(path.join(temporary, 'profile/DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { await delay(100); }
    }
    if (!port) throw new Error('Chrome did not start');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let nextId = 0;
    const pending = new Map();
    ws.onmessage = ({ data }) => {
        const m = JSON.parse(data);
        const task = m.id && pending.get(m.id);
        if (task) { pending.delete(m.id); m.error ? task.reject(new Error(JSON.stringify(m.error))) : task.resolve(m.result); }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Page.navigate', { url });
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
        ready = (await send('Runtime.evaluate', { expression: '!!window.editor', returnByValue: true })).result.value;
        if (!ready) await delay(100);
    }
    if (!ready) throw new Error('Editor did not initialise; run npm run build first');
    // world coordinates (the import turns the PLY 180 degrees about Z); the box covers the yellow bowl
    const params = { url: `${url}scene.ply`, camera: [-2.0235, -0.3782, 2.1452], target: [0.445, -1.675, 2.0547], region: { x: [-0.87, 1.76], y: [-2.63, -0.72], z: [1.1, 3.01] } };
    const result = await send('Runtime.evaluate', { expression: `(${experiment.toString()})(${JSON.stringify(params)})`, awaitPromise: true, returnByValue: true, timeout: 900000 });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    const { out, images } = result.result.value;
    for (const image of images) await fsp.writeFile(path.join(outDir, image.name), Buffer.from(image.b64, 'base64'));
    await fsp.writeFile(path.join(outDir, 'sh-rotation.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out, null, 2));
    await send('Browser.close');
} finally {
    ws?.close();
    chrome?.kill();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
