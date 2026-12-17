// Visual evidence for the Week 4 label views (Person 2): screenshots of three
// views in every label view mode, a WebM recording of the same sequence, and
// three checks that the views change nothing but the picture:
//
//   1. rendering 'off' after cycling every mode gives the same pixels as before;
//   2. clicks with the object tool select the same Gaussians in a label view as
//      in normal rendering (the views never change opacity, which picks read);
//   3. the label view costs no visible frame time (forced redraws, both ways).
//
//   npm run build
//   node scripts/label-view-capture.mjs <scene-dir> <labels.npy> <out-dir> [clicks.json]
//
// <scene-dir> holds scene.json and the PLY at its source.path. [clicks.json] is
// a click-object-benchmark results.json whose easy clicks are replayed for
// check 2 (default: none). CHROME_PATH overrides the browser. The camera poses
// are for the ramen scene.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [sceneDir, labelsName, outDir, clicksFile] = process.argv.slice(2);
if (!sceneDir || !labelsName || !outDir) {
    console.error('usage: label-view-capture.mjs <scene-dir> <labels.npy> <out-dir> [clicks.json]');
    process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const manifest = JSON.parse(fs.readFileSync(path.join(sceneDir, 'scene.json'), 'utf8'));
const plyName = manifest.source?.path && fs.existsSync(path.join(sceneDir, manifest.source.path)) ? manifest.source.path : 'point_cloud.ply';
const served = { '/scene.ply': plyName, '/scene.json': 'scene.json', '/object_id.npy': labelsName };
const MODES = ['off', 'objects', 'boundary', 'unknown'];

// the click benchmark's poses plus a low side view (world coordinates; the
// import turns the PLY 180 degrees about Z)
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
    overview: { position: rotY(scaleFrom(C, T, 1.6), T, -40), target: T, fov: 85 },
    side: { position: rotY(scaleFrom(C, T, 1.3), T, 75), target: T, fov: 85 }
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

const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), 'label-view-'));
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
    ws.onmessage = ({ data }) => {
        const m = JSON.parse(data);
        const task = m.id && pending.get(m.id);
        if (task) { pending.delete(m.id); m.error ? task.reject(new Error(JSON.stringify(m.error))) : task.resolve(m.result); }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
    const page = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 600000 });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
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
        window.__marks = (points) => {
            document.querySelectorAll('.__mark').forEach((e) => e.remove());
            points.forEach((p) => {
                const e = document.createElement('div');
                e.className = '__mark';
                e.textContent = p.label ?? '';
                e.style.cssText = 'position:fixed;z-index:99999;pointer-events:none;width:26px;height:26px;border:3px solid #fff;border-radius:50%;color:#fff;font:bold 12px sans-serif;text-align:center;line-height:20px;text-shadow:0 0 3px #000;box-shadow:0 0 0 2px #000;left:' + (p.x - 13) + 'px;top:' + (p.y - 13) + 'px';
                document.body.appendChild(e);
            });
        };
        // forced redraws: mean and p95 interval between rendered frames
        window.__frames = (n) => new Promise((resolve) => {
            const times = [];
            const step = (t) => {
                times.push(t);
                if (times.length > n) {
                    const d = times.slice(1).map((v, i) => v - times[i]).sort((a, b) => a - b);
                    resolve({ mean: d.reduce((a, b) => a + b, 0) / d.length, p95: d[Math.floor(d.length * 0.95)] });
                    return;
                }
                window.scene.forceRender = true;
                requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        });
        return true;
    })()`);
    const call = (name, input) => page(`window.__call(${JSON.stringify(name)}, ${JSON.stringify(input ?? {})})`);
    const shot = async (name, marks = []) => {
        await page(`window.__marks(${JSON.stringify(marks)})`);
        await delay(250);
        const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 85 });
        await fsp.writeFile(path.join(outDir, `${name}.jpg`), Buffer.from(data, 'base64'));
        await page(`window.__marks([])`);
    };
    const setPose = async (name) => { await call('set_camera', poses[name]); await delay(1500); };
    const busyWait = async () => {
        for (let i = 0; i < 100; i++) {
            await delay(25);
            if (!(await call('get_scene')).busy) break;
        }
        await delay(150);
    };
    const setMode = async (mode) => {
        await page(`window.scene.events.fire('labels.setViewMode', ${JSON.stringify(mode)})`);
        if (mode === 'boundary') {
            for (let i = 0; i < 600; i++) {
                const s = await page(`window.scene.events.invoke('labels.stats')`);
                if (s?.boundaryState === 'done' || s?.boundaryState === 'failed') break;
                await delay(100);
            }
        }
        await busyWait();
        await delay(400);
    };
    // the settled frame of the current camera (render_view, png), kept in the page
    const renderPixels = async (key) => page(`(async () => {
        const r = await window.__call('render_view', { format: 'png' });
        const find = (o) => { if (!o || typeof o !== 'object') return null; if (o.type === 'image' && o.data) return o.data; for (const v of Object.values(o)) { const f = find(v); if (f) return f; } return null; };
        const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(find(r)), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
        g.drawImage(bmp, 0, 0);
        window[${JSON.stringify(key)}] = g.getImageData(0, 0, bmp.width, bmp.height).data;
        return { width: bmp.width, height: bmp.height };
    })()`);
    const diffPixels = (a, b) => page(`(() => {
        const a = window[${JSON.stringify(a)}], b = window[${JSON.stringify(b)}];
        let differing = 0, maxDelta = 0;
        for (let i = 0; i < a.length; i += 4) {
            const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
            if (d > 0) differing++;
            if (d > maxDelta) maxDelta = d;
        }
        return { pixels: a.length / 4, differing, maxDelta };
    })()`);

    console.log('loading the scene ...');
    await call('import_url', { url: `${url}scene.ply` });
    await delay(3000);
    const layer = (await call('get_scene')).layers[0];
    await page(`(async () => {
        [...document.querySelectorAll('#object-panel .pcui-button')].find((b) => b.textContent.includes('Load')).click();
        const dt = new DataTransfer();
        dt.items.add(new File([await (await fetch('/scene.json')).arrayBuffer()], 'scene.json'));
        dt.items.add(new File([await (await fetch('/object_id.npy')).arrayBuffer()], 'object_id.npy'));
        window.__fileInput.files = dt.files;
        window.__fileInput.dispatchEvent(new Event('change'));
    })()`);
    await delay(1500);

    const machine = {
        cpu: os.cpus()[0].model.trim(), platform: `${os.type()} ${os.release()}`,
        browser: await page('navigator.userAgent'),
        gpu: await page(`(async () => { const a = await navigator.gpu?.requestAdapter(); const i = a?.info; return i ? { vendor: i.vendor, architecture: i.architecture } : null; })()`)
    };

    // ---- check 1, part 1: the normal picture before any label view ----------------
    await setPose('closeup');
    await busyWait();
    await renderPixels('__before');
    // control: the same frame rendered again with nothing changed
    await renderPixels('__control');
    const control = await diffPixels('__before', '__control');

    // ---- screenshots: three views x four modes ----------------------------------------
    const stats = {};
    for (const name of Object.keys(poses)) {
        await setPose(name);
        for (const mode of MODES) {
            await setMode(mode);
            await shot(`${name}_${mode}`);
            stats[mode] ??= await page(`window.scene.events.invoke('labels.stats')`);
        }
        await setMode('off');
    }
    console.log('label stats:', JSON.stringify(stats));

    // ---- check 3: frame time with and without a label view -----------------------------
    await setPose('overview');
    const frames = {};
    for (const mode of ['off', 'objects', 'boundary', 'off']) {
        await setMode(mode);
        frames[frames[mode] ? `${mode}_again` : mode] = await page('window.__frames(120)');
    }
    console.log('frames:', JSON.stringify(frames));

    // ---- check 1, part 2: back to normal, same pixels ------------------------------------
    await setMode('off');
    await setPose('closeup');
    await busyWait();
    await renderPixels('__after');
    const restore = await diffPixels('__before', '__after');
    console.log('normal: repeat render (control):', JSON.stringify(control), 'before vs after cycling every mode:', JSON.stringify(restore));

    // ---- check 2: clicks select the same Gaussians in a label view ------------------------
    const replay = [];
    if (clicksFile) {
        const bench = JSON.parse(await fsp.readFile(clicksFile, 'utf8'));
        const points = bench.easyClickSetup.points;
        const toolOn = async () => {
            if (!(await page(`document.getElementById('bottom-toolbar-object').classList.contains('active')`))) {
                await page(`document.getElementById('bottom-toolbar-object').click()`);
                await delay(300);
            }
        };
        await toolOn();
        const click = async (x, y) => {
            await call('set_selection', { layer: layer.id, mode: 'none' });
            await busyWait();
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
            await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
            await busyWait();
            return (await call('get_layer', { layer: layer.id })).layer.selected;
        };
        for (const name of ['closeup', 'overview']) {
            await setPose(name);
            for (const p of points.filter((q) => q.pose === name)) {
                const row = { n: p.n, pose: name, x: p.x, y: p.y };
                for (const mode of ['off', 'objects', 'unknown']) {
                    await setMode(mode);
                    row[mode] = await click(p.x, p.y);
                }
                row.same = row.off === row.objects && row.off === row.unknown;
                replay.push(row);
            }
        }
        await setMode('off');
        await call('set_selection', { layer: layer.id, mode: 'none' });
        console.log('clicks identical in label views:', replay.filter((r) => r.same).length, '/', replay.length);

        // the failed easy clicks of the single-pixel benchmark, in the views that explain them
        const failed = bench.modes.single.easy.clicks.filter((c) => !c.pass);
        for (const name of ['closeup', 'overview']) {
            const marks = failed.filter((c) => c.pose === name).map((c) => ({ x: c.x, y: c.y, label: c.n }));
            if (!marks.length) continue;
            await setPose(name);
            for (const mode of ['objects', 'unknown']) {
                await setMode(mode);
                await shot(`failed_clicks_${name}_${mode}`, marks);
            }
        }
        await setMode('off');
    }

    // ---- recording: the canvas through MediaRecorder, three views x four modes ----------
    console.log('recording ...');
    await page(`(() => {
        const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
        const stream = canvas.captureStream(30);
        const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 6e6 });
        window.__chunks = [];
        rec.ondataavailable = (e) => window.__chunks.push(e.data);
        window.__rec = rec;
        rec.start(250);
        return true;
    })()`);
    for (const name of Object.keys(poses)) {
        await setPose(name);
        for (const mode of MODES) {
            await setMode(mode);
            // a little camera motion so every frame repaints
            for (let i = 0; i < 6; i++) {
                await page('window.scene.forceRender = true');
                await delay(150);
            }
        }
    }
    await setMode('off');
    const videoB64 = await page(`new Promise((resolve) => {
        window.__rec.onstop = async () => {
            const blob = new Blob(window.__chunks, { type: 'video/webm' });
            const bytes = new Uint8Array(await blob.arrayBuffer());
            let s = '';
            for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
            resolve(btoa(s));
        };
        window.__rec.stop();
    })`);
    await fsp.writeFile(path.join(outDir, 'label_views.webm'), Buffer.from(videoB64, 'base64'));

    const results = {
        date: new Date().toISOString(), scene: manifest.scene_id, labels: labelsName, labelMethod: manifest.labels?.method, machine,
        poses, modes: MODES, stats, frames,
        restoredNormal: { control, afterCycling: restore },
        clickReplay: { clicks: replay.length, identical: replay.filter((r) => r.same).length, rows: replay }
    };
    await fsp.writeFile(path.join(outDir, 'label_views.json'), JSON.stringify(results, null, 2));
    console.log('wrote', path.join(outDir, 'label_views.json'));
    await send('Browser.close');
} finally {
    ws?.close();
    chrome?.kill();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
