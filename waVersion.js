// =============================================================================
// The WhatsApp Web version a number presents when it connects (2026-12-06).
//
// 2026-12-06, 01:08 UTC onward: every number that reconnected was refused —
// "405: Connection Failure", twenty tries and then "failed" — all four numbers,
// for hours. The version was asked of ONE place (a file in Baileys' GitHub
// repository). That night the question began to fail, and Baileys' answer to a
// failed question is the version it was BUILT with, months old
// (2.3000.1035194821, "remote-stale"); the bridge presented it, and WhatsApp
// refuses a client that old.
//
// Now: asked of WhatsApp itself first (web.whatsapp.com), and of Baileys' file
// beside it; an answer that is only the old built-in one is never taken while a
// better one is known — the version this bridge LAST CONNECTED WITH is kept on
// the volume, and a version WhatsApp refused (405) is remembered and not
// presented again.
//
// Pure but for the two small file helpers at the end (test/waVersion.test.js).
// =============================================================================

import fs from 'fs';
import path from 'path';

/** What is presented when nobody answers and nothing is remembered. Raise it with the times. */
export const FALLBACK_WA_VERSION = [2, 3000, 1057602794];

const isVersion = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
const rev = (v) => (isVersion(v) ? v[2] : 0);

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The version to connect with.
 *   fetchWaWeb / fetchBaileys: () => Promise<{ version, isLatest, error? }>  (Baileys' two askers)
 *   memory: { good: [a,b,c] | null, rejected: [rev, …] }   (readVersionMemory)
 * → { version, source, errors }
 *   source: 'waweb' | 'baileys' — a fresh answer; 'last-good' — what last connected;
 *           'bundled' — Baileys' built-in one; 'fallback' — the constant above.
 */
export async function chooseWaVersion({
  fetchWaWeb = null,
  fetchBaileys = null,
  memory = {},
  fallback = FALLBACK_WA_VERSION,
  timeoutMs = 8_000,
} = {}) {
  const errors = {};
  const ask = async (name, fn) => {
    if (typeof fn !== 'function') return null;
    try {
      const r = await withTimeout(Promise.resolve().then(fn), timeoutMs);
      if (r?.isLatest === false) errors[name] = String(r?.error?.message || r?.error || 'not the latest').slice(0, 160);
      return r || null;
    } catch (err) {
      errors[name] = String(err?.message || err).slice(0, 160);
      return null;
    }
  };
  const [web, bai] = await Promise.all([ask('waweb', fetchWaWeb), ask('baileys', fetchBaileys)]);

  const fresh = [];
  const known = [];
  if (isVersion(web?.version)) (web.isLatest === false ? known : fresh).push({ version: web.version, source: web.isLatest === false ? 'bundled' : 'waweb' });
  if (isVersion(bai?.version)) (bai.isLatest === false ? known : fresh).push({ version: bai.version, source: bai.isLatest === false ? 'bundled' : 'baileys' });
  if (isVersion(memory?.good)) known.push({ version: memory.good, source: 'last-good' });
  if (isVersion(fallback)) known.push({ version: fallback, source: 'fallback' });

  const refused = new Set((memory?.rejected || []).map(Number));
  // The newest of a list that WhatsApp has not refused.
  const newest = (list) => list.filter((c) => !refused.has(rev(c.version))).sort((a, b) => rev(b.version) - rev(a.version))[0] || null;
  const chosen = newest(fresh) || newest(known)
    // Everything known was refused once: the newest of all, rather than nothing.
    || [...fresh, ...known].sort((a, b) => rev(b.version) - rev(a.version))[0]
    || { version: FALLBACK_WA_VERSION, source: 'fallback' };
  return { version: chosen.version, source: chosen.source, errors };
}

/**
 * The pause before the next try to reconnect. The first twenty as before (at
 * once after a stable socket, then 2, 4, 8, 16, 30 s); after them the number is
 * NOT left for dead — every two minutes, and after ten such tries every ten.
 * (Before 2026-12-06 try 21 was the last: a number stayed "failed" until a
 * person paired it again, whatever the reason had been.)
 */
export const QUICK_RECONNECTS = 20;
export function reconnectDelayMs(attempts, wasStable = false) {
  if (attempts > QUICK_RECONNECTS + 10) return 10 * 60_000;
  if (attempts > QUICK_RECONNECTS) return 2 * 60_000;
  if (attempts === 1 && wasStable) return 300;
  return Math.min(30_000, 2_000 * Math.pow(2, Math.min(attempts - 1, 4)));
}

// ---- what is remembered on the volume: <dir>/wa-version.json ----------------
export function readVersionMemory(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      good: isVersion(j?.good) ? j.good : null,
      goodAt: Number(j?.goodAt) || 0,
      rejected: Array.isArray(j?.rejected) ? j.rejected.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(-10) : [],
    };
  } catch (_) {
    return { good: null, goodAt: 0, rejected: [] };
  }
}

function writeVersionMemory(file, memory) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(memory));
}

/** A number connected with this version. → true when the file was written. */
export function noteGoodVersion(file, version, now = Date.now()) {
  if (!isVersion(version)) return false;
  const m = readVersionMemory(file);
  // Written when the version changes, and once a day otherwise.
  if (rev(m.good) === rev(version) && now - m.goodAt < 24 * 3_600_000 && !m.rejected.includes(rev(version))) return false;
  writeVersionMemory(file, { good: version, goodAt: now, rejected: m.rejected.filter((r) => r !== rev(version)) });
  return true;
}

/** WhatsApp refused this version (405). → true when the file was written. */
export function noteRejectedVersion(file, version) {
  if (!isVersion(version)) return false;
  const m = readVersionMemory(file);
  if (m.rejected.includes(rev(version))) return false;
  writeVersionMemory(file, {
    good: rev(m.good) === rev(version) ? null : m.good,
    goodAt: rev(m.good) === rev(version) ? 0 : m.goodAt,
    rejected: [...m.rejected, rev(version)].slice(-10),
  });
  return true;
}
