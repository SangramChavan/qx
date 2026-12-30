// QX symbol engine, shared by the studio (index.html), the ring reader (read/) and the tests.
// A classic script on purpose: its top-level names are globals, and the page sets QXL once qx-lifecycle.js has loaded.
/**
 * ============================================================================
 * 1. Galois Field GF(2^8), CRC-32 & CRC-8 (Chrono-Spoke Checksum)
 * ============================================================================
 */
const GF256 = {
  EXP: new Uint8Array(512),
  LOG: new Uint8Array(256),

  init() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      this.EXP[i] = x;
      this.LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (let i = 255; i < 512; i++) this.EXP[i] = this.EXP[i - 255];
  },

  mul(a, b) {
    if (a === 0 || b === 0) return 0;
    return this.EXP[this.LOG[a] + this.LOG[b]];
  },

  buildGenerator(degree) {
    let g = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(g.length + 1).fill(0);
      const root = this.EXP[i];
      for (let j = 0; j < g.length; j++) {
        next[j] ^= g[j];
        next[j + 1] ^= this.mul(g[j], root);
      }
      g = next;
    }
    return g;
  },

  rsEncode(dataBytes, ecLen) {
    const gen = this.buildGenerator(ecLen);
    const ecc = new Array(ecLen).fill(0);
    for (const b of dataBytes) {
      const factor = b ^ ecc[0];
      ecc.shift();
      ecc.push(0);
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          ecc[j] ^= this.mul(gen[j + 1], factor);
        }
      }
    }
    return ecc;
  },

  crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (const b of bytes) {
      crc ^= b;
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
      }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  },

  crc8(bitsArray) {
    // Polynomial 0x07 (x^8 + x^2 + x + 1) over 36 timestamp bits
    let crc = 0x00;
    for (const bit of bitsArray) {
      const msb = (crc >> 7) & 1;
      crc = ((crc << 1) & 0xFF);
      if (msb ^ bit) crc ^= 0x07;
    }
    return crc;
  },

  // --- RS errors + erasures decoder (generator roots a^0..a^(n-1), polynomials highest-degree first) ---
  pow2(n) { return this.EXP[((n % 255) + 255) % 255]; },
  div(a, b) { return a === 0 ? 0 : this.EXP[(this.LOG[a] + 255 - this.LOG[b]) % 255]; },
  polyEval(p, x) { let y = p[0]; for (let i = 1; i < p.length; i++) y = this.mul(y, x) ^ p[i]; return y; },
  polyScale(p, x) { return p.map(c => this.mul(c, x)); },
  polyAdd(p, q) {
    const r = new Array(Math.max(p.length, q.length)).fill(0);
    p.forEach((c, i) => { r[i + r.length - p.length] ^= c; });
    q.forEach((c, i) => { r[i + r.length - q.length] ^= c; });
    return r;
  },
  polyMul(p, q) {
    const r = new Array(p.length + q.length - 1).fill(0);
    for (let j = 0; j < q.length; j++) for (let i = 0; i < p.length; i++) r[i + j] ^= this.mul(p[i], q[j]);
    return r;
  },

  // Returns the corrected codeword, or null when it is beyond what nsym parity bytes can fix.
  rsDecode(msgIn, nsym, erasePos = []) {
    const msg = [...msgIn];
    if (erasePos.length > nsym) return null;
    for (const e of erasePos) msg[e] = 0;
    const synd = [0];
    for (let i = 0; i < nsym; i++) synd.push(this.polyEval(msg, this.pow2(i)));
    if (synd.every(s => s === 0)) return msg;

    // Forney syndromes: fold the known erasures out so BM only hunts unknown errors
    const n = msg.length;
    const fsynd = synd.slice(1);
    for (const p of erasePos) {
      const x = this.pow2(n - 1 - p);
      for (let j = 0; j < fsynd.length - 1; j++) fsynd[j] = this.mul(fsynd[j], x) ^ fsynd[j + 1];
    }

    // Berlekamp-Massey error locator
    let errLoc = [1], oldLoc = [1];
    for (let i = 0; i < nsym - erasePos.length; i++) {
      let delta = fsynd[i];
      for (let j = 1; j < errLoc.length; j++) delta ^= this.mul(errLoc[errLoc.length - 1 - j], fsynd[i - j]);
      oldLoc = [...oldLoc, 0];
      if (delta !== 0) {
        if (oldLoc.length > errLoc.length) {
          const newLoc = this.polyScale(oldLoc, delta);
          oldLoc = this.polyScale(errLoc, this.div(1, delta));
          errLoc = newLoc;
        }
        errLoc = this.polyAdd(errLoc, this.polyScale(oldLoc, delta));
      }
    }
    while (errLoc.length && errLoc[0] === 0) errLoc.shift();
    const numErrs = errLoc.length - 1;
    if (numErrs * 2 + erasePos.length > nsym) return null;

    // Chien search: roots must match the locator degree or the codeword is unrecoverable
    const revLoc = [...errLoc].reverse();
    const errPos = [];
    for (let i = 0; i < n; i++) if (this.polyEval(revLoc, this.pow2(i)) === 0) errPos.push(n - 1 - i);
    if (errPos.length !== numErrs) return null;

    // Forney algorithm for errata magnitudes
    const allPos = [...erasePos, ...errPos];
    const coefPos = allPos.map(p => n - 1 - p);
    let eLoc = [1];
    for (const c of coefPos) eLoc = this.polyMul(eLoc, [this.pow2(c), 1]);
    const prod = this.polyMul([...synd].reverse(), eLoc);
    const errEval = prod.slice(prod.length - eLoc.length).reverse();
    const X = coefPos.map(c => this.pow2(c));
    for (let i = 0; i < X.length; i++) {
      const xiInv = this.div(1, X[i]);
      let locPrime = 1;
      for (let j = 0; j < X.length; j++) if (j !== i) locPrime = this.mul(locPrime, 1 ^ this.mul(xiInv, X[j]));
      if (locPrime === 0) return null;
      const y = this.mul(X[i], this.polyEval([...errEval].reverse(), xiInv));
      msg[allPos[i]] ^= this.div(y, locPrime);
    }

    for (let i = 0; i < nsym; i++) if (this.polyEval(msg, this.pow2(i)) !== 0) return null;
    return msg;
  }
};
GF256.init();

/**
 * ============================================================================
 * 2. 48-Bit Chrono-Spoke Timestamp Encoder & Decoder
 *    Encodes exact date & time down to the second inside the 4 corner crescents
 * ============================================================================
 */
const QXChronoRegister = {
  // Custom QX Epoch: 2025-01-01T00:00:00Z (1735689600 Unix seconds)
  QX_EPOCH_UNIX_SEC: 1735689600,
  MAX_UNIX_SEC: 0xFFFFFFFF, // polar payload stores 32-bit unix seconds (up to 2106-02-07)

  // Strict ISO 8601: seconds and an explicit zone are required; impossible dates are rejected, never guessed.
  parseStrict(text) {
    const m = String(text).trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/);
    if (!m) return { ok: false, err: "Use YYYY-MM-DDTHH:MM:SS + Z or ±HH:MM" };
    const ms = Date.parse(m[0]);
    const offsetMin = m[7] === "Z" ? 0 : (m[8] === "-" ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10]));
    const local = new Date(ms + offsetMin * 60000);
    const same = !isNaN(ms) &&
      local.getUTCFullYear() === Number(m[1]) && local.getUTCMonth() + 1 === Number(m[2]) &&
      local.getUTCDate() === Number(m[3]) && local.getUTCHours() === Number(m[4]) &&
      local.getUTCMinutes() === Number(m[5]) && local.getUTCSeconds() === Number(m[6]);
    if (!same) return { ok: false, err: "Not a real calendar date/time" };
    const unixSec = Math.floor(ms / 1000);
    if (unixSec < this.QX_EPOCH_UNIX_SEC) return { ok: false, err: "Before QX epoch (2025-01-01Z)" };
    if (unixSec > this.MAX_UNIX_SEC) return { ok: false, err: "After 2106-02-07 (32-bit limit)" };
    return { ok: true, unixSec };
  },

  encodeTimestampTo48Bits(dateString) {
    const ts = this.parseStrict(dateString);
    if (!ts.ok) throw new Error(`Invalid timestamp: ${ts.err}`);  // callers validate first; never substitute a time
    const unixSec = ts.unixSec;
    // 36-bit unsigned offset from 2025-01-01 (covers 2,177 years at 1-second resolution)
    const deltaSec = unixSec - this.QX_EPOCH_UNIX_SEC;

    const timeBits36 = [];
    for (let i = 35; i >= 0; i--) {
      timeBits36.push(Number((BigInt(deltaSec) >> BigInt(i)) & 1n));
    }

    const crc8Val = GF256.crc8(timeBits36);
    const crcBits8 = [];
    for (let i = 7; i >= 0; i--) {
      crcBits8.push((crc8Val >> i) & 1);
    }

    const payload44 = [...timeBits36, ...crcBits8]; // 36 time bits + 8 CRC bits = 44 bits

    // Distribute across 4 crescents (Top, Right, Bottom, Left), 12 spokes per crescent:
    // Spoke 0 of each crescent is a fixed '1' calibration framing bit + 11 data/CRC bits = 12 spokes
    const crescents = [[], [], [], []];
    for (let q = 0; q < 4; q++) {
      crescents[q].push(1); // Framing sync spoke
      for (let k = 0; k < 11; k++) {
        crescents[q].push(payload44[q * 11 + k]);
      }
    }

    return {
      unixSec,
      deltaSec,
      crc8Val,
      crescents,
      flat48: [...crescents[0], ...crescents[1], ...crescents[2], ...crescents[3]]
    };
  },

  decode48BitsToISO(flat48) {
    const extracted44 = [];
    for (let q = 0; q < 4; q++) {
      for (let k = 1; k < 12; k++) {
        extracted44.push(flat48[q * 12 + k]);
      }
    }
    const timeBits36 = extracted44.slice(0, 36);
    const rxCrcBits8 = extracted44.slice(36, 44);

    let deltaSec = 0n;
    for (const b of timeBits36) {
      deltaSec = (deltaSec << 1n) | BigInt(b);
    }

    let rxCrc = 0;
    for (const b of rxCrcBits8) rxCrc = (rxCrc << 1) | b;
    const calcCrc = GF256.crc8(timeBits36);

    const unixSec = Number(deltaSec) + this.QX_EPOCH_UNIX_SEC;
    const dt = new Date(unixSec * 1000);
    return {
      valid: rxCrc === calcCrc,
      unixSec,
      isoText: dt.toISOString().replace("T", " ").slice(0, 19) + " UTC",
      crcHex: "0x" + calcCrc.toString(16).toUpperCase().padStart(2, "0")
    };
  }
};

/**
 * ============================================================================
 * 3. Multi-Version UTF-8 Byte-Mode Matrix Encoder (ISO/IEC 18004: Versions 2 to 6, EC Level M)
 *    Level M (~15% recovery) so the center emblem/logo hole stays decodable.
 *    All 8 masks are scored with the standard N1-N4 penalties and the lowest wins.
 *    UTF-8 URLs with non-ASCII bytes carry ECI 26; plain ASCII needs none.
 * ============================================================================
 */
const MultiVersionMatrix = {
  SPECS: {
    2: { size: 25, blocks: 1, dataPerBlock: 28, ecPerBlock: 16, align: [6, 18] },
    3: { size: 29, blocks: 1, dataPerBlock: 44, ecPerBlock: 26, align: [6, 22] },
    4: { size: 33, blocks: 2, dataPerBlock: 32, ecPerBlock: 18, align: [6, 26] },
    5: { size: 37, blocks: 2, dataPerBlock: 43, ecPerBlock: 24, align: [6, 30] },
    6: { size: 41, blocks: 4, dataPerBlock: 27, ecPerBlock: 16, align: [6, 34] }
  },

  MASKS: [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0,
    (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0
  ],

  needsEci: bytes => bytes.some(b => b > 0x7F),

  // ECI header (12 bits) + byte-mode header (4 + 8) + 8 bits per byte
  bitsNeeded(bytes) {
    return (this.needsEci(bytes) ? 12 : 0) + 12 + 8 * bytes.length;
  },

  // Smallest version that fits, or null when the URL is too long for V6-M
  selectVersion(bytes) {
    for (const v of [2, 3, 4, 5, 6]) {
      const s = this.SPECS[v];
      if (bytes.length <= 255 && this.bitsNeeded(bytes) <= s.blocks * s.dataPerBlock * 8) return v;
    }
    return null;
  },

  // 15-bit format info for EC level M (00) + mask: BCH(15,5) remainder, then XOR 0x5412 (ISO 18004 7.9)
  formatBits(mask) {
    const data = mask;  // level M = 00 in the top two bits
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
    const bits = ((data << 10) | rem) ^ 0x5412;
    return Array.from({ length: 15 }, (_, i) => (bits >> (14 - i)) & 1);
  },

  // ISO 18004 7.8.3 mask penalty: N1 runs, N2 2x2 blocks, N3 finder-like 1:1:3:1:1, N4 dark balance
  penalty(g) {
    const S = g.length;
    let p = 0;
    for (let i = 0; i < S; i++) {
      for (const line of [g[i], g.map(row => row[i])]) {
        let run = 1;
        for (let j = 1; j <= S; j++) {
          if (j < S && line[j] === line[j - 1]) run++;
          else { if (run >= 5) p += run - 2; run = 1; }
        }
        const str = line.join("");
        for (let j = 0; j + 11 <= S; j++) {
          const w = str.slice(j, j + 11);
          if (w === "10111010000" || w === "00001011101") p += 40;
        }
      }
    }
    for (let r = 0; r < S - 1; r++) {
      for (let c = 0; c < S - 1; c++) {
        const v = g[r][c];
        if (v === g[r][c + 1] && v === g[r + 1][c] && v === g[r + 1][c + 1]) p += 3;
      }
    }
    const dark = g.reduce((a, row) => a + row.reduce((x, y) => x + y, 0), 0);
    p += Math.floor(Math.abs(dark * 100 / (S * S) - 50) / 5) * 10;
    return p;
  },

  encodeUrlToMatrix(urlString, forceMask = null) {
    const utf8Bytes = Array.from(new TextEncoder().encode(urlString));
    const version = this.selectVersion(utf8Bytes);
    if (!version) throw new Error("URL too long for QR V6-M");  // callers validate first; never truncate
    const spec = this.SPECS[version];

    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };

    if (this.needsEci(utf8Bytes)) {
      pushBits(0b0111, 4);   // ECI mode
      pushBits(26, 8);       // ECI 000026 = UTF-8
    }
    pushBits(0b0100, 4);
    pushBits(utf8Bytes.length, 8);
    for (const b of utf8Bytes) pushBits(b, 8);

    const maxDataBits = spec.blocks * spec.dataPerBlock * 8;
    const term = Math.min(4, maxDataBits - bits.length);
    pushBits(0, term);
    while (bits.length % 8 !== 0) bits.push(0);

    const pads = [0xEC, 0x11];
    let pIdx = 0;
    while (bits.length < maxDataBits) {
      pushBits(pads[pIdx % 2], 8);
      pIdx++;
    }

    const dataBytes = [];
    for (let i = 0; i < maxDataBits; i += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
      dataBytes.push(b);
    }

    // Split into equal RS blocks, then interleave data columns followed by EC columns (ISO 18004 7.6)
    const dataBlocks = [], ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const blk = dataBytes.slice(b * spec.dataPerBlock, (b + 1) * spec.dataPerBlock);
      dataBlocks.push(blk);
      ecBlocks.push(GF256.rsEncode(blk, spec.ecPerBlock));
    }
    const allCodewords = [];
    for (let i = 0; i < spec.dataPerBlock; i++) for (const blk of dataBlocks) allCodewords.push(blk[i]);
    for (let i = 0; i < spec.ecPerBlock; i++) for (const blk of ecBlocks) allCodewords.push(blk[i]);

    const finalBits = [];
    for (const cw of allCodewords) {
      for (let i = 7; i >= 0; i--) finalBits.push((cw >> i) & 1);
    }

    const S = spec.size;
    const grid = Array.from({ length: S }, () => new Array(S).fill(0));
    const reserved = Array.from({ length: S }, () => new Array(S).fill(false));
    const isFinder = Array.from({ length: S }, () => new Array(S).fill(false));

    const markFinder = (ro, co) => {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const rr = ro + r, cc = co + c;
          if (rr >= 0 && rr < S && cc >= 0 && cc < S) {
            reserved[rr][cc] = true;
            if (r >= 0 && r <= 6 && c >= 0 && c <= 6) {
              isFinder[rr][cc] = true;
              if (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) {
                grid[rr][cc] = 1;
              }
            }
          }
        }
      }
    };

    markFinder(0, 0);
    markFinder(0, S - 7);
    markFinder(S - 7, 0);

    const ar = spec.align[1], ac = spec.align[1];
    for (let r = -2; r <= 2; r++) {
      for (let c = -2; c <= 2; c++) {
        reserved[ar + r][ac + c] = true;
        if (Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0)) {
          grid[ar + r][ac + c] = 1;
        }
      }
    }

    for (let i = 8; i < S - 8; i++) {
      if (!reserved[6][i]) { reserved[6][i] = true; grid[6][i] = (i % 2 === 0) ? 1 : 0; }
      if (!reserved[i][6]) { reserved[i][6] = true; grid[i][6] = (i % 2 === 0) ? 1 : 0; }
    }

    reserved[S - 8][8] = true;
    grid[S - 8][8] = 1;
    for (let i = 0; i < 9; i++) {
      if (i !== 6) { reserved[8][i] = true; reserved[i][8] = true; }
    }
    for (let i = 0; i < 8; i++) {
      reserved[8][S - 1 - i] = true;
      reserved[S - 1 - i][8] = true;
    }

    // Place data unmasked and remember where it went; masks apply only to these modules
    const dataCells = [];
    const cellCodeword = Array.from({ length: S }, () => new Array(S).fill(-1));
    let bitIdx = 0;
    let upward = true;
    for (let col = S - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < S; step++) {
        const r = upward ? (S - 1 - step) : step;
        for (const c of [col, col - 1]) {
          if (!reserved[r][c]) {
            const inData = bitIdx < finalBits.length;
            cellCodeword[r][c] = inData ? Math.floor(bitIdx / 8) : -1;  // -1 = remainder bit
            grid[r][c] = inData ? finalBits[bitIdx++] : 0;
            dataCells.push([r, c]);
          }
        }
      }
      upward = !upward;
    }

    const c1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    const c2 = [
      [S-1,8],[S-2,8],[S-3,8],[S-4,8],[S-5,8],[S-6,8],[S-7,8],
      [8,S-8],[8,S-7],[8,S-6],[8,S-5],[8,S-4],[8,S-3],[8,S-2],[8,S-1]
    ];
    const applyMask = (m) => {
      const g = grid.map(row => [...row]);
      for (const [r, c] of dataCells) if (this.MASKS[m](r, c)) g[r][c] ^= 1;
      const fmt = this.formatBits(m);
      for (let i = 0; i < 15; i++) {
        g[c1[i][0]][c1[i][1]] = fmt[i];
        g[c2[i][0]][c2[i][1]] = fmt[i];
      }
      return g;
    };

    let best = null;
    for (let m = 0; m < 8; m++) {
      if (forceMask !== null && m !== forceMask) continue;
      const g = applyMask(m);
      const score = this.penalty(g);
      if (!best || score < best.score) best = { mask: m, grid: g, score };
    }

    return {
      version, size: S, grid: best.grid, isFinder, mask: best.mask, penalty: best.score,
      eci: this.needsEci(utf8Bytes), byteLen: utf8Bytes.length, totalCodewords: allCodewords.length,
      cellCodeword, blocks: spec.blocks, dataCodewords: spec.blocks * spec.dataPerBlock, ecPerBlock: spec.ecPerBlock
    };
  },

  // Interleaved codeword index -> RS block (data columns first, then EC columns)
  blockOf(info, k) {
    return k < info.dataCodewords ? k % info.blocks : (k - info.dataCodewords) % info.blocks;
  },

  // Largest centre hole (<= maxMm) whose covered modules touch at most a quarter of each block's
  // EC codewords, i.e. half its correction capacity; the other half stays free for real damage.
  safeHoleRadius(info, halfMm, modMm, maxMm = 1.35) {
    const budget = Math.floor(info.ecPerBlock / 4);
    for (let R = maxMm; R >= 0.6; R -= 0.05) {
      const perBlock = new Array(info.blocks).fill(null).map(() => new Set());
      for (let r = 0; r < info.size; r++) {
        for (let c = 0; c < info.size; c++) {
          const k = info.cellCodeword[r][c];
          if (k < 0) continue;
          // any part of the module inside the hole counts
          const cx = -halfMm + (c + 0.5) * modMm, cy = -halfMm + (r + 0.5) * modMm;
          if (Math.hypot(cx, cy) - modMm * Math.SQRT1_2 < R) perBlock[this.blockOf(info, k)].add(k);
        }
      }
      if (perBlock.every(s => s.size <= budget)) return R;
    }
    return 0;  // no safe hole at this size: draw no centre mark rather than risk scanning
  }
};

/**
 * ============================================================================
 * 4. High-Density QX-HD Polar Engine + 48-Bit Chrono-Spoke Renderer
 * ============================================================================
 */
/**
 * Polar Payload v8: 104 data bytes, protected by RS(152,104) in the rings
 *   [0]      0x80 | flags      (high nibble = layout 8; flags: GPS, packed serial, signed, safety notice)
 *   [1]      entity type << 5 | has-ID (bit 0) | has-digest (bit 1)
 *   [2..5]   unix seconds      (32-bit, duplicates the chrono-spokes)
 *   [6..11]  GPS               (24-bit lat + 24-bit lon fixed point, zero if absent)
 *   [12..16] entity ID         (8 Crockford characters, 5 bits each, zero if absent)
 *   [17..21] content digest    (first 5 bytes of SHA-256 of the item's entity.json, zero if absent)
 *   [22..35] serial / batch    (14 B: 6-bit packed up to 17 characters, else UTF-8)
 *   [36..39] CRC-32 of [0..35]
 *   [40..103] Ed25519 signature over the domain tag, the URL and [0..35] (zero when unsigned)
 *
 * Layout 9 (only when a lifecycle object is present) is the same 104 bytes plus
 *   [104..127] lifecycle region (24 B, see assets/qx-lifecycle.js), in RS(184,128) filling all 1472 ring bits.
 *   The CRC-32 then covers [0..35] and [104..127]; the signature covers the tag "QX-HD/v9", the URL, [0..35] and [104..127].
 * Without a lifecycle object the symbol is layout 8 and identical to before.
 */
var QXL = null;  // assets/qx-lifecycle.js, loaded by the UI; layout 8 never needs it
const QXPayloadV8 = {
  PROFILE: 0x80,
  PROFILE_LC: 0x90,   // layout 9: layout 8 plus the lifecycle region
  LC_BYTES: 24,
  F_GPS: 0x01,
  F_PACKED: 0x02,
  F_SIGNED: 0x04,
  F_SAFETY: 0x08,
  META_BYTES: 14,
  PACKED_MAX_CHARS: 17,
  CORE_BYTES: 36,   // before the CRC-32
  DATA_BYTES: 104,  // core + CRC-32 + signature
  TYPES: ["product", "business", "person", "machine", "asset", "services"],
  ID_ALPHABET: "0123456789ABCDEFGHJKMNPQRSTVWXYZ",  // Crockford base32, as in scripts/build.mjs
  B64: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_",
  GPS_STEP_LAT: 180 / 0xFFFFFF,  // ~1.2 m
  GPS_STEP_LON: 360 / 0xFFFFFF,  // ~2.4 m at the equator

  utf8: s => Array.from(new TextEncoder().encode(s)),
  u32: v => [(v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF],

  // Serial text: 6-bit length + 6 bits/char when every char is A-Z a-z 0-9 - _ (max 27), else raw UTF-8 (max 21 B)
  encodeMeta(text) {
    const chars = [...text];
    if (chars.length <= this.PACKED_MAX_CHARS && chars.every(ch => this.B64.includes(ch))) {
      const bits = [];
      const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
      push(chars.length, 6);
      for (const ch of chars) push(this.B64.indexOf(ch), 6);
      const bytes = new Array(this.META_BYTES).fill(0);
      bits.forEach((b, i) => { bytes[i >> 3] |= b << (7 - (i & 7)); });
      return { ok: true, packed: true, bytes, used: Math.ceil(bits.length / 8) };
    }
    const raw = this.utf8(text);
    if (raw.length > this.META_BYTES) return { ok: false, packed: false, used: raw.length };
    return { ok: true, packed: false, bytes: [...raw, ...new Array(this.META_BYTES - raw.length).fill(0)], used: raw.length };
  },

  decodeMeta(bytes, packed) {
    if (packed) {
      const read = (pos, n) => {
        let v = 0;
        for (let i = pos; i < pos + n; i++) v = (v << 1) | ((bytes[i >> 3] >> (7 - (i & 7))) & 1);
        return v;
      };
      const len = read(0, 6);
      if (len > this.PACKED_MAX_CHARS) return null;
      let s = "";
      for (let k = 0; k < len; k++) s += this.B64[read(6 + k * 6, 6)];
      return s;
    }
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0) end--;
    return new TextDecoder().decode(new Uint8Array(bytes.slice(0, end)));
  },

  encodeGps(lat, lon) {
    const a = Math.round((lat + 90) / this.GPS_STEP_LAT);
    const o = Math.round((lon + 180) / this.GPS_STEP_LON);
    return [a >>> 16, (a >>> 8) & 0xFF, a & 0xFF, o >>> 16, (o >>> 8) & 0xFF, o & 0xFF];
  },

  decodeGps(b) {
    return {
      lat: -90 + ((b[0] << 16) | (b[1] << 8) | b[2]) * this.GPS_STEP_LAT,
      lon: -180 + ((b[3] << 16) | (b[4] << 8) | b[5]) * this.GPS_STEP_LON
    };
  },

  // 36-byte core. The URL is bound by the signature when signed, or by the entity ID when the URL has one.
  // Packs an 8-character entity ID into 5 bytes (40 bits, 5 bits per character)
  packId(id) {
    let acc = 0;
    for (const ch of id) acc = acc * 32 + this.ID_ALPHABET.indexOf(ch);
    return [4, 3, 2, 1, 0].map(i => Math.floor(acc / 2 ** (8 * i)) & 0xFF);
  },

  unpackId(bytes) {
    let acc = 0;
    for (const b of bytes) acc = acc * 256 + b;
    let s = "";
    for (let i = 0; i < 8; i++) { s = this.ID_ALPHABET[acc % 32] + s; acc = Math.floor(acc / 32); }
    return s;
  },

  // The ID is the /e/<ID>/ segment of a QX URL; null for any other URL
  idFromUrl: urlStr => (urlStr.match(/\/e\/([0-9A-HJKMNP-TV-Z]{8})\//) || [])[1] || null,

  buildCore({ unixSec, gps, urlStr, metaStr, signed = false, type = 0, digestHex = null, safety = false, lc = null }) {
    if (lc && lc.length !== this.LC_BYTES) throw new Error(`Lifecycle region must be ${this.LC_BYTES} bytes`);
    const meta = this.encodeMeta(metaStr);
    if (!meta.ok) throw new Error("Serial exceeds 14 bytes");  // callers validate first; never truncate
    const entityId = this.idFromUrl(urlStr);
    const flags = (gps ? this.F_GPS : 0) | (meta.packed ? this.F_PACKED : 0) | (signed ? this.F_SIGNED : 0) | (safety ? this.F_SAFETY : 0);
    return [
      (lc ? this.PROFILE_LC : this.PROFILE) | flags,
      (type << 5) | (entityId ? 1 : 0) | (digestHex ? 2 : 0),
      ...this.u32(unixSec),
      ...(gps ? this.encodeGps(gps.lat, gps.lon) : [0, 0, 0, 0, 0, 0]),
      ...(entityId ? this.packId(entityId) : [0, 0, 0, 0, 0]),
      ...(digestHex ? digestHex.match(/../g).map(h => parseInt(h, 16)) : [0, 0, 0, 0, 0]),
      ...meta.bytes
    ];
  },

  // Core + CRC-32 (40 bytes). The CRC also covers the lifecycle region when there is one.
  seal(core36, lc = []) {
    return [...core36, ...this.u32(GF256.crc32([...core36, ...lc]))];
  },

  // Unsigned data block: the sealed core, an all-zero signature field, then the lifecycle region if any
  build(fields) {
    const lc = fields.lc || [];
    return [...this.seal(this.buildCore(fields), lc), ...new Array(64).fill(0), ...lc];
  },

  parseKeyHex(hex) {
    const s = hex.trim();
    if (!s) return { key: null };
    if (!/^[0-9a-fA-F]{64}$/.test(s)) return { err: "Key must be 64 hex chars (32-byte Ed25519 seed)" };
    return { key: new Uint8Array(s.match(/../g).map(h => parseInt(h, 16))) };
  },

  // --- Issuer signature: Ed25519 (WebCrypto). The issuer key is the 32-byte seed, wrapped as PKCS#8 ---
  PKCS8_ED25519: [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20],

  // Signs a domain tag, the length-prefixed QR URL and the 36-byte core, so the URL, time, GPS,
  // serial and flags (including the signed flag) can't be altered or swapped.
  signingInput(core36, urlStr, lc = []) {
    const url = this.utf8(urlStr);
    return new Uint8Array([...this.utf8(lc.length ? "QX-HD/v9" : "QX-HD/v8"), url.length >> 8, url.length & 0xFF, ...url, ...core36, ...lc]);
  },

  async keysFromSeed(seed) {
    const sign = await crypto.subtle.importKey("pkcs8", new Uint8Array([...this.PKCS8_ED25519, ...seed]), { name: "Ed25519" }, true, ["sign"]);
    const { x } = await crypto.subtle.exportKey("jwk", sign);  // the public half, base64url
    const verify = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x, key_ops: ["verify"], ext: true }, { name: "Ed25519" }, true, ["verify"]);
    return { sign, verify };
  },

  async buildSigned(fields, seed) {
    const core36 = this.buildCore({ ...fields, signed: true });
    const lc = fields.lc || [];
    const { sign } = await this.keysFromSeed(seed);
    const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", sign, this.signingInput(core36, fields.urlStr, lc)));
    return [...this.seal(core36, lc), ...sig, ...lc];
  },

  // Check the signature on a decoded data block, 104 bytes (v8) or 128 (v9, lifecycle region included).
  // The CRC-32 is checked by the RS/CRC decode.
  async verify(data, urlStr, seed) {
    const { verify } = await this.keysFromSeed(seed);
    return crypto.subtle.verify("Ed25519", verify, new Uint8Array(data.slice(40, 104)), this.signingInput(data.slice(0, 36), urlStr, data.slice(104)));
  },

  // Reader-side trust: a signature counts only if its public key is on the reader's trust list.
  // Returns the matching issuer's name, or null when no trusted key verifies the block.
  async verifyTrusted(data, urlStr, trustList) {
    const msg = this.signingInput(data.slice(0, 36), urlStr, data.slice(104));
    const sig = new Uint8Array(data.slice(40, 104));
    for (const issuer of trustList) {
      const pub = await crypto.subtle.importKey("raw", new Uint8Array(issuer.publicKeyHex.match(/../g).map(h => parseInt(h, 16))), { name: "Ed25519" }, false, ["verify"]);
      if (await crypto.subtle.verify("Ed25519", pub, sig, msg)) return issuer.name;
    }
    return null;
  },

  // How far a reader can trust the lifecycle records of a decoded symbol, kept apart from the symbol's own validity:
  //   "authenticated"   signed, and a key on the trust list verifies it (issuer is named)
  //   "invalid"         signed, but no trusted key verifies it: altered, stripped, or from an unknown issuer
  //   "unauthenticated" not signed: the claim is the label printer's, nobody vouches for it
  // A valid signature shows who issued the claim, not that the claim is true.
  async lifecycleAuth(dec, urlStr, trustList) {
    if (!dec.signed) return { state: "unauthenticated", issuer: null };
    const issuer = await this.verifyTrusted(dec.data, urlStr, trustList);
    return issuer ? { state: "authenticated", issuer } : { state: "invalid", issuer: null };
  },

  // Assumes the codeword already passed RS + CRC-32
  parse(cw, urlStr) {
    const u32At = i => ((cw[i] << 24) | (cw[i + 1] << 16) | (cw[i + 2] << 8) | cw[i + 3]) >>> 0;
    const flags = cw[0] & 0x0F;
    const signed = !!(flags & this.F_SIGNED);
    const hasId = !!(cw[1] & 1), hasDigest = !!(cw[1] & 2);
    const entityId = hasId ? this.unpackId(cw.slice(12, 17)) : null;
    return {
      layout: cw[0] >> 4,
      signed,
      data: cw.slice(0, cw[0] >> 4 === 9 ? 128 : 104),
      lcBytes: cw[0] >> 4 === 9 ? cw.slice(104, 128) : null,
      // decoded by assets/qx-lifecycle.js; null for layout 8 or before that module has loaded
      lifecycle: cw[0] >> 4 === 9 && QXL ? QXL.decodeLifecycleObject(cw.slice(104, 128)) : null,
      type: this.TYPES[cw[1] >> 5] || null,
      safety: !!(flags & this.F_SAFETY),
      entityId,
      digest: hasDigest ? cw.slice(17, 22).map(b => b.toString(16).padStart(2, "0")).join("") : null,
      unixSec: u32At(2),
      gps: (flags & this.F_GPS) ? this.decodeGps(cw.slice(6, 12)) : null,
      // Signed symbols bind the URL through the signature (check with verify()). Unsigned ones bind only
      // through the entity ID, so a URL without an /e/<ID>/ path cannot be bound: urlMatch is null.
      urlMatch: signed ? null : (entityId ? entityId === this.idFromUrl(urlStr) : null),
      meta: this.decodeMeta(cw.slice(22, 36), !!(flags & this.F_PACKED))
    };
  }
};

class QXChronoEngine {
  constructor() {
    this.scratchedClusters = new Set();
    this.SYNC_32 = [
      1,1,1,1,1,0,0,1, 1,0,1,0,0,1,0,0,
      0,0,1,0,1,0,1,1, 1,0,1,1,0,0,0,0
    ];

    // RS(152,104): 104 data bytes + 48 parity bytes, corrects up to 24 unknown bad bytes
    this.numBytes = 152;
    this.payloadBytes = 104;
    this.parityBytes = 48;
    this.stride = 37;   // gcd(37, 152) = 1
    this.offset = 7;

    // 13 concentric rings between r = 8.35 mm and the crown at 14.20 mm: one sync ring, then 12 data rings
    this.dataSectors = [96, 96, 104, 112, 112, 120, 128, 128, 136, 144, 144, 152];   // 1472 bits, 1216 used
    this.ringSpecs = [{ rIn: 8.35, rOut: 8.90, sectors: 32, type: "SYNC" }];
    this.dataSectors.forEach((sectors, i) => {
      const rIn = 8.95 + i * 0.43;   // 0.37 mm rings, 0.06 mm gaps
      this.ringSpecs.push({ rIn, rOut: rIn + 0.37, sectors, type: "DATA", ringIdx: i });
    });
  }

  // A 104-byte payload is layout 8, RS(152,104). A 128-byte one (lifecycle) is layout 9, RS(184,128):
  // 184 bytes is exactly the 1472 ring bits, so v9 uses the cells v8 leaves blank and corrects 28 bytes.
  encodePolarState(urlStr, payload) {
    const k = payload.length, n = k === 128 ? 184 : this.numBytes;
    const logical = [...payload, ...GF256.rsEncode(payload, n - k)];

    // ponytail: one RS block, so this stride only scatters bytes visually; it adds no correction power.
    // Real burst protection would need several RS blocks interleaved.
    const physical = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      physical[(this.stride * i + this.offset) % n] = logical[i];
    }

    // Decode what a reader would see: damaged physical bytes -> de-interleave -> RS -> CRC-32
    const rxPhysical = [...physical];
    for (const p of this.scratchedClusters) {
      if (p < n) rxPhysical[p] ^= 0xFF;
    }
    const rxLogical = logical.map((_, i) => rxPhysical[(this.stride * i + this.offset) % n]);
    const decode = this.decodePolar(rxLogical, urlStr);

    // Bits go around the rings in order, inner ring first: physical byte p fills flat bits 8p..8p+7.
    // Sectors past the last byte stay empty (blank space in the symbol).
    const dataRings = this.dataSectors.map(s => new Array(s).fill(0));
    const cellToCluster = {};
    let flat = 0;
    this.dataSectors.forEach((sectors, r) => {
      for (let s = 0; s < sectors; s++, flat++) {
        const p = flat >> 3;
        if (p >= n) continue;
        dataRings[r][s] = (physical[p] >> (7 - (flat & 7))) & 1;
        cellToCluster[`${r}_${s}`] = p;
      }
    });

    return { logical, physical, decode, dataRings, cellToCluster, n, k };
  }

  // Reads the ring bytes as a reader sees them: `physical` has one byte per ring slot (184; layout 8 leaves 152-183 blank).
  // Tries layout 8 first, then layout 9. Each has its own CRC-32 and layout nibble, so a wrong guess is rejected.
  decodeRings(physical, urlStr) {
    for (const n of [this.numBytes, 184]) {
      const r = this.decodePolar(Array.from({ length: n }, (_, i) => physical[(this.stride * i + this.offset) % n]), urlStr);
      if (r.ok) return r;
    }
    return { ok: false };
  }

  decodePolar(rxLogical, urlStr, erasures = []) {
    const n = rxLogical.length, parity = n === 184 ? 56 : this.parityBytes, k = n - parity;
    const crcOk = cw => {
      const c = GF256.crc32([...cw.slice(0, 36), ...cw.slice(104, k)]);  // layout 9 also covers its lifecycle region
      return cw[36] === (c >>> 24) && cw[37] === ((c >>> 16) & 0xFF) && cw[38] === ((c >>> 8) & 0xFF) && cw[39] === (c & 0xFF);
    };
    // Errors-only for now; a camera reader can pass low-confidence byte positions as erasures (up to 48)
    let cw = GF256.rsDecode(rxLogical, parity, erasures);
    if (cw && !crcOk(cw)) cw = null;  // beyond capacity RS can land on a wrong codeword; CRC-32 rejects it
    if (!cw) return { ok: false };
    // A valid codeword from a different payload layout must not be read with the v8 field map
    if ((cw[0] >> 4) !== (n === 184 ? QXPayloadV8.PROFILE_LC : QXPayloadV8.PROFILE) >> 4) return { ok: false, unknownLayout: cw[0] >> 4 };
    return {
      ok: true,
      corrected: cw.filter((b, i) => b !== rxLogical[i]).length,
      ...QXPayloadV8.parse(cw, urlStr)
    };
  }

  petalArcPath(rIn, rOut, t0Deg, t1Deg, insetMm, roundedPetal) {
    const r1 = rIn + insetMm;
    const r2 = rOut - insetMm;
    const midR = (r1 + r2) / 2.0;
    const angInset = midR > 0 ? (insetMm / midR) * (180 / Math.PI) : 0;

    const a0 = (t0Deg + angInset - 90.0) * (Math.PI / 180.0);
    const a1 = (t1Deg - angInset - 90.0) * (Math.PI / 180.0);
    const span = (t1Deg - t0Deg) - 2 * angInset;
    const largeArc = span > 180.0 ? 1 : 0;

    const x1In = r1 * Math.cos(a0), y1In = r1 * Math.sin(a0);
    const x2In = r1 * Math.cos(a1), y2In = r1 * Math.sin(a1);
    const x2Out = r2 * Math.cos(a1), y2Out = r2 * Math.sin(a1);
    const x1Out = r2 * Math.cos(a0), y1Out = r2 * Math.sin(a0);

    if (roundedPetal && span < 12) {
      const aMid = (a0 + a1) / 2.0;
      const rPeak = r2 + 0.04;
      const xPeak = rPeak * Math.cos(aMid), yPeak = rPeak * Math.sin(aMid);
      return `M ${x1In.toFixed(3)} ${y1In.toFixed(3)} ` +
             `L ${x1Out.toFixed(3)} ${y1Out.toFixed(3)} ` +
             `Q ${xPeak.toFixed(3)} ${yPeak.toFixed(3)} ${x2Out.toFixed(3)} ${y2Out.toFixed(3)} ` +
             `L ${x2In.toFixed(3)} ${y2In.toFixed(3)} ` +
             `A ${r1.toFixed(3)} ${r1.toFixed(3)} 0 0 0 ${x1In.toFixed(3)} ${y1In.toFixed(3)} Z`;
    }

    return `M ${x1In.toFixed(3)} ${y1In.toFixed(3)} ` +
           `L ${x1Out.toFixed(3)} ${y1Out.toFixed(3)} ` +
           `A ${r2.toFixed(3)} ${r2.toFixed(3)} 0 ${largeArc} 1 ${x2Out.toFixed(3)} ${y2Out.toFixed(3)} ` +
           `L ${x2In.toFixed(3)} ${y2In.toFixed(3)} ` +
           `A ${r1.toFixed(3)} ${r1.toFixed(3)} 0 ${largeArc} 0 ${x1In.toFixed(3)} ${y1In.toFixed(3)} Z`;
  }

  renderDisguisedFinder(cx, cy, modMm) {
    const rOuter = 3.5 * modMm;
    const rGap = 2.5 * modMm;
    const rCore = 1.5 * modMm;
    return `
      <g transform="translate(${cx.toFixed(3)}, ${cy.toFixed(3)})">
        <rect x="${(-rOuter).toFixed(3)}" y="${(-rOuter).toFixed(3)}" width="${(rOuter*2).toFixed(3)}" height="${(rOuter*2).toFixed(3)}" rx="${(rOuter*0.68).toFixed(3)}" fill="#000000" />
        <rect x="${(-rGap).toFixed(3)}" y="${(-rGap).toFixed(3)}" width="${(rGap*2).toFixed(3)}" height="${(rGap*2).toFixed(3)}" rx="${(rGap*0.68).toFixed(3)}" fill="#FFFFFF" />
        <circle cx="0" cy="0" r="${(rCore*1.04).toFixed(3)}" fill="#000000" />
      </g>`;
  }

  renderChronoMandala(urlStr, metaStr, chronoStr, opts) {
    const { dotScale, colorChrono, showEmblem, showGuides, forExport, logo, gps = null, payload } = opts;
    const qrInfo = MultiVersionMatrix.encodeUrlToMatrix(urlStr);
    const chronoData = QXChronoRegister.encodeTimestampTo48Bits(chronoStr);
    // Callers pass a (possibly signed) 104-byte data block; fall back to an unsigned one
    const polarState = this.encodePolarState(urlStr,
      payload || QXPayloadV8.build({ unixSec: chronoData.unixSec, gps, urlStr, metaStr }));
    const parts = [];

    // 1. 30mm Circular Medallion Substrate
    parts.push(`<circle cx="0" cy="0" r="15.000" fill="#FFFFFF" />`);

    // 2. Outer Decorative & RANSAC Reference Crown (r = 14.20 to 14.55 mm)
    parts.push(
      `<path d="M 0 -14.550 A 14.550 14.550 0 1 1 0 14.550 A 14.550 14.550 0 1 1 0 -14.550 ` +
      `M 0 -14.200 A 14.200 14.200 0 1 0 0 14.200 A 14.200 14.200 0 1 0 0 -14.200 Z" fill="#000000" fill-rule="evenodd" />`
    );
    for (let t = 0; t < 64; t += 2) {
      const d = this.petalArcPath(14.55, 14.82, t * (360/64), (t + 0.7) * (360/64), 0.0, false);
      parts.push(`<path d="${d}" fill="#000000" />`);
    }

    // 3. Inner Coaxial RANSAC Ring (r = 8.08 to 8.26 mm)
    parts.push(
      `<path d="M 0 -8.260 A 8.260 8.260 0 1 1 0 8.260 A 8.260 8.260 0 1 1 0 -8.260 ` +
      `M 0 -8.080 A 8.080 8.080 0 1 0 0 8.080 A 8.080 8.080 0 1 0 0 -8.080 Z" fill="#000000" fill-rule="evenodd" />`
    );

    // Size the core so its ISO 18004 quiet zone (4 modules, a square) fits inside the inner ring:
    // corner of the quiet square at radius <= 8.0 mm, i.e. half-width + 4 modules <= 8.0 / sqrt(2)
    const S = qrInfo.size;
    const QUIET_MODULES = 4;
    const quietHalfMm = 8.0 / Math.SQRT2;                              // 5.657 mm
    const footprintMm = Math.min(10.60, quietHalfMm / (0.5 + QUIET_MODULES / S));
    const modMm = footprintMm / S;
    const halfMm = footprintMm / 2.0;
    const quietMm = halfMm + QUIET_MODULES * modMm;                    // light square, no marks inside

    // 4. Render 48-Bit Chrono-Spokes inside the 4 Cardinal Crescents (Top: 0 deg, Right: 90 deg, Bottom: 180 deg, Left: 270 deg)
    // Each crescent spans [-33 deg, +33 deg] around its cardinal center, divided into 12 radial spokes (5.5 deg per spoke)
    const cardinalCenters = [0, 90, 180, 270];
    const spokeFill = (!forExport && colorChrono) ? "#9333ea" : "#000000";

    for (let q = 0; q < 4; q++) {
      const centerDeg = cardinalCenters[q];
      const crescentBits = chronoData.crescents[q]; // 12 bits (Bit 0 = sync anchor '1', Bits 1..11 = Timestamp/CRC-8)

      for (let s = 0; s < 12; s++) {
        const degOffset = -30.25 + s * 5.5;
        const spokeDeg = (centerDeg + degOffset + 360) % 360;
        // Start each spoke outside the quiet square across its whole angular width (petal spans ±1.95°)
        const quietRadiusAt = deg => {
          const rad = (deg - 90) * (Math.PI / 180);
          return quietMm / Math.max(Math.abs(Math.cos(rad)), Math.abs(Math.sin(rad)));
        };
        const rSquareClearance = Math.max(quietRadiusAt(spokeDeg - 1.95), quietRadiusAt(spokeDeg), quietRadiusAt(spokeDeg + 1.95)) + 0.05;
        const rOuterCrescent = 7.90;

        if (crescentBits[s] === 1) {
          const d = this.petalArcPath(rSquareClearance, rOuterCrescent, spokeDeg - 1.95, spokeDeg + 1.95, 0.0, true);
          parts.push(`<path d="${d}" fill="${spokeFill}" />`);
        } else if (!forExport && showGuides) {
          // Subtle slot guide for '0' bits when guides are active
          const d = this.petalArcPath(rSquareClearance, rOuterCrescent, spokeDeg - 1.5, spokeDeg + 1.5, 0.0, false);
          parts.push(`<path d="${d}" fill="none" stroke="#a855f7" stroke-width="0.04" stroke-opacity="0.45" />`);
        }
      }
    }

    // 5. Render Disguised Orbital Finders & Micro-Dot Mandala Core
    const fOffset = halfMm - 3.5 * modMm;
    parts.push(this.renderDisguisedFinder(-fOffset, -fOffset, modMm));
    parts.push(this.renderDisguisedFinder( fOffset, -fOffset, modMm));
    parts.push(this.renderDisguisedFinder(-fOffset,  fOffset, modMm));

    const dotR = modMm * dotScale;
    // Emblem/logo hole sized per code so it uses at most half of each block's error correction
    const centerSkipR = (showEmblem || logo) ? MultiVersionMatrix.safeHoleRadius(qrInfo, halfMm, modMm) : 0.0;
    const em = centerSkipR / 1.35;  // emblem/logo artwork scales with the hole; outer edge = hole edge

    for (let r = 0; r < S; r++) {
      for (let c = 0; c < S; c++) {
        if (qrInfo.isFinder[r][c]) continue;
        const cx = -halfMm + (c + 0.5) * modMm;
        const cy = -halfMm + (r + 0.5) * modMm;
        if (Math.hypot(cx, cy) < centerSkipR) continue;

        if (qrInfo.grid[r][c] === 1) {
          const angDeg = Math.atan2(cy, cx) * (180 / Math.PI) + 90;
          parts.push(
            `<rect x="${(cx - dotR).toFixed(3)}" y="${(cy - dotR*1.08).toFixed(3)}" ` +
            `width="${(dotR*2).toFixed(3)}" height="${(dotR*2.16).toFixed(3)}" ` +
            `rx="${(dotR*0.88).toFixed(3)}" transform="rotate(${angDeg.toFixed(1)} ${cx.toFixed(3)} ${cy.toFixed(3)})" fill="#000000" />`
          );
        }
      }
    }

    const f = v => (v * em).toFixed(3);
    if (logo && em > 0) {
      parts.push(`<circle cx="0" cy="0" r="${f(1.29)}" fill="#FFFFFF" stroke="#000000" stroke-width="${f(0.12)}" />`);
      parts.push(`<clipPath id="qx-logo-clip"><circle cx="0" cy="0" r="${f(1.17)}" /></clipPath>`);
      parts.push(
        `<image href="${logo}" xlink:href="${logo}" x="-${f(1.17)}" y="-${f(1.17)}" width="${f(2.34)}" height="${f(2.34)}" ` +
        `preserveAspectRatio="xMidYMid meet" clip-path="url(#qx-logo-clip)" />`
      );
    } else if (showEmblem && em > 0) {
      parts.push(`<circle cx="0" cy="0" r="${f(1.24)}" fill="#FFFFFF" stroke="#000000" stroke-width="${f(0.22)}" />`);
      parts.push(`<circle cx="0" cy="0" r="${f(0.80)}" fill="#000000" />`);
      parts.push(`<circle cx="0" cy="0" r="${f(0.31)}" fill="#FFFFFF" />`);
    }

    // 6. Render Outer QX-HD Harmonic Polar Rings (152-Byte RS(152,104) Codeword, 12 data rings)
    for (const ring of this.ringSpecs) {
      const bits = ring.type === "SYNC" ? this.SYNC_32 : polarState.dataRings[ring.ringIdx];
      const stepDeg = 360.0 / ring.sectors;

      for (let s = 0; s < ring.sectors; s++) {
        const cIdx = ring.type === "DATA" ? polarState.cellToCluster[`${ring.ringIdx}_${s}`] : undefined;
        const isScratched = cIdx !== undefined && this.scratchedClusters.has(cIdx);

        const d = this.petalArcPath(ring.rIn, ring.rOut, s * stepDeg, (s + 1) * stepDeg, 0.018, true);

        if (bits[s] === 1) {
          const fill = (!forExport && isScratched) ? "#dc2626" : "#000000";
          parts.push(`<path d="${d}" fill="${fill}" ${cIdx !== undefined && !forExport ? `data-cluster="${cIdx}"` : ""} />`);
        } else if (!forExport && isScratched) {
          parts.push(`<path d="${d}" fill="#fca5a5" data-cluster="${cIdx}" />`);
        } else if (!forExport && cIdx !== undefined) {
          parts.push(`<path d="${d}" fill="transparent" data-cluster="${cIdx}" />`);
        }
      }
    }

    if (showGuides && !forExport) {
      parts.push(`<g stroke="#38bdf8" stroke-width="0.05" stroke-dasharray="0.2,0.2" pointer-events="none">`);
      this.ringSpecs.forEach(r => parts.push(`<circle cx="0" cy="0" r="${r.rIn}" fill="none" />`));
      for (let j = 0; j < 16; j++) {
        const a = (j * 22.5 - 90) * (Math.PI / 180);
        parts.push(`<line x1="${(8.1*Math.cos(a)).toFixed(2)}" y1="${(8.1*Math.sin(a)).toFixed(2)}" x2="${(14.1*Math.cos(a)).toFixed(2)}" y2="${(14.1*Math.sin(a)).toFixed(2)}" />`);
      }
      parts.push(`</g>`);
    }

    return { svgGroup: parts.join("\n    "), qrInfo, chronoData, polarState, holeMm: centerSkipR };
  }
}
