// Reads the outer rings of a QX symbol from a photo. Pure: no DOM, no clock, no network.
//
//   1. jsQR finds and reads the QR core. Its version fixes the core's size in mm, so four QR points give a first
//      perspective fit (homography) from symbol millimetres to image pixels.
//   2. The core is small and the rings are far out, so that fit is refined on the two solid circles (r = 8.17 and
//      14.375 mm). What is left over (curved labels) becomes a smooth radial correction.
//   3. Every ring cell is sampled against a local threshold. Weak bytes are passed to Reed-Solomon as erasures.
//   4. CRC-32 decides: the result is either exactly what was issued or "unreadable", never a guess.

const INNER = { r: 8.17, half: 0.09 }, CROWN = { r: 14.375, half: 0.175 };
const RAYS = 180;
const FULL_BYTES = 184;                          // every ring cell; layout 8 uses the first 152 slots
const ERASURE_STEPS = [0, 6, 12, 18, 24, 30, 36];  // below the 48/56 parity bytes, so a wrong word stays detectable
const RAD = Math.PI / 180;

// ---- image -------------------------------------------------------------------------------------
export function toGray({ data, width, height }) {
  const px = new Float32Array(width * height);
  for (let i = 0, j = 0; i < px.length; i++, j += 4) px[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
  return { px, width, height };
}

function sample({ px, width, height }, x, y) {
  if (!(x >= 0 && y >= 0 && x < width - 1 && y < height - 1)) return NaN;  // also rejects NaN coordinates
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * width + x0;
  return (px[i] * (1 - fx) + px[i + 1] * fx) * (1 - fy) + (px[i + width] * (1 - fx) + px[i + width + 1] * fx) * fy;
}

// ---- geometry ----------------------------------------------------------------------------------
export function project(h, x, y) {
  const w = h[6] * x + h[7] * y + 1;
  return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
}

function solve(A, b) {  // Gaussian elimination with partial pivoting; null when singular
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) x[r] = (M[r][n] - x.reduce((s, v, k) => k > r ? s + v * M[r][k] : s, 0)) / M[r][r];
  return x;
}

export function homographyFrom4(model, image) {
  const A = [], b = [];
  model.forEach(([x, y], i) => {
    const [u, v] = image[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(u, v);
  });
  return solve(A, b);
}

// One Gauss-Newton step. Each constraint pulls project(h, m) to p, along direction n only when n is given.
function refit(h, constraints) {
  const JtJ = Array.from({ length: 8 }, () => new Array(8).fill(0)), Jtr = new Array(8).fill(0);
  for (const { m: [x, y], p, n, weight } of constraints) {
    const w = h[6] * x + h[7] * y + 1, [u, v] = project(h, x, y);
    const Ju = [x / w, y / w, 1 / w, 0, 0, 0, -u * x / w, -u * y / w];
    const Jv = [0, 0, 0, x / w, y / w, 1 / w, -v * x / w, -v * y / w];
    for (const [nx, ny] of n ? [n] : [[1, 0], [0, 1]]) {
      const J = Ju.map((ju, i) => nx * ju + ny * Jv[i]), e = nx * (p[0] - u) + ny * (p[1] - v);
      for (let i = 0; i < 8; i++) {
        Jtr[i] += weight * J[i] * e;
        for (let k = 0; k < 8; k++) JtJ[i][k] += weight * J[i] * J[k];
      }
    }
  }
  const scale = JtJ.map((row, i) => Math.sqrt(row[i]) || 1);  // columns differ by orders of magnitude
  const step = solve(JtJ.map((row, i) => row.map((v, k) => v / (scale[i] * scale[k]))), Jtr.map((v, i) => v / scale[i]));
  return step ? h.map((v, i) => v + step[i] / scale[i]) : null;
}

const polar = (r, deg) => [r * Math.sin(deg * RAD), -r * Math.cos(deg * RAD)];  // 0 deg at the top, clockwise, as drawn
const median = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// Radial offset in mm of a dark band from where the fit expects it, on one ray; null when no clear band is there
function bandOffset(gray, h, ring, deg, reach) {
  const STEP = 0.03, pad = ring.half + 0.09, n = Math.ceil((reach + pad) / STEP), v = [];
  for (let i = -n; i <= n; i++) v.push(sample(gray, ...project(h, ...polar(ring.r + i * STEP, deg))));
  let best = null;
  const k = Math.round(ring.half / STEP), side = Math.round(pad / STEP), m = Math.floor(reach / STEP);
  for (let o = -m; o <= m; o++) {
    let dark = 0;
    for (let i = -k; i <= k; i++) dark += v[n + o + i];
    const score = (v[n + o - side] + v[n + o + side]) / 2 - dark / (2 * k + 1) - Math.abs(o) * 0.05;
    if (Number.isFinite(score) && (!best || score > best.score)) best = { score, offset: o * STEP };
  }
  return best && best.score > 8 ? best : null;
}

function ringOffsets(gray, h, ring, reach) {
  const hits = [];
  for (let i = 0; i < RAYS; i++) {
    const deg = i * 360 / RAYS, hit = bandOffset(gray, h, ring, deg, reach);
    if (hit) hits.push({ deg, i, offset: hit.offset });
  }
  return hits;
}

function refineOnCircles(gray, h0, qrPoints) {
  let h = h0;
  for (const reach of [1.2, 0.9, 0.6, 0.4, 0.3, 0.3]) {
    const constraints = qrPoints.map(q => ({ ...q, weight: 6 }));
    for (const ring of [INNER, CROWN]) {
      // The inner ring has close neighbours on both sides, so it is only searched nearby
      const hits = ringOffsets(gray, h, ring, ring === INNER ? Math.min(reach, 0.3) : reach);
      if (hits.length < RAYS / 4) continue;
      const mid = median(hits.map(t => t.offset)), spread = Math.max(0.06, 2.5 * median(hits.map(t => Math.abs(t.offset - mid))));
      for (const { deg, offset } of hits) {
        if (Math.abs(offset - mid) > spread) continue;
        const m = polar(ring.r, deg), p = project(h, ...polar(ring.r + offset, deg)), q = project(h, ...polar(ring.r + 0.1, deg));
        const base = project(h, ...m), len = Math.hypot(q[0] - base[0], q[1] - base[1]) || 1;
        constraints.push({ m, p, n: [(q[0] - base[0]) / len, (q[1] - base[1]) / len], weight: 1 });
      }
    }
    h = refit(h, constraints) || h;
  }
  return h;
}

// Smooth leftover radial error per ray: a flat label has almost none, a curved one does
function residual(gray, h, ring) {
  const at = new Map(ringOffsets(gray, h, ring, 0.3).map(t => [t.i, t.offset]));
  return Array.from({ length: RAYS }, (_, i) => {
    const near = [];
    for (let d = -6; d <= 6; d++) { const v = at.get((i + d + RAYS) % RAYS); if (v !== undefined) near.push(v); }
    return near.length > 4 ? median(near) : 0;
  });
}

// ---- cells -------------------------------------------------------------------------------------
function makeSampler(gray, h) {
  const inner = residual(gray, h, INNER), crown = residual(gray, h, CROWN);
  const at = (list, deg) => {
    const f = ((deg % 360 + 360) % 360) * RAYS / 360, i = Math.floor(f) % RAYS, t = f - Math.floor(f);
    return list[i] * (1 - t) + list[(i + 1) % RAYS] * t;
  };
  return (r, deg) => {
    const t = (r - INNER.r) / (CROWN.r - INNER.r);
    return sample(gray, ...project(h, ...polar(r + at(inner, deg) * (1 - t) + at(crown, deg) * t, deg)));
  };
}

const cellValue = (look, r, deg, step) => {
  let sum = 0;
  for (const dr of [-0.07, 0, 0.07]) for (const da of [-0.22, 0, 0.22]) sum += look(r + dr, deg + da * step);
  return sum / 9;
};

// Turn (degrees) that best lines up the 32 known sync cells and the 32 crown ticks, and how well they fit (-1..1)
function alignRotation(look, sync) {
  const tries = [];
  for (let turn = -2.4; turn <= 2.4; turn += 0.2) {
    const on = [], off = [];
    sync.forEach((bit, s) => (bit ? on : off).push(cellValue(look, 8.625, (s + 0.5) * 11.25 + turn, 11.25)));
    for (let t = 0; t < 64; t++) (t % 2 ? off : on).push(look(14.69, (t + (t % 2 ? 0.5 : 0.35)) * 5.625 + turn));
    const mean = a => a.reduce((x, y) => x + y, 0) / a.length, all = [...on, ...off], mu = mean(all);
    const sd = Math.sqrt(mean(all.map(v => (v - mu) ** 2))) || 1;
    const score = (mean(off) - mean(on)) / (2 * sd);
    tries.push({ score, turn });
  }
  // A sharp photo fits equally well over a range of turns, so take the middle of that range, not its first step
  const score = Math.max(...tries.map(t => t.score || -1)), top = tries.filter(t => t.score >= score - 0.03);
  return { score, turn: top.reduce((sum, t) => sum + t.turn, 0) / (top.length || 1) };
}

// Physical ring bytes with a confidence each, using a black and a white level taken from the same part of the symbol
function readBytes(look, turn, ringSpecs) {
  const SECTORS = 24, pools = Array.from({ length: SECTORS }, () => []), cells = [];
  for (const { rIn, rOut, sectors, type } of ringSpecs) {
    if (type !== "DATA") continue;
    const step = 360 / sectors;
    for (let s = 0; s < sectors; s++) {
      const deg = (s + 0.5) * step, v = cellValue(look, (rIn + rOut) / 2, deg + turn, step);
      cells.push({ v, z: Math.floor(deg * SECTORS / 360) });
      if (Number.isFinite(v)) pools[Math.floor(deg * SECTORS / 360)].push(v);
    }
  }
  const levels = pools.map((_, z) => {
    const near = [-1, 0, 1].flatMap(d => pools[(z + d + SECTORS) % SECTORS]).sort((a, b) => a - b);
    const crown = [-6, -2, 2, 6].map(d => look(CROWN.r, (z + 0.5) * 360 / SECTORS + d)).filter(Number.isFinite);
    const white = near[Math.floor(near.length * 0.9)], darkest = near[Math.floor(near.length * 0.05)];
    return { white, black: Math.min(darkest, median(crown) ?? darkest) };
  });
  const bytes = new Array(FULL_BYTES).fill(0), confidence = new Array(FULL_BYTES).fill(1);
  cells.forEach(({ v, z }, i) => {
    const { white, black } = levels[z], f = (white - v) / (white - black || 1);
    if (f > 0.5) bytes[i >> 3] |= 0x80 >> (i & 7);
    confidence[i >> 3] = Math.min(confidence[i >> 3], Number.isFinite(f) ? Math.abs(f - 0.5) * 2 : 0);
  });
  return { bytes, confidence };
}

function decodeBytes({ bytes, confidence }, url, engine) {
  for (const n of [engine.numBytes, FULL_BYTES]) {
    const slot = Array.from({ length: n }, (_, i) => (engine.stride * i + engine.offset) % n);
    const logical = slot.map(p => bytes[p]);
    const weakest = slot.map((p, i) => ({ i, c: confidence[p] })).sort((a, b) => a.c - b.c);
    for (const e of ERASURE_STEPS) {
      const dec = engine.decodePolar(logical, url, weakest.slice(0, e).map(w => w.i));
      if (dec.ok) return { ...dec, erased: e };
    }
  }
  return null;
}

// ---- public ------------------------------------------------------------------------------------
// Averages a box `spread` output pixels wide around each output pixel. Averaging removes sensor noise and closes the gaps
// between the core's round dots, both of which hide the QR code from the decoder.
function shrink(gray, scale, spread) {
  const { px, width: W, height: H } = gray, sums = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) for (let x = 0, row = 0; x < W; x++) {
    row += px[y * W + x];
    sums[(y + 1) * (W + 1) + x + 1] = sums[y * (W + 1) + x + 1] + row;
  }
  const width = Math.floor(W / scale), height = Math.floor(H / scale), data = new Uint8ClampedArray(width * height * 4), reach = scale * spread / 2;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const cx = (x + 0.5) * scale, cy = (y + 0.5) * scale;
    const x0 = Math.max(0, Math.round(cx - reach)), x1 = Math.min(W, Math.max(x0 + 1, Math.round(cx + reach)));
    const y0 = Math.max(0, Math.round(cy - reach)), y1 = Math.min(H, Math.max(y0 + 1, Math.round(cy + reach)));
    const sum = sums[y1 * (W + 1) + x1] - sums[y0 * (W + 1) + x1] - sums[y1 * (W + 1) + x0] + sums[y0 * (W + 1) + x0], o = (y * width + x) * 4;
    data[o] = data[o + 1] = data[o + 2] = sum / ((x1 - x0) * (y1 - y0));
    data[o + 3] = 255;
  }
  return { data, width, height };
}

const CORE_TRIES = [[1000, 1], [1000, 3], [700, 1], [700, 2], [1400, 1], [1400, 4], [450, 1], [Infinity, 1]];  // [longest side, spread]
function findCore(gray, jsQR) {
  const longest = Math.max(gray.width, gray.height), seen = new Set();
  for (const [target, spread] of CORE_TRIES) {
    const scale = Math.max(1, longest / target), key = `${scale}/${spread}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const img = shrink(gray, scale, spread), qr = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
    if (qr?.data) return { url: qr.data, version: qr.version, location: qr.location, scale };
  }
  return null;
}

// Core size in mm for a QR version; must match renderChronoMandala
function coreSize(version) {
  const S = 17 + 4 * version, footprint = Math.min(10.60, 8.0 / Math.SQRT2 / (0.5 + 4 / S));
  return { S, half: footprint / 2, mod: footprint / S };
}

// status: "no-qr" | "no-rings" (a QR code, but no QX rings around it) | "unreadable" (rings there, not recoverable) | "ok"
export function readSymbol(image, { jsQR, engine }) {
  const gray = toGray(image), core = findCore(gray, jsQR);
  if (!core) return { status: "no-qr" };
  const { url, version, location: at, scale } = core, base = { url, version };
  const { S, half, mod } = coreSize(version), px = p => [(p.x + 0.5) * scale - 0.5, (p.y + 0.5) * scale - 0.5];
  const f = half - 3.5 * mod, a = -half + (S - 6.5) * mod;
  const last = at.bottomRightAlignmentPattern ? { m: [a, a], p: px(at.bottomRightAlignmentPattern) } : { m: [half, half], p: px(at.bottomRightCorner) };
  const qrPoints = [{ m: [-f, -f], p: px(at.topLeftFinderPattern) }, { m: [f, -f], p: px(at.topRightFinderPattern) }, { m: [-f, f], p: px(at.bottomLeftFinderPattern) }, last];
  const first = homographyFrom4(qrPoints.map(q => q.m), qrPoints.map(q => q.p));
  if (!first) return { ...base, status: "no-rings" };

  const look = makeSampler(gray, refineOnCircles(gray, first, qrPoints));
  const { score, turn } = alignRotation(look, engine.SYNC_32);
  if (!(score > 0.35)) return { ...base, status: "no-rings", fit: score };
  const decoded = decodeBytes(readBytes(look, turn, engine.ringSpecs), url, engine);
  return decoded ? { ...base, status: "ok", fit: score, decoded } : { ...base, status: "unreadable", fit: score };
}
