// Runs the REAL engine (assets/qx-engine.js, a classic script) in a vm, so tests exercise what ships rather than a copy.
import vm from "node:vm";
import { readFileSync } from "node:fs";

const engine = readFileSync(new URL("../assets/qx-engine.js", import.meta.url), "utf8");

export function loadEngine(extra = {}) {
  const ctx = vm.createContext({ crypto: globalThis.crypto, TextEncoder, TextDecoder, BigInt, console, ...extra });
  const src = engine + "\n;({ GF256, QXChronoRegister, MultiVersionMatrix, QXPayloadV8, QXChronoEngine })";
  return { ...vm.runInContext(src, ctx), ctx };
}
