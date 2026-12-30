// Writes docs/print-test.pdf: test codes at exact size plus a results table (A4, vector, needs Chrome).
//   CHROME="/path/to/chrome" node scripts/make-print-test.mjs
// The signed code uses a key made here and thrown away, so readers correctly report an issuer they do not know.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEngine } from "../test/inline.mjs";
import { encodeLifecycleObject } from "../assets/qx-lifecycle.js";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const ISO = "2026-11-03T04:21:35Z", unixSec = Date.parse(ISO) / 1000;
const { QXChronoEngine, QXPayloadV8 } = loadEngine();
const seed = crypto.getRandomValues(new Uint8Array(32));
const lc = encodeLifecycleObject({ records: [{ type: "W", mode: "duration", value: 2, unit: "Y", event: "P" }], dates: { P: "2026-11-03" } });

async function symbol(id, mm, signed) {
  const urlStr = `https://qx.tapinhere.com/e/${id}/`, entity = JSON.parse(readFileSync(new URL(`../entities/${id}.json`, import.meta.url), "utf8"));
  const f = { unixSec, urlStr, metaStr: signed ? "TEST-SIGNED" : `TEST-${mm}`, type: QXPayloadV8.TYPES.indexOf(entity.type), lc: signed ? lc : null };
  const payload = signed ? await QXPayloadV8.buildSigned(f, seed) : QXPayloadV8.build(f);
  const { svgGroup } = new QXChronoEngine().renderChronoMandala(urlStr, f.metaStr, ISO, { dotScale: 0.37, colorChrono: false, showEmblem: true, showGuides: false, forExport: true, payload });
  return `<svg width="${mm}mm" height="${mm}mm" viewBox="-15 -15 30 30">${svgGroup}</svg>`;
}

const CODES = [["A", "GD9GGWXP", 30, "Product"], ["B", "8M5HS8RG", 30, "Business"], ["C", "K56XNYRW", 30, "Person"], ["D", "XKBA6CCG", 30, "Machine"],
  ["E", "3560RN6Q", 30, "Asset"], ["F", "GD9GGWXP", 30, "Signed, with warranty", true], ["G", "GD9GGWXP", 40, "Product, 40 mm"], ["H", "GD9GGWXP", 25, "Product, 25 mm"]];
const figures = await Promise.all(CODES.map(async ([letter, id, mm, label, signed]) => `<figure>${await symbol(id, mm, signed)}<figcaption><b>${letter}</b> ${label}</figcaption></figure>`));
const CHECKS = ["A to E, good light, flat", "A, dim indoor light", "A, tilted about 30°", "A, on a bottle or mug", "A, scratched with a key", "F, good light, flat", "G, good light, flat", "H, good light, flat"];
const row = t => `<tr><td>${t}</td>${"<td></td>".repeat(6)}</tr>`;
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>QX print test</title><style>
@page { size: A4; margin: 14mm } * { box-sizing: border-box } body { margin: 0; font: 10.5pt/1.4 Helvetica, Arial, sans-serif; color: #000 }
h1 { font-size: 19pt; margin: 0 0 2mm } h2 { font-size: 13pt; margin: 6mm 0 2mm } p, ol { margin: 0 0 3mm } ol { padding-left: 5mm }
.codes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8mm 4mm; margin-top: 6mm; align-items: end }
figure { margin: 0; text-align: center; break-inside: avoid } svg { display: block; margin: 0 auto 2mm } .ruler { display: block; margin: 2mm 0 }
.next { break-before: page } table { width: 100%; border-collapse: collapse; margin-bottom: 4mm } th, td { border: .3mm solid #000; padding: 1.5mm; text-align: left; font-size: 9pt } td { height: 11mm } td:first-child { width: 48mm }
</style><h1>QX print test</h1>
<p>Print at <b>100% / actual size</b> (not "fit to page"), at 300 DPI or better, on plain or label paper. Then check this line with a ruler: it must be 100 mm long.</p>
<svg class="ruler" width="101mm" height="6mm" viewBox="-0.5 0 101 6"><path d="M0 3H100M0 0V6M100 0V6${Array.from({ length: 9 }, (_, i) => `M${(i + 1) * 10} 1.5V4.5`).join("")}" stroke="#000" stroke-width=".3" fill="none"/></svg>
<div class="codes">${figures.join("")}</div>
<section class="next"><h1>Results</h1>
<ol><li><b>Camera:</b> point the phone's normal camera app at the code. Write the number of tries until the link appears, or X after 10 seconds.</li>
<li><b>Rings:</b> open qx.tapinhere.com/read on the phone and take a photo of the code. Write the number of photos until the rings are read, or X after 3 photos.</li></ol>
<p>Expected: A to E, G and H read as "Not signed". F reads as "Signed, but not verified" and shows a 2-year warranty.</p>
<table><tr><th rowspan="2">Test</th><th colspan="2">Phone 1:</th><th colspan="2">Phone 2:</th><th colspan="2">Phone 3:</th></tr><tr>${"<th>Camera</th><th>Rings</th>".repeat(3)}</tr>${CHECKS.map(row).join("")}</table>
<p>Printer and paper: ______________________________ &nbsp; Date: ______________</p><h2>Pass mark</h2>
<p>Every flat 30 mm code opens in the camera on the first or second try on all phones, and its rings read within 3 photos on at least two phones. Note anything that failed, and keep the photo: it is the most useful evidence for improving the reader.</p></section></html>`;

const tmp = mkdtempSync(join(tmpdir(), "qx-print-"));
try {
  writeFileSync(join(tmp, "p.html"), html);
  execFileSync(CHROME, ["--headless", "--disable-gpu", `--user-data-dir=${join(tmp, "profile")}`, "--no-pdf-header-footer", `--print-to-pdf=${fileURLToPath(new URL("../docs/print-test.pdf", import.meta.url))}`, `file://${join(tmp, "p.html")}`], { stdio: "ignore" });
} finally { rmSync(tmp, { recursive: true, force: true }); }
