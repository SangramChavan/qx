// The /read/ page: takes a photo, reads the symbol on the device and shows what it holds. Nothing is uploaded.
/* global jsQR, QXChronoEngine, QXPayloadV8 -- classic scripts loaded before this module */
import { readSymbol } from "/assets/qx-reader.js";
import * as lifecycle from "/assets/qx-lifecycle.js";
import { loadIssuers, describeSignature } from "/assets/qx-trust.js";

const MAX_SIDE = 2000;  // enough detail for the rings; keeps a 12-48 MP photo quick to read
globalThis.QXL = lifecycle;  // the engine decodes lifecycle data through this global

const out = document.getElementById("result"), input = document.getElementById("photo");
const engine = new QXChronoEngine();

const el = (tag, cls, ...children) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...children);  // strings become text nodes: decoded data is never parsed as HTML
  return n;
};
const message = (title, text) => el("section", "block", el("h2", "", title), el("p", "", text));

const FAILURES = {
  "no-qr": ["No code found", "Get closer, keep the whole round code in the frame and check that it is in focus."],
  "no-rings": ["This is a QR code, but no QX rings were found", "If it is a QX code, include the whole circle in the photo."],
  unreadable: ["The rings could not be read", "The code was found, but its rings are too blurred, damaged or curved. Try again straight on, with more light and no glare."]
};

async function toPixels(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
}

function address(url) {
  if (!/^https:\/\//i.test(url)) return el("span", "", url);
  const a = el("a", "", url);
  a.href = url;
  a.rel = "noopener noreferrer";
  return a;
}

function today() {
  const n = new Date();
  return [n.getFullYear(), String(n.getMonth() + 1).padStart(2, "0"), String(n.getDate()).padStart(2, "0")].join("-");
}

function lifecycleRows(dec) {
  if (dec.layout !== 9) return [];
  if (!dec.lifecycle?.lifecycle) return [["Lifecycle", "Present, but this reader cannot read it"]];
  return lifecycle.evaluateLifecycle(dec.lifecycle.lifecycle, today())
    .map(r => [r.name, `${r.value} · ${r.label}${r.end ? ` · until ${r.end}` : ""}`]);
}

async function show(result) {
  if (result.status !== "ok") {
    const box = message(...FAILURES[result.status]);
    if (result.url) box.append(el("p", "", "Address in the QR code: ", address(result.url)));
    return box;
  }
  const { decoded: dec, url } = result;
  const { issuers, error } = await loadIssuers();
  const issuer = dec.signed ? await QXPayloadV8.verifyTrusted(dec.data, url, issuers) : null;
  const sig = describeSignature({ signed: dec.signed, issuer, urlMatch: dec.urlMatch, listError: error });
  const rows = [
    ["Address", address(url)],
    ["Made", new Date(dec.unixSec * 1000).toLocaleString(undefined, { dateStyle: "long", timeStyle: "medium" })],
    ["Item type", dec.type ? dec.type[0].toUpperCase() + dec.type.slice(1) : "Unknown"],
    ["Serial or batch", dec.meta || "None"],
    ...(dec.entityId ? [["Item ID", dec.entityId]] : []),
    ...(dec.gps ? [["Location", `${dec.gps.lat.toFixed(5)}, ${dec.gps.lon.toFixed(5)}`]] : []),
    ...lifecycleRows(dec),
    ["Damage repaired", dec.corrected ? `${dec.corrected} of ${dec.layout === 9 ? 184 : 152} bytes` : "None"]
  ];
  const box = el("section", "block");
  box.append(el("h2", "", "What this code says"));
  if (dec.safety) box.append(el("p", "verdict warn", el("strong", "", "Safety notice"), " This item carries a safety notice. Open its page before using it."));
  box.append(el("p", `verdict ${sig.level}`, el("strong", "", sig.title), ` ${sig.text}`));
  box.append(el("div", "card", el("dl", "facts", ...rows.flatMap(([k, v]) => [el("dt", "", k), el("dd", "", v)]))));
  return box;
}

input.addEventListener("change", async () => {
  const file = input.files[0];
  if (!file) return;
  input.disabled = true;
  out.replaceChildren(message("Reading…", "This can take a few seconds."));
  await new Promise(done => setTimeout(done, 50));  // let the message paint before the main thread gets busy
  try {
    const pixels = await toPixels(file).catch(() => null);
    out.replaceChildren(pixels
      ? await show(readSymbol(pixels, { jsQR, engine }))
      : message("That file could not be opened", "Choose a photo in a common format such as JPEG or PNG."));
  } catch (err) {
    console.error(err);
    out.replaceChildren(message("Something went wrong", "The photo could not be read. This browser may be too old to check signatures; try an up-to-date one."));
  } finally {
    input.disabled = false;
    input.value = "";  // so the same photo can be chosen again
  }
});
document.getElementById("pick").hidden = false;
