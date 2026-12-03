// =============================================================================
// The groups this number cannot read (2026-12-04).
//
// A group whose admins turned on WhatsApp's "צ'אט מוגבל" hands this bridge its
// messages with nothing in them: <unavailable type="sender_drop"> where the
// encrypted words should be — every sender's phone leaves this connection out.
// The number still posts there and its own phone still reads; only the bridge
// is deaf to that group. 972559294244 was deaf to three groups for a day at
// least and nothing said so: a driver's "ת" there never reached anyone.
//
// This keeps the map — which groups, since when, how many messages — so the
// number can say it (/groups, /restricted-groups, the snapshot, a log line when
// a group enters or leaves the map) and so a post to such a group can ask the
// drivers to answer in private, where the bridge does hear.
//
// It is NOT worked around: the setting is the group admins' own.
//
// Pure: no Baileys, no socket, no file (test/restricted.test.js).
// =============================================================================

export const RESTRICTED_DEFAULTS = {
  minDrops: 3,                  // this many empty messages, and the group is on the map
  readsToClear: 5,              // this many readable ones in a row, and it is off again
  forgetMs: 3 * 24 * 3_600_000, // nothing came from it for this long: forgotten
};

/** The kind of empty message that marks a restricted group (session.js, contentlessOf). */
export const RESTRICTED_KIND = 'sender_drop';

export function makeRestricted({
  now = Date.now,
  rules = RESTRICTED_DEFAULTS,
  saved = null,                 // what toJSON() gave before the restart
  onChange = () => {},          // (event: 'restricted' | 'readable', entry)
} = {}) {
  const groups = new Map();     // jid -> { since, last, drops, readsInRow, senders:Set, on }

  if (saved && typeof saved === 'object') {
    for (const [jid, e] of Object.entries(saved.groups || {})) {
      if (!jid.endsWith('@g.us') || !e) continue;
      groups.set(jid, {
        since: Number(e.since) || now(), last: Number(e.last) || now(), drops: Number(e.drops) || rules.minDrops,
        readsInRow: 0, senders: new Set(), senderCount: Number(e.senders) || 0, on: true,
      });
    }
  }

  const view = (jid, e) => ({ jid, since: e.since, last: e.last, drops: e.drops, senders: Math.max(e.senders.size, e.senderCount || 0) });

  /** An empty message (sender_drop) came from this group. → true when the group just entered the map. */
  function drop(jid, sender = '') {
    if (!String(jid || '').endsWith('@g.us')) return false;
    const t = now();
    let e = groups.get(jid);
    if (!e) { e = { since: t, last: t, drops: 0, readsInRow: 0, senders: new Set(), senderCount: 0, on: false }; groups.set(jid, e); }
    e.last = t;
    e.drops++;
    e.readsInRow = 0;
    if (sender && e.senders.size < 500) e.senders.add(String(sender));
    if (!e.on && e.drops >= rules.minDrops) {
      e.on = true;
      onChange('restricted', view(jid, e));
      return true;
    }
    return false;
  }

  /** A readable message came from this group. → true when the group just left the map. */
  function read(jid) {
    const e = groups.get(jid);
    if (!e) return false;
    e.readsInRow++;
    if (e.readsInRow < rules.readsToClear) return false;
    groups.delete(jid);
    if (e.on) { onChange('readable', view(jid, e)); return true; }
    return false;
  }

  /** Groups nothing came from for a long time are forgotten (the number left, the group died). */
  function sweep() {
    const t = now();
    let gone = 0;
    for (const [jid, e] of groups) if (t - e.last > rules.forgetMs) { groups.delete(jid); gone++; }
    return gone;
  }

  const is = (jid) => groups.get(jid)?.on === true;
  const list = () => [...groups].filter(([, e]) => e.on).map(([jid, e]) => view(jid, e)).sort((a, b) => b.drops - a.drops);
  const toJSON = () => ({ groups: Object.fromEntries(list().map((g) => [g.jid, { since: g.since, last: g.last, drops: g.drops, senders: g.senders }])) });

  return { drop, read, is, list, sweep, toJSON, size: () => list().length };
}

/**
 * The line a post to a restricted group ends with. RESTRICTED_NOTE: "off" — no
 * line; any other text — that text; unset — the one below.
 */
export const RESTRICTED_NOTE_DEFAULT = '🔒 בקבוצה זו אין לנו אפשרות לראות תגובות.\nלבקשה: לחיצה ארוכה על ההודעה ← «תשובה באופן פרטי» ← ת';
export function restrictedNote(env = process.env) {
  const v = env.RESTRICTED_NOTE;
  if (v == null || String(v).trim() === '') return RESTRICTED_NOTE_DEFAULT;
  return String(v).trim().toLowerCase() === 'off' ? '' : String(v);
}

/** The post as it goes to a restricted group: with the line, once. */
export function withRestrictedNote(text, note) {
  const body = String(text ?? '');
  if (!note || body.includes(note)) return body;
  return `${body.replace(/\s+$/, '')}\n\n${note}`;
}
