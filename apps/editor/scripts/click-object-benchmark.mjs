// Browser benchmark for click-to-object selection (Week 3, Person 2), on a scene with a
// per-Gaussian label array and a scene.json (see scripts/make_exploratory_manifest.py).
// It drives a real Chrome through the editor's WebMCP tools and CDP, so it needs WebGPU and
// a built editor:
//
//   npm run build
//   node scripts/click-object-benchmark.mjs <scene-dir> <labels.npy> <out-dir>
//
// <scene-dir> holds scene.json and the PLY at its `source.path` (point_cloud.ply if that file
// is missing); <labels.npy> is a file name inside it. CHROME_PATH overrides the browser.
// TARGET_ID is the object used for the robustness checks (default: the first object whose name
// contains "bowl", else 108). PICK_MIN_ALPHA sets the object panel's faint-Gaussian threshold
// (default 0: every Gaussian can be clicked). The camera poses are for the ramen scene.
// Objects whose `movable` is omitted count as movable (the schema default).
//
// With a single listed object (a canonical package such as the Week 4 bowl), all easy clicks go
// to that object, spread at least 40 px apart, and the checks that need a second object are
// reported as skipped. A run that finds fewer than EASY_COUNT easy clicks says so and marks the
// easy-click result incomplete rather than scoring it against a smaller denominator.
//
// Ground truth for "which object is under this pixel" is the editor's own selection render:
// each object is selected through the Objects list and rendered in `selection` mode, and a
// pixel belongs to the object whose render shows it orange (and to no other). Easy clicks are
// pixels deep inside one object. The click path under test (pickIds -> ObjectIndex ->
// SelectObjectOp) is not involved in producing that truth. Each selection is also checked
// against the PLY itself: the selected count and the selection bounding box must equal those
// of the label's Gaussians read straight from the file.
//
// It writes results.json and screenshots to <out-dir>. Phases: easy clicks, click latency
// (pointerup to the next frames), network requests during clicks, a grid sweep that finds
// failure cases, and robustness checks (undo, replace, drag, delete + restore). Everything
// runs twice: with the single-pixel pick and with the 5x5 weighted vote (src/pick-vote.ts).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [sceneDir, labelsName, outDir] = process.argv.slice(2);
if (!sceneDir || !labelsName || !outDir) {
    console.error('usage: click-object-benchmark.mjs <scene-dir> <labels.npy> <out-dir>');
    process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const manifestPly = JSON.parse(fs.readFileSync(path.join(sceneDir, 'scene.json'), 'utf8')).source?.path;
const plyName = manifestPly && fs.existsSync(path.join(sceneDir, manifestPly)) ? manifestPly : 'point_cloud.ply';
const served = { '/scene.ply': plyName, '/scene.json': 'scene.json', '/object_id.npy': labelsName };

const EASY_MIN_DEPTH = 10; // an easy click is at least this many pixels (L1) inside one object
const EASY_COUNT = 20;
const SWEEP_STEP = 48;
const LATENCY_PASSES = 3;
const BOUNDS_TOLERANCE = 0.01;

// ---- camera poses (world coordinates; the import turns the PLY 180 degrees about Z) ------
const C = [-2.0235, -0.3782, 2.1452];
const T = [0.445, -1.675, 2.0547];
const scaleFrom = (v, p, k) => v.map((x, i) => p[i] + (x - p[i]) * k);
const rotY = (v, p, deg) => {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const d = [v[0] - p[0], v[1] - p[1], v[2] - p[2]];
    return [p[0] + d[0] * c + d[2] * s, p[1] + d[1], p[2] - d[0] * s + d[2] * c];
};
const poses = {
    closeup: { position: C, target: T, fov: 85 },
    overview: { position: rotY(scaleFrom(C, T, 1.6), T, -40), target: T, fov: 85 }
};

const server = http.createServer(async (req, res) => {
    try {
        const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        if (served[pathname]) {
            const file = path.join(sceneDir, served[pathname]);
            res.setHeader('Content-Length', fs.statSync(file).size);
            fs.createReadStream(file).pipe(res);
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

// ---- ground truth from the files: per-label count and bounds, in file order --------------
const readOracle = async () => {
    const ply = await fsp.readFile(path.join(sceneDir, plyName));
    const end = ply.indexOf('end_header\n') + 'end_header\n'.length;
    const header = ply.subarray(0, end).toString('latin1').split('\n');
    const count = +header.find((l) => l.startsWith('element vertex')).split(' ')[2];
    const props = header.filter((l) => l.startsWith('property')).map((l) => l.split(' ')[2]);
    const stride = props.length * 4;
    const [ix, iy, iz] = ['x', 'y', 'z'].map((n) => props.indexOf(n));
    const npy = await fsp.readFile(path.join(sceneDir, labelsName));
    const labels = new Uint16Array(npy.buffer, npy.byteOffset + 10 + npy.readUInt16LE(8), count);
    const stats = new Map();
    for (let i = 0; i < count; i++) {
        const id = labels[i];
        let s = stats.get(id);
        if (!s) stats.set(id, (s = { count: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }));
        s.count++;
        const o = end + i * stride;
        const p = [ply.readFloatLE(o + ix * 4), ply.readFloatLE(o + iy * 4), ply.readFloatLE(o + iz * 4)];
        for (let k = 0; k < 3; k++) { if (p[k] < s.min[k]) s.min[k] = p[k]; if (p[k] > s.max[k]) s.max[k] = p[k]; }
    }
    return { count, stats };
};
// selection bounds are reported in world space, where the import has turned the PLY 180 degrees about Z
const worldBounds = (s) => ({ min: [-s.max[0], -s.max[1], s.min[2]], max: [-s.min[0], -s.min[1], s.max[2]] });
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= BOUNDS_TOLERANCE);

// ---- pixel maps ---------------------------------------------------------------------------
// L1 distance of every pixel to the nearest pixel owned by something else (or the image edge)
const distanceToChange = (owner, w, h) => {
    const INF = 60000;
    const d = new Uint16Array(w * h).fill(INF);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x, o = owner[p];
            if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || owner[p - 1] !== o || owner[p + 1] !== o || owner[p - w] !== o || owner[p + w] !== o) d[p] = 0;
        }
    }
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            if (x > 0 && d[p - 1] + 1 < d[p]) d[p] = d[p - 1] + 1;
            if (y > 0 && d[p - w] + 1 < d[p]) d[p] = d[p - w] + 1;
        }
    }
    for (let y = h - 1; y >= 0; y--) {
        for (let x = w - 1; x >= 0; x--) {
            const p = y * w + x;
            if (x < w - 1 && d[p + 1] + 1 < d[p]) d[p] = d[p + 1] + 1;
            if (y < h - 1 && d[p + w] + 1 < d[p]) d[p] = d[p + w] + 1;
        }
    }
    return d;
};
const quantile = (values, q) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;
};
const round = (v, n = 1) => (v === null ? null : +v.toFixed(n));

const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'click-bench-'));
let chrome;
let ws;
try {
    await fsp.mkdir(outDir, { recursive: true });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    chrome = spawn(chromePath, [`--user-data-dir=${path.join(temporary, 'profile')}`, '--remote-debugging-port=0', '--enable-blink-features=WebMCP,WebMCPTesting', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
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
    const requests = [];
    let counting = false;
    ws.onmessage = ({ data }) => {
        const m = JSON.parse(data);
        const task = m.id && pending.get(m.id);
        if (task) { pending.delete(m.id); m.error ? task.reject(new Error(JSON.stringify(m.error))) : task.resolve(m.result); }
        if (m.method === 'Network.requestWillBeSent' && counting) requests.push(m.params.request.url);
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
    const page = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 600000 });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Network.enable');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // the object panel's file input is never attached to the page: capture it when its Load button clicks it
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
        const orig = HTMLInputElement.prototype.click;
        HTMLInputElement.prototype.click = function () { if (this.type === 'file') { window.__fileInput = this; return; } return orig.apply(this, arguments); };
    ` });
    await send('Page.navigate', { url });
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
        ready = await page('!!window.editor');
        if (!ready) await delay(100);
    }
    if (!ready) throw new Error('Editor did not initialise; run npm run build first');

    await page(`(async () => {
        const provider = document.modelContext ?? navigator.modelContext;
        const tools = await provider.getTools();
        window.__call = async (name, input = {}) => {
            const raw = await provider.executeTool(tools.find((t) => t.name === name), input);
            const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!r.ok) throw new Error(name + ': ' + JSON.stringify(r));
            return r;
        };
        // orange mask (1 byte per pixel) of a selection-mode render of the live camera
        window.__mask = async (args) => {
            const r = await window.__call('render_view', { format: 'png', mode: 'selection', ...args });
            const find = (o) => { if (!o || typeof o !== 'object') return null; if (o.type === 'image' && o.data) return o.data; for (const v of Object.values(o)) { const f = find(v); if (f) return f; } return null; };
            const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(find(r)), (c) => c.charCodeAt(0))], { type: 'image/png' }));
            const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
            g.drawImage(bmp, 0, 0);
            const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
            const m = new Uint8Array(bmp.width * bmp.height);
            for (let i = 0; i < m.length; i++) m[i] = d[i * 4] - d[i * 4 + 2] > 60 ? 1 : 0;
            let s = '';
            for (let i = 0; i < m.length; i += 0x8000) s += String.fromCharCode.apply(null, m.subarray(i, i + 0x8000));
            return { w: bmp.width, h: bmp.height, b64: btoa(s) };
        };
        // click-to-highlight timing: pointerup to the selection change, and to two frames later
        window.__lat = [];
        let t0 = 0;
        window.__resetClick = () => { t0 = 0; };
        addEventListener('pointerup', () => { t0 = performance.now(); }, true);
        editor.on('selectionChanged', () => {
            // a change long after the last click came from something else (a tool call, undo)
            if (!t0 || performance.now() - t0 > 500) return;
            const t1 = performance.now(), start = t0;
            t0 = 0;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                window.__lat.push({ toSelection: t1 - start, toFrame: performance.now() - start });
            }));
        });
        window.__marks = (points) => {
            document.querySelectorAll('.__mark').forEach((e) => e.remove());
            points.forEach((p, i) => {
                const e = document.createElement('div');
                e.className = '__mark';
                e.textContent = p.label ?? '';
                e.style.cssText = 'position:fixed;z-index:99999;pointer-events:none;width:26px;height:26px;border:3px solid #ff2d2d;border-radius:50%;color:#fff;font:bold 12px sans-serif;text-align:center;line-height:20px;text-shadow:0 0 3px #000;left:' + (p.x - 13) + 'px;top:' + (p.y - 13) + 'px';
                document.body.appendChild(e);
            });
        };
        return true;
    })()`);
    const call = (name, input) => page(`window.__call(${JSON.stringify(name)}, ${JSON.stringify(input ?? {})})`);
    const shot = async (name, marks = []) => {
        await page(`window.__marks(${JSON.stringify(marks)})`);
        await delay(250);
        const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
        await fsp.writeFile(path.join(outDir, `${name}.jpg`), Buffer.from(data, 'base64'));
        await page(`window.__marks([])`);
    };

    const manifest = JSON.parse(await fsp.readFile(path.join(sceneDir, 'scene.json'), 'utf8'));
    const objects = manifest.objects.filter((o) => o.movable !== false);
    const nameToId = new Map(manifest.objects.map((o) => [o.name, o.object_id]));
    const TARGET = +(process.env.TARGET_ID ?? objects.find((o) => /bowl/i.test(o.name))?.object_id ?? 108);
    const single = objects.length === 1;
    console.log('reading the PLY and labels for ground truth ...');
    const oracle = await readOracle();

    const machine = {
        cpu: os.cpus()[0].model.trim(), memoryGiB: +(os.totalmem() / 2 ** 30).toFixed(0), platform: `${os.type()} ${os.release()}`,
        browser: await page('navigator.userAgent'),
        gpu: await page(`(async () => { const a = await navigator.gpu?.requestAdapter(); const i = a?.info; return i ? { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description } : null; })()`)
    };

    console.log('loading the scene ...');
    await call('import_url', { url: `${url}scene.ply` });
    await delay(3000);
    const layer = (await call('get_scene')).layers[0];
    const rect = (await call('get_scene')).viewport.rect;
    const W = rect.width, H = rect.height;
    await page(`(async () => {
        [...document.querySelectorAll('#object-panel .pcui-button')].find((b) => b.textContent.includes('Load')).click();
        const dt = new DataTransfer();
        dt.items.add(new File([await (await fetch('/scene.json')).arrayBuffer()], 'scene.json'));
        dt.items.add(new File([await (await fetch('/object_id.npy')).arrayBuffer()], 'object_id.npy'));
        window.__fileInput.files = dt.files;
        window.__fileInput.dispatchEvent(new Event('change'));
    })()`);
    await delay(1500);
    const panelStatus = () => page(`document.querySelector('#object-panel .pcui-label:not(.panel-header-label)')?.textContent`);
    const loadStatus = await panelStatus();
    if (!/objects/.test(loadStatus ?? '')) throw new Error(`labels did not load: ${loadStatus}`);
    console.log('panel:', loadStatus);
    // PICK_MIN_ALPHA: the object panel's faint-Gaussian threshold for every click (0 = off)
    const pickMinAlpha = +(process.env.PICK_MIN_ALPHA ?? 0);
    await page(`window.scene.events.fire('objects.setPickMinAlpha', ${pickMinAlpha})`);
    console.log('pick min alpha:', await page(`window.scene.events.invoke('objects.pickMinAlpha')`));

    const layerInfo = async () => (await call('get_layer', { layer: layer.id })).layer;
    const busyWait = async () => {
        for (let i = 0; i < 100; i++) {
            await delay(25);
            if (!(await call('get_scene')).busy) break;
        }
        await delay(120);
    };
    const selectButton = (id) => page(`[...document.querySelectorAll('#object-panel .pcui-button')].find((b) => b.textContent.includes('(#${id})'))?.click()`);
    const toolOn = async () => {
        if (!(await page(`document.getElementById('bottom-toolbar-object').classList.contains('active')`))) {
            await page(`document.getElementById('bottom-toolbar-object').click()`);
            await delay(300);
        }
    };
    const setPose = async (name) => { await call('set_camera', poses[name]); await delay(1500); };

    // one real mouse click; returns what the editor did and the timing of the highlight
    const click = async (x, y, clearFirst = false) => {
        if (clearFirst) {
            // one listed object: start from no selection so the click changes it and is timed
            await call('set_selection', { layer: layer.id, mode: 'none' });
            await busyWait();
            await page('window.__resetClick()');
        }
        const before = await page('window.__lat.length');
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
        await busyWait();
        const l = await layerInfo();
        const status = await panelStatus();
        const lat = await page(`window.__lat.slice(${before})`);
        const m = /^(.+): (\d+) Gaussians selected$/.exec(status ?? '');
        const id = l.selected > 0 && m ? (nameToId.get(m[1]) ?? null) : null;
        const unlisted = /\(label (\d+)\)$/.exec(status ?? '');
        return { x, y, selected: l.selected, bounds: l.selectionBounds, status, id, unlistedLabel: unlisted ? +unlisted[1] : null, latency: lat[0] ?? null };
    };
    const matchesFile = (r, id) => {
        const o = oracle.stats.get(id);
        const w = worldBounds(o);
        return r.selected === o.count && !!r.bounds && near(r.bounds.min, w.min) && near(r.bounds.max, w.max);
    };

    // ---- phase 1: per-pose ownership maps ---------------------------------------------
    console.log('building ground-truth pixel maps ...');
    const maps = {};
    const stableMask = async (id) => {
        let previous = null;
        for (let i = 0; i < 10; i++) {
            const r = await page(`window.__mask({ width: ${W}, height: ${H} })`);
            const bytes = Buffer.from(r.b64, 'base64');
            if (previous) {
                let diff = 0;
                for (let k = 0; k < bytes.length; k++) if (bytes[k] !== previous[k]) diff++;
                if (diff <= bytes.length * 0.0005) return bytes;
            }
            previous = bytes;
            await delay(200);
        }
        throw new Error(`selection render of object ${id} did not converge`);
    };
    for (const name of Object.keys(poses)) {
        await setPose(name);
        const owner = new Int32Array(W * H).fill(-1);
        const areas = {};
        for (const o of objects) {
            await selectButton(o.object_id);
            await delay(300);
            const mask = await stableMask(o.object_id);
            let area = 0;
            for (let p = 0; p < mask.length; p++) {
                if (!mask[p]) continue;
                area++;
                owner[p] = owner[p] === -1 ? o.object_id : -2;
            }
            areas[o.object_id] = area;
        }
        await call('set_selection', { layer: layer.id, mode: 'none' });
        maps[name] = { owner, dist: distanceToChange(owner, W, H), areas };
    }

    // ---- phase 2: choose the easy clicks ---------------------------------------------
    // clear of the scene panel (330 px wide), the top bars, the gizmo, the right toolbar and the bottom toolbar
    const allowed = { x0: 345, x1: W - 79, y0: 130, y1: H - 76 };
    const candidates = (poseName, id, exclude = [], spacing = 150) => {
        const { owner, dist } = maps[poseName];
        let best = null;
        for (let y = allowed.y0; y <= allowed.y1; y++) {
            for (let x = allowed.x0; x <= allowed.x1; x++) {
                const p = y * W + x;
                if (owner[p] !== id || dist[p] < EASY_MIN_DEPTH) continue;
                if (exclude.some((e) => Math.hypot(e.x - x, e.y - y) < spacing)) continue;
                if (!best || dist[p] > best.depth) best = { pose: poseName, id, x, y, depth: dist[p] };
            }
        }
        return best;
    };
    const perPoseInSingle = Math.ceil(EASY_COUNT / Object.keys(poses).length);
    const pool = [];
    for (const o of objects) {
        for (const name of Object.keys(poses)) {
            const first = candidates(name, o.object_id);
            if (!first) continue;
            pool.push(first);
            if (single) {
                const taken = [first];
                for (let next; taken.length < perPoseInSingle && (next = candidates(name, o.object_id, taken, 40));) taken.push(next);
                pool.push(...taken.slice(1));
                continue;
            }
            const second = candidates(name, o.object_id, [first]);
            if (second) pool.push(second);
        }
    }
    const perObjectCap = single ? EASY_COUNT : 3;
    const chosen = [];
    const perId = new Map();
    const take = (c) => { chosen.push(c); perId.set(c.id, (perId.get(c.id) ?? 0) + 1); };
    for (const o of objects) {
        const best = pool.filter((c) => c.id === o.object_id).sort((a, b) => b.depth - a.depth)[0];
        if (best && chosen.length < EASY_COUNT) take(best);
    }
    for (const c of pool.slice().sort((a, b) => b.depth - a.depth)) {
        if (chosen.length >= EASY_COUNT) break;
        if (chosen.includes(c) || (perId.get(c.id) ?? 0) >= perObjectCap) continue;
        take(c);
    }
    chosen.sort((a, b) => a.pose.localeCompare(b.pose));
    // within a pose, make consecutive clicks hit different objects so every click changes the selection
    const ordered = [];
    for (const name of Object.keys(poses)) {
        const group = chosen.filter((c) => c.pose === name);
        while (group.length) {
            const last = ordered.at(-1);
            const i = Math.max(0, group.findIndex((c) => !last || last.pose !== name || c.id !== last.id));
            ordered.push(group.splice(i, 1)[0]);
        }
    }
    ordered.forEach((c, i) => { c.n = i + 1; });
    const objectsWithoutEasyPoint = objects.filter((o) => !pool.some((c) => c.id === o.object_id)).map((o) => o.object_id);
    console.log(`easy clicks: ${ordered.length}, objects without an easy point: [${objectsWithoutEasyPoint}]`);
    const easyComplete = ordered.length >= EASY_COUNT;
    if (!easyComplete) {
        console.warn(`WARNING: only ${ordered.length} of ${EASY_COUNT} easy clicks found; the easy-click criterion cannot be evaluated on this run`);
    }

    // ---- screenshots of the setup ---------------------------------------------------------
    await toolOn();
    await setPose('overview');
    await shot('01_ui_loaded');
    await shot('02_easy_points_overview', ordered.filter((c) => c.pose === 'overview').map((c) => ({ x: c.x, y: c.y, label: c.n })));
    await setPose('closeup');
    await shot('03_easy_points_closeup', ordered.filter((c) => c.pose === 'closeup').map((c) => ({ x: c.x, y: c.y, label: c.n })));

    const setPickMode = async (mode) => {
        const button = `[...document.querySelectorAll('#object-panel .pcui-button')].find((b) => b.textContent.startsWith('Pick:'))`;
        const want = mode === 'vote' ? '5×5' : 'single';
        for (let i = 0; i < 2; i++) {
            if ((await page(`${button}.textContent`)).includes(want)) return;
            await page(`${button}.click()`);
            await delay(150);
        }
        throw new Error(`could not switch the pick mode to ${mode}`);
    };

    // ---- phases 3 to 6, once per pick mode ------------------------------------------------
    const runMode = async (mode) => {
    console.log(`\n== pick mode: ${mode}`);
    await setPickMode(mode);
    await call('set_selection', { layer: layer.id, mode: 'none' });
    requests.length = 0;
    counting = true;
    const resourcesBefore = await page(`performance.getEntriesByType('resource').length`);
    const easy = [];
    const shotsOf = new Set([String(TARGET), String(ordered.find((c) => c.id !== TARGET)?.id)]);
    const shotDone = new Set();
    for (const name of Object.keys(poses)) {
        await setPose(name);
        for (const c of ordered.filter((e) => e.pose === name)) {
            const r = await click(c.x, c.y, single);
            const ok = r.id === c.id && matchesFile(r, c.id);
            easy.push({ n: c.n, pose: name, x: c.x, y: c.y, depth: c.depth, expected: c.id, actual: r.id, unlistedLabel: r.unlistedLabel, selected: r.selected, matchesFile: r.id === c.id ? matchesFile(r, c.id) : null, pass: ok, latency: r.latency });
            if (name === 'overview' && shotsOf.has(String(c.id)) && !shotDone.has(c.id)) {
                shotDone.add(c.id);
                await shot(`04_click_${manifest.objects.find((o) => o.object_id === c.id).name.replace(/\s+/g, '_')}_${mode}`, [{ x: c.x, y: c.y }]);
            }
        }
    }
    const latencyClicks = [];
    for (let pass = 0; pass < LATENCY_PASSES; pass++) {
        for (const name of Object.keys(poses)) {
            await setPose(name);
            await call('set_selection', { layer: layer.id, mode: 'none' });
            for (const c of ordered.filter((e) => e.pose === name)) {
                const r = await click(c.x, c.y, single);
                latencyClicks.push({ pose: name, expected: c.id, actual: r.id, latency: r.latency });
            }
        }
    }
    counting = false;
    const resourcesAfter = await page(`performance.getEntriesByType('resource').length`);
    const timed = [...easy.map((e) => e.latency), ...latencyClicks.map((e) => e.latency)].filter(Boolean);
    const cold = timed[0];
    const warm = timed.slice(1);
    const stat = (k) => ({ p50: round(quantile(warm.map((t) => t[k]), 0.5)), p95: round(quantile(warm.map((t) => t[k]), 0.95)), max: round(Math.max(...warm.map((t) => t[k]))) });
    const latency = { clicksTimed: timed.length, cold: cold && { toSelection: round(cold.toSelection), toFrame: round(cold.toFrame) }, toSelection: stat('toSelection'), toFrame: stat('toFrame'), toFrameSamples: warm.map((t) => round(t.toFrame)) };
    const network = { httpRequestsDuringClicks: requests.filter((u) => /^https?:/.test(u)).length, urls: requests.filter((u) => /^https?:/.test(u)).slice(0, 10), resourceEntriesDelta: resourcesAfter - resourcesBefore };
    console.log('easy clicks passed:', easy.filter((e) => e.pass).length, '/', easy.length);
    console.log('latency:', JSON.stringify(latency), 'network:', JSON.stringify(network));

    // ---- phase 5: grid sweep, to find failure cases ---------------------------------------
    console.log('grid sweep ...');
    const sweep = [];
    for (const name of Object.keys(poses)) {
        await setPose(name);
        await call('set_selection', { layer: layer.id, mode: 'none' });
        const { owner, dist } = maps[name];
        for (let y = allowed.y0; y <= allowed.y1; y += SWEEP_STEP) {
            for (let x = allowed.x0; x <= allowed.x1; x += SWEEP_STEP) {
                const p = y * W + x;
                if (owner[p] === -2) continue;
                const expected = owner[p] === -1 ? null : owner[p];
                const r = await click(x, y);
                sweep.push({ pose: name, x, y, expected, actual: r.id, unlistedLabel: r.unlistedLabel, depth: dist[p], pass: r.id === expected && (r.id === null || matchesFile(r, r.id)), selected: r.selected });
            }
        }
    }
    const buckets = { '0-4': [0, 4], '5-12': [5, 12], '13+': [13, 1e9] };
    const bySweepDepth = Object.fromEntries(Object.entries(buckets).map(([k, [lo, hi]]) => {
        const rows = sweep.filter((s) => s.depth >= lo && s.depth <= hi);
        return [k, { clicks: rows.length, passed: rows.filter((s) => s.pass).length }];
    }));
    const failures = sweep.filter((s) => !s.pass);
    console.log('sweep:', sweep.length, 'clicks,', failures.length, 'differ from the render-based expectation', JSON.stringify(bySweepDepth));
    const sweepPassedOnObjects = sweep.filter((s) => s.expected !== null);
    const sweepOnBackground = sweep.filter((s) => s.expected === null);
    const sweepSummary = { step: SWEEP_STEP, clicks: sweep.length, passed: sweep.filter((s) => s.pass).length, onObjects: { clicks: sweepPassedOnObjects.length, passed: sweepPassedOnObjects.filter((s) => s.pass).length }, onBackground: { clicks: sweepOnBackground.length, passed: sweepOnBackground.filter((s) => s.pass).length }, byDepthPx: bySweepDepth, byObject: {} };
    for (const s of sweep) {
        const row = (sweepSummary.byObject[s.expected ?? 'background'] ??= { clicks: 0, passed: 0 });
        row.clicks++;
        if (s.pass) row.passed++;
    }

    // ---- phase 6: robustness checks ---------------------------------------------------------
    console.log('robustness checks ...');
    const robustness = [];
    const check = (name, pass, detail) => { robustness.push({ name, pass, detail }); console.log(pass ? 'ok  ' : 'FAIL', name, JSON.stringify(detail)); };
    await setPose('overview');
    // a bowl point the easy phase of this mode selected correctly, so a failed easy click
    // does not cascade into every check below
    const bowl = easy.find((e) => e.pose === 'overview' && e.expected === TARGET && e.pass)
        ?? ordered.find((c) => c.pose === 'overview' && c.id === TARGET) ?? candidates('overview', TARGET);
    const other = ordered.find((c) => c.pose === 'overview' && c.id !== TARGET) ?? null;
    const emptyPoint = (() => {
        const { owner, dist } = maps.overview;
        let best = null;
        for (let y = allowed.y0; y <= allowed.y1; y++) for (let x = allowed.x0; x <= allowed.x1; x++) {
            const p = y * W + x;
            if (owner[p] === -1 && dist[p] >= EASY_MIN_DEPTH && (!best || dist[p] > best.depth)) best = { x, y, depth: dist[p] };
        }
        return best;
    })();
    const sel = async () => (await layerInfo()).selected;
    const bowlCount = oracle.stats.get(TARGET).count;
    const otherCount = other ? oracle.stats.get(other.id).count : null;
    const skip = (name) => { robustness.push({ name, pass: null, detail: 'skipped: only one listed object' }); console.log('skip', name); };
    await call('set_selection', { layer: layer.id, mode: 'none' });

    let r = await click(bowl.x, bowl.y);
    check('click selects the whole object', r.id === TARGET && matchesFile(r, TARGET), { selected: r.selected });
    await call('undo'); await busyWait();
    const afterUndo = await sel();
    await call('redo'); await busyWait();
    const afterRedo = await sel();
    check('undo clears it and redo restores it', afterUndo === 0 && afterRedo === bowlCount, { afterUndo, afterRedo });

    if (other) {
        r = await click(other.x, other.y);
        check('clicking another object replaces the selection', r.id === other.id && matchesFile(r, other.id), { selected: r.selected, expected: otherCount });
    } else skip('clicking another object replaces the selection');

    await call('set_selection', { layer: layer.id, mode: 'none' }); await busyWait();
    await click(bowl.x, bowl.y);
    await click(bowl.x, bowl.y);
    await call('undo'); await busyWait();
    check('clicking the selected object again adds no undo entry', (await sel()) === 0, { selectedAfterOneUndo: await sel() });

    await call('set_selection', { layer: layer.id, mode: 'none' }); await busyWait();
    await click(bowl.x, bowl.y);
    r = await click(emptyPoint.x, emptyPoint.y);
    const clearedByEmpty = r.selected === 0;
    await call('undo'); await busyWait();
    check('clicking background clears the selection (and undo brings it back)', clearedByEmpty && (await sel()) === bowlCount, { afterEmptyClick: r.selected, afterUndo: await sel() });

    const camBefore = (await call('get_scene')).camera;
    // each check starts from a known selection, so one failure cannot cascade into the next
    await call('set_selection', { layer: layer.id, mode: 'none' }); await busyWait();
    await click(bowl.x, bowl.y);
    if ((await sel()) !== bowlCount) console.log('note: the bowl was not selected before the drag check');
    const from = other ?? emptyPoint;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 8; i++) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + i * 10, y: from.y + i * 4, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x + 80, y: from.y + 32, button: 'left', buttons: 0, clickCount: 1 });
    await busyWait();
    const camAfter = (await call('get_scene')).camera;
    const moved = Math.hypot(...camAfter.position.map((v, i) => v - camBefore.position[i])) > 1e-3 || Math.abs(camAfter.azimuth - camBefore.azimuth) > 0.1;
    check('a drag orbits the camera and leaves the selection alone', moved && (await sel()) === bowlCount, { cameraMoved: moved, selected: await sel() });

    await setPose('overview');
    await call('set_selection', { layer: layer.id, mode: 'none' }); await busyWait();
    const totalBefore = (await layerInfo()).total;
    await click(bowl.x, bowl.y);
    await call('delete_selection', { layer: layer.id }); await busyWait();
    const deleted = (await layerInfo());
    if (other) {
        r = await click(other.x, other.y);
        check('after deleting an object, another object is still picked correctly', r.id === other.id && matchesFile(r, other.id), { total: deleted.total, deleted: totalBefore - deleted.total, selected: r.selected });
        await call('undo'); await busyWait(); // the click
    } else skip('after deleting an object, another object is still picked correctly');
    await call('undo'); await busyWait(); // the delete
    await call('set_selection', { layer: layer.id, mode: 'none' }); await busyWait();
    r = await click(bowl.x, bowl.y);
    check('after undoing the delete (restored rows), the object is picked correctly', r.id === TARGET && matchesFile(r, TARGET), { total: (await layerInfo()).total, selected: r.selected });
    await shot(`06_after_delete_restore_click_bowl_${mode}`, [{ x: bowl.x, y: bowl.y }]);
    await call('set_selection', { layer: layer.id, mode: 'none' });
    counting = false;
    return { pickMode: mode, easy: { count: easy.length, required: EASY_COUNT, complete: easy.length >= EASY_COUNT, passed: easy.filter((e) => e.pass).length, clicks: easy }, latency, network, sweep: { ...sweepSummary, differences: failures }, robustness };
    };

    const modes = {};
    for (const mode of ['single', 'vote']) modes[mode] = await runMode(mode);

    // the deepest failures of the single-pixel mode, shown in both modes
    const failShots = [];
    for (const f of modes.single.sweep.differences.slice().sort((a, b) => b.depth - a.depth).slice(0, 4)) {
        await setPose(f.pose);
        const row = { n: failShots.length + 1, pose: f.pose, x: f.x, y: f.y, expected: f.expected, depth: f.depth };
        for (const mode of ['single', 'vote']) {
            await setPickMode(mode);
            await call('set_selection', { layer: layer.id, mode: 'none' });
            const r = await click(f.x, f.y);
            row[mode] = { actual: r.id, unlistedLabel: r.unlistedLabel, selected: r.selected };
            await shot(`05_failure_${row.n}_${mode}`, [{ x: f.x, y: f.y }]);
        }
        failShots.push(row);
    }

    const results = {
        date: new Date().toISOString(), scene: manifest.scene_id, labels: labelsName, labelMethod: manifest.labels.method, gaussians: oracle.count, pickMinAlpha,
        machine, viewport: { width: W, height: H }, poses: Object.fromEntries(Object.entries(poses).map(([k, v]) => [k, v])),
        objects: objects.map((o) => ({ object_id: o.object_id, name: o.name, gaussians: oracle.stats.get(o.object_id).count, visiblePixels: Object.fromEntries(Object.keys(poses).map((k) => [k, maps[k].areas[o.object_id]])) })),
        easyClickSetup: { minDepthPx: EASY_MIN_DEPTH, required: EASY_COUNT, complete: easyComplete, objectsWithoutEasyPoint, points: ordered.map((c) => ({ n: c.n, pose: c.pose, x: c.x, y: c.y, depthPx: c.depth, expected: c.id })) },
        modes, failureShots: failShots
    };
    await fsp.writeFile(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
    console.log('wrote', path.join(outDir, 'results.json'));
    await send('Browser.close');
} finally {
    ws?.close();
    chrome?.kill();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
