// Numeric model of how rotating a selection changes view-dependent (SH) colour, for the real
// Gaussians of one label. It mirrors the editor shader (projected-splat-projector-shader.ts):
// the view direction is taken from the camera to the transformed centre and rotated into the
// object's local frame with the transpose of the model rotation, so SH turns with the object.
//
//   node scripts/sh-rotation-model.mjs <point_cloud.ply> <labels.npy> <label> [angles...]
//
// It compares that "baked" behaviour with the alternative in which SH stays fixed in the world
// (the object moves, its lighting does not), as per-Gaussian RGB differences in 0-255 units.
import fs from 'node:fs';

const [plyPath, npyPath, labelArg = '108', ...angleArgs] = process.argv.slice(2);
if (!plyPath || !npyPath) {
    console.error('usage: sh-rotation-model.mjs <point_cloud.ply> <labels.npy> <label> [angles...]');
    process.exit(2);
}
const label = Number(labelArg);
const angles = angleArgs.length ? angleArgs.map(Number) : [15, 30, 45, 90, 180];

const buf = fs.readFileSync(plyPath);
const end = buf.indexOf('end_header\n') + 'end_header\n'.length;
const lines = buf.toString('latin1', 0, end).split('\n');
const count = Number(lines.find((l) => l.startsWith('element vertex')).split(' ')[2]);
const names = lines.filter((l) => l.startsWith('property float')).map((l) => l.split(' ')[2]);
const stride = names.length;
const data = new Float32Array(buf.buffer.slice(buf.byteOffset + end, buf.byteOffset + end + count * stride * 4));
const col = (n) => names.indexOf(n);
const rest0 = col('f_rest_0');
if (rest0 < 0) throw new Error('scene has no f_rest_* coefficients (degree 0)');
const numCoeffs = names.filter((n) => n.startsWith('f_rest_')).length / 3;

const nb = fs.readFileSync(npyPath);
const labels = new Uint16Array(nb.buffer.slice(nb.byteOffset + 10 + nb.readUInt16LE(8)));
const rows = [];
for (let i = 0; i < count; ++i) if (labels[i] === label) rows.push(i);

// the same constants and basis order as evaluateSH in the shader
const sh = (c, d, out) => {
    const [x, y, z] = d;
    const xx = x * x, yy = y * y, zz = z * z, xy = x * y, yz = y * z, xz = x * z;
    for (let ch = 0; ch < 3; ++ch) {
        const k = (j) => c[ch * numCoeffs + j];
        let r = 0.4886025119029199 * (-k(0) * y + k(1) * z - k(2) * x);
        if (numCoeffs > 3) {
            r += k(3) * 1.0925484305920792 * xy + k(4) * -1.0925484305920792 * yz
                + k(5) * 0.31539156525252005 * (2 * zz - xx - yy) + k(6) * -1.0925484305920792 * xz
                + k(7) * 0.5462742152960396 * (xx - yy);
        }
        if (numCoeffs > 8) {
            r += k(8) * -0.5900435899266435 * y * (3 * xx - yy) + k(9) * 2.890611442640554 * xy * z
                + k(10) * -0.4570457994644658 * y * (4 * zz - xx - yy)
                + k(11) * 0.3731763325901154 * z * (2 * zz - 3 * xx - 3 * yy)
                + k(12) * -0.4570457994644658 * x * (4 * zz - xx - yy) + k(13) * 1.445305721320277 * z * (xx - yy)
                + k(14) * -0.5900435899266435 * x * (xx - 3 * yy);
        }
        out[ch] = r;
    }
};

const norm = (v) => { const l = Math.hypot(...v); return [v[0] / l, v[1] / l, v[2] / l]; };
const rotY = (v, deg) => { const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a); return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c]; };
// the import places the PLY in the editor with a 180 degree turn about Z
const rz = (v) => [-v[0], -v[1], v[2]];
const C = [-2.0235, -0.3782, 2.1452];
const P = [0.445, -1.675, 2.0547];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

const coeff = new Float32Array(numCoeffs * 3);
const a = [0, 0, 0], b = [0, 0, 0];
const quantile = (v, q) => v.slice().sort((p, r) => p - r)[Math.floor(v.length * q)];
console.log(`label ${label}: ${rows.length} gaussians, degree ${Math.round(Math.sqrt(numCoeffs + 1)) - 1} SH, camera ${C}, pivot ${P}, axis +Y`);
console.log('| rotation | mean |SH| | mean delta | p95 delta | max delta | opacity-weighted delta |');
console.log('|---:|---:|---:|---:|---:|---:|');
for (const theta of angles) {
    const delta = [], mag = [], weight = [];
    for (const row of rows) {
        const o = row * stride;
        for (let k = 0; k < coeff.length; ++k) coeff[k] = data[o + rest0 + k];
        const world = rz([data[o + col('x')], data[o + col('y')], data[o + col('z')]]);
        const moved = add(P, rotY(sub(world, P), theta));
        const dWorld = norm(sub(moved, C));
        // editor: local direction = (entity * palette rotation)^T * world direction
        sh(coeff, rz(rotY(dWorld, -theta)), a);
        // alternative: SH fixed in the world
        sh(coeff, rz(dWorld), b);
        delta.push((Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3 * 255);
        mag.push((Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2])) / 3 * 255);
        weight.push(1 / (1 + Math.exp(-data[o + col('opacity')])));
    }
    const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
    const wmean = delta.reduce((s, x, i) => s + x * weight[i], 0) / weight.reduce((s, x) => s + x, 0);
    console.log(`| ${theta} | ${mean(mag).toFixed(1)} | ${mean(delta).toFixed(1)} | ${quantile(delta, 0.95).toFixed(1)} | ${delta.reduce((m, x) => (x > m ? x : m), -Infinity).toFixed(1)} | ${wmean.toFixed(1)} |`);
}
