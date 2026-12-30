// The reader's trusted issuers (/issuers.json) and the wording of a signature check.
const KEY = /^[0-9a-f]{64}$/;

// Problems with an issuer list; empty means it is usable
export function validateIssuers(list) {
  if (!Array.isArray(list?.issuers)) return ["issuers.json needs an \"issuers\" array"];
  const errors = [], keys = new Set();
  list.issuers.forEach((entry, i) => {
    const at = `issuer ${i + 1}`;
    if (typeof entry?.name !== "string" || !entry.name.trim() || entry.name.length > 80) errors.push(`${at}: name must be 1-80 characters`);
    if (!KEY.test(entry?.publicKeyHex)) errors.push(`${at}: publicKeyHex must be 64 lower-case hex characters`);
    else if (keys.has(entry.publicKeyHex)) errors.push(`${at}: the same key is listed twice`);
    keys.add(entry?.publicKeyHex);
    const extra = Object.keys(entry || {}).filter(k => k !== "name" && k !== "publicKeyHex");
    if (extra.length) errors.push(`${at}: unknown field ${extra.join(", ")} (never put a secret key here)`);
  });
  return errors;
}

// A broken or missing list trusts nobody, and says so, rather than looking like a bad signature
export async function loadIssuers(get = () => fetch("/issuers.json", { cache: "no-cache" })) {
  try {
    const res = await get();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json(), errors = validateIssuers(list);
    if (errors.length) throw new Error(errors.join("; "));
    return { issuers: list.issuers, error: null };
  } catch (err) { return { issuers: [], error: err.message }; }
}

// An unknown issuer and an altered code look the same to a reader, so the text names both and accuses nobody
export function describeSignature({ signed, issuer, urlMatch, listError }) {
  if (signed && issuer) return { level: "ok", title: `Signed by ${issuer}`, text: "The address and everything below are exactly as this issuer signed them." };
  if (signed && listError) return { level: "warn", title: "Signature not checked", text: "The list of trusted issuers could not be loaded. Check your connection and try again." };
  if (signed) return { level: "warn", title: "Signed, but not verified", text: "No issuer on this reader's trusted list matches. The issuer may not be listed, or the code may have been changed." };
  if (urlMatch === false) return { level: "bad", title: "The rings do not match the address", text: "The rings name a different item from the QR code in the middle. Do not rely on this code." };
  return { level: "warn", title: "Not signed", text: "Nobody vouches for these details. Anyone could have printed them." };
}
