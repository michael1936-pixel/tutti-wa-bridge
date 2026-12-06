// =============================================================================
// What WhatsApp held for a number while it was away, and nobody will read.
//
// 2026-12-06: WhatsApp refused the numbers for four hours (waVersion.js). When
// 055-929-4244 came back at 09:47 UTC it forwarded no group message until
// 10:40. It was not stuck: it was decrypting everything its groups had said in
// those four hours — about 26,000 posts, one after the other, ~8 a second
// (connect_frames_summary: heard 796 → 5,545 in ten minutes) — and the bridge
// drops every one of them, because a group post that comes as "held"
// (offline → 'append') is never passed on (session.js, messages.upsert). The
// private messages people sent meanwhile waited in the same line (one came 46
// minutes old), the posts of the hour after came 45 minutes late, and the
// number was called deaf and restarted in the middle of it.
//
// A held group post older than a few minutes is now answered with a plain ack
// before anything is decrypted (baileysPatch.js BACKLOG_EDITS) — the same way
// a status is. Kept as before, so nothing about the keys changes:
//   * a stanza that carries a key for us (an <enc> that is not skmsg — the
//     sender's key comes as pkmsg/msg beside the post);
//   * the number's own posts from its other devices (group_own_sent);
//   * a stanza with nothing to decrypt (<unavailable>: restricted.js reads it);
//   * the last minutes before the number came back — a restart for a deploy
//     behaves exactly as it did.
// A sender whose chain moved on while we skipped is read from where he is now
// (the group cipher steps forward); one we cannot read fails once on his next
// post and is asked again, as always.
// =============================================================================

export const STALE_DEFAULT_MIN = 3;

/** STALE_GROUP_SKIP_MIN → ms; `off` or 0 → 0 (nothing is skipped). */
export function staleSkipMs(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === 'off' || text === '0') return 0;
  const n = Number(text);
  return (text !== '' && Number.isFinite(n) && n > 0 ? n : STALE_DEFAULT_MIN) * 60_000;
}

/**
 * Is this stanza a held group post too old to matter, with nothing but the
 * post itself in it? Pure; anything unexpected → false (the stock way).
 */
export function staleGroupMessage(node, { now = Date.now(), maxAgeMs = 0, isOwn = () => false } = {}) {
  if (!(maxAgeMs > 0) || !node || node.tag !== 'message') return false;
  const attrs = node.attrs || {};
  if (attrs.offline == null) return false;
  if (typeof attrs.from !== 'string' || !attrs.from.endsWith('@g.us')) return false;
  const t = Number(attrs.t);
  if (!Number.isFinite(t) || t <= 0) return false;
  if (now - t * 1000 <= maxAgeMs) return false;
  if (!attrs.participant || isOwn(attrs.participant)) return false;
  if (!Array.isArray(node.content)) return false;
  let posts = 0;
  for (const child of node.content) {
    if (!child || typeof child !== 'object') continue;
    if (child.tag === 'unavailable') return false;
    if (child.tag !== 'enc') continue;
    if (child.attrs?.type !== 'skmsg') return false;
    posts += 1;
  }
  return posts > 0;
}

/** How many were skipped since the last line, and how old they were. */
export function makeBacklogTally({ now = Date.now } = {}) {
  let total = 0;
  let open = null;
  return {
    note(ageSec) {
      const t = now();
      total += 1;
      if (!open) open = { skipped: 0, firstAt: t, lastAt: t, oldestAgeSec: ageSec, newestAgeSec: ageSec };
      open.skipped += 1;
      open.lastAt = t;
      if (ageSec > open.oldestAgeSec) open.oldestAgeSec = ageSec;
      if (ageSec < open.newestAgeSec) open.newestAgeSec = ageSec;
    },
    /** → null when nothing new, else the count since the last take. */
    take() {
      if (!open) return null;
      const { firstAt, lastAt, ...rest } = open;
      open = null;
      return { ...rest, tookMs: lastAt - firstAt, total };
    },
    total: () => total,
  };
}
