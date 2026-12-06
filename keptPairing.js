// =============================================================================
// A number's pairing is given up only when a new one has begun (2026-12-06).
//
// The app asks for a pairing in two steps: /logout ("a clean start"), then
// /pair. /logout deleted the number's keys at once. On 2026-12-06 the bridge
// could not reach WhatsApp at all (waVersion.js); the three numbers nobody
// touched came back by themselves when it could — the station's own number did
// not: someone pressed «חבר», the logout deleted its keys, the pairing that
// followed could not even ask for a code, and the number was left with nothing.
//
// Now a logout that WhatsApp was NOT told of (the number was not connected, so
// its device is still linked on the phone and its keys are still good) moves
// the keys aside instead of deleting them:
//
//     <root>/auth/<phone>   →   <root>/auth-kept/<phone>
//
//   - the /pair that follows gives a code   → the kept keys are deleted
//                                             (as the logout would have done);
//   - the /pair that follows fails          → the keys are put back and the
//                                             number reconnects as it was;
//   - no /pair follows within KEEP_MS       → deleted (a disconnect asked for
//                                             is a disconnect: nothing is kept
//                                             longer, and nothing is put back
//                                             by itself).
//
// A logout WhatsApp WAS told of (the number was connected; its device is
// removed from the phone) deletes as before — those keys are dead.
//
// The files are moved by server.js while the number's process is down — never
// under a live socket. Synchronous on purpose: a rename is one step.
// (test/keptPairing.test.js)
// =============================================================================

import fs from 'fs';
import path from 'path';

/** How long the keys wait for the /pair that follows a logout. */
export const KEEP_MS = 5 * 60_000;

const MARK = 'kept-at.txt';
const digits = (phone) => String(phone || '').replace(/\D/g, '');
const liveDir = (root, phone) => path.join(root, 'auth', digits(phone));
const keptDir = (root, phone) => path.join(root, 'auth-kept', digits(phone));
const rm = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* gone */ } };

/** The number's creds as they are on the volume — null when missing or broken. */
function credsOf(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8')); } catch (_) { return null; }
}

/** Is there a pairing here (a number WhatsApp registered)? */
export function isPaired(root, phone) {
  return !!digits(phone) && credsOf(liveDir(root, phone))?.registered === true;
}

/** When the kept keys were put aside (0: there are none). */
function keptAt(root, phone) {
  try {
    const at = Number(fs.readFileSync(path.join(keptDir(root, phone), MARK), 'utf8'));
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch (_) { return 0; }
}

/** Are there kept keys that may still be put back? */
export function hasKept(root, phone, now = Date.now()) {
  const at = keptAt(root, phone);
  return at > 0 && now - at <= KEEP_MS && credsOf(keptDir(root, phone))?.registered === true;
}

/**
 * The number's keys aside, instead of deleted. Only a pairing is kept: a
 * folder with no registered creds (a pairing that never finished) is left for
 * the caller to delete, and whatever was kept before stays.
 * → true when the keys were moved (nothing is left in auth/<phone>).
 */
export function keepPairing(root, phone, now = Date.now()) {
  if (!isPaired(root, phone)) return false;
  const from = liveDir(root, phone);
  const to = keptDir(root, phone);
  try {
    rm(to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    fs.writeFileSync(path.join(to, MARK), String(now));
    return true;
  } catch (_) {
    // Half-moved is never left: without its mark a kept folder is not put back.
    if (!fs.existsSync(from)) rm(to);
    return false;
  }
}

/**
 * The kept keys back in their place — over whatever an unfinished pairing left
 * there. → true when the number has its pairing again.
 */
export function restorePairing(root, phone, now = Date.now()) {
  if (!hasKept(root, phone, now)) { dropKept(root, phone); return false; }
  // A pairing that DID finish meanwhile is the number's pairing now.
  if (isPaired(root, phone)) { dropKept(root, phone); return false; }
  const from = keptDir(root, phone);
  const to = liveDir(root, phone);
  try {
    rm(to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    try { fs.rmSync(path.join(to, MARK), { force: true }); } catch (_) { /* a mark only */ }
    return true;
  } catch (_) {
    return false;
  }
}

/** The kept keys deleted: a new pairing has begun, or nobody asked for one. */
export function dropKept(root, phone) {
  if (!digits(phone)) return;
  rm(keptDir(root, phone));
}

/** Kept keys nobody came back for are deleted. → the numbers they were of. */
export function sweepKept(root, now = Date.now()) {
  const base = path.join(root, 'auth-kept');
  let names = [];
  try { names = fs.readdirSync(base); } catch (_) { return []; }
  const gone = [];
  for (const name of names) {
    const at = keptAt(root, name);
    if (at > 0 && now - at <= KEEP_MS) continue;
    rm(path.join(base, name));
    gone.push(name);
  }
  return gone;
}

// ---- the two steps as server.js runs them (the number's process is its own) ----

/**
 * /logout: the number's own logout (null when its process is not up), its
 * process stopped, and then — only when WhatsApp was not told — a pairing
 * still there put aside. → { out, told, kept }; the caller deletes what is left.
 */
export async function logoutKeepingPairing({ root, phone, logout, stop, now = Date.now }) {
  const out = await logout();
  await stop();
  const told = out?.code === 200 && out.body?.told === true;
  let kept = out?.body?.kept === true;
  if (told) dropKept(root, phone);
  else if (keepPairing(root, phone, now())) kept = true;
  return { out, told, kept };
}

/**
 * /pair: a code was given (or the number is connected) — the pairing it had is
 * given up. It could not begin — the number's process is stopped FIRST, the
 * keys are put back, and the process is started again: the number reconnects
 * as it was. → what /pair answered, with `restored: true` when put back.
 */
export async function pairKeepingPairing({ root, phone, pair, stop, start, onRestored = null, now = Date.now }) {
  const out = await pair();
  if (out?.code === 200) {
    dropKept(root, phone);
    return out;
  }
  if (!hasKept(root, phone, now())) return out;
  await stop();
  if (!restorePairing(root, phone, now())) return out;
  try { onRestored?.(out); } catch (_) { /* a log line only */ }
  start();
  return { code: out?.code ?? 500, body: { ...(out?.body || {}), restored: true } };
}
