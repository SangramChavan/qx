// Redraws test/fixtures/*.gray.gz: exported symbols rasterised by Chrome, not by the reader's own geometry.
//   CHROME="/path/to/chrome" node scripts/make-fixtures.mjs
// The signing key is generated here and thrown away; only its public half is stored.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadEngine } from "../test/inline.mjs";
import { encodeLifecycleObject } from "../assets/qx-lifecycle.js";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SIZE = 900, ISO = "2026-11-03T04:21:35Z", unixSec = Date.parse(ISO) / 1000;
const out = new URL("../test/fixtures/", import.meta.url);
const { QXChronoEngine, QXPayloadV8 } = loadEngine();
const seed = crypto.getRandomValues(new Uint8Array(32));
const { verify } = await QXPayloadV8.keysFromSeed(seed);
const publicKeyHex = Buffer.from(await crypto.subtle.exportKey("raw", verify)).toString("hex");
const lc = encodeLifecycleObject({ records: [{ type: "W", mode: "duration", value: 2, unit: "Y", event: "P" }], dates: { P: "2026-11-03" } });
const ITEM = "https://qx.tapinhere.com/e/GD9GGWXP/", LONG = "https://example.com/items/" + "a1B2".repeat(20);
const cases = {
  "v8-unsigned": { urlStr: ITEM, metaStr: "AMB-PUN-BATCH09" },
  "v8-signed": { urlStr: ITEM, metaStr: "SER-0001", signed: true, type: 3, safety: true, gps: { lat: 18.52043, lon: 73.856743 } },
  "v9-signed": { urlStr: ITEM, metaStr: "SER-0002", signed: true, lc },
  "v6-core": { urlStr: LONG, metaStr: "LONG-URL", signed: true }
};
const tmp = mkdtempSync(join(tmpdir(), "qx-fixtures-")), meta = { size: SIZE, publicKeyHex, unixSec, cases: {} };
try {
  for (const [name, { signed, ...fields }] of Object.entries(cases)) {
    const f = { ...fields, unixSec }, payload = signed ? await QXPayloadV8.buildSigned(f, seed) : QXPayloadV8.build(f);
    const { svgGroup } = new QXChronoEngine().renderChronoMandala(f.urlStr, f.metaStr, ISO, { dotScale: 0.37, colorChrono: false, showEmblem: true, showGuides: false, forExport: true, payload });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="-16 -16 32 32"><rect x="-16" y="-16" width="32" height="32" fill="#fff"/>${svgGroup}</svg>`;
    const page = join(tmp, "p.html");
    writeFileSync(page, `<pre id=o></pre><script>const i=new Image();i.onload=()=>{const c=document.createElement("canvas");c.width=c.height=${SIZE};const x=c.getContext("2d");x.drawImage(i,0,0);const d=x.getImageData(0,0,${SIZE},${SIZE}).data;let s="";for(let k=0;k<d.length;k+=4)s+=String.fromCharCode(d[k]);o.textContent="@@"+btoa(s)+"@@"};i.src="data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}"</script>`);
    const dom = execFileSync(CHROME, ["--headless", "--disable-gpu", `--user-data-dir=${join(tmp, "profile")}`, "--virtual-time-budget=5000", "--dump-dom", `file://${page}`], { maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] }).toString();
    const gray = Buffer.from(/@@([^@]+)@@/.exec(dom)[1], "base64");
    if (gray.length !== SIZE * SIZE) throw new Error(`${name}: got ${gray.length} pixels`);
    writeFileSync(new URL(`${name}.gray.gz`, out), gzipSync(gray, { level: 9 }));
    meta.cases[name] = { url: f.urlStr, meta: f.metaStr, signed: !!signed };
  }
  writeFileSync(new URL("meta.json", out), JSON.stringify(meta, null, 2) + "\n");
} finally { rmSync(tmp, { recursive: true, force: true }); }
