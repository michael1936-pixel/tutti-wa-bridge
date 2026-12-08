// =============================================================================
// WhatsApp Baileys bridge — one number's session (session.js)
//
// Since 2026-11-10 every number runs in its own process (worker.js loads this
// file for one number; server.js is the HTTP server and the supervisor). The
// text below is the bridge's original header, kept as it was.
//
// Drop-in replacement for the Express/Baileys server that runs on Railway as
// `amusing-gentleness`. Solves the "the pairing code is invalid" problem on
// WhatsApp by:
//
//   1. Pinning a known-good Baileys version and WhatsApp Web protocol version.
//   2. Using a stock Chrome browser fingerprint (custom names like
//      "Lovable Bridge" make WhatsApp reject the device).
//   3. Waiting for the Baileys socket to become *pairing-ready* before calling
//      `requestPairingCode`, instead of calling it the moment the socket is
//      created.
//   4. Persisting auth via `useMultiFileAuthState` and never wiping it after
//      the code has been generated.
//   5. Exposing precise, monotonic statuses
//      (`not_started` → `connecting` → `pairing_code_ready` → `connected` /
//       `failed` / `logged_out`) and matching `/logout`, `/reset`, and
//      `DELETE /session/:id` endpoints.
//
// Required deps in `package.json`:
//   "@whiskeysockets/baileys": "^6.7.21",
//   "express": "^4.19.2",
//   "pino": "^8.20.0"
//
// Required env vars:
//   API_KEY            — value Lovable Cloud sends in `X-Api-Key`
//   AUTH_DIR           — absolute path to the persistent volume
//                        (defaults to "/data" — match Railway's volume mount).
//   PORT               — provided by Railway.
//
// Optional:
//   INBOX_JOURNAL      — "off" (default) | "record" | "on": every message that comes is
//                        written to <AUTH_DIR>/inbox/<number>/ before it is handled and
//                        sent again until the server answered for it (inbox.js).
//   RESTRICTED_NOTE    — the line a post ends with in a group this number cannot read
//                        (restricted.js): unset — the default line; "off" — none; else that text.
// =============================================================================

import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  generateMessageIDV2,
  downloadMediaMessage,
  DEFAULT_CONNECTION_CONFIG,
} from 'baileys';
import { isOwnParticipant, makeRetryCounter, parseGroupLimit, RETRY_RULES } from './retryGuard.js';
import { quotedOf, messageWords, innerMessage } from './quoted.js';
import { makeInbox, inboxMode, inboxKind, outcomeOf } from './inbox.js';
import { makeRestricted, restrictedNote, withRestrictedNote, RESTRICTED_KIND } from './restricted.js';
import { keepPairing, dropKept } from './keptPairing.js';
import { makeBacklogTally, staleGroupMessage, staleSkipMs } from './staleBacklog.js';
import { chooseWaVersion, noteGoodVersion, noteRejectedVersion, readVersionMemory, reconnectDelayMs, QUICK_RECONNECTS } from './waVersion.js';
import { baileysPatched } from './baileysPatch.js';
import { countsAsStuck, kindsLine, makeQueryTrace } from './queryTrace.js';
import { PICTURE, makePictureGate, readPicture } from './pictureGate.js';
import { hasMembers, makeAloneReader, withKeptMembers } from './sendGroups.js';
import {
  parseMode, forgetAsker, forgetAskers, makeRefusedAskers, makeHealer, userOf, makeUndecryptable, makeRetryStats, makeAskerProbe, makePostKeys, makeChangedMembers, forgetEverywhere, makeOwnWatch, makeOwnTrace, isOthersPrivateChat, ownPhonePrivateReceipt, guardLidLookup, makeBreather, breathingRepository, setInSlices, waitUntil, makeTtlCache,
} from './retryMode.js';

// The station's number must never show "מחובר/ת" to the drivers: the bridge is
// a companion device, not a person at the phone (Michael, 2026-10-26: «כל מי
// שהגשר שלו מחובר רואים מחובר/ת — אצל המתחרה זה לא קיים»). markOnlineOnConnect
// is false, but Baileys drops the "unavailable" presence node when
// creds.me.name is empty — a number paired by code has no name — with only a
// log line ("no name present, ignoring presence update request"). So the name
// is set when missing, and "unavailable" is sent on every open and after every
// message we send (a send may mark the companion available on WhatsApp's side).
async function markOffline(sock, phone) {
  try {
    const me = sock?.authState?.creds?.me;
    if (!me) return;
    if (!me.name) me.name = 'תחנה';
    await sock.sendPresenceUpdate('unavailable');
  } catch (e) {
    logger.warn({ phone, err: e instanceof Error ? e.message : String(e) }, 'presence_unavailable_failed');
  }
}

// "מקליד/ה…" before a private reply, the way a person at the phone types
// (Michael, 2026-10-26 — as the Tiktak bridge does it, comfort-den-builder/
// wa-bridge/lib.js presenceDelayMs). Per chat only ("composing"/"paused" to
// the target), never a global "available"; the delay grows with the text so
// it reads as real typing; a presence failure never fails the send. Group
// posts (ride publishing) get none of it — only a person's private chat.
const PRESENCE_MIN_MS = 1_500;
const PRESENCE_MAX_MS = 4_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// At most this many group messages on their way to the server at once, per
// number (each number is its own process). The rest wait in line, in order.
// 8 was too few (13.11.2026, Friday noon): one number hears ~6 group messages a
// second and a call to the server takes ~1–1.5 s, so the line only grew — posts
// reached the app up to 35 minutes late. 64 at a time carries ~40 a second;
// a backlog of thousands after a reconnect still goes in waves, not at once.
const GROUP_FORWARD_LIMIT = Number(process.env.GROUP_FORWARD_LIMIT || 64);
let groupForwardWarnAt = 0;
const groupForwardQueue = [];
let groupForwardBusy = 0;
function groupForwardSlot(job) {
  return new Promise((resolve) => {
    const run = async () => {
      groupForwardBusy++;
      try { await job(); } catch { /* logged inside */ }
      finally {
        groupForwardBusy--;
        const next = groupForwardQueue.shift();
        if (next) next();
        resolve();
      }
    };
    if (groupForwardBusy < GROUP_FORWARD_LIMIT) run(); else groupForwardQueue.push(run);
  });
}

function presenceDelayMs(text = '', rand = Math.random) {
  const len = Math.min(String(text ?? '').length, 300);
  const base = PRESENCE_MIN_MS + len * 7;
  const jitter = (Number(rand()) - 0.5) * 1_000;
  const ms = Math.round(base + (Number.isFinite(jitter) ? jitter : 0));
  return Math.min(PRESENCE_MAX_MS, Math.max(PRESENCE_MIN_MS, ms));
}
const isPrivateJid = (jid) => String(jid || '').endsWith('@s.whatsapp.net');
/**
 * Types to a private chat for a moment, then pauses. Returns the socket to
 * send with afterwards (the session's current one — it may have reconnected
 * during the pause), or null when the session is no longer connected.
 */
async function typingBefore(sock, phone, targetJid, text, personal = false) {
  // A private chat, or a personal reply inside a group (a quoted answer to
  // the one who asked — Michael, 2026-10-26: «תגובות אישיות שיהיה מקליד»);
  // never a ride post to the groups.
  if (!isPrivateJid(targetJid) && !personal) return sock;
  try {
    await sock.presenceSubscribe?.(targetJid);
    await sock.sendPresenceUpdate?.('composing', targetJid);
  } catch (e) {
    logger.warn({ phone, jid: targetJid, err: e instanceof Error ? e.message : String(e) }, 'presence_failed');
  }
  await sleep(presenceDelayMs(text, Math.random));
  const now = sessions.get(phone);
  if (!now?.sock || now.status !== 'connected') return null;
  try {
    await now.sock.sendPresenceUpdate?.('paused', targetJid);
  } catch (e) {
    logger.warn({ phone, jid: targetJid, err: e instanceof Error ? e.message : String(e) }, 'presence_failed');
  }
  return now.sock;
}

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Print the actually-installed Baileys version on startup so we can confirm
// after redeploy that Railway picked up the latest npm release.
let BAILEYS_PKG_VERSION = 'unknown';
try {
  BAILEYS_PKG_VERSION = require('baileys/package.json').version || 'unknown';
} catch (_) {
  try { BAILEYS_PKG_VERSION = require('@whiskeysockets/baileys/package.json').version || 'unknown'; } catch (_) {}
}

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY || '';
const AUTH_ROOT = process.env.AUTH_DIR || '/data';
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
// The app shows a driver's WhatsApp chat ("מי ביקש" → "צ'אט וואטסאפ") and
// is kept in step through this endpoint: every message of a private chat,
// in both directions, and the state of sent messages. By default it sits
// next to the private-reply webhook and takes the same secret.
const CHAT_SYNC_URL = process.env.CHAT_SYNC_WEBHOOK_URL
  || (WEBHOOK_URL.includes('whatsapp-private-reply-webhook')
    ? WEBHOOK_URL.replace('whatsapp-private-reply-webhook', 'whatsapp-chat-sync')
    : '');
// The payments number (Michael, 2026-10-11): the system's own number that
// drivers send payment screenshots to. A number paired with purpose
// 'payments' is not a station's: every private message to it — an image with
// its file — goes here, and nowhere else. By default it sits next to the
// private-reply webhook and takes the same secret.
const PAYMENT_PROOF_URL = process.env.PAYMENT_PROOF_WEBHOOK_URL
  || (WEBHOOK_URL.includes('whatsapp-private-reply-webhook')
    ? WEBHOOK_URL.replace('whatsapp-private-reply-webhook', 'whatsapp-payment-proof-inbound')
    : '');
// Separate webhook for incoming GROUP messages (user WhatsApp feed).
// When set, every text message received in a @g.us chat is forwarded so
// Lovable Cloud can parse it and surface rides in OpenRides.
// Every call to the server's functions carries x-region eu-central-1: it runs
// beside the database (Frankfurt). From here the function ran in a far region,
// and each of its database round trips cost ~200 ms (feed_timing, 2026-11-07).
// (Set only as GROUP_FEED_WEBHOOK_URLS - the copies of the function, 2026-11-24 - the first
// copy is the number's own URL: a group message is never dropped for a missing URL.)
const GROUP_FEED_WEBHOOK_URL = process.env.GROUP_FEED_WEBHOOK_URL
  || String(process.env.GROUP_FEED_WEBHOOK_URLS || '').split(',').map((s) => s.trim()).find(Boolean)
  || '';
const GROUP_FEED_WEBHOOK_SECRET = process.env.GROUP_FEED_WEBHOOK_SECRET || '';
// Group messages of all the numbers leave through ONE sender (server.js), in
// packs when it is busy (feedPack.js, 2026-11-21). "off": every number sends
// its own, one call a message, as before.
const GROUP_FEED_PACK = String(process.env.GROUP_FEED_PACK || 'on').toLowerCase() !== 'off';
// The inbox journal (inbox.js, 2026-12-03): every message that comes is written
// to the volume before it is handled and closed only when the server answered
// for it. INBOX_JOURNAL: "off" (as before), "record" (written and counted,
// nothing sent again), "on" (what stays open is sent again).
const INBOX_MODE = inboxMode();

// Lightweight in-memory cache for groupMetadata lookups so we don't hammer
// WhatsApp on every inbound group message. 5 min TTL is plenty — group
// renames are rare.
const groupMetaCache = new Map(); // jid -> { meta, ts }
const GROUP_META_TTL_MS = 5 * 60 * 1000;
async function getCachedGroupMetadata(sock, jid) {
  const e = groupMetaCache.get(jid);
  if (e && Date.now() - e.ts < GROUP_META_TTL_MS) return e.meta;
  try {
    const meta = await sock.groupMetadata(jid);
    groupMetaCache.set(jid, { meta, ts: Date.now() });
    return meta;
  } catch (_) {
    return null;
  }
}
// Build marker so we can confirm Railway picked up the latest server.js.
// Surfaced via /diag and printed once on startup. Bump this string when you
// redeploy a behavioral change so you can read the version straight from
// Railway logs.
const BRIDGE_BUILD = 'own-private-watch-2026-12-08';

/**
 * How old a held private message may be and still be passed on. 30 minutes until
 * 2026-12-02: 058-711-5623 was deaf 17:01–18:02 UTC, and two ride requests of 17:12
 * and 17:13 came at 18:08 as held ('append'), ~55 minutes old — dropped without a
 * line. Now six hours (OFFLINE_PRIVATE_MAX_AGE_MIN); the server gets the message's
 * own time and how long it was held, and decides; an older one is logged.
 */
const OFFLINE_PRIVATE_MAX_AGE_MS = (Number(process.env.OFFLINE_PRIVATE_MAX_AGE_MIN) > 0
  ? Number(process.env.OFFLINE_PRIVATE_MAX_AGE_MIN) : 6 * 60) * 60_000;

/** status@broadcast — contacts' statuses (stories); the bridge never wants them. */
export function isStatusJid(jid) {
  return typeof jid === 'string' && (jid === 'status@broadcast' || jid.startsWith('status@'));
}
const STATUS_IGNORE = String(process.env.STATUS_IGNORE || '').toLowerCase() !== 'off';
// Baileys' door (baileysPatch.js STATUS_EDITS): an ignored status gets a plain ack, not a nack.
globalThis.__bridgeStatus = { plainAck: (jid) => STATUS_IGNORE && isStatusJid(jid) };

// A held group post older than this is acknowledged undecrypted (staleBacklog.js;
// baileysPatch.js BACKLOG_EDITS). STALE_GROUP_SKIP_MIN=off: everything is decrypted, as before.
const STALE_GROUP_SKIP_MS = staleSkipMs(process.env.STALE_GROUP_SKIP_MIN);
globalThis.__bridgeBacklog = {
  skip: (node, me) => {
    if (!STALE_GROUP_SKIP_MS) return false;
    const now = Date.now();
    if (!staleGroupMessage(node, { now, maxAgeMs: STALE_GROUP_SKIP_MS, isOwn: (p) => isOwnParticipant(p, me) })) return false;
    // Counted on the number it came to: heard, though not read (the silence watchdog; stale_backlog_skipped).
    const s = sessions.get(String(me?.id ?? '').split('@')[0].split(':')[0]);
    if (s) {
      s.inboundEvents = (s.inboundEvents || 0) + 1;
      s.lastInboundEventAt = now;
      (s.backlog = s.backlog || makeBacklogTally()).note(Math.round(now / 1000 - Number(node.attrs.t)));
    }
    return true;
  },
};
// Every ten seconds, while any were skipped: how many, how old, how fast.
setInterval(() => {
  for (const s of sessions.values()) {
    const said = s.backlog?.take();
    if (said) logger.info({ phone: s.phone, ...said, olderThanMin: STALE_GROUP_SKIP_MS / 60_000 }, 'stale_backlog_skipped');
  }
}, 10_000).unref?.();

/** A message's own time, in ms (Baileys gives a number or a protobuf Long). */
/** The kinds a message is made of (its keys, through wrappers), never its content. */
export function messageShape(message) {
  const keys = (o) => Object.keys(o || {}).filter((k) => k !== 'messageContextInfo').sort().join(',');
  const outer = keys(message);
  const inner = innerMessage(message);
  return inner && inner !== message ? outer + '>' + keys(inner) : outer;
}

export function messageTimeMs(m) {
  const t = m?.messageTimestamp;
  const sec = t && typeof t === 'object' && typeof t.toNumber === 'function' ? t.toNumber() : Number(t || 0);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

/**
 * A held message ('append'): a driver's private one recent enough to pass on?
 * → 'pass' | 'too_old' | 'no_time' | 'not_private'
 */
export function heldPrivateVerdict(m, now = Date.now(), maxAgeMs = OFFLINE_PRIVATE_MAX_AGE_MS) {
  if (!m || m.key?.fromMe) return 'not_private';
  const jid = m.key?.remoteJid || '';
  if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid.startsWith('status@')) return 'not_private';
  const at = messageTimeMs(m);
  if (!(at > 0)) return 'no_time';
  return now - at <= maxAgeMs ? 'pass' : 'too_old';
}
// By default we never send to @lid — it's a known cause of "Waiting for this
// message" on Baileys 6.x. Set WA_ALLOW_LID_SEND=true to opt back in for
// experiments.
const ALLOW_LID_SEND = String(process.env.WA_ALLOW_LID_SEND || '').toLowerCase() === 'true';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
// Quieter logger for Baileys internals so Railway logs don't get flooded
// with raw Signal session payloads (pubKey/privKey/pendingPreKey dumps).
const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' });

// ---------------------------------------------------------------------------
// Session manager
// ---------------------------------------------------------------------------

/**
 * Per-phone session state.
 *
 * status values:
 *   not_started        — no live socket
 *   connecting         — socket created, awaiting `pair-device` readiness
 *   pairing_code_ready — pairing code returned to the client, waiting for user
 *   connected          — successfully paired with WhatsApp
 *   logged_out         — WA forced us out (DisconnectReason.loggedOut / 401)
 *   failed             — terminal error before pairing succeeded
 */
const sessions = new Map();

// ---- The retry patch's switches and hooks (baileysPatch.js, retryMode.js) ------
// server.js patches Baileys before any number's process loads it; here its
// switches are set. Not patched (another Baileys version) -> every switch off,
// Baileys as stock. The mode is read from /data/retry-mode.json (written by
// POST /retry-mode), else BRIDGE_RETRY_MODE, else the default.
const RETRY_PATCHED = baileysPatched();
const RETRY_MODE_FILE = path.join(AUTH_ROOT, 'retry-mode.json');
const STOCK_MODE = { keepGroupMemory: false, referenceStanza: false, phonesToParticipant: false };
function storedRetryMode() {
  try {
    return parseMode(JSON.parse(fs.readFileSync(RETRY_MODE_FILE, 'utf8')));
  } catch (_) {
    return parseMode(process.env.BRIDGE_RETRY_MODE);
  }
}
let retryMode = RETRY_PATCHED ? storedRetryMode() : { ...STOCK_MODE };
// The resend limits in force. The group's a-minute limit is kept beside the mode
// (retry-mode.json `groupPerMinute`) and set while running (setRetryLimit).
function storedGroupLimit() {
  try {
    return parseGroupLimit(JSON.parse(fs.readFileSync(RETRY_MODE_FILE, 'utf8')).groupPerMinute);
  } catch (_) {
    return parseGroupLimit(process.env.BRIDGE_RETRY_GROUP_PER_MINUTE);
  }
}
const retryRules = {
  group: { ...RETRY_RULES.group, perMinute: storedGroupLimit() },
  private: { ...RETRY_RULES.private },
};
// A member refused a resend is still forgotten, so the next post carries him the
// key (retryMode.js forgetAskers). On unless retry-mode.json says `forgetRefused: false`.
function storedForgetRefused() {
  try {
    return JSON.parse(fs.readFileSync(RETRY_MODE_FILE, 'utf8')).forgetRefused !== false;
  } catch (_) {
    return true;
  }
}
let forgetRefused = storedForgetRefused();
// A message that failed to decrypt five times is acknowledged and no longer asked
// for (baileysPatch.js). On unless retry-mode.json says `stopLoops: false`.
function storedStopLoops() {
  try {
    return JSON.parse(fs.readFileSync(RETRY_MODE_FILE, 'utf8')).stopLoops !== false;
  } catch (_) {
    return true;
  }
}
let stopLoops = storedStopLoops();
const undecryptable = makeUndecryptable();
// How long the one lock of incoming messages waits after each "send again"
// (Baileys: 250 ms — a quarter of a second in which no other message is read).
const RETRY_REQUEST_DELAY_MS = Number(process.env.RETRY_REQUEST_DELAY_MS || 50);
const REFUSED_FLUSH_MS = 1_500;
// The number's own devices get the group's key with EVERY post of ours
// (2026-11-22, Michael: «אסור שזה יקרה» - his own post stood on his phone as
// "בהמתנה להודעה זו" for minutes again: the phone asked, and the answer came
// late, in the minutes WhatsApp was refusing sends as "rate-overlimit"). After a
// post to a group the own devices are forgotten in that group's memory, so the
// next post there carries them the key and the phone has nothing to ask for.
// One more device a post. Off: OWN_KEY_EVERY_POST=off, or forgetRefused: false.
const OWN_KEY_EVERY_POST = String(process.env.OWN_KEY_EVERY_POST || 'on').toLowerCase() !== 'off';
function noteOwnForNextPost(phone, jid) {
  if (!OWN_KEY_EVERY_POST || !forgetRefused || !retryMode.keepGroupMemory) return;
  const group = String(jid || '');
  if (!group.endsWith('@g.us')) return;
  const s = sessions.get(phone);
  if (!s) return;
  (s.ownKeyGroups = s.ownKeyGroups || new Set()).add(group);
}
async function flushOwnKeyGroups(s) {
  if (!s.ownKeyGroups?.size || s.ownKeyFlushing) return;
  const sock = s.sock;
  const keys = sock?.authState?.keys;
  const me = sock?.authState?.creds?.me;
  if (!keys || !me?.id) return; // no socket now: kept for the next round
  s.ownKeyFlushing = true;
  const groups = [...s.ownKeyGroups];
  s.ownKeyGroups = new Set();
  s.ownKeyStat = s.ownKeyStat || { posts: 0, forgotten: 0 };
  try {
    for (const group of groups) {
      const dropped = await forgetAskers({
        keys, group, participants: [me.id, me.lid].filter(Boolean),
        lidMapping: sock.signalRepository?.lidMapping,
        txKey: me.id,
      });
      s.ownKeyStat.posts += 1;
      s.ownKeyStat.forgotten += dropped;
    }
  } catch (e) {
    logger.warn({ phone: s.phone, err: e?.message || String(e) }, 'own_key_forget_failed');
  } finally {
    s.ownKeyFlushing = false;
  }
}
// A refused asker is healed (retryMode.js makeHealer): a fresh session for up to
// 40 devices in ONE question to WhatsApp every 1.5 s, and his devices read anew
// by the next post. Off: HEAL_REFUSED=off, or forgetRefused: false.
const HEAL_REFUSED = String(process.env.HEAL_REFUSED || 'on').toLowerCase() !== 'off';
// At most HEAL_BATCH devices every HEAL_GAP_MS (2026-11-24: was 40 every 1.5 s - 1,600 forced
// sessions a minute in a storm). 20 every 5 s = 240 a minute; the rest wait their turn.
const HEAL_BATCH = Math.max(1, Number(process.env.HEAL_BATCH || 20));
const HEAL_GAP_MS = Math.max(1_500, Number(process.env.HEAL_GAP_MS || 5_000));
async function flushHeal(s) {
  if (!HEAL_REFUSED || !forgetRefused || !s.healer?.waiting || s.healing) return;
  if (Date.now() - (s.healAt || 0) < HEAL_GAP_MS) return;
  s.healAt = Date.now();
  const sock = s.sock;
  if (!sock?.assertSessions || s.status !== 'connected') return; // kept for the next round
  s.healing = true;
  const batch = s.healer.take();
  try {
    for (const p of batch) { try { s.devicesCache?.del?.(userOf(p)); } catch (_) { /* the list is read anew anyway in an hour */ } }
    await Promise.race([
      sock.assertSessions(batch, true),
      new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('heal_timeout')), 20_000); t.unref?.(); }),
    ]);
    s.healer.done(batch.length, true);
  } catch (e) {
    s.healer.done(batch.length, false);
    if (Date.now() - (s.healWarnAt || 0) > 60_000) {
      s.healWarnAt = Date.now();
      logger.warn({ phone: s.phone, devices: batch.length, err: e?.message || String(e) }, 'refused_askers_heal_failed');
    }
  } finally {
    s.healing = false;
  }
}
// A member whose identity or devices changed is forgotten in EVERY group of the
// number at once (retryMode.js forgetEverywhere): the next post in each group
// carries him the key, instead of his phone failing and asking group by group
// (2026-11-24: 84% of the asks for a post came from devices it did not carry the
// key to). At most every 10 s, one read and one write of the groups' memories.
// Off: CHANGED_MEMBERS=off, or forgetRefused: false, or keepGroupMemory off.
const CHANGED_MEMBERS = String(process.env.CHANGED_MEMBERS || 'on').toLowerCase() !== 'off';
const CHANGED_FLUSH_MS = 10_000;
function noteChangedMember(jid, why) {
  if (!CHANGED_MEMBERS) return;
  for (const s of sessions.values()) {
    const me = s.sock?.authState?.creds?.me;
    const u = userOf(jid);
    if (!u || (me && (u === userOf(me.id) || u === userOf(me.lid)))) continue; // his own: ownKey looks after them
    (s.changedMembers = s.changedMembers || makeChangedMembers()).note(jid, why);
  }
}
async function flushChangedMembers(s) {
  if (!s.changedMembers?.size || s.changedFlushing) return;
  if (!forgetRefused || !retryMode.keepGroupMemory) return;
  if (Date.now() - (s.changedFlushAt || 0) < CHANGED_FLUSH_MS) return;
  const sock = s.sock;
  const keys = sock?.authState?.keys;
  const groups = s.sendGroups?.map ? [...s.sendGroups.map.keys()] : [];
  if (!keys || !groups.length) return; // no socket or no groups read yet: kept for the next round
  s.changedFlushing = true;
  s.changedFlushAt = Date.now();
  const members = s.changedMembers.take();
  try {
    const r = await forgetEverywhere({
      keys, groups, participants: members,
      lidMapping: sock.signalRepository?.lidMapping,
      txKey: sock.authState?.creds?.me?.id,
    });
    s.changedMembers.done(r.groups, r.forgotten, true);
  } catch (e) {
    s.changedMembers.done(0, 0, false);
    logger.warn({ phone: s.phone, members: members.length, err: e?.message || String(e) }, 'changed_members_forget_failed');
  } finally {
    s.changedFlushing = false;
  }
}
// The number's own phone gets every post of ours (retryMode.js makeOwnWatch,
// 2026-11-24): no receipt from his own devices 20 s after a group post -> the post
// once more to his phone alone. Off: OWN_PHONE_WATCH=off.
const OWN_PHONE_WATCH = String(process.env.OWN_PHONE_WATCH || 'on').toLowerCase() !== 'off';
// ... and the private answers of ours too (retryMode.js isOthersPrivateChat, 2026-12-08: his
// phone showed «בהמתנה להודעה זו» on the bot's answers to a driver). Off: OWN_PRIVATE_WATCH=off.
const OWN_PRIVATE_WATCH = OWN_PHONE_WATCH && String(process.env.OWN_PRIVATE_WATCH || 'on').toLowerCase() !== 'off';
// The trace of his own phone, post by post (retryMode.js makeOwnTrace, 2026-11-25): which of
// his devices each post listed and carried the key to, and the raw receipts device by device.
// Sends nothing. Off: OWN_TRACE=off.
const OWN_TRACE = String(process.env.OWN_TRACE || 'on').toLowerCase() !== 'off';
function ownTraceOf(s) { return (s.ownTrace = s.ownTrace || makeOwnTrace()); }
// Which questions to WhatsApp go unanswered (queryTrace.js, 2026-11-28). Counting only.
function queryTraceOf(s) { return (s.queryTrace = s.queryTrace || makeQueryTrace()); }
// Picture reads WhatsApp does not answer (pictureGate.js, 2026-11-29): a short wait, no second
// ask, and a rest from pictures for a number that keeps getting silence.
function pictureGateOf(s) { return (s.pictureGate = s.pictureGate || makePictureGate()); }
globalThis.__bridgeQuery = {
  sent: (msgId, node) => { for (const s of sessions.values()) queryTraceOf(s).sent(msgId, node); },
};
function ownPhoneJid(me) {
  if (me?.lid) return `${userOf(me.lid)}@lid`;
  return me?.id ? `${userOf(me.id)}@s.whatsapp.net` : null;
}
// A fresh private session with the number's own phone (2026-11-24, his «רק היסודי»):
// when the copies stop reaching it (makeOwnWatch needsReset), or when WhatsApp says his
// phone's identity changed - Baileys renews every member's session then, but skips the
// number's own phone ('skipped_self_primary', identity-change-handler.js), so after a
// reinstall or a restore his phone could not read our posts again. Both his names.
async function resetOwnSession(s, why) {
  const sock = s.sock;
  const me = sock?.authState?.creds?.me;
  if (!sock?.assertSessions || !me?.id || s.status !== 'connected' || s.ownResetting) return false;
  const jids = [`${userOf(me.id)}@s.whatsapp.net`, me.lid ? `${userOf(me.lid)}@lid` : null].filter(Boolean);
  s.ownResetting = true;
  try {
    await Promise.race([
      sock.assertSessions(jids, true),
      new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('own_reset_timeout')), 20_000); t.unref?.(); }),
    ]);
    (s.ownWatch = s.ownWatch || makeOwnWatch()).resetDone(why);
    logger.warn({ phone: s.phone, why, jids }, 'own_phone_session_reset');
    return true;
  } catch (e) {
    logger.warn({ phone: s.phone, why, err: e?.message || String(e) }, 'own_phone_session_reset_failed');
    return false;
  } finally {
    s.ownResetting = false;
  }
}
async function flushOwnWatch(s) {
  if (!OWN_PHONE_WATCH || !s.ownWatch || s.ownWatchFlushing) return;
  const sock = s.sock;
  const me = sock?.authState?.creds?.me;
  const own = ownPhoneJid(me);
  if (!sock?.relayMessage || !own || s.status !== 'connected') return;
  // The copies stopped reaching his phone: a fresh session with it first.
  if (s.ownWatch.needsReset()) await resetOwnSession(s, 'streak');
  const due = s.ownWatch.due();
  if (!due.length) return;
  s.ownWatchFlushing = true;
  try {
    try { await sock.assertSessions?.([own], false); } catch (_) { /* the send says if it cannot */ }
    for (const { id, group } of due) {
      const entry = outgoingCache.get(s.phone)?.get(id);
      if (!entry?.content || !group) { s.ownWatch.done(false); continue; }
      try {
        // Baileys' retry path: one copy to this device, wrapped as sent by us (deviceSentMessage) with the group's key.
        await sock.relayMessage(group, entry.content, { messageId: id, participant: { jid: own, count: 1 } });
        s.ownWatch.done(true);
        if (OWN_TRACE) ownTraceOf(s).copy(id, true);
      } catch (e) {
        s.ownWatch.done(false);
        if (OWN_TRACE) ownTraceOf(s).copy(id, false);
        if (Date.now() - (s.ownWatchWarnAt || 0) > 60_000) {
          s.ownWatchWarnAt = Date.now();
          logger.warn({ phone: s.phone, msgId: id, err: e?.message || String(e) }, 'own_phone_copy_failed');
        }
      }
    }
  } finally {
    s.ownWatchFlushing = false;
  }
}
async function flushRefusedAskers(s) {
  if (!s.refusedAskers?.size || s.refusedFlushing) return;
  const sock = s.sock;
  const keys = sock?.authState?.keys;
  if (!keys) return; // no socket now: kept for the next round
  s.refusedFlushing = true;
  const batch = s.refusedAskers.take();
  try {
    for (const [group, askers] of batch) {
      const dropped = await forgetAskers({
        keys, group, participants: [...askers],
        lidMapping: sock.signalRepository?.lidMapping,
        txKey: sock.authState?.creds?.me?.id,
      });
      s.refusedStat.asked += askers.size;
      s.refusedStat.forgotten += dropped;
    }
  } catch (e) {
    logger.warn({ phone: s.phone, err: e?.message || String(e) }, 'refused_askers_forget_failed');
  } finally {
    s.refusedFlushing = false;
  }
}
// Started here, outside any key-store transaction: a timer set while a message is
// handled would carry that transaction's context into the write.
setInterval(() => {
  for (const s of sessions.values()) { void flushRefusedAskers(s); void flushOwnKeyGroups(s); void flushHeal(s); void flushChangedMembers(s); void flushOwnWatch(s); }
}, REFUSED_FLUSH_MS).unref?.();
// Members who ask again while nothing of theirs is in a group's memory (forgetAsker).
const askerRepeats = new Map();
// How many devices group posts carried the group's key to (measured by the patch).
const groupKeys = { posts: 0, devices: 0, full: 0, loggedAt: 0 };
// Which devices each group post carried the key to (patch: onGroupPost) - for the askers' probe.
const postKeys = makePostKeys();
// How soon the number's own phone is asked for a message that did not decrypt
// (Baileys: 3 s + 2 s; baileysPatch.js). The sender's own resend still comes
// first when it is quick; a message that arrives twice is kept once by the server.
const PHONE_DELAY_MS = Number(process.env.PHONE_REQUEST_DELAY_MS || 400);
const PLACEHOLDER_DELAY_MS = Number(process.env.PLACEHOLDER_DELAY_MS || 100);
globalThis.__bridgeRetry = {
  ...retryMode,
  ...(RETRY_PATCHED ? { phoneDelayMs: PHONE_DELAY_MS, placeholderDelayMs: PLACEHOLDER_DELAY_MS } : {}),
  forgetAsker: (a) => (retryMode.keepGroupMemory ? forgetAsker(a, { repeats: askerRepeats }) : false),
  undecryptable: (id) => (stopLoops ? undecryptable.failed(id) : false),
  onGroupPost: (jid, msgId, recipients, count, devices) => {
    postKeys.note(msgId, recipients);
    if (OWN_PHONE_WATCH) for (const s of sessions.values()) (s.ownWatch = s.ownWatch || makeOwnWatch()).expect(msgId, jid);
    if (OWN_TRACE) for (const s of sessions.values()) {
      const me = s.sock?.authState?.creds?.me;
      if (!me) continue;
      const own = (j) => isOwnParticipant(j, me);
      try {
        ownTraceOf(s).post(msgId, jid, {
          ownListed: (Array.isArray(devices) ? devices : []).map((d) => d?.jid).filter(own),
          ownKeyTo: (Array.isArray(recipients) ? recipients : []).filter(own),
          devices: Number(count) || 0,
        });
      } catch (_) { /* a trace never stops a post */ }
    }
  },
  // A phone that asks is answered alone (phonesToParticipant) - but the number's own phone keeps the stock way.
  isOwn: (participant) => { for (const s of sessions.values()) if (isOwnParticipant(participant, s.sock?.authState?.creds?.me)) return true; return false; },
  // A member's identity changed (not his companion device's alone: Baileys skips those; not ours).
  onIdentityChange: (from, action) => {
    // The number's own phone changed its identity: Baileys skips it - the bridge renews the session itself.
    if (String(action) === 'skipped_self_primary') {
      if (OWN_PHONE_WATCH) for (const s of sessions.values()) if (isOwnParticipant(from, s.sock?.authState?.creds?.me)) void resetOwnSession(s, 'identity');
      return;
    }
    if (['invalid_notification', 'no_identity_node'].includes(String(action))) return;
    noteChangedMember(from, 'identity');
  },
  // A member's devices: a new one, or his list changed - forgotten in every group (a removed one has nothing to get).
  onDevicesChange: (tag, jids, from) => {
    if (tag === 'add') for (const j of jids || []) noteChangedMember(j, 'devices');
    else if (tag === 'update') noteChangedMember(from || (jids || [])[0], 'devices');
  },
  onGroupKeys: (jid, sent, devices) => {
    groupKeys.posts += 1;
    groupKeys.devices += sent;
    const full = devices > 20 && sent >= devices * 0.8;
    if (full) groupKeys.full += 1;
    // A post that carried the key to a whole big group, said at most every 10 s.
    if (full && Date.now() - groupKeys.loggedAt > 10_000) {
      groupKeys.loggedAt = Date.now();
      logger.info({ jid, sent, devices, total: { posts: groupKeys.posts, full: groupKeys.full } }, 'group_keys_sent_to_all');
    }
  },
};

// Once a minute, when anything was counted: resends by who asked (a phone, a
// linked device) and how many of them WhatsApp rejected, LID questions spared,
// group posts that carried the key to a whole group.
setInterval(() => {
  for (const s of sessions.values()) {
    const resends = s.retryStats?.totals();
    const sig = JSON.stringify([resends, s.lidStat, groupKeys.posts, groupKeys.full, s.refusedStat, s.ownKeyStat, s.healer?.stats(), undecryptable.totals()]);
    if (sig === s.retryStatsSig) continue;
    s.retryStatsSig = sig;
    logger.info({
      phone: s.phone, patched: RETRY_PATCHED, mode: retryMode, resends,
      refused: s.refusedStat ? { ...s.refusedStat, on: forgetRefused } : null,
      ownAnswered: s.retryOwnAnswered || 0,
      ownKey: s.ownKeyStat ? { ...s.ownKeyStat, on: OWN_KEY_EVERY_POST && forgetRefused } : { posts: 0, forgotten: 0, on: OWN_KEY_EVERY_POST && forgetRefused },
      heal: s.healer ? { ...s.healer.stats(), on: HEAL_REFUSED && forgetRefused } : null,
      askers: s.askerProbe ? (({ top, ...rest }) => rest)(s.askerProbe.stats()) : null,
      changed: s.changedMembers ? s.changedMembers.stats() : null,
      ownWatch: s.ownWatch ? s.ownWatch.stats() : null,
      undecryptable: { ...undecryptable.totals(), on: stopLoops },
      lid: s.lidStat ? { ...s.lidStat, remembered: s.lidNone?.size || 0 } : null,
      groupKeys: { posts: groupKeys.posts, devices: groupKeys.devices, full: groupKeys.full },
      breaths: s.breathe?.pauses?.() || 0,
    }, 'retry_stats');
  }
}, 60_000).unref?.();

/** Switch the patch's mode while running (worker.js <- server.js POST /retry-mode). */
export function setRetryMode(raw) {
  if (!RETRY_PATCHED) return { patched: false, mode: { ...STOCK_MODE } };
  const next = parseMode(raw, retryMode);
  const was = retryMode;
  retryMode = next;
  Object.assign(globalThis.__bridgeRetry, next);
  // The counts of the mode before are said and started anew: each mode is read by its own numbers.
  for (const s of sessions.values()) {
    const counted = s.retryStats?.reset();
    logger.warn({ phone: s.phone, was, now: next, counted }, 'retry_mode_changed');
  }
  return { patched: true, mode: { ...next } };
}

/** Set how many group resends a minute a number answers, while running (POST /retry-mode). */
export function setRetryLimit(raw) {
  const was = retryRules.group.perMinute;
  retryRules.group.perMinute = parseGroupLimit(raw, was);
  if (was !== retryRules.group.perMinute) logger.warn({ was, now: retryRules.group.perMinute }, 'retry_limit_changed');
  return retryRules.group.perMinute;
}

/** Turn the stop of never-decrypting messages on or off while running (POST /retry-mode). */
export function setStopLoops(v) {
  if (typeof v === 'boolean' && v !== stopLoops) {
    logger.warn({ was: stopLoops, now: v }, 'retry_stop_loops_changed');
    stopLoops = v;
  }
  return stopLoops;
}

/** Turn the forgetting of refused askers on or off while running (POST /retry-mode). */
export function setForgetRefused(v) {
  if (typeof v === 'boolean' && v !== forgetRefused) {
    logger.warn({ was: forgetRefused, now: v }, 'retry_forget_refused_changed');
    forgetRefused = v;
  }
  return forgetRefused;
}

function authDirFor(phone) {
  return path.join(AUTH_ROOT, 'auth', phone);
}

// What a number is for, when it is not a station's: 'payments' (see
// PAYMENT_PROOF_URL). Told by the app at /pair; forgotten at logout.
const PURPOSES = new Set(['payments']);
const purposes = new Map(); // phone -> purpose
const purposeFile = (phone) => path.join(AUTH_ROOT, 'purpose', `${phone}.txt`);
const purposeOf = (phone) => purposes.get(String(phone)) || null;

async function setPurpose(phone, purpose) {
  const key = String(phone);
  if (purpose && PURPOSES.has(purpose)) {
    purposes.set(key, purpose);
    await fs.promises.mkdir(path.dirname(purposeFile(key)), { recursive: true });
    await fs.promises.writeFile(purposeFile(key), purpose, 'utf8');
  } else {
    purposes.delete(key);
    await fs.promises.rm(purposeFile(key), { force: true }).catch(() => {});
  }
}

async function loadPurposes() {
  const dir = path.join(AUTH_ROOT, 'purpose');
  const files = await fs.promises.readdir(dir).catch(() => []);
  for (const f of files) {
    const m = /^(\d{6,})\.txt$/.exec(f);
    if (!m) continue;
    const purpose = (await fs.promises.readFile(path.join(dir, f), 'utf8').catch(() => '')).trim();
    if (PURPOSES.has(purpose)) purposes.set(m[1], purpose);
  }
  if (purposes.size) logger.info({ purposes: Object.fromEntries(purposes) }, 'number purposes loaded');
}

// ---------------------------------------------------------------------------
// Outgoing message cache (per-phone) — needed for Baileys `getMessage`.
//
// When a recipient (especially iPhone / @lid users) misses our pkmsg, WA sends
// us a "retry receipt". Baileys then calls `getMessage(key)` to re-encrypt and
// resend the original content. If we return undefined, the recipient is stuck
// on "Waiting for this message. This may take a while."
//
// We keep the last ~5000 outgoing messages per phone in memory, and persist
// them to disk so a Railway restart doesn't break in-flight retries.
// ---------------------------------------------------------------------------
const OUTGOING_CACHE_LIMIT = 5000;
const OUTGOING_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const outgoingCache = new Map(); // phone -> Map<msgId, { content, ts, group }>
const outgoingDirty = new Set(); // phones with unsaved cache changes

// Last-known JID per (phone, peer-phone). When a peer sends us a message via
// @lid, we want to reply via @lid too — replying via @s.whatsapp.net forks
// the Signal session and is a known cause of "Waiting for this message".
const lastInboundJid = new Map(); // `${stationPhone}:${peerPhone}` -> { jid, ts }
const LAST_JID_TTL_MS = 6 * 60 * 60 * 1000; // 6h

function rememberInboundJid(stationPhone, peerPhone, jid) {
  if (!stationPhone || !peerPhone || !jid) return;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast')) return;
  lastInboundJid.set(`${stationPhone}:${peerPhone}`, { jid, ts: Date.now() });
}

// Persistent map from a peer's @lid to their real phone number, learned from
// senderPn fields on inbound messages. Lets us recover the real phone even
// when the very next inbound message from the same peer doesn't carry
// senderPn (which is the trigger for "skip inbound: could not resolve real
// phone from JID" we keep seeing in logs).
const lidToPhone = new Map(); // `${stationPhone}:${lid}` -> { phone, ts }
const LID_TO_PHONE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7d

function rememberLidPhone(stationPhone, lidJid, phoneDigits) {
  if (!stationPhone || !lidJid || !phoneDigits) return;
  if (!lidJid.endsWith('@lid')) return;
  // Another person's LID is never the station's own number (2026-10-15: a
  // driver's "ת #37Y8" reached the app as sent by the station itself, and the
  // answer went to the station's own chat).
  if (String(phoneDigits).replace(/\D/g, '') === String(stationPhone).replace(/\D/g, '')) return;
  lidToPhone.set(`${stationPhone}:${lidJid}`, { phone: phoneDigits, ts: Date.now() });
}

function lookupLidPhone(stationPhone, lidJid) {
  const e = lidToPhone.get(`${stationPhone}:${lidJid}`);
  if (!e) return null;
  if (Date.now() - e.ts > LID_TO_PHONE_TTL_MS) {
    lidToPhone.delete(`${stationPhone}:${lidJid}`);
    return null;
  }
  return e.phone;
}

// Aggressive multi-field extractor: try EVERY known Baileys field that may
// carry the peer's real phone number (PN). Returns digits only, or '' if none.
// Critical for LID-only chats where m.key.senderPn is missing.
function extractRealPhoneDigits(stationPhone, m) {
  // The peer of a message we RECEIVED is never this number itself; a field
  // that carries our own number (seen 2026-10-15) is skipped, and logged.
  const self = String(stationPhone || '').replace(/\D/g, '');
  const candidates = [
    m?.key?.senderPn,
    m?.senderPn,
    m?.key?.participantPn,
    m?.participantPn,
    m?.key?.remoteJidAlt,
    m?.key?.participantAlt,
    m?.key?.remoteJid,
    m?.participant,
    m?.key?.participant,
  ];
  for (const c of candidates) {
    if (!c || typeof c !== 'string') continue;
    if (c.endsWith('@lid') || c.endsWith('@g.us') || c.endsWith('@broadcast')) continue;
    const head = c.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (self && head === self) {
      logger.warn({ phone: self, field: c, key: m?.key ? Object.keys(m.key) : null, msgId: m?.key?.id }, 'peer_resolved_to_self_skipped');
      continue;
    }
    if (head.length >= 9 && head.length <= 13) return head;
  }
  // Try cached LID -> phone mapping learned from prior senderPn events.
  // A direct chat keys on remoteJid; a GROUP message keys on the participant
  // jid (remoteJid there is the @g.us), which used to be skipped entirely —
  // so a driver replying "ת" from a LID-addressed group never resolved.
  for (const cand of [m?.key?.remoteJid, m?.key?.participant, m?.participant]) {
    if (typeof cand === 'string' && cand.endsWith('@lid')) {
      const cached = lookupLidPhone(stationPhone, cand);
      if (cached && cached !== self) return cached;
    }
  }
  return '';
}

function preferredOutgoingJid(stationPhone, fallbackJid) {
  // fallbackJid may be a bare phone, a phone@s.whatsapp.net, or a group jid.
  if (!fallbackJid) return fallbackJid;
  let jid = String(fallbackJid);
  if (!jid.includes('@')) jid = `${jid.replace(/\D/g, '')}@s.whatsapp.net`;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast')) return jid;
  // For private chats: default to @s.whatsapp.net using the real phone.
  // Sending to @lid is a known trigger for "Waiting for this message" on
  // Baileys 6.x, so we deliberately do NOT mirror inbound @lid unless the
  // operator explicitly opts in via WA_ALLOW_LID_SEND.
  const peerPhone = jid.split('@')[0].split(':')[0];
  if (ALLOW_LID_SEND) {
    const entry = lastInboundJid.get(`${stationPhone}:${peerPhone}`);
    if (entry && Date.now() - entry.ts < LAST_JID_TTL_MS) {
      return entry.jid;
    }
  }
  // Force PN form even if the caller passed an @lid by mistake.
  if (jid.endsWith('@lid')) return `${peerPhone}@s.whatsapp.net`;
  return jid;
}

function outgoingCacheFile(phone) {
  return path.join(authDirFor(phone), 'sent-cache.json');
}

function getOutgoingMap(phone) {
  let m = outgoingCache.get(phone);
  if (!m) {
    m = new Map();
    outgoingCache.set(phone, m);
  }
  return m;
}

async function loadOutgoingCache(phone) {
  try {
    const raw = await fs.promises.readFile(outgoingCacheFile(phone), 'utf8');
    const obj = JSON.parse(raw);
    const m = getOutgoingMap(phone);
    const now = Date.now();
    for (const [id, entry] of Object.entries(obj || {})) {
      if (entry?.content && entry?.ts && now - entry.ts < OUTGOING_CACHE_TTL_MS) {
        m.set(id, entry);
      }
    }
    logger.info({ phone, size: m.size }, 'outgoing cache loaded');
  } catch (_) { /* no file yet */ }
}

async function saveOutgoingCache(phone) {
  if (!outgoingDirty.has(phone)) return;
  outgoingDirty.delete(phone);
  const m = outgoingCache.get(phone);
  if (!m) return;
  const obj = {};
  for (const [id, entry] of m.entries()) obj[id] = entry;
  try {
    await fs.promises.mkdir(authDirFor(phone), { recursive: true });
    await fs.promises.writeFile(outgoingCacheFile(phone), JSON.stringify(obj));
  } catch (err) {
    logger.warn({ phone, err: err?.message }, 'outgoing cache save failed');
  }
}

function rememberOutgoing(phone, id, content, jid) {
  if (!id || !content) return;
  const m = getOutgoingMap(phone);
  // group: whether a resend of it is held to the group's limit (retryGuard.js).
  // jid: the group a refused asker is forgotten in (flushRefusedAskers).
  m.set(id, { content, ts: Date.now(), group: String(jid || '').endsWith('@g.us'), jid: String(jid || '') });
  noteOwnForNextPost(phone, jid);
  // A private answer of ours: its copy must reach his own phone too (makeOwnWatch, OWN_PRIVATE_WATCH).
  if (OWN_PRIVATE_WATCH) {
    const s = sessions.get(phone);
    if (s && isOthersPrivateChat(jid, s.sock?.authState?.creds?.me)) (s.ownWatch = s.ownWatch || makeOwnWatch()).expect(id, String(jid));
  }
  // Evict oldest entries past the limit (Map preserves insertion order).
  while (m.size > OUTGOING_CACHE_LIMIT) {
    const oldestKey = m.keys().next().value;
    m.delete(oldestKey);
  }
  outgoingDirty.add(phone);
  // Debounced persist — fire-and-forget.
  setTimeout(() => { saveOutgoingCache(phone).catch(() => {}); }, 1000);
}

/**
 * The retry counter Baileys asks before it resends one of our messages
 * (retryGuard.js) — one per number, kept across its sockets. Resends not made
 * are counted on the session (/diag) and logged at most once a minute.
 */
/** One group ask into the askers' probe (key = '<msgId>:<device jid>'). Never throws. */
function probeAsk(s, key, answered) {
  const at = String(key ?? '').indexOf(':');
  if (at <= 0 || !s.askerProbe) return;
  const participant = String(key).slice(at + 1);
  const msgId = String(key).slice(0, at);
  const note = (altParticipant) => { try { s.askerProbe.note({ participant, altParticipant, devicesCache: s.devicesCache, answered, keyInPost: postKeys.keyIn(msgId, participant, altParticipant) }); } catch (_) { /* a count never stops an answer */ } };
  // His devices may be kept under his phone number (a group of numbers): his LID turned into it, from what the store knows.
  let listed = null;
  try { listed = s.devicesCache?.get?.(userOf(participant)); } catch (_) { listed = null; }
  if (Array.isArray(listed) || !/@lid$/.test(participant)) return note(null);
  Promise.race([
    Promise.resolve(s.sock?.signalRepository?.lidMapping?.getPNForLID?.(participant)),
    new Promise((resolve) => { const t = setTimeout(() => resolve(null), 500); t.unref?.(); }),
  ]).then((pn) => note(pn || null), () => note(null));
}

function retryCounterFor(s, phone) {
  if (s.retryCounter) return s.retryCounter;
  s.retrySkipped = {};
  s.refusedAskers = makeRefusedAskers();
  s.healer = makeHealer({ batch: HEAL_BATCH });
  // Who asks again and why: on his member's cached device list or not (retryMode.js makeAskerProbe).
  s.askerProbe = s.askerProbe || makeAskerProbe();
  s.refusedStat = { asked: 0, forgotten: 0 };
  let pending = {};
  let loggedAt = 0;
  s.retryStats = s.retryStats || makeRetryStats();
  s.retryCounter = makeRetryCounter({
    ourMessage: (id) => outgoingCache.get(phone)?.get(id),
    // Read at every verdict: the group limit is set while running.
    rules: retryRules,
    // The number's own devices (his phone): answered always (retryGuard.js isOwnParticipant).
    isOwn: (participant) => isOwnParticipant(participant, s.sock?.authState?.creds?.me),
    // A resend let through, by who asked — a phone or a linked device (retry_stats); own devices counted too.
    onAllow: (key, kind, own) => {
      s.retryStats.resend(key);
      if (kind === 'group' && !own) probeAsk(s, key, true);
      if (!own) return;
      s.retryOwnAnswered = (s.retryOwnAnswered || 0) + 1;
      // Which message his own phone asked for, and how long after it left (2026-11-22).
      const at = String(key ?? '').indexOf(':');
      const id = at > 0 ? String(key).slice(0, at) : String(key ?? '');
      const mine = outgoingCache.get(phone)?.get(id);
      logger.info({ phone, msgId: id, jid: mine?.jid || null, ageMs: mine?.ts ? Date.now() - mine.ts : null, asker: at > 0 ? String(key).slice(at + 1) : null }, 'own_device_resend');
    },
    onSkip: (why, kind, id, key) => {
      if (kind === 'group') probeAsk(s, key, false);
      // Refused, yet without the group's key: marked so, for the next post (flushRefusedAskers).
      if (kind === 'group' && forgetRefused && retryMode.keepGroupMemory) {
        const group = outgoingCache.get(phone)?.get(id)?.jid;
        const at = String(key ?? '').indexOf(':');
        if (group && at > 0) s.refusedAskers.note(group, String(key).slice(at + 1));
        // ... and healed, so the key the next post carries him can be read (flushHeal) - but not for
        // a post too old to answer: after a restart tens of thousands of such asks come at once
        // (2026-11-24 16:40: 46,614 in minutes), and healing each one clogged the number - its
        // incoming group messages were up to 9 minutes late (16:52-17:08). Forgetting stays.
        if (at > 0 && why !== 'too_old') s.healer.note(String(key).slice(at + 1));
        else if (at > 0) s.healSkippedOld = (s.healSkippedOld || 0) + 1;
      }
      const k = `${kind}_${why}`;
      s.retrySkipped[k] = (s.retrySkipped[k] || 0) + 1;
      pending[k] = (pending[k] || 0) + 1;
      const t = Date.now();
      if (t - loggedAt < 60_000) return;
      logger.warn({ phone, skipped: pending, total: s.retrySkipped }, 'retry_resend_skipped');
      pending = {};
      loggedAt = t;
    },
  });
  return s.retryCounter;
}

/**
 * Send a text message and guarantee the cache is populated BEFORE the wire
 * call returns — this prevents a race where WhatsApp asks for a retry
 * (`getMessage`) before we had a chance to remember the message body.
 *
 * Generates the message id ourselves with generateMessageIDV2 so we can
 * pre-cache the content and pass the same id to Baileys.
 */
async function sendAndCache(phone, jid, content, opts = {}) {
  const session = sessions.get(phone);
  if (!session?.sock) throw new Error('socket not ready');
  const sock = session.sock;

  const targetJid = preferredOutgoingJid(phone, jid);

  // Build the proto.IMessage Baileys would generate so we can store it under
  // our pre-allocated id. For a plain text message this is a single-field
  // object; longer messages auto-promote to extendedTextMessage server-side
  // but the conversation form is still a valid getMessage return value for
  // text-only retries.
  const protoContent = typeof content?.text === 'string'
    ? (content.text.length > 0 ? { conversation: content.text } : { conversation: '' })
    : null;

  let messageId;
  try {
    messageId = generateMessageIDV2 ? generateMessageIDV2(sock.user?.id) : undefined;
  } catch (_) { messageId = undefined; }

  // Pre-cache so getMessage can find it even if WhatsApp issues a retry
  // before sendMessage resolves.
  if (messageId && protoContent) {
    rememberOutgoing(phone, messageId, protoContent, targetJid);
  }

  // The socket to send with — the session's current one after the typing pause.
  let sendSock = sock;
  const trySend = async (id) => {
    const sent = await sendSock.sendMessage(
      targetJid,
      content,
      id ? { messageId: id } : undefined
    );
    const finalId = sent?.key?.id || id || null;
    if (finalId && sent?.message) rememberOutgoing(phone, finalId, sent.message, targetJid);
    void markOffline(sendSock, phone);
    return { sent, finalId };
  };

  try {
    // A private chat sees "מקליד/ה…" first (typingBefore); a group gets none.
    // A driver's ride request (noTyping) goes out at once — the first to ask
    // wins the ride (Michael, 2026-11-01: זה נשלח ממש לאט).
    const typed = opts.noTyping === true ? sock : await typingBefore(sock, phone, targetJid, content?.text);
    if (!typed) throw new Error('socket not ready');
    sendSock = typed;
    const sendStart = Date.now();
    const { finalId } = await trySend(messageId);
    // How long the send itself took: a group post that carries the group's key
    // to every device takes seconds; one to a group that holds it, a moment.
    logger.info({ phone, jid: targetJid, msgId: finalId, ms: Date.now() - sendStart }, 'send_cached');
    return { ok: true, id: finalId, jid: targetJid };
  } catch (err) {
    const msg = String(err?.message || '');
    const looksSessionCorruption =
      /no session|bad.?mac|invalid.?prekey|cipher|prekey|session/i.test(msg);
    logger.warn({ phone, jid: targetJid, msgId: messageId, err: msg, retry: looksSessionCorruption }, 'send_failed');
    if (!looksSessionCorruption) throw err;
    // One-shot session refresh + retry. assertSessions(true) forces a fresh
    // prekey bundle so the next encrypt uses a brand-new Signal session.
    try {
      logger.warn({ phone, jid: targetJid }, 'session_corruption_detected');
      await sock.assertSessions([targetJid], true);
    } catch (e2) {
      logger.error({ phone, jid: targetJid, err: e2?.message }, 'assertSessions failed (pre-retry)');
    }
    let retryId;
    try { retryId = generateMessageIDV2 ? generateMessageIDV2(sock.user?.id) : undefined; } catch (_) { retryId = undefined; }
    if (retryId && protoContent) rememberOutgoing(phone, retryId, protoContent, targetJid);
    try {
      logger.warn({ phone, jid: targetJid, msgId: retryId }, 'send_retry_attempt');
      const { finalId } = await trySend(retryId);
      logger.info({ phone, jid: targetJid, msgId: finalId }, 'send_retry_success');
      return { ok: true, id: finalId, jid: targetJid, retried: true };
    } catch (err2) {
      logger.error({ phone, jid: targetJid, err: err2?.message }, 'send_retry_failed');
      throw err2;
    }
  }
}

function ensureSession(phone) {
  let s = sessions.get(phone);
  if (!s) {
    s = {
      phone,
      status: 'not_started',
      lastError: null,
      pairingCode: null,
      codeExpiresAt: null,
      sock: null,
      pairingReady: false,
      pairingPromise: null,
      lastUpdate: Date.now(),
    };
    sessions.set(phone, s);
  }
  return s;
}

function setStatus(s, status, extra = {}) {
  s.status = status;
  s.lastUpdate = Date.now();
  Object.assign(s, extra);
  logger.info({ phone: s.phone, status, ...extra }, 'session_status');
  try { statusSink?.(s.phone); } catch (_) { /* a report only */ }
}

async function wipeAuth(phone) {
  const dir = authDirFor(phone);
  await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
}

async function destroySocket(s) {
  // Forget it FIRST: end() fires its own 'close' — that event must find the
  // socket already stale (ignored), not schedule a second reconnect.
  const old = s.sock;
  s.sock = null;
  s.liveToken = null;
  s.pairingReady = false;
  if (old) {
    try { old.end(undefined); } catch (_) { /* ignore */ }
    try { old.ws?.close?.(); } catch (_) { /* ignore */ }
  }
}

/**
 * The key store of one socket, closed to it once it is no longer the
 * number's socket. Two sockets of one number on the same files (a reconnect
 * while the old one still worked through its queue; a /pair during a
 * reconnect) wrote over each other's Signal keys — WhatsApp then logged the
 * number out ("conflict", 053-3753887 on 2026-10-14) or it stopped reading
 * anything. Reads go through; writes of a stale socket are dropped.
 */
function keysOf(keys, isLive, phone) {
  let dropped = 0;
  return {
    get: (type, ids) => keys.get(type, ids),
    set: async (data) => {
      if (!isLive()) {
        dropped += 1;
        if (dropped === 1 || dropped % 50 === 0) logger.warn({ phone, dropped }, 'stale_socket_key_write_dropped');
        return;
      }
      // A big write (a group post that carried the key to a whole group) goes
      // to the files in slices, so the number's loop breathes (retryMode.js).
      return setInSlices(keys, data);
    },
    ...(typeof keys.clear === 'function' ? { clear: () => (isLive() ? keys.clear() : undefined) } : {}),
  };
}

// ---- The groups' members, for sending (2026-10-22) --------------------------
// Before a group message Baileys needs the group's members. Without
// `cachedGroupMetadata` it asks WhatsApp before EVERY message — a ride to 90
// groups was 180 requests, and WhatsApp answered "rate-overlimit" (62 times in
// a week; Baileys' own FAQ names this). Now one request reads all the
// number's groups (groupFetchAllParticipating), kept 10 minutes; a group whose
// members or settings change is dropped at once, so Baileys asks for it alone.
// staleMs (2026-11-14): a list older than 10 minutes is still used for the
// send at hand while a new one is read behind it — the first post of a ride
// no longer waits for the read of all the number's groups (sends took 0.7 s
// in the middle and up to 5.5 s; Michael: «מרגיש שיש השהייה עד שזה יוצא»).
const SEND_GROUPS = { ttlMs: 10 * 60_000, staleMs: 60 * 60_000, fetchTimeoutMs: 15_000 };

// A group handed over without members (the big ones) is not kept empty (sendGroups.js,
// 2026-11-30): it gets the members kept for it, or is read alone on its next post.
function keepSendGroups(s, all) {
  const { map, empty, filled } = withKeptMembers(all, s.memberCache, { ttlMs: MEMBERS_FILL.ttlMs });
  s.sendGroups = { at: Date.now(), map };
  s.sendGroupsStat = { ...(s.sendGroupsStat || {}), groups: map.size, empty, filled };
}

// The members of a group the cache holds without any: asked for alone, once, and kept.
async function sendGroupAlone(s, jid, g) {
  if (hasMembers(g) || !g || !s.sock) return g;
  const stat = (s.sendGroupsStat = s.sendGroupsStat || {});
  stat.posts_empty = (stat.posts_empty || 0) + 1;
  const sock = s.sock;
  const meta = await (s.aloneReader = s.aloneReader || makeAloneReader({ timeoutMs: MEMBERS_FILL.timeoutMs })).read(jid, (j) => sock.groupMetadata(j));
  // No answer: Baileys asks for this group itself, as for a group that is not in the list.
  if (!meta) return undefined;
  (s.memberCache = s.memberCache || new Map()).set(jid, { participants: meta.participants, addressingMode: meta.addressingMode, at: Date.now() });
  if (s.sendGroups?.map.has(jid)) s.sendGroups.map.set(jid, meta);
  return meta;
}

async function sendGroupMeta(s, jid) {
  return sendGroupAlone(s, jid, await sendGroupListed(s, jid));
}

async function sendGroupListed(s, jid) {
  const c = s.sendGroups;
  if (c && Date.now() - c.at < SEND_GROUPS.ttlMs) return c.map.get(jid);
  if (!s.sendGroupsLoading && s.sock) {
    s.sendGroupsLoading = Promise.race([
      s.sock.groupFetchAllParticipating(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), SEND_GROUPS.fetchTimeoutMs)),
    ]).then((all) => keepSendGroups(s, all))
      .catch((err) => logger.warn({ phone: s.phone, err: err?.message }, 'send_groups_fetch_failed'))
      .finally(() => { s.sendGroupsLoading = null; });
  }
  // An older list serves this send; the new one is being read behind it.
  if (c && Date.now() - c.at < SEND_GROUPS.staleMs) return c.map.get(jid);
  if (s.sendGroupsLoading) await s.sendGroupsLoading;
  // Not there, or the read failed and the list is old: Baileys asks for this group itself, as before.
  const k = s.sendGroups;
  return k && Date.now() - k.at < SEND_GROUPS.staleMs ? k.map.get(jid) : undefined;
}

function dropSendGroup(s, jid) {
  if (!jid) return;
  s.sendGroups?.map.delete(jid);
  s.memberCache?.delete(jid); // its kept members are no longer its members
}

// ---- Members of groups handed over without them (2026-11-10) -----------------
// groupFetchAllParticipating hands some groups over with no participants (20 of
// a station's 193 one night — the number still got their messages). The server
// keeps only groups with members (wa_group_snapshots), so those groups were
// shared with nobody: a driver who asked in «מגבים 6 ג' - 2» did not have it
// among his shared groups (Michael, 2026-11-09). /groups?include=participants
// now asks for such a group's members alone (groupMetadata), a few per call and
// slowly — the list is read every 30 minutes — and keeps them for hours, so a
// big station's missing groups fill within a few calls without a burst.
const MEMBERS_FILL = { ttlMs: 6 * 60 * 60_000, perCall: 8, gapMs: 400, timeoutMs: 8_000 };

async function fillMissingMembers(s, all) {
  if (!s.memberCache) s.memberCache = new Map(); // jid -> { participants, at }
  const now = Date.now();
  const want = [];
  let filled = 0;
  for (const [jid, g] of Object.entries(all || {})) {
    if (!g || (Array.isArray(g.participants) && g.participants.length > 0)) continue;
    const kept = s.memberCache.get(jid);
    if (kept && now - kept.at < MEMBERS_FILL.ttlMs) {
      all[jid] = { ...g, participants: kept.participants };
      filled += 1;
    } else want.push(jid);
  }
  for (const jid of want.slice(0, MEMBERS_FILL.perCall)) {
    try {
      const meta = await Promise.race([
        s.sock.groupMetadata(jid),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), MEMBERS_FILL.timeoutMs)),
      ]);
      const participants = Array.isArray(meta?.participants) ? meta.participants : [];
      if (participants.length > 0) {
        s.memberCache.set(jid, { participants, at: Date.now() });
        all[jid] = { ...all[jid], participants };
        filled += 1;
      }
    } catch (err) {
      logger.warn({ phone: s.phone, jid, err: err?.message }, 'group_members_fill_failed');
    }
    await new Promise((r) => setTimeout(r, MEMBERS_FILL.gapMs));
  }
  return { filled, missing: want.length };
}

// ---- Session health (2026-10-15) --------------------------------------------
// A number can stay "connected" and hear nothing: every message fails inside
// Baileys ("transaction failed", "Key used already or never filled", "No
// session found"). Counted here from Baileys' own log lines; a decrypted
// message marks the number alive. /status and /health say 'deaf' when a
// connected number had many failures and no message for 10 minutes.
const SESSION_HEALTH = {
  windowMs: 10 * 60_000,
  deafFailures: 30,
  trouble: /transaction failed|failed to decrypt|Key used already|No session found|timed out waiting for message/,
};

function newHealth() {
  return {
    since: Date.now(), failures: [], timeouts: [], lastInboundAt: 0, lastPrivateInboundAt: 0,
    deafLoggedAt: 0, stuckRestartAt: 0,
    // The deaf auto-heal ladder (healDeafTick) and the inter-arm heartbeat.
    healStep: 0, healAt: 0, healFailed: false, deafSince: 0, pingMisses: 0, pingAt: 0,
  };
}

// ---- A stuck socket (2026-10-22) ---------------------------------------------
// 058-711-5623, 01:16–02:07 IL: a private message waited on a number lookup
// (USync) that WhatsApp never answered — "timed out waiting for message" +
// "USync fetch yielded no results for pending PNs", tried again every minute
// (the query timeout) — and was never acknowledged; WhatsApp held every
// private message behind it, while group posts and keep-alive pings still
// went through, until it ended the stream itself ("Stream Errored (ack)") 50
// minutes later. Then they arrived all at once, as offline ('append').
// Queries now time out after 15 s (was 60 s), and two timeouts within a
// minute end the socket; the usual reconnect builds a new one (same keys, no
// pairing) — about 30 seconds after the number got stuck (Michael: «אחרי 30
// שניות זה אמור לקרות … 30 שניות זה גם הרבה מאוד»). A healthy number has about
// 3 timeouts an hour, never two in a minute.
const QUERY_TIMEOUT_MS = 15_000;
// minGapMs 5 min (was 1 min, 2026-11-10): one restart re-syncs the number and
// costs a lot of CPU — a number that stays stuck is restarted again only after
// 5 minutes; the first restart is still immediate.
// quietMs (2026-11-12): two unanswered queries are a stuck socket only when
// the number ALSO hears nothing. 058-711-5623 was restarted 13–26 times a day
// for two unanswered LID questions while its groups' messages kept arriving —
// and one such restart, in a busy hour, cost 20 minutes of feed (16:29).
// floodTimeouts: that many unanswered queries in a minute are a broken socket
// even when messages still arrive.
const STUCK_SOCKET = { windowMs: 60_000, timeouts: 2, minGapMs: 5 * 60_000, quietMs: 45_000, floodTimeouts: 10 };
const QUERY_TIMEOUT = /timed out waiting for message/;

function stuckOf(h, status, now = Date.now(), heardAt = 0) {
  if (!h || status !== 'connected') return false;
  const recent = (h.timeouts || []).filter((t) => now - t <= STUCK_SOCKET.windowMs).length;
  const hears = now - Math.max(heardAt || 0, h.since || 0) < STUCK_SOCKET.quietMs;
  if (hears && recent < STUCK_SOCKET.floodTimeouts) return false; // it hears: not stuck
  return recent >= STUCK_SOCKET.timeouts && now - (h.stuckRestartAt || 0) > STUCK_SOCKET.minGapMs;
}

// A failure is kept with its message id (2026-10-22, 058-711-5623 after a new
// pairing: ~300 "failures" in 10 minutes, so it was called deaf — yet every
// one was a group message whose sender key had not come yet, and 188 of 195
// arrived a few seconds later on Baileys' own retry). A message that arrives
// in the end was no failure: markInbound takes its failures back. Baileys
// logs "transaction failed" and then "failed to decrypt message" for the same
// message — the first has no id, so it takes the id of the second.
function noteTrouble(s, id = null) {
  const h = s.health;
  if (!h) return;
  const now = Date.now();
  const last = h.failures[h.failures.length - 1];
  // Baileys logs "failed to decrypt message" (with the id) and then "transaction
  // failed" (without) for the same message, in either order: the one without an
  // id takes the other's (2026-10-22, 19:14: 355 of these for FIVE messages
  // WhatsApp kept re-delivering, 494 "failures" — "deaf" again and again).
  if (id && last && !last.id && now - last.t < 2000) last.id = id;
  if (!id && last && last.id && now - last.t < 2000) id = last.id;
  // One message counts once, however many times it is tried again.
  if (id && h.failures.some((f) => f.id === id)) return;
  h.failures.push({ t: now, id });
  while (h.failures.length && now - h.failures[0].t > SESSION_HEALTH.windowMs) h.failures.shift();
  if (h.failures.length > 1000) h.failures.splice(0, h.failures.length - 1000);
}

function markInbound(s, isPrivate, id = null) {
  if (!s.health) return;
  s.health.lastInboundAt = Date.now();
  if (isPrivate) s.health.lastPrivateInboundAt = s.health.lastInboundAt;
  if (id && s.health.failures.some((f) => f.id === id)) {
    s.health.failures = s.health.failures.filter((f) => f.id !== id);
    s.health.recovered = (s.health.recovered || 0) + 1;
  }
}

/** The message id in a Baileys log call, if it names one. */
function troubleIdOf(args) {
  for (const x of args) {
    if (x && typeof x === 'object' && x.key && typeof x.key.id === 'string') return x.key.id;
  }
  return null;
}

/** Deaf by the raw numbers alone — what the auto-heal acts on. */
function rawDeafOf(s, now = Date.now()) {
  const h = s.health;
  if (!h || s.status !== 'connected') return false;
  const failures10m = h.failures.filter((f) => now - f.t <= SESSION_HEALTH.windowMs).length;
  const quietMs = now - Math.max(h.lastInboundAt, h.since);
  return failures10m >= SESSION_HEALTH.deafFailures && quietMs > SESSION_HEALTH.windowMs;
}

function healthOf(s) {
  const h = s.health;
  if (!h) return null;
  const now = Date.now();
  const failures10m = h.failures.filter((f) => now - f.t <= SESSION_HEALTH.windowMs).length;
  // Said 'deaf' outwards (the app, the alert) only once the auto-heal below
  // gave up (Michael, 2026-11-03: «איך פותרים את זה אחת ולתמיד» — first the
  // bridge heals itself; only a number it could not heal is told).
  const deaf = rawDeafOf(s, now) && !!h.healFailed;
  return {
    state: deaf ? 'deaf' : 'ok',
    failures10m,
    lastInboundAt: h.lastInboundAt || null,
    lastPrivateInboundAt: h.lastPrivateInboundAt || null,
    recovered: h.recovered || 0,
    /** false while the bridge still heals; the server's alert waits for true. */
    healFailed: !!h.healFailed,
    healStep: h.healStep || 0,
  };
}

/** Baileys' logger for one number, counting the lines that mean trouble. */
function healthLogger(base, s) {
  const wrap = (l) => new Proxy(l, {
    get(target, prop) {
      if (prop === 'child') return (...a) => wrap(target.child(...a));
      if (prop === 'info' || prop === 'warn' || prop === 'error' || prop === 'debug' || prop === 'trace') {
        return (...a) => {
          try {
            const msg = a.find((x) => typeof x === 'string') || '';
            // WhatsApp rejected a stanza (479): counted to the resend it answers (retry_stats).
            if (msg.includes('smax-invalid')) s.retryStats?.rejected(a.find((x) => x && typeof x === 'object')?.msgId);
            // The 15-s timeout of a LID question the guard already gave up on (4 s).
            const lidOnly = QUERY_TIMEOUT.test(msg) && (s.lidTimeoutsOpen || 0) > 0 && Date.now() - (s.lidTimeoutAt || 0) < 20_000;
            if (lidOnly) s.lidTimeoutsOpen -= 1;
            // What was asked and not answered (queryTrace.js). An unanswered picture read is
            // not a sign of a stuck socket (2026-11-29: every restart of 3887 and 5623 since
            // the trace was ten of those, on a number that heard its groups all along).
            const timedOutId = QUERY_TIMEOUT.test(msg) ? a.find((x) => x && typeof x === 'object')?.msgId : null;
            const pictureOnly = QUERY_TIMEOUT.test(msg) && !countsAsStuck(queryTraceOf(s).kindOf(timedOutId));
            const spared = lidOnly || pictureOnly;
            if (QUERY_TIMEOUT.test(msg)) queryTraceOf(s).timedOut(timedOutId, { spared });
            else if (SESSION_HEALTH.trouble.test(msg)) noteTrouble(s, troubleIdOf(a));
            if (QUERY_TIMEOUT.test(msg) && s.health && !spared) {
              const now = Date.now();
              s.health.timeouts = (s.health.timeouts || []).filter((t) => now - t <= STUCK_SOCKET.windowMs);
              s.health.timeouts.push(now);
              // Out of the logging call — Baileys is still in the middle of its own work.
              setTimeout(() => restartIfStuck(s), 0);
            }
          } catch (_) { /* never let counting break logging */ }
          return target[prop](...a);
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return wrap(base);
}

/** A stuck socket is ended at once — the usual reconnect builds a new one. */
function restartIfStuck(s) {
  if (!s?.sock || !stuckOf(s.health, s.status, Date.now(), s.lastInboundEventAt)) return;
  s.health.stuckRestartAt = Date.now();
  // What it had asked in that minute — the watchdog's event carries it to the server's log.
  const kinds = s.queryTrace ? s.queryTrace.recentKinds(STUCK_SOCKET.windowMs) : {};
  const hears = Date.now() - Math.max(s.lastInboundEventAt || 0, s.health.since || 0) < STUCK_SOCKET.quietMs;
  logger.warn({ phone: s.phone, timeouts: s.health.timeouts.length, kinds, hears }, 'session_stuck_restart');
  emitEvent('session_stuck_restart', { phone: s.phone, timeouts: s.health.timeouts.length, kinds: kindsLine(kinds), hears });
  s.health.timeouts = [];
  try { s.sock.end(new Error('stuck: WhatsApp queries time out')); } catch (err) {
    logger.error({ phone: s.phone, err: err?.message }, 'session_stuck_restart_failed');
  }
}

// ---- Deaf auto-heal (Michael, 2026-11-03: «למה זה כל הזמן קורה? ואיך פותרים
// את זה אחת ולתמיד») -----------------------------------------------------------
// Once a minute every session is checked; a number that went deaf heals itself
// in steps, and only one the steps did not help is reported (healthOf above):
//   1. end the socket — the usual reconnect builds a fresh one (prekeys are
//      uploaded again, the app state re-syncs); the same safe move as the
//      stuck-socket restart.
//   2. still deaf on re-detection — write a short line to the private peers
//      whose messages failed lately: OUR outbound encrypt hands each of them a
//      fresh session, and their next message decrypts (the mechanism behind
//      the courtesy message in forwardInbound). NEVER wiping sessions
//      ourselves — that fought Baileys' own recovery and left numbers deaf
//      for good (2026-10-15).
//   3. still deaf — healFailed, and the server's health cron tells Michael.
// A private message that decrypts after a heal step logs 'deaf_healed' and
// starts the ladder over.
const DEAF_HEAL = { stepGapMs: 5 * 60_000, maxPeers: 5, peerWindowMs: 30 * 60_000 };
const HEAL_PEER_TEXT = '📵 לא הצלחנו לקרוא את ההודעה האחרונה שלך עקב תקלת הצפנה זמנית. אנא שלח שוב. תודה!';

async function healDeafTick(s) {
  const h = s.health;
  const now = Date.now();
  if (!h.deafSince) h.deafSince = now;
  if (now - (h.healAt || 0) < DEAF_HEAL.stepGapMs) return;
  h.healAt = now;
  h.healStep = (h.healStep || 0) + 1;
  if (h.healStep === 1) {
    logger.warn({ phone: s.phone, step: 1 }, 'deaf_heal_restart');
    try { s.sock?.end(new Error('deaf: restarting socket')); } catch (err) {
      logger.error({ phone: s.phone, err: err?.message }, 'deaf_heal_restart_failed');
    }
    return;
  }
  if (h.healStep === 2) {
    // The failing private peers, newest first — a fresh session to each.
    const peers = [...(s.inboundDecryptFails?.entries() || [])]
      .filter(([, v]) => now - v.ts < DEAF_HEAL.peerWindowMs)
      .sort((a, b) => b[1].ts - a[1].ts)
      .map(([jid]) => jid)
      .slice(0, DEAF_HEAL.maxPeers);
    logger.warn({ phone: s.phone, step: 2, peers: peers.length }, 'deaf_heal_peer_ping');
    for (const jid of peers) {
      try { await sendAndCache(s.phone, jid, { text: HEAL_PEER_TEXT }, { noTyping: true }); } catch (_) { /* the next peer still gets his */ }
    }
    return;
  }
  if (!h.healFailed) {
    h.healFailed = true;
    logger.error({ phone: s.phone, deafForMin: Math.round((now - h.deafSince) / 60_000) }, 'deaf_heal_failed');
  }
}

// Once a minute: heal what is deaf, log what healed, and say a reported-deaf
// number loudly (once per 30 minutes).
setInterval(() => {
  for (const s of sessions.values()) {
    const h = s.health;
    if (!h) continue;
    const now = Date.now();
    if (rawDeafOf(s, now)) {
      void healDeafTick(s);
    } else if (h.healStep && h.lastPrivateInboundAt > (h.deafSince || 0)) {
      // A private message decrypted again: the heal worked (or the number came back).
      logger.warn({ phone: s.phone, step: h.healStep, healFailed: !!h.healFailed }, 'deaf_healed');
      h.healStep = 0;
      h.healAt = 0;
      h.healFailed = false;
      h.deafSince = 0;
    }
    const rep = healthOf(s);
    if (rep?.state !== 'deaf') continue;
    if (now - h.deafLoggedAt < 30 * 60_000) continue;
    h.deafLoggedAt = now;
    logger.error({ phone: s.phone, ...rep }, 'session_deaf');
  }
}, 60_000).unref?.();

// ---- Self heartbeat (Michael, 2026-11-03, stage ב of the plan) ---------------
// Waiting for 30 decryption failures finds a deaf number only once drivers
// already lost messages. A number UNDER SUSPICION — a few failures lately and
// no private message read since — sends a short line TO ITSELF (WhatsApp's
// self chat, «הודעות לעצמי» — nobody else ever sees it; Michael, 13:06, six
// lines in the payments chat: «מה זה כל הבדיקות שהוא שולח??? שזה ישלח לעצמי»).
// A send that hangs or fails is a miss; two misses in a row restart the
// socket (the heal ladder's step 1). A healthy-but-quiet number is NEVER
// pinged — on a normal day the line is not sent at all.
// The probe is INVISIBLE (Michael, 2026-11-03, «תבטל בבקשה את ההודעות בדיקה…
// זה ממש מציק»): an empty reaction aimed at a message id that never existed.
// It rides the same encrypt-and-send pipeline and earns the same server ack
// as a text, but every phone drops a reaction to an unknown message silently,
// so nothing is ever shown — not even in the self chat.
const HEARTBEAT = {
  everyMs: 10 * 60_000,
  quietMs: 8 * 60_000,
  suspectFailures: 5,
  waitMs: 20_000,
  missesForRestart: 2,
  text: '🔄 בדיקת קו אוטומטית של המערכת',
};

// ---- creds backup (stage ג): a copy of each number's creds.json, once a day,
// taken only when the live file parses — a Railway restart mid-write can
// otherwise leave a broken creds.json and force a new pairing. Sessions are
// NOT backed up: restoring stale signal sessions is what makes numbers deaf.
async function backupCreds() {
  const root = path.join(AUTH_ROOT, 'auth');
  // Only this process's own numbers (each number runs in its own process).
  const dirs = [...sessions.keys()];
  if (!dirs.length) return;
  for (const d of dirs) {
    const live = path.join(root, d, 'creds.json');
    try {
      const raw = await fs.promises.readFile(live, 'utf8');
      JSON.parse(raw);
      await fs.promises.writeFile(path.join(root, d, 'creds.backup.json'), raw, 'utf8');
    } catch (_) { /* no creds here, or it is broken — never overwrite the backup with it */ }
  }
  logger.info({ numbers: dirs.length }, 'creds_backup_done');
}
setInterval(() => { void backupCreds(); }, 24 * 60 * 60_000).unref?.();
setTimeout(() => { void backupCreds(); }, 60_000).unref?.();

setInterval(() => {
  for (const target of [...sessions.values()].filter((x) => x.status === 'connected' && x.health)) {
    const h = target.health;
    const now = Date.now();
    // Heard a private recently, mid-check, or mid-heal (its own ladder runs): skip.
    if (now - Math.max(h.lastPrivateInboundAt || 0, h.since) < HEARTBEAT.quietMs) { h.pingMisses = 0; continue; }
    if (now - (h.pingAt || 0) < HEARTBEAT.everyMs || h.healStep) continue;
    // Under suspicion only: decryption failures piling up with nothing read.
    const failures10m = h.failures.filter((f) => now - f.t <= SESSION_HEALTH.windowMs).length;
    if (failures10m < HEARTBEAT.suspectFailures && !rawDeafOf(target, now)) { h.pingMisses = 0; continue; }
    h.pingAt = now;
    void (async () => {
      // To itself: the number's own self chat. A healthy socket sends and is
      // acknowledged in a moment; a stuck one hangs past the timeout. An empty
      // reaction to a made-up id: full pipeline, same ack, nothing on screen.
      const selfJid = `${String(target.phone).replace(/\D/g, '')}@s.whatsapp.net`;
      try {
        await Promise.race([
          target.sock.sendMessage(selfJid, {
            react: { text: '', key: { remoteJid: selfJid, fromMe: true, id: `HEARTBEAT${now}` } },
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('heartbeat timeout')), HEARTBEAT.waitMs)),
        ]);
        h.pingMisses = 0;
        logger.info({ phone: target.phone }, 'heartbeat_ok');
      } catch (err) {
        h.pingMisses = (h.pingMisses || 0) + 1;
        logger.warn({ phone: target.phone, misses: h.pingMisses, err: err?.message }, 'heartbeat_missed');
        if (h.pingMisses >= HEARTBEAT.missesForRestart) {
          h.pingMisses = 0;
          logger.warn({ phone: target.phone }, 'deaf_heal_restart');
          try { target.sock?.end(new Error('deaf: heartbeat missed twice')); } catch (_) { /* reconnect handles it */ }
        }
      }
    })();
  }
}, 60_000).unref?.();

// ---- What WhatsApp hands over after a connect (2026-12-02) ---------------------------
// After a reconnect 058-711-5623 sometimes hears nothing for an hour (and the status
// ack did not change it: deaf right after the deploy of 19:26 UTC too). Every reconnect
// says "Buffer timeout reached" — the "<ib><offline>" that ends WhatsApp's held batch
// does not come within 30 s, healthy or not. What does come, stanza by stanza, says
// where it stops: the first CONNECT_TRACE.lines stanzas of each socket are logged
// (connect_frame: tag, from, type, offline, first child; never content), every <ib>
// and <stream:error> always, and a count by kind after CONNECT_TRACE.windowMs.
const CONNECT_TRACE = { windowMs: 120_000, lines: 250 };
function frameLine(node) {
  const a = node?.attrs || {};
  const kids = Array.isArray(node?.content) ? node.content.map((c) => c?.tag).filter(Boolean).slice(0, 3).join(',') : null;
  return { tag: node?.tag, from: a.from || null, type: a.type || null, id: a.id || null, offline: a.offline ?? null, category: a.category || null, cls: a.class || null, kids };
}
function traceConnectFrames(s, sock) {
  if (String(process.env.CONNECT_TRACE || '').toLowerCase() === 'off') return;
  const t0 = Date.now();
  let lines = 0;
  const counts = {};
  let last = null;
  const onFrame = (node) => {
    try {
      if (!node || typeof node !== 'object' || !node.tag) return;
      const f = frameLine(node);
      const inWindow = Date.now() - t0 < CONNECT_TRACE.windowMs;
      if (f.tag === 'ib' || f.tag === 'stream:error' || f.tag === 'failure') {
        logger.info({ phone: s.phone, atMs: Date.now() - t0, ...f }, 'connect_frame');
        return;
      }
      if (!inWindow) return;
      const kind = `${f.tag}${f.offline != null ? ':offline' : ''}${f.from === 'status@broadcast' ? ':status' : ''}`;
      counts[kind] = (counts[kind] || 0) + 1;
      last = { atMs: Date.now() - t0, ...f };
      if (f.tag === 'iq' || f.tag === 'ack') return; // answers to our own asks: counted only
      if (lines++ < CONNECT_TRACE.lines) logger.info({ phone: s.phone, atMs: last.atMs, ...f }, 'connect_frame');
    } catch (_) { /* a trace only */ }
  };
  try { sock.ws.on('frame', onFrame); } catch (_) { return; }
  setTimeout(() => {

    if (s.sock !== sock) return;
    logger.info({ phone: s.phone, counts, last, heard: s.inboundEvents || 0, statusIgnored: s.statusIgnored || 0, statusAcked: s.statusAcked || 0, staleSkipped: s.backlog?.total() || 0 }, 'connect_frames_summary');
  }, CONNECT_TRACE.windowMs).unref?.();
}

// ---- <status> stanzas are acknowledged (2026-12-02, the root) ------------------------
// The connect trace of 19:37 UTC: right after the connect WhatsApp handed over 105
// held stanzas whose TAG is "status" (from status@broadcast, type media/text) — not
// <message>. Baileys 7.0.0-rc13 has no handler for that tag (only message, receipt,
// notification, call), so none was ever acknowledged: WhatsApp held everything behind
// them — the number heard nothing — until it ended the stream ~50 minutes later with
// <ack class="status" …> as the reason, and the next connect began with the same
// statuses. Each is now answered with the ack it waits for (class "status"); its
// content is never read. STATUS_IGNORE=off: as before.
export function statusAckOf(node) {
  const a = node?.attrs;
  if (node?.tag !== 'status' || !a?.id || !a.from) return null;
  const attrs = { id: a.id, to: a.from, class: 'status' };
  if (a.participant) attrs.participant = a.participant;
  if (a.recipient) attrs.recipient = a.recipient;
  if (a.type) attrs.type = a.type;
  return { tag: 'ack', attrs };
}
// The same trap with any other tag (2026-12-02, Michael: «זה לא יחזור?»): a HELD stanza
// (it carries "offline") of a tag nobody here handles is answered with an ack of its own
// class, and said once per tag per socket (unhandled_stanza_acked), so a new kind
// cannot hold the number's queue for an hour unseen. Tags Baileys (or the line above)
// answers itself are left to it; a live stanza of an unknown tag is only said.
// UNKNOWN_STANZA_ACK=off: only the <status> ack above.
const HANDLED_TAGS = new Set([
  'message', 'receipt', 'notification', 'call', 'status', // acknowledged by Baileys / above
  'ack', 'iq', 'ib', 'success', 'failure', 'stream:error', 'xmlstreamend', 'presence', 'chatstate',
]);
const UNKNOWN_STANZA_ACK = String(process.env.UNKNOWN_STANZA_ACK || '').toLowerCase() !== 'off';
/** → { ack } for a held stanza of a tag nobody answers, { note } for a live one, null otherwise. */
export function unknownStanzaOf(node) {
  const a = node?.attrs;
  if (!node?.tag || HANDLED_TAGS.has(node.tag) || !a?.id || !a.from) return null;
  if (a.offline == null) return { note: true };
  const attrs = { id: a.id, to: a.from, class: node.tag };
  if (a.participant) attrs.participant = a.participant;
  if (a.recipient) attrs.recipient = a.recipient;
  if (a.type) attrs.type = a.type;
  return { ack: { tag: 'ack', attrs } };
}
/**
 * A message WhatsApp hands over with NOTHING to decrypt in it (no <enc>): what it
 * says instead — the type of its <unavailable> child — and where it is from.
 * null for every other stanza. Never content. (2026-12-04: one number read no
 * message at all in three of its groups, and nothing in the log said why.)
 */
export function contentlessOf(node) {
  if (!node || node.tag !== 'message' || !Array.isArray(node.content)) return null;
  const tags = node.content.map((c) => c?.tag).filter(Boolean);
  if (tags.includes('enc') || tags.includes('plaintext')) return null;
  const un = node.content.find((c) => c?.tag === 'unavailable');
  return {
    jid: String(node.attrs?.from || ''),
    kind: un ? String(un.attrs?.type || 'unavailable') : 'no_unavailable',
    tags: [...new Set(tags)].sort().join(','),
    type: node.attrs?.type || null,
    addressing: node.attrs?.addressing_mode || null,
  };
}

// Said once per chat and kind every ten minutes, with how many came in between.
function traceContentless(s, sock) {
  const seen = new Map();       // jid|kind -> { n, saidAt }
  try {
    sock.ws.on('frame', (node) => {
      try {
        const c = contentlessOf(node);
        if (!c) return;
        if (c.kind === RESTRICTED_KIND) s.restricted?.drop(c.jid, node.attrs?.participant || '');
        const k = c.jid + '|' + c.kind;
        const e = seen.get(k) || { n: 0, saidAt: 0 };
        e.n++;
        seen.set(k, e);
        const now = Date.now();
        if (now - e.saidAt < 10 * 60_000) return;
        logger.warn({ phone: s.phone, ...c, count: e.n, offline: node.attrs?.offline != null }, 'message_without_content');
        e.saidAt = now;
        e.n = 0;
        if (seen.size > 2_000) seen.clear();
      } catch (_) { /* never break the frame loop */ }
    });
  } catch (err) {
    logger.error({ phone: s.phone, err: err?.message }, 'contentless_hook_failed');
  }
}

function ackStatusStanzas(s, sock) {
  if (!STATUS_IGNORE) return;
  const send = (ack, what) => Promise.resolve()
    .then(() => sock.sendNode(ack))
    .catch((err) => logger.warn({ phone: s.phone, id: ack.attrs.id, cls: ack.attrs.class, err: err?.message }, `${what}_failed`));
  try {
    sock.ws.on('CB:status', (node) => {
      const ack = statusAckOf(node);
      if (!ack) return;
      s.statusAcked = (s.statusAcked || 0) + 1;
      send(ack, 'status_ack');
    });
    if (!UNKNOWN_STANZA_ACK) return;
    const said = new Set();
    sock.ws.on('frame', (node) => {
      try {
        if (!node || typeof node !== 'object') return;
        const u = unknownStanzaOf(node);
        if (!u) return;
        if (u.ack) {
          s.unknownAcked = (s.unknownAcked || 0) + 1;
          send(u.ack, 'unhandled_stanza_ack');
        }
        if (said.has(node.tag)) return;
        said.add(node.tag);
        logger.warn({ phone: s.phone, tag: node.tag, type: node.attrs?.type || null, from: node.attrs?.from || null, held: !!u.ack }, u.ack ? 'unhandled_stanza_acked' : 'unhandled_stanza_seen');
      } catch (_) { /* never break the frame loop */ }
    });
  } catch (err) {
    logger.error({ phone: s.phone, err: err?.message }, 'status_ack_hook_failed');
  }
}

/**
 * Build a fresh Baileys socket for the phone. Does NOT request the pairing
 * code — that is done by `pair()` once the socket signals readiness.
 */
// The groups a number cannot read (restricted.js): the map is kept in
// <AUTH_DIR>/restricted/<number>.json and said when it changes.
const RESTRICTED_NOTE = restrictedNote();
// The version that last connected, and the ones WhatsApp refused (waVersion.js).
const WA_VERSION_FILE = path.join(AUTH_ROOT, 'wa-version.json');
const restrictedFile = (phone) => path.join(AUTH_ROOT, 'restricted', `${phone}.json`);
function restrictedOf(s, phone) {
  if (s.restricted !== undefined) return s.restricted;
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(restrictedFile(phone), 'utf8')); } catch (_) { /* none yet */ }
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(restrictedFile(phone)), { recursive: true });
      fs.writeFileSync(restrictedFile(phone), JSON.stringify(s.restricted.toJSON()));
    } catch (err) {
      logger.error({ phone, err: err?.message }, 'restricted_save_failed');
    }
  };
  try {
    s.restricted = makeRestricted({
      saved,
      onChange: (event, g) => {
        s.restricted.sweep();
        save();
        const line = event === 'restricted' ? 'group_restricted' : 'group_readable_again';
        const say = (name) => logger.warn({ phone, jid: g.jid, group_name: name, drops: g.drops, senders: g.senders, since: g.since, restricted_now: s.restricted.size() }, line);
        // The group's name, when the socket can tell it; the line goes out either way.
        const sock = s.sock;
        if (!sock) { say(null); return; }
        Promise.resolve().then(() => getCachedGroupMetadata(sock, g.jid)).then((meta) => say(meta?.subject || null), () => say(null));
      },
    });
    if (s.restricted.size()) logger.warn({ phone, restricted_now: s.restricted.size(), jids: s.restricted.list().map((g) => g.jid) }, 'restricted_groups_loaded');
  } catch (err) {
    s.restricted = null;
    logger.error({ phone, err: err?.message }, 'restricted_load_failed');
  }
  return s.restricted;
}

/** The number's journal: opened once, with what the process before left open. null when off. */
function inboxOf(s, phone) {
  if (INBOX_MODE === 'off' || purposeOf(phone)) return null;
  if (s.inbox !== undefined) return s.inbox;
  try {
    const inbox = makeInbox({
      dir: path.join(AUTH_ROOT, 'inbox', String(phone)),
      ...(globalThis.__bridgeInboxRules ? { rules: globalThis.__bridgeInboxRules } : {}),
      onError: (err, what) => logger.error({ phone, what, err: err?.message }, 'inbox_error'),
    });
    const open = inbox.load();
    s.inbox = inbox;
    logger.info({ phone, mode: INBOX_MODE, open }, 'inbox_loaded');
  } catch (err) {
    s.inbox = null;         // no journal: every message is handled as before it
    logger.error({ phone, err: err?.message }, 'inbox_load_failed');
  }
  return s.inbox;
}

/** The supervisor's word on a group message it sent for this number (server.js, feedPack.js). */
export function inboxAck(phone, jid, id, status) {
  const inbox = sessions.get(String(phone))?.inbox;
  if (!inbox) return;
  const k = `${jid || ''}|${id || ''}`;
  const outcome = outcomeOf(status);
  if (outcome) inbox.done(k, outcome); else inbox.failed(k);
}

// What is still open is tried again (mode "on"), a few at a time; in "record"
// only how many would be. Every 10 minutes the count of what came against what
// the server answered for is written (inbox_ledger); a file goes an hour after its last line.
const INBOX_TICK_MS = 5_000;
const INBOX_LEDGER_MS = 10 * 60_000;
let inboxTicking = false;
export async function inboxTick(now = Date.now()) {
  if (inboxTicking) return;
  inboxTicking = true;
  try {
    for (const s of sessions.values()) {
      const inbox = s.inbox;
      if (!inbox) continue;
      if (now - (s.inboxLedgerAt || 0) >= INBOX_LEDGER_MS) {
        if (s.inboxLedgerAt) logger.info({ phone: s.phone, mode: INBOX_MODE, ...inbox.stats() }, 'inbox_ledger');
        s.inboxLedgerAt = now;
      }
      if (now - (s.inboxSweepAt || 0) >= 5 * 60_000) { s.inboxSweepAt = now; inbox.sweep(); }
      if (s.status !== 'connected' || typeof s.inboxReplay !== 'function') continue;
      if (INBOX_MODE !== 'on') {
        const n = inbox.dueCount();
        if (n && n !== s.inboxWouldReplay) logger.info({ phone: s.phone, would_replay: n }, 'inbox_would_replay');
        s.inboxWouldReplay = n;
        continue;
      }
      const batch = inbox.due(200);
      if (!batch.length) continue;
      logger.info(
        { phone: s.phone, n: batch.length, private: batch.filter((e) => e.kind === 'p').length, from_before_restart: batch.filter((e) => e.old).length, ...inbox.stats() },
        'inbox_replay',
      );
      for (const e of batch) {
        try { await s.inboxReplay(e); } catch (err) { logger.error({ phone: s.phone, err: err?.message }, 'inbox_replay_error'); }
      }
    }
  } finally {
    inboxTicking = false;
  }
}
if (INBOX_MODE !== 'off') setInterval(() => { void inboxTick(); }, INBOX_TICK_MS).unref();

async function createSocket(phone, { forceReset } = {}) {
  const s = ensureSession(phone);
  // One build at a time per number: a /pair and a reconnect that meet share it.
  if (s.creating && !forceReset) return s.creating;
  // forceReset: the build already under way finishes first (its socket is then
  // destroyed by the new build) — never two builds of one number at once.
  if (s.creating) { try { await s.creating; } catch (_) { /* replaced anyway */ } }
  const build = buildSocket(s, phone, { forceReset });
  s.creating = build;
  try {
    return await build;
  } finally {
    if (s.creating === build) s.creating = null;
  }
}

async function buildSocket(s, phone, { forceReset } = {}) {
  // A reconnect waiting on its timer is this build now.
  if (s.reconnectTimer) { clearTimeout(s.reconnectTimer); s.reconnectTimer = null; }
  // Never two sockets on one number's keys.
  await destroySocket(s);
  if (forceReset) {
    // The pairing the number has is put aside, not deleted: it is given up only
    // when the new pairing has begun (keptPairing.js).
    if (!keepPairing(AUTH_ROOT, phone)) await wipeAuth(phone);
    outgoingCache.delete(phone);
  }

  const dir = authDirFor(phone);
  await fs.promises.mkdir(dir, { recursive: true });

  // Lazy-load disk-persisted outgoing cache once per process per phone.
  if (!outgoingCache.has(phone)) {
    await loadOutgoingCache(phone);
  }

  const { state, saveCreds } = await useMultiFileAuthState(dir);
  // The WhatsApp Web version this number presents (waVersion.js). 2026-12-06:
  // the one place it was asked of stopped answering, Baileys' months-old
  // built-in version was presented instead, and WhatsApp refused every number
  // ("405: Connection Failure") for hours. Now WhatsApp itself is asked first,
  // and an old built-in answer is never taken over the version that last
  // connected (kept on the volume) — nor one WhatsApp has refused.
  const chosen = await chooseWaVersion({
    fetchWaWeb: globalThis.__bridgeTestSocket ? null : () => fetchLatestWaWebVersion({}),
    fetchBaileys: globalThis.__bridgeTestSocket ? null : () => fetchLatestBaileysVersion(),
    memory: readVersionMemory(WA_VERSION_FILE),
  });
  const version = chosen.version;
  const versionErrors = Object.keys(chosen.errors).length ? chosen.errors : null;
  logger[chosen.source === 'waweb' || chosen.source === 'baileys' ? 'info' : 'warn'](
    {
      phone,
      wa_web_version: version.join('.'),
      source: chosen.source,
      baileys_pkg_version: BAILEYS_PKG_VERSION,
      ...(versionErrors ? { errors: versionErrors } : {}),
    },
    'wa_version_selected'
  );

  // Is this still the number's socket? Everything this socket does after it
  // was replaced is ignored (keysOf, the event handlers below). The token is
  // set before the socket is built, so its first writes count as live.
  const token = {};
  s.liveToken = token;
  const isLive = () => s.liveToken === token;
  inboxOf(s, phone);
  restrictedOf(s, phone);
  // test/endToEnd.test.js builds the number on a socket of its own: the real
  // handlers below, no WhatsApp.
  const sock = (globalThis.__bridgeTestSocket || makeWASocket)({
    version,
    logger: healthLogger(baileysLogger.child({ scope: 'baileys', phone }), s),
    printQRInTerminal: false,
    // Stock browser fingerprint — custom names get rejected by WA.
    browser: Browsers.macOS('Chrome'),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(keysOf(state.keys, isLive, phone), baileysLogger),
    },
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: QUERY_TIMEOUT_MS,
    keepAliveIntervalMs: 10_000,
    // The groups' members from one read, not one request per message (sendGroupMeta).
    cachedGroupMetadata: (jid) => sendGroupMeta(s, jid),
    // Who holds which devices, kept an hour (Baileys: 5 minutes — so nearly
    // every group post asked WhatsApp again for the devices of the whole
    // group before it left). WhatsApp's own notices of a device added or
    // removed keep the list right meanwhile, and a device that missed a key
    // asks for the post again (baileysPatch.js). The number's, across sockets.
    userDevicesCache: (s.devicesCache = s.devicesCache || makeTtlCache({ ttlMs: DEVICES_TTL_MS })),
    // A LID question WhatsApp did not answer is not asked again per message, and
    // long runs of encryption let the number's loop breathe (retryMode.js). The
    // memory and the line are the number's: a reconnect keeps them.
    makeSignalRepository: (auth, lg, pnToLid) => breathingRepository(
      DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, lg, guardLidLookup(pnToLid, {
        memory: (s.lidNone = s.lidNone || new Map()),
        stat: (s.lidStat = s.lidStat || { asked: 0, spared: 0, empty: 0, timedOut: 0, failed: 0 }),
        // Its own unanswered question is no sign of a stuck socket (healthLogger).
        onTimeout: () => { s.lidTimeoutsOpen = Math.min(20, (s.lidTimeoutsOpen || 0) + 1); s.lidTimeoutAt = Date.now(); },
      })),
      (s.breathe = s.breathe || makeBreather()),
    ),
    // Statuses (stories) are acknowledged at the door, never decrypted or queued: one
    // that hung kept the number deaf for hours and ended the stream every ~50 minutes
    // (2026-12-02; baileysPatch.js STATUS_EDITS). STATUS_IGNORE=off: as before.
    shouldIgnoreJid: (jid) => {
      if (!STATUS_IGNORE || !isStatusJid(jid)) return false;
      s.statusIgnored = (s.statusIgnored || 0) + 1;
      return true;
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    // Allow history sync so that signal sessions/prekeys arrive promptly after
    // connect — without this, the very first inbound pkmsg from a peer often
    // can't be decrypted and we never see the driver's ride code.
    shouldSyncHistoryMessage: () => true,
    generateHighQualityLinkPreview: false,
    // Members' phones asking again and again for an old group post choked the
    // number (2026-10-28) — a resend of ours that is old, or one too many in a
    // minute, is answered "sent too many times" (retryGuard.js).
    msgRetryCounterCache: retryCounterFor(s, phone),
    retryRequestDelayMs: RETRY_REQUEST_DELAY_MS,
    // Critical: when WA asks us to resend (retry receipt), supply the
    // original message content. Without this the recipient sees
    // "Waiting for this message. This may take a while."
    getMessage: async (key) => {
      try {
        const m = outgoingCache.get(phone);
        const entry = m?.get(key?.id);
        if (entry?.content) {
          logger.info({ phone, msgId: key?.id, jid: key?.remoteJid }, 'getMessage_hit');
          return entry.content;
        }
        logger.warn({ phone, msgId: key?.id, jid: key?.remoteJid }, 'getMessage_miss');
      } catch (err) {
        logger.error({ phone, err: err?.message }, 'getMessage error');
      }
      return undefined;
    },
  });

  s.sock = sock;
  s.pairingReady = false;
  traceConnectFrames(s, sock);
  ackStatusStanzas(s, sock);
  traceContentless(s, sock);
  // A new socket starts its health anew — but remembers when a stuck one was
  // last ended, so a stuck number is restarted at most once a minute.
  s.health = {
    ...newHealth(),
    stuckRestartAt: s.health?.stuckRestartAt || 0,
    // The heal ladder survives the socket it restarted (deaf auto-heal):
    // otherwise step 1 would start over after every reconnect, forever.
    healStep: s.health?.healStep || 0,
    healAt: s.health?.healAt || 0,
    healFailed: s.health?.healFailed || false,
    deafSince: s.health?.deafSince || 0,
  };
  setStatus(s, 'connecting', { lastError: null });

  // Events of a replaced socket are not this number's any more. off() finds
  // the wrapped listener, so Baileys' own waits still unregister.
  const evOn = sock.ev.on.bind(sock.ev);
  const evOff = sock.ev.off.bind(sock.ev);
  const wrappedOf = new WeakMap();
  sock.ev.on = (event, handler) => {
    const wrapped = (...args) => (isLive() ? handler(...args) : undefined);
    wrappedOf.set(handler, wrapped);
    return evOn(event, wrapped);
  };
  sock.ev.off = (event, handler) => evOff(event, wrappedOf.get(handler) || handler);

  sock.ev.on('creds.update', saveCreds);

  // -------------------------------------------------------------------------
  // Forward INCOMING 1:1 messages from drivers to the Lovable Cloud webhook.
  // -------------------------------------------------------------------------
  // Decryption-failure tracker (jid -> {count, ts}) for inbound peers.
  if (!s.inboundDecryptFails) s.inboundDecryptFails = new Map();
  // Debounce uploadPreKeys (max once per 5 minutes per session).
  if (!s.lastPreKeyUploadAt) s.lastPreKeyUploadAt = 0;
  // Track which peers we've already nudged ("we couldn't read your message")
  // so we don't spam them on every retry.
  if (!s.notifiedDecryptFail) s.notifiedDecryptFail = new Map();

  // -------------------------------------------------------------------------
  // Chat sync — reports every message of a PRIVATE chat (what the driver
  // wrote, what this bridge sent, what was typed on the phone itself) and
  // the state of sent messages to the app. It only reports: nothing here
  // answers anybody, and a failure never touches the forwarding below.
  // -------------------------------------------------------------------------
  let chatSyncLastErrorAt = 0;
  async function postChatSync(body, timeoutMs = 8000) {
    if (!CHAT_SYNC_URL) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(CHAT_SYNC_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-region': 'eu-central-1',
          ...(WEBHOOK_SECRET ? { 'x-bridge-secret': WEBHOOK_SECRET } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    } catch (err) {
      // One line a minute at most — the endpoint may not be deployed yet.
      if (Date.now() - chatSyncLastErrorAt > 60_000) {
        chatSyncLastErrorAt = Date.now();
        logger.warn({ phone, err: err?.message }, 'chat_sync_failed');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // The message inside its wrappers (disappearing, view-once, captioned document).
  function chatSyncInner(message) {
    return message?.ephemeralMessage?.message
      || message?.viewOnceMessage?.message
      || message?.viewOnceMessageV2?.message
      || message?.documentWithCaptionMessage?.message
      || message;
  }

  // What a message says, the way a chat list would show it.
  function chatSyncText(message) {
    const msg = chatSyncInner(message);
    if (!msg) return '';
    const text = msg.conversation
      || msg.extendedTextMessage?.text
      || msg.imageMessage?.caption
      || msg.videoMessage?.caption
      || msg.documentMessage?.caption
      || '';
    if (text && String(text).trim()) return String(text);
    if (msg.audioMessage) return '🎤 הודעה קולית';
    if (msg.imageMessage) return '📷 תמונה';
    if (msg.videoMessage) return '🎥 סרטון';
    if (msg.documentMessage) return '📄 מסמך';
    if (msg.stickerMessage) return 'סטיקר';
    if (msg.locationMessage || msg.liveLocationMessage) return '📍 מיקום';
    if (msg.contactMessage || msg.contactsArrayMessage) return '👤 איש קשר';
    return '';
  }

  function syncChatMessage(m) {
    if (!CHAT_SYNC_URL || !m?.key?.id || !m.message) return;
    if (purposeOf(phone)) return;
    const jid = m.key.remoteJid || '';
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid.startsWith('status@')) return;
    // A mark put on a message (👍), or taken off it: reported on its own, so
    // the app's chat shows what WhatsApp shows (Michael, 2026-11-16: «כולל
    // סימונים על הודעה שנראה אותם»).
    const mark = chatReaction(m);
    if (mark) { void postChatSync({ kind: 'reaction', station_phone: phone, ...mark }); return; }
    const text = chatSyncText(m.message);
    if (!text) return;
    const peer = extractRealPhoneDigits(phone, m);
    // No real number behind a LID, or a note to oneself: nothing to report.
    if (!peer || peer === String(phone)) return;
    const fromMe = !!m.key.fromMe;
    const body = {
      kind: 'message',
      station_phone: phone,
      peer_phone: peer,
      from_me: fromMe,
      text: text.slice(0, 4000),
      wa_message_id: m.key.id,
      // Sent through this bridge's API (the system), or typed on the phone.
      via_api: fromMe && !!outgoingCache.get(phone)?.has(m.key.id),
      // The message it answers (a swipe-reply), so the app draws it too.
      ...chatQuoted(m.message),
    };
    const audio = chatSyncInner(m.message)?.audioMessage;
    if (!audio) { void postChatSync(body); return; }
    // A voice note goes with its recording, so the app can play it
    // (Michael, 2026-10-08). Without it the words alone still go.
    void (async () => {
      const media = await chatSyncVoice(m, audio);
      await postChatSync(media ? { ...body, media } : body, media ? 30_000 : 8000);
    })();
  }

  // The message a private message answers: { quoted: { id, text } }, or nothing.
  function chatQuoted(message) {
    const q = quotedOf(message);
    if (!q.id) return {};
    return { quoted: { id: String(q.id).slice(0, 200), text: q.text ? String(q.text).slice(0, 4000) : null } };
  }

  // A mark on a message: which message, the emoji ('' = taken off), and whose
  // mark it is. Null for anything that is not a mark.
  function chatReaction(m) {
    const r = chatSyncInner(m.message)?.reactionMessage;
    const id = r?.key?.id;
    if (!r || !id) return null;
    return { wa_message_id: String(id).slice(0, 200), emoji: String(r.text || '').slice(0, 16), from_me: !!m.key.fromMe };
  }

  // The recording of a voice note, as base64 — null when it cannot be had.
  const VOICE_MAX_BYTES = 8 * 1024 * 1024;
  async function chatSyncVoice(m, audio) {
    const declared = Number(audio?.fileLength || 0);
    if (declared > VOICE_MAX_BYTES) return null;
    try {
      const download = downloadMediaMessage(m, 'buffer', {}, { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage });
      const buffer = await Promise.race([
        download,
        new Promise((_, reject) => setTimeout(() => reject(new Error('voice_download_timeout')), 20_000)),
      ]);
      if (!buffer || !buffer.length || buffer.length > VOICE_MAX_BYTES) return null;
      return {
        kind: 'audio',
        mime: String(audio.mimetype || 'audio/ogg; codecs=opus').slice(0, 100),
        ...(Number.isFinite(Number(audio.seconds)) ? { seconds: Number(audio.seconds) } : {}),
        data_base64: Buffer.from(buffer).toString('base64'),
      };
    } catch (err) {
      logger.warn({ phone, msgId: m?.key?.id, err: err?.message }, 'chat_sync_voice_failed');
      return null;
    }
  }

  // Delivered / read, for a message of ours in a private chat. Reported a
  // moment later, so the message itself is saved in the app by then.
  function syncChatStatus(u) {
    if (!CHAT_SYNC_URL || !u?.key?.fromMe || !u.key.id) return;
    if (purposeOf(phone)) return;
    const jid = u.key.remoteJid || '';
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) return;
    const ack = u.update?.status;
    const status = ack === 3 ? 'delivered' : (ack === 4 || ack === 5) ? 'read' : null;
    if (!status) return;
    setTimeout(() => {
      void postChatSync({ kind: 'status', station_phone: phone, wa_message_id: u.key.id, status });
    }, 1500);
  }

  // ---- the chats WhatsApp hands over on pairing ---------------------------
  // On a (re)pair WhatsApp sends the number's recent history
  // (messaging-history.set). Private text messages go to the chat sync with
  // their own time (historic:true), so «כל ההיסטוריה» in the app also shows
  // what was written before the system listened (Michael, 2026-11-08). The
  // server decides what it keeps (requesters, and everything on a number
  // registered on the account); an old voice note goes as its label only and
  // is never answered.
  const HISTORY_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
  const HISTORY_CAP = 400;
  function syncHistoryMessages(messages) {
    if (!CHAT_SYNC_URL || purposeOf(phone)) return;
    const now = Date.now();
    const items = [];
    for (const m of messages || []) {
      if (!m?.key?.id || !m.message) continue;
      const jid = m.key.remoteJid || '';
      if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid.startsWith('status@')) continue;
      const text = chatSyncText(m.message);
      if (!text) continue;
      const peer = extractRealPhoneDigits(phone, m);
      if (!peer || peer === String(phone)) continue;
      const at = Number(String(m.messageTimestamp || 0)) * 1000;
      if (!at || now - at > HISTORY_MAX_AGE_MS || at > now + 60_000) continue;
      items.push({
        kind: 'message', station_phone: phone, peer_phone: peer,
        from_me: !!m.key.fromMe, text: text.slice(0, 4000),
        wa_message_id: m.key.id, via_api: false, historic: true, at,
      });
    }
    if (!items.length) return;
    // Oldest first, newest kept when there are too many; one at a time with a
    // pause — a pairing must never look like a burst.
    items.sort((a, b) => a.at - b.at);
    const batch = items.slice(-HISTORY_CAP);
    logger.info({ phone, got: items.length, sending: batch.length }, 'history_sync_start');
    void (async () => {
      for (const b of batch) {
        await postChatSync(b);
        await new Promise((r) => setTimeout(r, 250));
      }
      logger.info({ phone, sent: batch.length }, 'history_sync_done');
    })();
  }

  // Shared forwarder used by both messages.upsert and messages.update
  // (because retried/re-delivered messages arrive on `update`).
  // A message with no words we could read: its kind is logged (the message's
  // keys, never its content), once per kind per minute, so a new shape that
  // hides a request shows up in the log instead of vanishing.
  function noteNoText(st, event, jid, m) {
    const shape = messageShape(m.message);
    const now = Date.now();
    st.noTextSeen = st.noTextSeen || new Map();
    const last = st.noTextSeen.get(event + shape) || 0;
    if (now - last < 60_000) return;
    st.noTextSeen.set(event + shape, now);
    logger.info({ phone, jid, msgId: m.key?.id, shape }, event);
  }

  async function forwardInbound(m, { held = false, track = null, replay = false } = {}) {
    if (!WEBHOOK_URL) return;
    if (purposeOf(phone)) return;
    if (!m || m.key?.fromMe) return;
    const jid = m.key?.remoteJid || '';
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast')) return;
    // Status broadcasts come on a separate JID — never forward, never count
    // toward decryption-failure stats. They're a known noise source.
    if (jid === 'status@broadcast' || jid.startsWith('status@')) return;

    // Loud, unconditional log for every PRIVATE inbound message we see, so
    // we can tell the difference between "WhatsApp never delivered it" and
    // "we received it but couldn't decrypt/forward".
    logger.info(
      {
        phone,
        jid,
        msgId: m.key?.id,
        senderPn: m.key?.senderPn || null,
        addressingMode: m.key?.addressingMode || null,
        hasMessage: !!m.message,
        stub: m.messageStubType || null,
      },
      'private_inbound_raw_received'
    );

    // ---- Decryption-failure detection -----------------------------------
    // Baileys signals an undecryptable message via messageStubType=2
    // (CIPHERTEXT) or by setting message=null while key/messageTimestamp
    // exist. In both cases, no plaintext is available — auto-recover by
    // forcing a fresh Signal session for that peer.
    const stub = m.messageStubType;
    const isCiphertextFail = stub === 2 || (m && !m.message && m.key?.id);
    if (isCiphertextFail) {
      logger.warn(
        {
          phone,
          jid,
          msgId: m.key?.id,
          stub,
          addressingMode: m.key?.addressingMode || null,
          senderPn: m.key?.senderPn || null,
        },
        'decryption_failed'
      );
      const now = Date.now();
      const cur = s.inboundDecryptFails.get(jid) || { count: 0, ts: now };
      if (now - cur.ts > 60_000) { cur.count = 0; cur.ts = now; }
      cur.count += 1;
      s.inboundDecryptFails.set(jid, cur);
      if (cur.count >= 1) {
        // Try to rebuild BOTH the @lid jid and the matching @s.whatsapp.net
        // jid (if we know the real phone via senderPn). WhatsApp's LID
        // migration means the same logical peer can hold two distinct
        // Signal sessions, and rebuilding only one leaves the other
        // poisoned — which keeps decryption broken on retries.
        const targets = new Set([jid]);
        const senderPn = m.key?.senderPn || m.senderPn || '';
        if (typeof senderPn === 'string' && senderPn.includes('@')) {
          const pnDigits = senderPn.split('@')[0].split(':')[0].replace(/\D/g, '');
          if (pnDigits.length >= 9) {
            targets.add(`${pnDigits}@s.whatsapp.net`);
            // Remember this LID↔PN mapping so future inbound messages from
            // the same @lid that arrive without senderPn can still resolve.
            if (jid.endsWith('@lid')) rememberLidPhone(phone, jid, pnDigits);
          }
        }
        // No "repairs" of our own here (2026-10-15). Forcing new sessions,
        // uploading prekeys every few minutes and wiping sessions fought
        // Baileys' own recovery (it already sends the retry receipt with
        // fresh keys, counted per message): the prekeys WhatsApp handed out
        // drifted away from the ones kept on disk, and from then on every new
        // sender failed with "Key used already or never filled" — the
        // number stayed "connected" and heard nothing. See SESSION_HEALTH.
        // After N failures: send the driver a courtesy message so they know
        // to resend AND so our outbound encrypt resets the ratchet on their
        // side. Throttled to once per hour per peer.
        if (cur.count >= 2) {
          const senderPnRaw = m.key?.senderPn || m.senderPn || '';
          let pnDigits = '';
          if (typeof senderPnRaw === 'string' && senderPnRaw.includes('@')) {
            pnDigits = senderPnRaw.split('@')[0].split(':')[0].replace(/\D/g, '');
          } else if (jid.endsWith('@s.whatsapp.net')) {
            pnDigits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
          } else {
            const cached = lookupLidPhone(phone, jid);
            if (cached) pnDigits = cached;
          }
          if (pnDigits && pnDigits.length >= 9) {
            const lastNotice = s.notifiedDecryptFail.get(pnDigits) || 0;
            if (now - lastNotice > 60 * 60_000) {
              s.notifiedDecryptFail.set(pnDigits, now);
              try {
                const targetForSend = jid.endsWith('@lid')
                  ? jid
                  : `${pnDigits}@s.whatsapp.net`;
                await sendAndCache(phone, targetForSend, {
                  text: '📵 לא הצלחנו לקרוא את ההודעה האחרונה שלך עקב תקלת הצפנה זמנית. אנא שלח שוב את קוד הנסיעה. תודה!',
                });
                logger.warn({ phone, driver_phone: pnDigits }, 'decryption_notice_sent_to_driver');
              } catch (err) {
                logger.error({ phone, driver_phone: pnDigits, err: err?.message }, 'decryption_notice_send_failed');
              }
            }
            // Notify the dispatcher app via webhook even though we have no
            // plaintext — at least they'll see "someone tried to reach you".
            try {
              await fetch(WEBHOOK_URL, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-region': 'eu-central-1',
                  ...(WEBHOOK_SECRET ? { 'x-bridge-secret': WEBHOOK_SECRET } : {}),
                },
                body: JSON.stringify({
                  station_phone: phone,
                  driver_phone: pnDigits,
                  text: '[הודעה לא פוענחה]',
                  wa_message_id: m.key?.id || null,
                  direction: 'incoming',
                  decryption_failed: true,
                }),
              });
              logger.warn({ phone, driver_phone: pnDigits }, 'decryption_notice_forwarded_to_app');
            } catch (err) {
              logger.error({ phone, err: err?.message }, 'decryption_notice_forward_failed');
            }
          }
        }
        // The retry request is Baileys' own (one per message, counted) — a
        // second one from here, with keys forced in, spent prekeys twice.
        if (cur.count >= 3) s.inboundDecryptFails.delete(jid);
      }
      return;
    }

    if (!m.message) return;
    // The words, read through the wrappers (disappearing messages, view-once,
    // captioned document, edit) — before 2026-12-03 a wrapped one was dropped
    // here without a line.
    const text = messageWords(m.message);
    if (!text.trim()) {
      noteNoText(s, 'private_no_text', jid, m);
      return;
    }

    // Successful decrypt — clear failure counter for this peer.
    s.inboundDecryptFails.delete(jid);
    if (!replay) markInbound(s, true, m.key?.id);

    // The inter-arm heartbeat proved the ear works — that was its whole job;
    // the webhook and the app never see it (HEARTBEAT, 2026-11-03). By the
    // words alone: the sender may arrive under its @lid, not its number.
    if (String(text).trim() === HEARTBEAT.text) {
      logger.info({ phone, from: jid }, 'heartbeat_received');
      return;
    }

    // The message the driver quoted, if any. A private "ת" on a swipe-reply
    // of the ride's post names the ride without a code — the webhook reads
    // quoted_text to find it.
    // Read from whatever shape his WhatsApp sent the quote in (quoted.js).
    const quotedPost = quotedOf(m.message);
    const quotedText = quotedPost.text;
    const quoted = quotedText
      ? { quoted_text: String(quotedText).slice(0, 4000), quoted_wa_message_id: quotedPost.id }
      : {};

        // WhatsApp often returns @lid (linked-id) instead of @s.whatsapp.net.
        // Try EVERY known Baileys field for the real phone (PN).
        let digits = extractRealPhoneDigits(phone, m);
        // Nothing on the message itself: WhatsApp's own map of LIDs to
        // numbers (Baileys 7 LIDMappingStore) — never our own number.
        if (!digits && jid.endsWith('@lid')) {
          try {
            const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid);
            const pnDigits = String(pn || '').split('@')[0].split(':')[0].replace(/\D/g, '');
            if (pnDigits && pnDigits !== phone) {
              digits = pnDigits;
              logger.info({ phone, jid, driver_phone: digits }, 'lid_resolved_by_mapping');
            }
          } catch (err) {
            logger.warn({ phone, jid, err: err?.message }, 'lid_mapping_lookup_failed');
          }
        }
        const looksLikePhone =
          digits.length >= 9 && digits.length <= 13 &&
          (digits.startsWith('972') || digits.startsWith('0') || digits.length <= 11);

        // No phone resolvable from the JID — but we still have plaintext.
        // Forward to webhook as a LID-only request so the dispatcher at least
        // sees that a driver tried to take the ride.
        if (!looksLikePhone) {
          logger.warn(
            {
              phone,
              jid,
              senderPn: m.key?.senderPn || null,
              participantPn: m.key?.participantPn || null,
              remoteJidAlt: m.key?.remoteJidAlt || null,
              participantAlt: m.key?.participantAlt || null,
              keyFields: m.key ? Object.keys(m.key) : null,
              msgId: m.key?.id,
              text: String(text).slice(0, 200),
            },
            'lid_phone_resolution_failed'
          );
          if (WEBHOOK_URL) {
            try {
              const resp = await fetch(WEBHOOK_URL, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-region': 'eu-central-1',
                  ...(WEBHOOK_SECRET ? { 'x-bridge-secret': WEBHOOK_SECRET } : {}),
                },
                body: JSON.stringify({
                  station_phone: phone,
                  driver_lid: jid,
                  text: String(text),
                  wa_message_id: m.key?.id || null,
                  direction: 'incoming',
                  ...quoted,
                }),
              });
              const respText = await resp.text().catch(() => '');
              if (track) track.status = resp.status;
              logger.info(
                { phone, jid, msgId: m.key?.id, status: resp.status, body: respText.slice(0, 300) },
                'lid_only_forwarded'
              );
            } catch (err) {
              if (track) track.retry = true;
              logger.error({ phone, err: err?.message }, 'lid_only_forward_failed');
            }
          }
          return;
        }
        // If we DID resolve a real phone alongside an @lid jid, persist the
        // mapping for future messages that may not carry senderPn.
        if (jid.endsWith('@lid') && digits) rememberLidPhone(phone, jid, digits);
        // Remember which JID flavor (@lid vs @s.whatsapp.net) this peer used,
        // so we can reply via the same JID and avoid forking the Signal session.
        rememberInboundJid(phone, digits, jid);
        const payload = {
          station_phone: phone,
          driver_phone: digits,
          text: String(text),
          wa_message_id: m.key?.id || null,
          direction: 'incoming',
          ...quoted,
          // The message's own time (s) and, when WhatsApp held it, for how long: a
          // request that comes an hour late can be told apart (2026-12-02).
          timestamp: Math.round(messageTimeMs(m) / 1000) || undefined,
          ...(held ? { held: true, held_sec: Math.max(0, Math.round((Date.now() - messageTimeMs(m)) / 1000)) } : {}),
        };
        try {
          logger.info({ phone, jid, driver_phone: digits, msgId: m.key?.id }, 'webhook_forward_attempt');
          const resp = await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-region': 'eu-central-1',
              ...(WEBHOOK_SECRET ? { 'x-bridge-secret': WEBHOOK_SECRET } : {}),
            },
            body: JSON.stringify(payload),
          });
          const respText = await resp.text().catch(() => '');
          if (track) track.status = resp.status;
          logger.info(
            { phone, jid, driver_phone: digits, status: resp.status, body: respText.slice(0, 300), ...(replay ? { replay: true } : {}) },
            'webhook_forward_result'
          );
        } catch (err) {
          if (track) track.retry = true;
          logger.error({ phone, err: err?.message }, 'webhook forward failed');
        }
  }

  // A private message to the payments number: its words, and an image with
  // its file (a payment screenshot), to PAYMENT_PROOF_URL.
  const PROOF_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
  async function forwardPaymentInbound(m) {
    if (!PAYMENT_PROOF_URL || !m?.key?.id || !m.message || m.key.fromMe) return;
    const jid = m.key.remoteJid || '';
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid.startsWith('status@')) return;
    const inner = chatSyncInner(m.message);
    const doc = inner?.documentMessage;
    const image = inner?.imageMessage || (doc && /^image\//.test(String(doc.mimetype || '')) ? doc : null);
    const text = inner?.conversation || inner?.extendedTextMessage?.text || image?.caption || '';
    if (!image && !String(text).trim()) return;
    const peer = extractRealPhoneDigits(phone, m);
    const body = {
      session_phone: phone,
      ...(peer ? { sender_phone: peer } : { sender_lid: jid }),
      wa_message_id: m.key.id,
      text: String(text || '').slice(0, 4000),
    };
    let media = null;
    if (image && !(Number(image.fileLength || 0) > PROOF_IMAGE_MAX_BYTES)) {
      try {
        const buffer = await Promise.race([
          downloadMediaMessage(m, 'buffer', {}, { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('image_download_timeout')), 20_000)),
        ]);
        if (buffer && buffer.length && buffer.length <= PROOF_IMAGE_MAX_BYTES) {
          media = {
            kind: 'image',
            mime: String(image.mimetype || 'image/jpeg').slice(0, 100),
            data_base64: Buffer.from(buffer).toString('base64'),
          };
        }
      } catch (err) {
        logger.warn({ phone, msgId: m.key.id, err: err?.message }, 'payment_image_download_failed');
      }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), media ? 60_000 : 15_000);
    try {
      const resp = await fetch(PAYMENT_PROOF_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-region': 'eu-central-1',
          ...(WEBHOOK_SECRET ? { 'x-bridge-secret': WEBHOOK_SECRET } : {}),
        },
        body: JSON.stringify(media ? { ...body, media } : body),
        signal: ctrl.signal,
      });
      logger.info({ phone, msgId: m.key.id, status: resp.status, image: !!media }, 'payment_inbound_forwarded');
    } catch (err) {
      logger.error({ phone, msgId: m.key.id, err: err?.message }, 'payment_inbound_forward_failed');
    } finally {
      clearTimeout(timer);
    }
  }

  // The history WhatsApp hands over on pairing — recorded, never answered.
  sock.ev.on('messaging-history.set', (h) => {
    try {
      syncHistoryMessages(h?.messages);
    } catch (err) {
      logger.warn({ phone, err: err?.message }, 'history_sync_failed');
    }
  });

  // A group that changed is read again on its next message (sendGroupMeta).
  sock.ev.on('group-participants.update', (u) => dropSendGroup(s, u?.id));
  sock.ev.on('groups.update', (list) => { for (const g of list || []) dropSendGroup(s, g?.id); });
  sock.ev.on('groups.upsert', (list) => { for (const g of list || []) dropSendGroup(s, g?.id); });

  // One message on its way, with the journal around it (inbox.js): written
  // before it is handled; closed when the server answered for it or it was
  // passed over; left open — to be tried again — when the way failed.
  async function tracked(kind, m, run, errorLine) {
    const inbox = s.inbox || null;
    const k = inbox && inboxKind(m) === kind ? inbox.note(m, messageTimeMs(m)) : null;
    const track = { ack: !!k };
    try {
      await run(track);
    } catch (err) {
      logger.error({ phone, err: err?.message, msgId: m?.key?.id }, errorLine);
      if (k) inbox.failed(k);
      return;
    }
    if (!k || track.handed) return;
    const outcome = track.retry ? null : track.status != null ? outcomeOf(track.status) : 'skip';
    if (outcome) inbox.done(k, outcome); else inbox.failed(k);
  }
  // An open message, tried again by this socket (inboxTick).
  s.inboxReplay = (e) => (e.kind === 'p'
    ? tracked('p', e.m, (track) => forwardInbound(e.m, { held: true, track, replay: true }), 'inbox replay private error')
    : tracked('g', e.m, (track) => forwardGroupInbound(e.m, e.at, { track, replay: true }), 'inbox replay group error'));

  sock.ev.on('messages.upsert', async (ev) => {
    // Heard anything at all (even a message that will not decrypt): the
    // supervisor's silence watchdog compares the numbers by it (server.js).
    const heard = (ev?.messages || []).filter((m) => m && !m.key?.fromMe).length;
    if (heard) {
      s.inboundEvents = (s.inboundEvents || 0) + heard;
      s.lastInboundEventAt = Date.now();
    }
    if (purposeOf(phone) === 'payments') {
      if (ev.type !== 'notify') return;
      for (const m of ev.messages || []) {
        try {
          await forwardPaymentInbound(m);
        } catch (err) {
          logger.error({ phone, err: err?.message }, 'payment_inbound handler error');
        }
      }
      return;
    }
    // The chat sync also sees 'append': what this bridge itself sent.
    if (ev.type === 'notify' || ev.type === 'append') {
      for (const m of ev.messages || []) {
        // A group post this number sent — from this bridge or from another
        // device or system linked to the same WhatsApp — logged, nothing else,
        // so a publishing pace can be measured (Michael, 2026-10-21).
        try {
          logOwnGroupPost(m, ev.type);
        } catch { /* a log line only */ }
        try {
          syncChatMessage(m);
        } catch (err) {
          logger.error({ phone, err: err?.message }, 'chat_sync handler error');
        }
      }
    }
    // What WhatsApp held while this number was not hearing comes as 'append'
    // (Baileys: node.attrs.offline). A private message of the last 30 minutes
    // is passed on like a live one: "ת #4SAZ" sent at 01:52 reached the number
    // at 02:08 and the bot never answered it (Michael, 2026-10-22). Older
    // ones, and the number's own messages, are not.
    if (ev.type === 'append') {
      for (const m of ev.messages || []) {
        const verdict = heldPrivateVerdict(m);
        if (verdict === 'too_old') {
          logger.warn({ phone, msgId: m.key?.id, jid: m.key?.remoteJid, ageSec: Math.round((Date.now() - messageTimeMs(m)) / 1000) }, 'offline_private_too_old');
        }
        if (verdict !== 'pass') continue;
        logger.info({ phone, msgId: m.key?.id, ageSec: Math.round((Date.now() - messageTimeMs(m)) / 1000) }, 'offline_private_forwarded');
        await tracked('p', m, (track) => forwardInbound(m, { held: true, track }), 'offline private forward error');
      }
      return;
    }
    if (ev.type !== 'notify') return;
    // When WhatsApp hands this batch over (ms): the server measures the way
    // from the group to the driver's phone with it (2026-11-07, Michael:
    // «אחרי 3 שניות שראיתי כבר את ההודעה בבוט בטלגרם אז הגיע ההתראה»).
    const receivedMs = Date.now();
    // The group posts of a batch go out together: one after the other, a
    // busy minute queued every post behind the webhook call of the one before.
    const groupJobs = [];
    for (const m of ev.messages || []) {
      groupJobs.push(tracked('g', m, (track) => forwardGroupInbound(m, receivedMs, { track }), 'group_feed forward handler error'));
      await tracked('p', m, (track) => forwardInbound(m, { track }), 'messages.upsert handler error');
    }
    await Promise.all(groupJobs);
  });

  // -------------------------------------------------------------------------
  // Group-feed forwarder — POSTs incoming @g.us text messages to Lovable
  // Cloud's whatsapp-group-feed-inbound webhook. The webhook parses the
  // text with Hebrew ride heuristics and inserts matches into
  // user_whatsapp_feed_posts (shown in OpenRides).
  // -------------------------------------------------------------------------
  function logOwnGroupPost(m, kind) {
    if (!m?.key?.fromMe) return;
    const jid = m.key.remoteJid || '';
    if (!jid.endsWith('@g.us')) return;
    const msg = m.message || {};
    const text = msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || msg.videoMessage?.caption || '';
    logger.info(
      {
        phone,
        jid,
        msgId: m.key.id || null,
        sentAt: Number(m.messageTimestamp) || null,
        kind,
        viaThisBridge: !!(m.key.id && outgoingCache.get(phone)?.has(m.key.id)),
        text: String(text).replace(/\s+/g, ' ').slice(0, 60),
      },
      'group_own_sent',
    );
  }

  async function forwardGroupInbound(m, receivedMs = Date.now(), { track = null, replay = false } = {}) {
    if (!m || m.key?.fromMe) return;
    if (purposeOf(phone)) return;
    const jid = m.key?.remoteJid || '';
    if (!jid || !jid.endsWith('@g.us')) return;

    // Loud, unconditional log for every GROUP inbound we see, so we can tell
    // the difference between "WhatsApp never delivered it", "we received but
    // couldn't decrypt", and "we received but webhook URL is missing".
    logger.info(
      {
        phone,
        jid,
        msgId: m.key?.id,
        participant: m.key?.participant || m.participant || null,
        senderPn: m.key?.senderPn || null,
        addressingMode: m.key?.addressingMode || null,
        hasMessage: !!m.message,
        stub: m.messageStubType || null,
        group_feed_webhook_configured: !!GROUP_FEED_WEBHOOK_URL,
      },
      'group_feed_raw_received'
    );

    if (!GROUP_FEED_WEBHOOK_URL) return;

    // ---- Group decryption-failure detection -----------------------------
    const stub = m.messageStubType;
    const isCiphertextFail = stub === 2 || (m && !m.message && m.key?.id);
    if (isCiphertextFail) {
      const participant = m.key?.participant || m.participant || '';
      const senderPnRaw = m.key?.senderPn || m.senderPn || '';
      logger.warn(
        {
          phone, jid, msgId: m.key?.id, stub,
          participant: participant || null,
          senderPn: senderPnRaw || null,
          addressingMode: m.key?.addressingMode || null,
          // Why: Baileys' own words for it ("Message absent from node", "No session found…").
          reason: typeof m.messageStubParameters?.[0] === 'string' ? m.messageStubParameters[0].slice(0, 80) : null,
        },
        'group_feed_decryption_failed'
      );
      // A group message we could not read is normal in busy groups (a
      // sender key not received yet). Baileys asks the sender again by
      // itself. Forcing sessions with the sender and uploading 30 prekeys
      // every 5 minutes on these (as until 2026-10-15) is what broke the
      // number's keys — see the private path above.
      return;
    }

    if (!m.message) return;
    if (!replay) markInbound(s, false, m.key?.id);
    if (!replay) s.restricted?.read(jid);

    // The words, read through the wrappers. 2026-12-03: a driver's "ת" to our
    // post in a group with disappearing messages came as ephemeralMessage and
    // was dropped here without a line — the request never reached the app.
    const text = messageWords(m.message);
    if (!text.trim()) {
      noteNoText(s, 'group_feed_no_text', jid, m);
      return;
    }

    // Group subject (cached briefly to avoid spamming groupMetadata).
    let groupName = null;
    try {
      const meta = await getCachedGroupMetadata(sock, jid);
      groupName = meta?.subject || null;
    } catch (_) { /* non-fatal */ }

    const participant = m.key?.participant || m.participant || '';
    const realPhone = extractRealPhoneDigits(phone, m);
    // Learn the LID↔PN mapping whenever WhatsApp handed us both, so the next
    // message from the same participant that arrives LID-only still resolves
    // to a real number (group take replies depend on it).
    if (realPhone && participant.endsWith('@lid')) {
      rememberLidPhone(phone, participant, realPhone);
    }
    // Unchanged on purpose: sender_phone is the ride FEED's identity for this
    // poster, not just the take-reply's. Nulling it for @lid participants (an
    // @lid's digits really are an internal id, not a number) would disable the
    // feed's per-sender dedupe in whatsapp-group-feed-inbound and permanently
    // grey out "בקש בפרטי" in OpenRides — and it is not needed: the edge
    // function's take path already recognises LID digits and routes them down
    // the driver_lid path instead of treating them as a phone.
    const senderPhone = realPhone ||
      (participant.split('@')[0] || '').replace(/\D/g, '') || null;

    // Quoted message (driver tags a ride post in the group with "ת"/"ת5"/etc.).
    // The Lovable edge function uses these fields to link the reply to a ride
    // and open a private DM with the driver — same flow as a wa.me click.
    // Read from whatever shape his WhatsApp sent the quote in (quoted.js): the
    // id goes on even when the quoted post's words cannot be read — the server
    // then knows he answered a post, and whose (2026-11-15).
    const quotedPost = quotedOf(m.message);
    const quoted_text = quotedPost.text ? String(quotedPost.text).slice(0, 4000) : null;
    const quoted_wa_message_id = quotedPost.id;

    const payload = {
      station_phone: phone, // session phone = end-user's phone
      wa_group_jid: jid,
      group_name: groupName,
      sender_jid: participant || null,
      sender_name: m.pushName || null,
      sender_phone: senderPhone,
      wa_message_id: m.key?.id || null,
      text,
      quoted_text,
      quoted_wa_message_id,
      timestamp: typeof m.messageTimestamp === 'number'
        ? m.messageTimestamp
        : Number(m.messageTimestamp || 0) || undefined,
      // The bridge's own clock: when WhatsApp handed the message over, and
      // when it left for the server (the server logs the way, feed_timing).
      bridge_received_ms: receivedMs,
      bridge_sent_ms: Date.now(),
    };

    // A backlog after a reconnect (12.11.2026 16:50: ~3,000 held messages at
    // once) sent every message to the server at the same moment and choked it
    // (504 idle timeouts for 8 minutes). Now at most GROUP_FORWARD_LIMIT go at
    // a time and the rest wait their turn — every message still goes, one call
    // each; a 5xx or a network error is tried once more after a short pause.
    if (GROUP_FEED_PACK && typeof process.send === 'function' && process.connected) {
      try {
        // With the journal on the supervisor says what became of it (inboxAck).
        process.send({ t: 'group_feed', payload, ...(track?.ack ? { ack: true } : {}) });
        if (track) track.handed = true;
        return;
      } catch (_) { /* the supervisor is gone: this number sends it itself, below */ }
    }
    await groupForwardSlot(async () => {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          // Stamped when it really leaves (after its turn in the line), and the
          // wait in the line said apart — the server's feed_timing shows both.
          if (attempt === 1) payload.bridge_queue_ms = Date.now() - payload.bridge_sent_ms;
          payload.bridge_sent_ms = Date.now();
          if (groupForwardQueue.length > 200 && Date.now() - groupForwardWarnAt > 30_000) {
            groupForwardWarnAt = Date.now();
            logger.warn({ phone, queued: groupForwardQueue.length, busy: groupForwardBusy, limit: GROUP_FORWARD_LIMIT }, 'group_forward_backlog');
          }
          const resp = await fetch(GROUP_FEED_WEBHOOK_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-region': 'eu-central-1',
              ...(GROUP_FEED_WEBHOOK_SECRET ? { 'X-Webhook-Secret': GROUP_FEED_WEBHOOK_SECRET } : {}),
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(60_000),
          });
          const respText = await resp.text().catch(() => '');
          logger.info(
            { phone, jid, msgId: m.key?.id, status: resp.status, body: respText.slice(0, 200), attempt, queued: groupForwardQueue.length },
            'group_feed_forward_result',
          );
          if (track) track.status = resp.status;
          if (resp.status < 500 || attempt === 2) return;
        } catch (err) {
          logger.error({ phone, jid, err: err?.message, attempt }, 'group_feed forward failed');
          if (attempt === 2) { if (track) track.retry = true; return; }
        }
        await new Promise((r) => setTimeout(r, 3_000));
      }
    });
  }

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, isNewLogin, qr } = u;

    // The official Baileys docs say the correct moment to request a pairing
    // code is when the `qr` field is emitted on `connection.update` and
    // `creds.registered` is false. Calling it earlier (e.g. on `connecting`)
    // races the WA handshake and is the root cause of "428 Connection
    // Terminated" right after the code is issued.
    if (qr && !sock.authState?.creds?.registered) {
      s.pairingReady = true;
    }

    if (connection === 'open' || isNewLogin) {
      setStatus(s, 'connected', { lastError: null, pairingCode: null });
      // Reset reconnect attempt counter on every successful open.
      s.reconnectAttempts = 0;
      // The version it connected with is the one to fall back on (waVersion.js).
      try { noteGoodVersion(WA_VERSION_FILE, version); } catch (err) { logger.warn({ phone, err: err?.message }, 'wa_version_note_failed'); }
      // Not "מחובר/ת" to the drivers (markOffline).
      void markOffline(sock, phone);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const msg = lastDisconnect?.error?.message || 'connection closed';

      if (code === DisconnectReason.loggedOut || code === 401) {
        // WA refused the device. Wipe auth so the next /pair starts clean.
        // The dead socket is let go too: kept in s.sock, a later /pair saw it
        // "registered" and answered alreadyConnected instead of a new code.
        await destroySocket(s);
        await wipeAuth(phone);
        setStatus(s, 'logged_out', { lastError: `${code}: ${msg}` });
      } else if (
        s.status === 'connected' ||
        s.status === 'connecting' ||
        // Auto-restored creds — keep retrying instead of bailing to "failed".
        sock.authState?.creds?.registered
      ) {
        // Lost an (already-paired) session — reconnect with bounded backoff
        // instead of a single setTimeout shot. Without this, one transient
        // network blip leaves the session stuck on `connecting` forever and
        // every /send returns 409 session_missing.
        const attempts = (s.reconnectAttempts || 0) + 1;
        s.reconnectAttempts = attempts;
        setStatus(s, 'connecting', { lastError: `${code ?? '?'}: ${msg}` });
        await destroySocket(s);
        // 405: WhatsApp refuses the VERSION this number presented — remembered,
        // so the next try presents another one (waVersion.js).
        if (code === 405) {
          try {
            if (noteRejectedVersion(WA_VERSION_FILE, version)) logger.error({ phone, wa_web_version: version.join('.') }, 'wa_version_refused');
          } catch (err) { logger.warn({ phone, err: err?.message }, 'wa_version_note_failed'); }
        }
        if (attempts > QUICK_RECONNECTS) {
          // After ~10 minutes of failed tries it is said clearly ("failed") — and,
          // since 2026-12-06, the number is NOT left for dead: it tries again every
          // two minutes, then every ten. Before, try 21 was the last, and all four
          // numbers stayed down for hours over a fault that was not theirs.
          // 403: WhatsApp forbids the account itself — that one is left as it was.
          setStatus(s, 'failed', {
            lastError: `reconnect gave up after ${attempts} attempts: ${msg}`,
          });
          // A number that was never paired (a pairing left in the middle, a
          // mistyped number) has nothing to come back to: it stops here too.
          if (code === 403 || !sock.authState?.creds?.registered) { s.reconnectAttempts = 0; return; }
        }
        // Exponential-ish backoff: 2s, 4s, 8s, 16s, 30s cap.
        // The first try at once (was 2 s) when the socket that closed had been up
        // for a while: a number that publishes is back in a second or two. A
        // socket that closed right after it opened, and the tries after the
        // first, back off as before.
        const wasStable = Date.now() - (s.health?.since || 0) > 60_000;
        const delay = reconnectDelayMs(attempts, wasStable);
        logger.warn({ phone, attempts, delayMs: delay, code, msg }, 'reconnect_scheduled');
        s.reconnectTimer = setTimeout(() => {
          s.reconnectTimer = null;
          if (s.sock) return; // a /pair built it meanwhile
          createSocket(phone).catch((err) => {
            logger.error({ phone, err: err?.message }, 'reconnect_createSocket_failed');
          });
        }, delay);
      } else {
        // Half-pair drop (typical 428 Connection Terminated). Surface the
        // exact code/message so the client can show a useful explanation
        // instead of a generic "failed".
        setStatus(s, 'failed', { lastError: `${code ?? '?'}: ${msg}` });
        // Drop the dead socket so the next /pair builds a fresh one
        // instead of reusing a half-closed handle.
        await destroySocket(s);
      }

      s.pairingReady = false;
    }
  });


  // -------------------------------------------------------------------------
  // Self-heal "Waiting for this message" — when WA sends repeated retry
  // receipts for outgoing messages to the same JID, the Signal session is
  // out of sync. Force a fresh prekey fetch via assertSessions(force=true)
  // so the NEXT outgoing message rebuilds the session and unsticks the
  // recipient (existing stuck messages remain stuck — only future ones heal).
  // -------------------------------------------------------------------------
  if (!s.retryCounters) s.retryCounters = new Map(); // jid -> { count, ts }
  sock.ev.on('messages.update', async (updates) => {
    for (const u of updates || []) {
      try {
        syncChatStatus(u);
        // If WA re-delivered a previously failed inbound message after our
        // retry/assertSessions, the update carries a decrypted `message`.
        // Forward it to the webhook just like a fresh upsert.
        if (!u?.key?.fromMe && u?.update?.message) {
          const rebuilt = {
            key: u.key,
            message: u.update.message,
            messageTimestamp: u.update.messageTimestamp,
            pushName: u.update.pushName,
          };
          try {
            await forwardInbound(rebuilt);
          } catch (err) {
            logger.error({ phone, err: err?.message }, 'inbound_update_forward failed');
          }
          try {
            await forwardGroupInbound(rebuilt);
          } catch (err) {
            logger.error({ phone, err: err?.message }, 'group_feed_update_forward failed');
          }
        }

        const stub = u?.update?.messageStubType;
        const isRetry =
          stub === 2 /* CIPHERTEXT */ ||
          u?.update?.status === 0 /* ERROR */ ||
          (u?.update?.messageStubParameters || []).some?.((x) =>
            String(x || '').toLowerCase().includes('retry')
          );
        if (!isRetry) continue;
        const jid = u?.key?.remoteJid;
        if (!jid || jid.endsWith('@g.us')) continue;
        logger.warn({ phone, jid, msgId: u?.key?.id, stub, status: u?.update?.status }, 'retry_detected');
        const now = Date.now();
        const cur = s.retryCounters.get(jid) || { count: 0, ts: now };
        if (now - cur.ts > 60_000) { cur.count = 0; cur.ts = now; }
        cur.count += 1;
        s.retryCounters.set(jid, cur);
        if (cur.count >= 2) {
          logger.warn({ phone, jid, count: cur.count }, 'assertSessions_forced');
          try {
            await sock.assertSessions([jid], true);
          } catch (err) {
            logger.error({ phone, jid, err: err?.message }, 'assertSessions failed');
          }
          s.retryCounters.delete(jid);
        }
      } catch (err) {
        logger.error({ phone, err: err?.message }, 'messages.update handler error');
      }
    }
  });

  // Bad-acks / phash errors arrive as message-receipt.update too. These are
  // strong signals that the recipient could not decrypt — bump the same
  // retry counter so we converge to assertSessions.
  // His phone's receipt for a private answer of ours (raw: Baileys hands it on as a status
  // of the driver's chat, without saying which of our devices sent it).
  if (OWN_PRIVATE_WATCH) sock.ws.on('CB:receipt', (node) => {
    try {
      if (!s.ownWatch) return;
      for (const id of ownPhonePrivateReceipt(node, sock.authState?.creds?.me)) s.ownWatch.delivered(id);
    } catch (_) { /* a watch never stops a receipt */ }
  });
  // His own devices' raw receipts for our group posts, device by device (makeOwnTrace, 2026-11-25):
  // Baileys' message-receipt.update names the user only, so his computer's receipt looked like his phone's.
  if (OWN_TRACE) sock.ws.on('CB:receipt', (node) => {
    try {
      const a = node?.attrs || {};
      if (!String(a.from || '').endsWith('@g.us') || !a.participant) return;
      if (!isOwnParticipant(a.participant, sock.authState?.creds?.me)) return;
      const kids = Array.isArray(node.content) ? node.content : [];
      const list = kids.find((c) => c?.tag === 'list');
      const retry = kids.find((c) => c?.tag === 'retry');
      const ids = [a.id, ...(Array.isArray(list?.content) ? list.content : []).map((c) => c?.attrs?.id)].filter(Boolean);
      for (const id of ids) ownTraceOf(s).receipt(id, a.participant, a.type, retry?.attrs?.count);
    } catch (_) { /* a trace never stops a receipt */ }
  });

  sock.ev.on('message-receipt.update', async (receipts) => {
    for (const r of receipts || []) {
      try {
        const recv = r?.receipt;
        const type = String(recv?.type || '').toLowerCase();
        const jid = r?.key?.remoteJid;
        // A receipt from one of our own devices for a group post of ours: it reached his phone (makeOwnWatch).
        if (jid && jid.endsWith('@g.us')) {
          if (s.ownWatch && r?.key?.id && isOwnParticipant(recv?.userJid, sock.authState?.creds?.me)) s.ownWatch.delivered(r.key.id);
          continue;
        }
        if (!jid) continue;
        const isBad = type === 'retry' || type === 'error' || !!recv?.error || !!recv?.phash;
        if (!isBad) continue;
        logger.warn({ phone, jid, msgId: r?.key?.id, type }, 'bad_ack_detected');
        const now = Date.now();
        const cur = s.retryCounters.get(jid) || { count: 0, ts: now };
        if (now - cur.ts > 60_000) { cur.count = 0; cur.ts = now; }
        cur.count += 1;
        s.retryCounters.set(jid, cur);
        if (cur.count >= 2) {
          try { await sock.assertSessions([jid], true); } catch (_) { /* ignore */ }
          s.retryCounters.delete(jid);
        }
      } catch (err) {
        logger.error({ phone, err: err?.message }, 'message-receipt.update handler error');
      }
    }
  });

  return s;
}

/**
 * Wait until Baileys is ready to accept `requestPairingCode`, then ask for
 * the code. Concurrent callers for the same phone share the same promise.
 */
async function pair(phone, { forceReset } = {}) {
  const s = ensureSession(phone);

  if (s.pairingPromise) return s.pairingPromise;

  s.pairingPromise = (async () => {
    if (!s.sock || forceReset) {
      await createSocket(phone, { forceReset });
    }

    // Already authenticated — short-circuit. The status is the socket's own
    // ('connected' only once WhatsApp opened it).
    if (s.sock?.authState?.creds?.registered) {
      return { alreadyConnected: true, status: s.status === 'connected' ? 'connected' : 'connecting' };
    }

    // Wait up to 15s for the socket to become pairing-ready.
    const deadline = Date.now() + 15_000;
    while (!s.pairingReady && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      if (s.status === 'failed' || s.status === 'logged_out') {
        throw new Error(`socket failed before pairing ready: ${s.lastError}`);
      }
    }
    if (!s.pairingReady) throw new Error('socket never became pairing-ready');

    const code = await s.sock.requestPairingCode(phone);
    if (!code) throw new Error('Baileys returned empty pairing code');

    // WhatsApp pairing codes are valid for ~3 minutes.
    const expiresAt = new Date(Date.now() + 3 * 60_000).toISOString();
    setStatus(s, 'pairing_code_ready', {
      pairingCode: code,
      codeExpiresAt: expiresAt,
      lastError: null,
    });

    return {
      pairingCode: code,
      codeExpiresAt: expiresAt,
      status: 'pairing_code_ready',
    };
  })();

  try {
    return await s.pairingPromise;
  } finally {
    s.pairingPromise = null;
  }
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

// The routes below are the bridge's HTTP endpoints for one number. They run in
// this number's own process (worker.js) — the HTTP server itself lives in
// server.js, which hands each request to the process of the number it names
// (2026-11-10: one stuck number had frozen every number, all in one process).
// `app` is a small table, not express: runRoute() calls a handler with the
// request's body/query/params and returns what it answered.
/** How long the devices of a group's members are kept (retryMode.js makeTtlCache). */
const DEVICES_TTL_MS = Number(process.env.DEVICES_TTL_MIN || 60) * 60_000;
/** How long a group post waits for a reconnecting number before it is refused. */
// Well under the server's own 20-s wait for /send: a send it gave up on is
// never tried again (it may have gone out), so the wait and the send together
// must end before that.
const SEND_READY_WAIT_MS = Number(process.env.SEND_READY_WAIT_MS || 8_000);
const routeTable = new Map(); // 'POST /send' -> handler
const app = {
  get: (p, h) => { routeTable.set(`GET ${p}`, h); },
  post: (p, h) => { routeTable.set(`POST ${p}`, h); },
  delete: (p, h) => { routeTable.set(`DELETE ${p}`, h); },
};

app.post('/pair', async (req, res) => {
  const phone = String(req.body?.phone || req.body?.session || req.body?.phoneNumber || '').replace(/\D/g, '');
  const forceReset = !!req.body?.forceReset;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  // A station's pairing names no purpose — and clears one left from before.
  const purpose = PURPOSES.has(String(req.body?.purpose || '')) ? String(req.body.purpose) : null;
  try {
    await setPurpose(phone, purpose);
    const result = await pair(phone, { forceReset });
    res.json({ ok: true, phone, ...result });
  } catch (e) {
    logger.error({ phone, err: e?.message }, 'pair failed');
    res.status(500).json({ ok: false, error: e?.message || String(e), stage: 'pair' });
  }
});

async function logoutHandler(req, res) {
  const phone = String(req.params.phone || req.query.session || req.body?.session || '').replace(/\D/g, '');
  if (!phone) return res.status(400).json({ error: 'phone required' });
  const s = sessions.get(phone);
  // Was WhatsApp told? Only a connected number can tell it: its device is then
  // removed from the phone and its keys are dead.
  let told = false;
  if (s) {
    const wasConnected = s.status === 'connected' && !!s.sock;
    try { await s.sock?.logout?.(); told = wasConnected; } catch (_) { /* ignore */ }
    await destroySocket(s);
  }
  // Not told (the number was down): its device is still linked and its keys are
  // still good — put aside for the /pair that follows, and put back if that
  // pairing cannot begin (keptPairing.js). 2026-12-06: this logout deleted the
  // station number's keys while the bridge could not reach WhatsApp at all.
  let kept = false;
  if (told) dropKept(AUTH_ROOT, phone);
  else kept = keepPairing(AUTH_ROOT, phone);
  if (!kept) await wipeAuth(phone);
  await setPurpose(phone, null);
  sessions.delete(phone);
  res.json({ ok: true, phone, told, kept });
}

app.post('/logout', logoutHandler);
app.post('/session/:phone/logout', logoutHandler);
app.delete('/session/:phone', logoutHandler);
app.post('/reset', logoutHandler);

app.post('/send', async (req, res) => {
  const { jid, text, session, noTyping } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  if (!phone || !jid || !text) return res.status(400).json({ error: 'jid, text, session required' });
  let s = sessions.get(phone);
  // A group post that meets a reconnecting number waits for it (a reconnect
  // is a second or two) and goes out the moment the socket is up; refused, it
  // waited for the server's next try (Michael, 2026-11-12: no 15-second wait).
  // A number that is logged out or was never started is refused at once, as before.
  if (s && s.status === 'connecting' && String(jid).endsWith('@g.us')) {
    const waitStart = Date.now();
    const up = await waitUntil(() => sessions.get(phone)?.status === 'connected', { waitMs: SEND_READY_WAIT_MS });
    logger.info({ phone, jid: String(jid), waitedMs: Date.now() - waitStart, up }, 'send_waited_for_socket');
    s = sessions.get(phone);
  }
  if (!s || s.status !== 'connected') {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  try {
    // A group this number cannot read (restricted.js): the post asks the drivers
    // to answer in private — an answer in the group never reaches the bridge.
    const restricted = !!RESTRICTED_NOTE && String(jid).endsWith('@g.us') && s.restricted?.is(String(jid)) === true;
    const body = restricted ? withRestrictedNote(text, RESTRICTED_NOTE) : String(text);
    const out = await sendAndCache(phone, String(jid), { text: body }, { noTyping: noTyping === true });
    if (restricted) logger.info({ phone, jid: String(jid), msgId: out.id }, 'send_restricted_note');
    res.json({ ok: true, id: out.id, jid: out.jid, ...(restricted ? { restricted: true } : {}) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Delete, for everyone, a message this number sent (Michael, 2026-10-20: a ride passed
// on after "מעביר" goes back to the driver who answered late — the details sent to the
// next driver are deleted when he has not answered yet; the app's
// supabase/functions/_shared/lateReclaim.ts).
//
// Body: { session, jid, id }
app.post('/delete', async (req, res) => {
  const { jid, id, session } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  if (!phone || !jid || !id) return res.status(400).json({ error: 'jid, id, session required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  const targetJid = String(jid);
  try {
    await s.sock.sendMessage(targetJid, { delete: { remoteJid: targetJid, fromMe: true, id: String(id) } });
    logger.info({ phone, jid: targetJid, msgId: String(id) }, 'delete_ok');
    res.json({ ok: true });
  } catch (e) {
    logger.error({ phone, jid: targetJid, err: e?.message }, 'delete_failed');
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Edit, for everyone, a text message this number sent — WhatsApp allows it for 15
// minutes (Michael, 2026-10-28: a ride's driver replaced after "ס" — «במקרה של עריכה
// בהחלפת נהג תערוך את המי קיבל»; the app's supabase/functions/who-got-report).
//
// Body: { session, jid, id, text }
app.post('/edit', async (req, res) => {
  const { jid, id, text, session } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  if (!phone || !jid || !id || !text) return res.status(400).json({ error: 'jid, id, text, session required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  const targetJid = String(jid);
  try {
    const restricted = !!RESTRICTED_NOTE && targetJid.endsWith('@g.us') && s.restricted?.is(targetJid) === true;
    const sent = await s.sock.sendMessage(targetJid, {
      text: restricted ? withRestrictedNote(text, RESTRICTED_NOTE) : String(text),
      edit: { remoteJid: targetJid, fromMe: true, id: String(id) },
    });
    if (sent?.key?.id && sent?.message) rememberOutgoing(phone, sent.key.id, sent.message, targetJid);
    void markOffline(s.sock, phone);
    logger.info({ phone, jid: targetJid, msgId: String(id) }, 'edit_ok');
    res.json({ ok: true });
  } catch (e) {
    logger.error({ phone, jid: targetJid, err: e?.message }, 'edit_failed');
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// A mark (emoji) on a message in a private chat, from the app's WhatsApp chat
// (Michael, 2026-11-18: «לעשות למבקש מהווצאפ לייק על תגובה»). An empty emoji
// takes the mark off. fromMe: the message was sent by this number.
//
// Body: { session, jid, id, fromMe, emoji }
app.post('/react', async (req, res) => {
  const { jid, id, fromMe, emoji, session } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  if (!phone || !jid || !id) return res.status(400).json({ error: 'jid, id, session required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  const targetJid = String(jid);
  try {
    await s.sock.sendMessage(targetJid, {
      react: { text: String(emoji || '').slice(0, 16), key: { remoteJid: targetJid, fromMe: fromMe === true, id: String(id) } },
    });
    void markOffline(s.sock, phone);
    logger.info({ phone, jid: targetJid, msgId: String(id) }, 'react_ok');
    res.json({ ok: true });
  } catch (e) {
    logger.error({ phone, jid: targetJid, err: e?.message }, 'react_failed');
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Send a text message that QUOTES (tags) an existing message — used for
// replying inside a group to a specific feed post.
//
// Body: { session, jid, text, quoted: { id, participant, text } | null }
// When `quoted` is null the call degrades to a plain send.
app.post('/send-reply', async (req, res) => {
  const { jid, text, session, quoted, mentions, noTyping } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  if (!phone || !jid || !text) return res.status(400).json({ error: 'jid, text, session required' });
  // A tag in the text ("@972… שלח בפרטי!"): WhatsApp renders it only with the jids named here.
  const mentioned = Array.isArray(mentions) ? mentions.map((m) => String(m)).filter(Boolean) : [];
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  const targetJid = String(jid);
  try {
    if (quoted && quoted.id) {
      const quotedMsg = {
        key: {
          id: String(quoted.id),
          fromMe: false,
          // The chat the quoted message really lives in: a private "ת" quotes
          // the GROUP's post — named here, the quote is real and a tap jumps
          // to the group (Michael, 2026-11-03: the system's quote was «חסום
          // כאילו זה לא תיוג אמיתי»). Without quoted.jid — the chat we send
          // into, as before.
          remoteJid: quoted.jid ? String(quoted.jid) : targetJid,
          ...(quoted.participant ? { participant: String(quoted.participant) } : {}),
        },
        message: { conversation: String(quoted.text || '') },
      };
      // A quoted answer is personal — "מקליד/ה…" first, in a group too (typingBefore)
      // — except a driver's ride request (noTyping), which goes out at once.
      const typed = noTyping === true ? s.sock : await typingBefore(s.sock, phone, targetJid, String(text), true);
      if (!typed) return res.status(409).json({ error: 'session_missing', status: 'reconnecting' });
      const sent = await typed.sendMessage(
        targetJid,
        { text: String(text), ...(mentioned.length ? { mentions: mentioned } : {}) },
        { quoted: quotedMsg },
      );
      const finalId = sent?.key?.id || null;
      if (finalId && sent?.message) rememberOutgoing(phone, finalId, sent.message, targetJid);
      void markOffline(typed, phone);
      logger.info({ phone, jid: targetJid, msgId: finalId, quotedId: quoted.id }, 'send_reply_ok');
      return res.json({ ok: true, id: finalId, jid: targetJid });
    }
    // No quote — plain send via cache path.
    const out = await sendAndCache(phone, targetJid, { text: String(text) }, { noTyping: noTyping === true });
    res.json({ ok: true, id: out.id, jid: out.jid });
  } catch (e) {
    logger.error({ phone, jid: targetJid, err: e?.message }, 'send_reply_failed');
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});


// The driver's WhatsApp profile picture, for the requester cards (Michael,
// 2026-11-08). A photo his privacy settings hide from us (or a driver with no
// photo) comes back as url null — never an error. A LID-era account may only
// answer by its @lid face, so the PN query is followed by a LID one (from the
// learned lidToPhone map, else a live onWhatsApp lookup). `attempts` says what
// WhatsApp answered to each try, so a wrong null can be told from a real "no photo".
//
// 2026-11-29 (pictureGate.js): it IS called in bursts — the app asks every
// number for each picture, ~45 in half a minute — and WhatsApp leaves some
// unanswered. A read waits 4 s (the app listens 3.5), silence is ok:false
// "no_answer" and is not asked again by LID, and a number that keeps getting
// silence rests from pictures for two minutes (429 "pictures_resting").
//
// Body: { session, phone }
app.post('/profile-pic', async (req, res) => {
  const { session, phone: target } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  const digits = String(target || '').replace(/\D/g, '');
  if (!phone || !digits) return res.status(400).json({ error: 'session and phone required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  const out = await readPicture({
    digits,
    gate: pictureGateOf(s),
    ask: (jid) => s.sock.profilePictureUrl(jid, 'image', PICTURE.timeoutMs),
    findLid: async () => {
      // His LID, as this session learned it from his messages.
      for (const [k, v] of lidToPhone) {
        if (k.startsWith(`${phone}:`) && String(v?.phone ?? '').replace(/\D/g, '') === digits) return { lid: k.slice(phone.length + 1) };
      }
      try {
        const r = await s.sock.onWhatsApp(digits);
        const hit = Array.isArray(r) ? r[0] : null;
        const lid = (hit && (hit.lid || (String(hit.jid || '').endsWith('@lid') ? hit.jid : null))) || null;
        return { lid, attempt: hit ? { onWhatsApp: { exists: hit.exists ?? null, jid: hit.jid ?? null, lid: hit.lid ?? null } } : null };
      } catch (e) {
        return { lid: null, attempt: { onWhatsApp: { err: e?.message || String(e) } } };
      }
    },
  });
  res.status(out.code).json(out.body);
});

// A group's invite link, when this number is one of the group's admins —
// WhatsApp hands the link to admins only, and it is the one way to open a
// group from outside the app (the feed's "לקבוצה" button). Michael, 2026-11-14:
// «לאט לאט שיתחברו עוד ועוד מספרים שהמערכת תאסוף קישורים». The server asks, a
// few groups an hour for a number; nothing here loops over groups.
// Not an admin (any more): a plain answer { code: null, reason: 'not_admin' }.
const GROUP_INVITE_TIMEOUT_MS = 15_000;
app.post('/group-invite', async (req, res) => {
  const { session, jid } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  const group = String(jid || '');
  if (!phone || !/^[0-9-]+@g\.us$/.test(group)) return res.status(400).json({ error: 'session and group jid required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  try {
    const code = await Promise.race([
      s.sock.groupInviteCode(group),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), GROUP_INVITE_TIMEOUT_MS)),
    ]);
    const clean = /^[A-Za-z0-9]{10,40}$/.test(String(code || '')) ? String(code) : null;
    res.json({ ok: true, code: clean, url: clean ? `https://chat.whatsapp.com/${clean}` : null, ...(clean ? {} : { reason: 'no_code' }) });
  } catch (e) {
    const status = Number(e?.data ?? e?.output?.statusCode ?? 0);
    const msg = e?.message || String(e);
    if (status === 401 || status === 403 || /not-authorized|forbidden/i.test(msg)) {
      return res.json({ ok: true, code: null, url: null, reason: 'not_admin' });
    }
    logger.warn({ phone, jid: group, err: msg, status }, 'group_invite_failed');
    res.status(msg === 'timeout' ? 504 : 500).json({ ok: false, error: msg });
  }
});

// Force-rebuild the Signal session for a specific peer JID. Use this when
// the recipient is stuck on "Waiting for this message" — assertSessions(true)
// fetches a fresh prekey bundle so the next sendMessage uses a new session.
app.post('/reset-peer', async (req, res) => {
  const { session, jid, text } = req.body || {};
  const phone = String(session || '').replace(/\D/g, '');
  if (!phone || !jid) return res.status(400).json({ error: 'session and jid required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  // For a manual peer reset we deliberately ignore the LID/PN preference and
  // force @s.whatsapp.net — that's the JID flavor the user typed in the UI.
  let targetJid = String(jid);
  if (!targetJid.includes('@')) {
    targetJid = `${targetJid.replace(/\D/g, '')}@s.whatsapp.net`;
  }
  try {
    await s.sock.assertSessions([targetJid], true);
    let sentId = null;
    if (text && String(text).trim()) {
      const out = await sendAndCache(phone, targetJid, { text: String(text) });
      sentId = out.id;
    }
    res.json({ ok: true, jid: targetJid, sentId });
  } catch (e) {
    logger.error({ phone, jid: targetJid, err: e?.message }, 'reset-peer failed');
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// The groups this number cannot read (restricted.js): which, since when, how
// many messages came empty. No socket call — the map the number keeps.
app.get('/restricted-groups', async (req, res) => {
  const phone = String(req.query.session || req.query.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).json({ error: 'session required' });
  const s = sessions.get(phone);
  if (!s) return res.status(409).json({ error: 'session_missing', status: 'not_started' });
  const groups = (s.restricted?.list() || []).map((g) => ({ ...g, name: groupMetaCache.get(g.jid)?.meta?.subject || null }));
  res.json({ ok: true, build: BRIDGE_BUILD, note: RESTRICTED_NOTE || null, total: groups.length, groups });
});

// List all WhatsApp groups the connected session participates in.
// Read-only operation — does not mutate any session state.
app.get('/groups', async (req, res) => {
  const phone = String(req.query.session || req.query.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).json({ error: 'session required' });
  const s = sessions.get(phone);
  if (!s || s.status !== 'connected' || !s.sock) {
    return res.status(409).json({ error: 'session_missing', status: s?.status ?? 'not_started' });
  }
  try {
    const all = await s.sock.groupFetchAllParticipating();
    const includeParticipants = String(req.query.include || '').includes('participants');
    // Groups handed over without members: asked for alone (fillMissingMembers).
    const fill = includeParticipants ? await fillMissingMembers(s, all) : { filled: 0, missing: 0 };
    // After the fill, so the members it read serve the sends too.
    keepSendGroups(s, all);
    let totalWithParticipants = 0;
    let sampleParticipantId = null;
    // Digits-only form of the session phone for admin matching below.
    const ownDigits = String(phone).replace(/\D/g, '');
    const groups = Object.values(all || {}).map((g) => {
      const out = {
        jid: g.id,
        name: g.subject || '',
        participants: Array.isArray(g.participants) ? g.participants.length : null,
        size: typeof g.size === 'number'
          ? g.size
          : Array.isArray(g.participants) ? g.participants.length : null,
        announce: !!g.announce,
        isSessionAdmin: false,
        // A group this number cannot read (restricted.js): answers in it never arrive.
        restricted: s.restricted?.is(g.id) === true,
      };
      if (Array.isArray(g.participants)) {
        for (const p of g.participants) {
          if (!p || !p.admin) continue; // 'admin' | 'superadmin'
          const raw = [p.id, p.jid, p.phoneNumber, p.phone_number, p.pn, p.lid]
            .filter((x) => typeof x === 'string' && x.length > 0);
          for (const v of raw) {
            const head = v.split('@')[0].split(':')[0].replace(/\D/g, '');
            if (head && head === ownDigits) { out.isSessionAdmin = true; break; }
          }
          if (out.isSessionAdmin) break;
        }
      }
      if (includeParticipants && Array.isArray(g.participants)) {
        // Extract every plausible identifier per participant. Different
        // Baileys versions / LID rollouts populate different fields:
        //   p.id              — JID (phone@s.whatsapp.net or <lid>@lid)
        //   p.jid             — sometimes set instead of id
        //   p.phoneNumber     — explicit PN when LID is in use
        //   p.lid             — explicit LID alongside id=PN
        // We collect digits-only forms of all of them so the caller can match
        // by phone regardless of which field carries the real number.
        const ids = new Set();
        for (const p of g.participants) {
          if (!p) continue;
          const raw = [p.id, p.jid, p.phoneNumber, p.phone_number, p.pn, p.lid]
            .filter((x) => typeof x === 'string' && x.length > 0);
          for (const v of raw) {
            const head = v.split('@')[0].split(':')[0].replace(/\D/g, '');
            if (head) ids.add(head);
          }
        }
        out.participantIds = [...ids];
        if (out.participantIds.length > 0) {
          totalWithParticipants += 1;
          if (!sampleParticipantId) sampleParticipantId = out.participantIds[0];
        }
      }
      return out;
    });
    res.json({
      ok: true,
      build: BRIDGE_BUILD,
      participantsIncluded: includeParticipants,
      membersFilled: fill.filled,
      membersStillMissing: Math.max(0, fill.missing - MEMBERS_FILL.perCall),
      totalGroups: groups.length,
      restrictedGroups: groups.filter((g) => g.restricted).length,
      totalWithParticipants,
      sampleParticipantId,
      groups,
    });
  } catch (e) {
    logger.error({ phone, err: e?.message }, 'groups fetch failed');
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Debug-only: simulate a private inbound message hitting our webhook, without
// involving WhatsApp/Baileys at all. Lets us isolate "is the webhook path
// itself working" from "is Baileys decrypting the driver's message".
// Protected by API_KEY (the global middleware enforces this).
// ---------------------------------------------------------------------------
// Auto-restore: on boot, scan persistent auth dir and re-create sockets for
// any phone that has registered creds. This keeps sessions alive across
// Railway restarts/redeploys without requiring the user to re-pair.
// ---------------------------------------------------------------------------
async function restoreSessionsOnBoot() {
  const baseDir = path.join(AUTH_ROOT, 'auth');
  let entries = [];
  try {
    entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
  } catch (err) {
    logger.info({ baseDir, err: err?.message }, 'no auth dir to restore');
    return;
  }
  const phones = entries
    .filter((e) => e.isDirectory() && /^\d{6,}$/.test(e.name))
    .map((e) => e.name);

  logger.info({ count: phones.length, phones }, 'auto-restore start');

  for (const phone of phones) {
    try {
      const credsPath = path.join(baseDir, phone, 'creds.json');
      const raw = await fs.promises.readFile(credsPath, 'utf8').catch(() => null);
      if (!raw) continue;
      const creds = JSON.parse(raw);
      if (!creds?.registered) continue;
      await createSocket(phone);
      logger.info({ phone }, 'auto-restored session');
    } catch (err) {
      logger.error({ phone, err: err?.message }, 'auto-restore failed');
    }
  }
}

// ---------------------------------------------------------------------------
// The process's side (worker.js, or server.js with BRIDGE_ISOLATION=off)
// ---------------------------------------------------------------------------

let statusSink = null;
let eventSink = null;
/** Told the number whenever its status changes. */
export function onStatusChange(fn) { statusSink = fn; }
/** Told of what the supervisor reports (e.g. a stuck socket restarted here). */
export function onSessionEvent(fn) { eventSink = fn; }
function emitEvent(event, fields) {
  try { eventSink?.(event, fields); } catch (_) { /* a report only */ }
}

/**
 * Runs one of the routes above for a request the HTTP server handed over and
 * returns what it answered: { code, body }.
 */
export async function runRoute(key, { body = {}, query = {}, params = {} } = {}) {
  const handler = routeTable.get(key);
  if (!handler) return { code: 404, body: { error: 'not_found' } };
  let code = 200;
  let out;
  let answered = false;
  const res = {
    status(c) { code = c; return res; },
    json(b) { out = b; answered = true; return res; },
  };
  const req = { body: body || {}, query: query || {}, params: params || {} };
  try {
    await handler(req, res);
  } catch (e) {
    if (!answered) return { code: 500, body: { ok: false, error: e?.message || String(e) } };
  }
  if (!answered) return { code: 500, body: { ok: false, error: 'no_response' } };
  return { code, body: out };
}

/** What the HTTP server says of this number (/status, /health, /diag) and what the watchdog reads. */
export function snapshotOf(phone) {
  const s = sessions.get(phone);
  if (!s) return null;
  const now = Date.now();
  const h = s.health;
  let lidMappingCount = 0;
  for (const k of lidToPhone.keys()) if (k.startsWith(`${phone}:`)) lidMappingCount += 1;
  return {
    phone: s.phone,
    status: s.status,
    lastError: s.lastError,
    codeExpiresAt: s.codeExpiresAt,
    lastUpdate: s.lastUpdate,
    health: healthOf(s),
    retrySkipped: s.retrySkipped || {},
    // The retry patch: is Baileys patched, the mode, resends and 479s by who asked,
    // LID questions spared, group posts that carried the key to a whole group.
    retry: {
      patched: RETRY_PATCHED,
      mode: { ...retryMode },
      groupPerMinute: retryRules.group.perMinute,
      refused: s.refusedStat ? { ...s.refusedStat, on: forgetRefused } : null,
      ownAnswered: s.retryOwnAnswered || 0,
      ownKey: s.ownKeyStat ? { ...s.ownKeyStat, on: OWN_KEY_EVERY_POST && forgetRefused } : { posts: 0, forgotten: 0, on: OWN_KEY_EVERY_POST && forgetRefused },
      heal: s.healer ? { ...s.healer.stats(), on: HEAL_REFUSED && forgetRefused, skippedOld: s.healSkippedOld || 0, batch: HEAL_BATCH, gapMs: HEAL_GAP_MS } : null,
      // Who asks for a group post again: on his member's cached device list or not (2026-11-24).
      askers: s.askerProbe ? { ...s.askerProbe.stats(), devicesTtlMin: DEVICES_TTL_MS / 60_000, postKeys: postKeys.stats() } : null,
      // Members whose identity or devices changed, forgotten in every group (2026-11-24).
      changed: s.changedMembers ? { ...s.changedMembers.stats(), on: CHANGED_MEMBERS } : { on: CHANGED_MEMBERS },
      // His own phone: posts that got no receipt from it in 20 s, sent again to it alone (2026-11-24).
      ownWatch: s.ownWatch ? { ...s.ownWatch.stats(), on: OWN_PHONE_WATCH, privateOn: OWN_PRIVATE_WATCH } : { on: OWN_PHONE_WATCH, privateOn: OWN_PRIVATE_WATCH },
      // His own phone, post by post: listed / keyed under which name, raw receipts per device (2026-11-25).
      ownTrace: s.ownTrace ? { ...s.ownTrace.stats(), on: OWN_TRACE } : { on: OWN_TRACE },
      // Which questions to WhatsApp go unanswered (2026-11-28).
      queries: s.queryTrace ? s.queryTrace.stats() : null,
      // Groups handed over without members: given kept ones, or read alone on a post (2026-11-30).
      sendGroups: { ...(s.sendGroupsStat || {}), alone: s.aloneReader ? s.aloneReader.stats() : null },
      // Picture reads: answered, unanswered, and the rests a silent number takes (2026-11-29).
      pictures: s.pictureGate ? s.pictureGate.stats() : null,
      undecryptable: { ...undecryptable.totals(), on: stopLoops },
      stats: s.retryStats?.totals() || null,
      lid: s.lidStat ? { ...s.lidStat, remembered: s.lidNone?.size || 0 } : null,
      groupKeys: { posts: groupKeys.posts, devices: groupKeys.devices, full: groupKeys.full },
      breaths: s.breathe?.pauses?.() || 0,
    },
    lidMappingCount,
    purpose: purposeOf(phone),
    inboundEvents: s.inboundEvents || 0,
    lastInboundEventAt: s.lastInboundEventAt || 0,
    // Statuses (stories) acknowledged at the door, unread (2026-12-02).
    statusIgnored: s.statusIgnored || 0,
    statusAcked: s.statusAcked || 0,
    // Held group posts acknowledged undecrypted (staleBacklog.js).
    staleSkipped: s.backlog?.total() || 0,
    unknownAcked: s.unknownAcked || 0,
    // The inbox journal: what came, what the server answered for, what is open.
    inbox: s.inbox ? { mode: INBOX_MODE, ...s.inbox.stats() } : null,
    // Groups this number cannot read (restricted.js).
    restrictedGroups: s.restricted ? s.restricted.list() : [],
    socketSince: h?.since || 0,
    timeouts1m: (h?.timeouts || []).filter((t) => now - t <= STUCK_SOCKET.windowMs).length,
    stuckRestartAt: h?.stuckRestartAt || 0,
  };
}

export function sessionPhones() {
  return [...sessions.keys()];
}

/** The watchdog's restart of one number's socket — the usual reconnect builds a new one. */
export function restartSocket(phone, reason) {
  const s = sessions.get(phone);
  if (!s?.sock) return false;
  logger.warn({ phone, reason }, 'watchdog_socket_restart');
  try { s.sock.end(new Error(`watchdog: ${reason}`)); } catch (err) {
    logger.error({ phone, err: err?.message }, 'watchdog_socket_restart_failed');
    return false;
  }
  return true;
}

/** This number's socket back, as on boot — only when its creds are registered. */
export async function restoreSession(phone) {
  const credsPath = path.join(AUTH_ROOT, 'auth', phone, 'creds.json');
  const raw = await fs.promises.readFile(credsPath, 'utf8').catch(() => null);
  if (!raw) return false;
  const creds = JSON.parse(raw);
  if (!creds?.registered) return false;
  await createSocket(phone);
  logger.info({ phone }, 'auto-restored session');
  return true;
}

/** Before the process ends: the sent-messages cache to disk, the sockets closed. */
export async function shutdownSessions() {
  for (const s of sessions.values()) {
    try { await saveOutgoingCache(s.phone); } catch (_) { /* best effort */ }
    try { await destroySocket(s); } catch (_) { /* best effort */ }
  }
}

export { loadPurposes, restoreSessionsOnBoot, logger, BRIDGE_BUILD, BAILEYS_PKG_VERSION };
