// Static checks on the hand-written homepage and studio (index.html).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const markup = html.slice(html.indexOf("<body>"), html.indexOf("<script>"));

test("the security policy pins the current inline script", () => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, "the policy allows exactly one inline script");
  const hash = `'sha256-${createHash("sha256").update(scripts[0][1]).digest("base64")}'`;
  const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? "";
  assert.ok(policy.includes(hash), `the inline script changed: put ${hash} in the script-src of index.html`);
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(policy));
});

test("every studio control has a label", () => {
  const labels = [...markup.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)];
  const controls = [...markup.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)].map(m => m[0]);
  assert.ok(controls.length > 10);
  for (const tag of controls) {
    const id = /\bid="([^"]+)"/.exec(tag)?.[1];
    assert.ok(/aria-label="[^"]+"/.test(tag) || labels.some(([, attrs, body]) => attrs.includes(`for="${id}"`) || body.includes(tag)), `no label for ${tag}`);
  }
});

test("the homepage has one main landmark, one h1 and a preview image that exists", () => {
  assert.equal(markup.match(/<main\b/g)?.length, 1);
  assert.equal(markup.match(/<h1\b/g)?.length, 1);
  const image = /property="og:image" content="https:\/\/qx\.tapinhere\.com(\/[^"]+)"/.exec(html)?.[1];
  assert.ok(image && existsSync(new URL(`..${image}`, import.meta.url)));
});
