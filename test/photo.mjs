// A small simulated camera: photographs a fixture through real perspective, blur, noise and uneven light.
// It shares no geometry code with the reader. The symbol is the 32 mm wide drawing in test/fixtures.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const dir = new URL("./fixtures/", import.meta.url);
export const meta = JSON.parse(readFileSync(new URL("meta.json", dir), "utf8"));
export const fixture = name => gunzipSync(readFileSync(new URL(`${name}.gray.gz`, dir)));

export function random(seed) {  // mulberry32
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

// diameter: symbol width in pixels when facing the camera. tilt: degrees, about an axis at tiltAxis. curve: radius in mm of the
// bottle it is stuck on (0 = flat). blur: gaussian sigma in pixels. noise: standard deviation. light: brightness fall-off 0-1.
export function photograph(gray, { diameter = 700, spin = 0, tilt = 0, tiltAxis = 0, curve = 0, blur = 0.8, noise = 4, light = 0.2, seed = 1, scratch = 0 } = {}) {
  const N = meta.size, W = Math.round(diameter * 1.35), rnd = random(seed), DIST = 120, focal = diameter / 30 * DIST;
  const rot = (a, b, t) => [a * Math.cos(t) - b * Math.sin(t), a * Math.sin(t) + b * Math.cos(t)], rad = Math.PI / 180;
  const toObject = ([x, y, z]) => {  // undo tilt about tiltAxis
    let [a, b] = rot(x, y, -tiltAxis * rad); [b, z] = rot(b, z, tilt * rad);
    [a, b] = rot(a, b, tiltAxis * rad); return [a, b, z];
  };
  const eye = toObject([0, 0, DIST]);
  const look = (sx, sy) => {
    const d = toObject([(sx - W / 2 + 7.3) / focal, (sy - W / 2 - 4.1) / focal, -1]);
    let x, y;
    if (!curve) { const t = -eye[2] / d[2]; x = eye[0] + t * d[0]; y = eye[1] + t * d[1]; }
    else {  // cylinder along y whose surface touches z = 0
      const oz = eye[2] + curve, a = d[0] ** 2 + d[2] ** 2, b = eye[0] * d[0] + oz * d[2], c = eye[0] ** 2 + oz ** 2 - curve ** 2, q = b * b - a * c;
      if (q < 0) return 120;
      const t = (-b - Math.sqrt(q)) / a; x = curve * Math.atan2(eye[0] + t * d[0], oz + t * d[2]); y = eye[1] + t * d[1];
    }
    if (scratch && Math.abs(x * 0.8 + y * 0.6 - 10.5) < scratch / 2) return 150;  // a straight scratch across the rings
    [x, y] = rot(x, y, -spin * rad);
    const u = (x + 16) / 32 * N - 0.5, v = (y + 16) / 32 * N - 0.5, i = Math.floor(u), j = Math.floor(v);
    if (i < 0 || j < 0 || i >= N - 1 || j >= N - 1 || x * x + y * y > 226) return 120;
    const fx = u - i, fy = v - j, k = j * N + i;
    return (gray[k] * (1 - fx) + gray[k + 1] * fx) * (1 - fy) + (gray[k + N] * (1 - fx) + gray[k + N + 1] * fx) * fy;
  };
  let img = new Float32Array(W * W);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    let s = 0;
    for (const dy of [-0.25, 0.25]) for (const dx of [-0.25, 0.25]) s += look(x + dx, y + dy);
    img[y * W + x] = s / 4;
  }
  if (blur) {
    const R = Math.ceil(blur * 3), k = Array.from({ length: 2 * R + 1 }, (_, i) => Math.exp(-((i - R) ** 2) / (2 * blur * blur))), sum = k.reduce((a, b) => a + b);
    for (const [ax, ay] of [[1, 0], [0, 1]]) {
      const o = new Float32Array(W * W);
      for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
        let s = 0;
        for (let i = -R; i <= R; i++) s += k[i + R] * img[Math.min(W - 1, Math.max(0, y + i * ay)) * W + Math.min(W - 1, Math.max(0, x + i * ax))];
        o[y * W + x] = s / sum;
      }
      img = o;
    }
  }
  const data = new Uint8ClampedArray(W * W * 4);
  for (let i = 0; i < W * W; i++) {
    const g = Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
    const v = (25 + img[i] * 0.8) * (1 - light * ((i % W) / W)) + g * noise;
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v; data[i * 4 + 3] = 255;
  }
  return { data, width: W, height: W };
}
