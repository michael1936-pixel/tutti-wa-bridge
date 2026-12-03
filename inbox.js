// =============================================================================
// The inbox journal (2026-12-03, Michael: «חייב פתרון אמיתי ולא פלסטר»).
//
// WhatsApp hands a message over ONCE. Until now it then lived only in this
// process's memory, with one try at the server: a fault in the code (8 minutes
// of "msg is not defined" on 2026-12-03), a network error, a 5xx, or a deploy in
// the middle — and the driver's request was gone, with nobody to ask again.
//
// Now a message is WRITTEN to the volume before anything is done with it, and
// closed only when the server answered for it (or it was passed over for a
// reason that is written down). What is still open is tried again: after a
// failure, with a pause that grows; after a restart, everything the process
// before left open. The server takes a message id once (wa_inbound_seen, and
// the group feed's "first"), so a second delivery changes nothing there.
//
// On disk: <dir>/<YYYYMMDDHHmm>.jsonl (a file per ten minutes), a line per event —
//   {"t":"in","k":"<jid>|<id>","kind":"p"|"g","at":ms,"ts":ms,"m":{...}}
//   {"t":"done","k":"<jid>|<id>","at":ms,"o":"sent:200"|"skip"|"expired"|...}
// A file is deleted an hour after its last line (Michael, 2026-12-03: «תקצר
// לשעה») — so a message is tried again for an hour, not longer. In memory: only what is open, and
// where its line lies (file, position, length) — never the message itself.
//
// Pure of WhatsApp: no Baileys, no socket (test/inbox.test.js).
// =============================================================================

import fs from 'fs';
import path from 'path';

export const INBOX_DEFAULTS = {
  retainMs: 3_600_000,          // a file is kept this long after its last line
  maxAgeMs: 3_600_000,          // a message that came longer ago than this is not sent any more
  lostAckMs: 15 * 60_000,       // handed on and never answered for: tried again
  // The pause before each further try. A private request has a driver waiting.
  privateRetryMs: [5_000, 20_000, 60_000, 120_000, 300_000],
  groupRetryMs: [30_000, 120_000, 300_000],
};

/** 'off' | 'record' (written and counted, nothing sent again) | 'on'. */
export function inboxMode(env = process.env) {
  const v = String(env.INBOX_JOURNAL || 'off').trim().toLowerCase();
  return v === 'on' || v === 'record' ? v : 'off';
}

export const inboxKey = (m) => `${m?.key?.remoteJid || ''}|${m?.key?.id || ''}`;

/** 'p' a driver's private message, 'g' a group's, null what the journal does not keep. */
export function inboxKind(m) {
  if (!m || !m.message || !m.key?.id || m.key.fromMe) return null;
  const jid = String(m.key.remoteJid || '');
  if (!jid || jid.startsWith('status@') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return null;
  return jid.endsWith('@g.us') ? 'g' : 'p';
}

// A file per ten minutes, named by when it starts. (The first night's files were
// a file per hour, <YYYYMMDDHH>: read and deleted by the same rule.)
const SLOT_MS = 10 * 60_000;
const hourName = (ms) => new Date(Math.floor(ms / SLOT_MS) * SLOT_MS).toISOString().slice(0, 16).replace(/[-T:]/g, '') + '.jsonl';
const hourOfName = (name) => {
  const x = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})?\.jsonl$/.exec(name);
  return x ? Date.UTC(+x[1], +x[2] - 1, +x[3], +x[4], +(x[5] || 0)) : NaN;
};
/** When the file's last line could have been written. */
const endOfName = (name) => hourOfName(name) + (/^\d{12}\./.test(name) ? SLOT_MS : 3_600_000);

// A message as a line: bytes as base64, no picture previews (they are most of
// a media message's weight and nothing here reads them).
function lineReplacer(key, value) {
  if (key === 'jpegThumbnail' || key === 'thumbnail') return undefined;
  if (value && typeof value === 'object') {
    if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data).toString('base64');
    if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  }
  return value;
}

/** The message as it is kept: its own time as plain seconds (a protobuf Long does not survive a file). */
export function inboxRecord(m, timeMs) {
  const sec = Math.round((timeMs || 0) / 1000);
  return { ...m, messageTimestamp: sec > 0 ? sec : undefined };
}

export function makeInbox({
  dir,
  now = Date.now,
  rules = INBOX_DEFAULTS,
  onError = () => {},
} = {}) {
  const open = new Map();           // key -> { kind, at, ts, file, pos, len, tries, nextAt, flying }
  const sizes = new Map();          // file -> bytes written so far
  const counts = { in: 0, sent: 0, refused: 0, skipped: 0, failed: 0, replayed: 0, expired: 0, lost: 0, writeErrors: 0 };
  let ready = false;

  const fileOf = (name) => path.join(dir, name);

  function append(name, obj) {
    const line = JSON.stringify(obj, lineReplacer) + '\n';
    const len = Buffer.byteLength(line);
    if (!sizes.has(name)) {
      let size = 0;
      try { size = fs.statSync(fileOf(name)).size; } catch (_) { /* a new hour */ }
      sizes.set(name, size);
    }
    const pos = sizes.get(name);
    fs.appendFileSync(fileOf(name), line);
    sizes.set(name, pos + len);
    return { file: name, pos, len };
  }

  /** What the process before left: every "in" with no "done" after it. */
  function load() {
    fs.mkdirSync(dir, { recursive: true });
    const t = now();
    const names = fs.readdirSync(dir).filter((n) => Number.isFinite(hourOfName(n))).sort();
    for (const name of names) {
      if (t - endOfName(name) > rules.retainMs) {
        try { fs.unlinkSync(fileOf(name)); } catch (_) { /* next time */ }
        continue;
      }
      let buf;
      try { buf = fs.readFileSync(fileOf(name)); } catch (err) { onError(err, 'read'); continue; }
      sizes.set(name, buf.length);
      let pos = 0;
      while (pos < buf.length) {
        let end = buf.indexOf(10, pos);
        if (end === -1) end = buf.length;       // a line cut by a crash: no newline
        const len = end - pos + 1;
        let rec = null;
        try { rec = JSON.parse(buf.toString('utf8', pos, end)); } catch (_) { /* a torn line */ }
        if (rec && rec.k) {
          if (rec.t === 'in') open.set(rec.k, { kind: rec.kind, at: rec.at, ts: rec.ts || rec.at, file: name, pos, len, tries: 0, nextAt: 0, flying: false, old: true });
          else if (rec.t === 'done') open.delete(rec.k);
        }
        pos = end + 1;
      }
      // A torn last line: the next append must start on a line of its own.
      if (buf.length && buf[buf.length - 1] !== 10) {
        try { fs.appendFileSync(fileOf(name), '\n'); sizes.set(name, buf.length + 1); } catch (_) { /* as it is */ }
      }
    }
    ready = true;
    return open.size;
  }

  /**
   * A message that just came: written before anything is done with it.
   * → its key, or null when the journal does not keep this message.
   */
  function note(m, timeMs) {
    const kind = inboxKind(m);
    if (!kind || !ready) return null;
    const k = inboxKey(m);
    const t = now();
    const prev = open.get(k);
    if (prev) { prev.flying = true; prev.flownAt = t; return k; }    // WhatsApp gave it again while it is open
    try {
      const where = append(hourName(t), { t: 'in', k, kind, at: t, ts: timeMs || t, m: inboxRecord(m, timeMs) });
      open.set(k, { kind, at: t, ts: timeMs || t, ...where, tries: 0, nextAt: 0, flying: true, flownAt: t });
      counts.in++;
      return k;
    } catch (err) {
      counts.writeErrors++;
      onError(err, 'write');
      return null;        // not written: handled as before the journal, once
    }
  }

  /** Closed: the server answered for it ('sent:200'), or it was passed over ('skip'). */
  function done(k, outcome) {
    const e = open.get(k);
    if (!e) return false;
    open.delete(k);
    if (String(outcome).startsWith('sent')) counts.sent++;
    else if (String(outcome).startsWith('refused')) counts.refused++;
    else if (outcome === 'expired') counts.expired++;
    else counts.skipped++;
    try { append(hourName(now()), { t: 'done', k, at: now(), o: outcome }); } catch (err) { counts.writeErrors++; onError(err, 'write'); }
    return true;
  }

  /** Not delivered (a fault in the code, a network error, a 5xx): it stays open and waits its pause. */
  function failed(k) {
    const e = open.get(k);
    if (!e) return false;
    const steps = e.kind === 'p' ? rules.privateRetryMs : rules.groupRetryMs;
    e.nextAt = now() + steps[Math.min(e.tries, steps.length - 1)];
    e.tries++;
    e.flying = false;
    counts.failed++;
    return true;
  }

  /**
   * What is to be tried again now, private ones first — each one read back from its
   * line. Too old ones are closed as 'expired'. The ones returned are marked as
   * on their way: they come back only through failed() or after `lostAckMs`.
   */
  function due(limit = 50) {
    const t = now();
    const out = [];
    const picked = [];
    for (const [k, e] of open) {
      if (t - e.at > rules.maxAgeMs) { done(k, 'expired'); continue; }
      if (e.flying) {
        if (t - (e.flownAt || e.at) < rules.lostAckMs) continue;
        counts.lost++;                       // handed on, never answered for
      } else if (e.nextAt > t) continue;
      picked.push([k, e]);
    }
    // A driver's private request before the groups; within each, the oldest first.
    picked.sort((a, b) => (a[1].kind === b[1].kind ? a[1].at - b[1].at : a[1].kind === 'p' ? -1 : 1));
    for (const [k, e] of picked.slice(0, limit)) {
      let rec = null;
      try {
        const fd = fs.openSync(fileOf(e.file), 'r');
        try {
          const buf = Buffer.alloc(e.len);
          fs.readSync(fd, buf, 0, e.len, e.pos);
          rec = JSON.parse(buf.toString('utf8'));
        } finally { fs.closeSync(fd); }
      } catch (err) { onError(err, 'read'); }
      if (!rec || rec.k !== k || !rec.m) { done(k, 'unreadable'); continue; }
      e.flying = true;
      e.flownAt = t;
      counts.replayed++;
      out.push({ k, kind: e.kind, at: e.at, tries: e.tries, old: !!e.old, m: rec.m });
    }
    return out;
  }

  /** How many would be tried again now (the 'record' mode says it and sends nothing). */
  function dueCount() {
    const t = now();
    let n = 0;
    for (const e of open.values()) {
      if (t - e.at > rules.maxAgeMs) continue;
      if (e.flying ? t - (e.flownAt || e.at) >= rules.lostAckMs : e.nextAt <= t) n++;
    }
    return n;
  }

  /** Files past their time are deleted; what was still open in them is closed as 'expired'. */
  function sweep() {
    const t = now();
    let removed = 0;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return 0; }
    for (const name of names) {
      const h = hourOfName(name);
      if (!Number.isFinite(h) || t - endOfName(name) <= rules.retainMs) continue;
      for (const [k, e] of open) if (e.file === name) { open.delete(k); counts.expired++; }
      try { fs.unlinkSync(fileOf(name)); sizes.delete(name); removed++; } catch (_) { /* next time */ }
    }
    return removed;
  }

  function stats() {
    const t = now();
    let oldest = 0;
    let waiting = 0;
    for (const e of open.values()) {
      if (!oldest || e.at < oldest) oldest = e.at;
      if (!e.flying) waiting++;
    }
    return { ...counts, open: open.size, waiting, oldestOpenSec: oldest ? Math.round((t - oldest) / 1000) : 0 };
  }

  return { load, note, done, failed, due, dueCount, sweep, stats, has: (k) => open.has(k) };
}

/** What the server's answer means for a message: closed ('sent:200', 'refused:400'), or null — to be tried again. */
export function outcomeOf(status) {
  const n = Number(status) || 0;
  if (n >= 200 && n < 400) return `sent:${n}`;
  if (!n || n === 408 || n === 429 || n >= 500) return null;
  return `refused:${n}`;
}
