// The ring reader against simulated photos (test/photo.mjs) of real exported symbols (test/fixtures).
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { readSymbol } from "../assets/qx-reader.js";
import { validateIssuers, loadIssuers, describeSignature } from "../assets/qx-trust.js";
import * as lifecycle from "../assets/qx-lifecycle.js";
import { loadEngine } from "./inline.mjs";
import { photograph, fixture, meta } from "./photo.mjs";

const text = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const lib = { exports: {} };
vm.runInThisContext(`(function (module, exports) {${text("assets/vendor/jsqr-1.4.0.js")}\n})`)(lib, lib.exports);
const jsQR = lib.exports.default || lib.exports;
const { QXChronoEngine, QXPayloadV8, ctx } = loadEngine();
ctx.QXL = lifecycle;
const engine = new QXChronoEngine();
const read = photo => readSymbol(photo, { jsQR, engine });

const CONDITIONS = {
  "flat and sharp": { diameter: 1000 }, "turned upside down": { spin: 200 }, "tilted 35 degrees": { tilt: 35, tiltAxis: 30 },
  "small in the frame": { diameter: 450 }, "out of focus": { blur: 2.2 }, "uneven light": { light: 0.6 }, "on a curved bottle": { curve: 45 },
  "scratched": { scratch: 1.5 }, "everything at once": { tilt: 25, tiltAxis: 70, blur: 1.4, noise: 8, light: 0.4, diameter: 600 }
};
for (const [condition, options] of Object.entries(CONDITIONS)) {
  test(`reads every symbol exactly: ${condition}`, () => {
    for (const [name, expected] of Object.entries(meta.cases)) {
      const r = read(photograph(fixture(name), { spin: 17, ...options }));
      assert.equal(r.status, "ok", name);
      assert.equal(r.url, expected.url);
      assert.equal(r.decoded.meta, expected.meta);
      assert.equal(r.decoded.unixSec, meta.unixSec);
      assert.equal(r.decoded.signed, expected.signed);
    }
  });
}

test("a signature read from a photo verifies, and fails for another key, address or altered byte", async () => {
  const trust = [{ name: "Test issuer", publicKeyHex: meta.publicKeyHex }];
  const { url, decoded } = read(photograph(fixture("v9-signed"), { tilt: 20 }));
  assert.equal(await QXPayloadV8.verifyTrusted(decoded.data, url, trust), "Test issuer");
  assert.equal(await QXPayloadV8.verifyTrusted(decoded.data, url, []), null);
  assert.equal(await QXPayloadV8.verifyTrusted(decoded.data, url + "x", trust), null);
  assert.equal(await QXPayloadV8.verifyTrusted(decoded.data.map((b, i) => i === 25 ? b ^ 1 : b), url, trust), null);
  assert.equal(decoded.lifecycle.lifecycle.records[0].type, "W");
});

test("what cannot be read is reported, never guessed", () => {
  const N = meta.size, gray = fixture("v8-signed");
  const masked = keep => Buffer.from(gray.map((v, i) => keep(Math.hypot(i % N - N / 2, Math.floor(i / N) - N / 2) * 32 / N, i % N) ? v : 255));
  assert.equal(read(photograph(masked(() => false))).status, "no-qr");
  assert.equal(read(photograph(masked(r => r < 8))).status, "no-rings", "a bare QR code");
  assert.equal(read(photograph(masked((r, x) => r < 8.9 || r > 14.1 || x < N / 2))).status, "unreadable", "half the rings gone");
});

test("issuers.json is valid, and a broken list trusts nobody", async () => {
  assert.deepEqual(validateIssuers(JSON.parse(text("issuers.json"))), []);
  const key = "ab".repeat(32), reply = body => async () => ({ ok: true, json: async () => body });
  assert.deepEqual((await loadIssuers(reply({ issuers: [{ name: "A", publicKeyHex: key }] }))).issuers.length, 1);
  for (const bad of [{}, null, { issuers: [{ name: "", publicKeyHex: key }] }, { issuers: [{ name: "A", publicKeyHex: "xyz" }] }, { issuers: [null] },
    { issuers: [{ name: "A", publicKeyHex: key }, { name: "B", publicKeyHex: key }] }, { issuers: [{ name: "A", publicKeyHex: key, secretKeyHex: key }] }]) {
    const r = await loadIssuers(reply(bad));
    assert.ok(r.error && r.issuers.length === 0, JSON.stringify(bad));
  }
  assert.ok((await loadIssuers(async () => { throw new Error("offline"); })).error);
});

test("only a trusted signature is shown as verified", () => {
  assert.equal(describeSignature({ signed: true, issuer: "A" }).level, "ok");
  for (const s of [{ signed: true, issuer: null }, { signed: true, issuer: null, listError: "x" }, { signed: false, urlMatch: true }, { signed: false, urlMatch: null }]) assert.equal(describeSignature(s).level, "warn");
  assert.equal(describeSignature({ signed: false, urlMatch: false }).level, "bad");
});

test("the reader page runs no inline code and may only contact its own site", () => {
  const html = text("read/index.html"), policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.match(policy, /default-src 'none'; script-src 'self'; style-src 'self'/);
  assert.match(policy, /connect-src 'self';/);
  assert.ok(!/\s(?:style|on[a-z]+)=/i.test(html));
  assert.ok(!/innerHTML|insertAdjacentHTML/.test(text("assets/qx-read-page.js")));
});
