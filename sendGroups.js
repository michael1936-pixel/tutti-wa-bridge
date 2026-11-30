// ---- A group handed over without its members is never sent to as it is (2026-11-30) ----
// Michael, 2026-11-30: «בהמתנה להודעה זו» on our own post again («למה זה שוב קורה?»).
// The read of all the number's groups (groupFetchAllParticipating) hands the big ones
// over with `participants: []` - 39 of 5623's 41 groups of 780 members and more. The
// send cache kept that empty list, Baileys took it as the group's members (it only asks
// "is it an array"), and the post left with no device list: the group's key went to
// nobody. All 20 such posts in the trace failed on the number's own phone
// (ownTrace `listed_none|key_none`). The group came right only when a member joined or
// left (the cache drops it then and Baileys asks for it alone).
//
// Now: an empty list is not a list. Such a group is read alone once (groupMetadata),
// its members are kept (the same keep /groups fills: s.memberCache, hours), and every
// later all-groups read that hands it over empty again gets the kept members. A group
// whose members change is dropped from both, so it is read again. Pure parts here.

/** A group's metadata with at least one member. */
export const hasMembers = (g) => Array.isArray(g?.participants) && g.participants.length > 0;

/**
 * The all-groups read as the send cache keeps it: a group handed over without members
 * gets the members kept for it (not older than ttlMs). → { map, empty, filled }
 * `empty` = handed over empty; `filled` = of them, given kept members.
 */
export function withKeptMembers(all, kept, { now = Date.now(), ttlMs = 6 * 60 * 60_000 } = {}) {
  const map = new Map();
  let empty = 0;
  let filled = 0;
  for (const [jid, g] of Object.entries(all || {})) {
    if (!g || hasMembers(g)) { map.set(jid, g); continue; }
    empty += 1;
    const k = kept?.get?.(jid);
    if (k && hasMembers(k) && now - k.at < ttlMs) {
      map.set(jid, { ...g, participants: k.participants, ...(k.addressingMode && !g.addressingMode ? { addressingMode: k.addressingMode } : {}) });
      filled += 1;
    } else map.set(jid, g);
  }
  return { map, empty, filled };
}

/**
 * One read of a group alone at a time: a second ask for the same group while the first
 * is out waits for it. `read(jid)` → metadata; a failure or a timeout gives undefined.
 */
export function makeAloneReader({ timeoutMs = 8_000 } = {}) {
  const out = new Map(); // jid -> promise
  const stat = { asked: 0, read: 0, empty: 0, failed: 0, waited: 0 };
  return {
    read(jid, read) {
      const going = out.get(jid);
      if (going) { stat.waited += 1; return going; }
      stat.asked += 1;
      let timer;
      const p = Promise.race([
        Promise.resolve().then(() => read(jid)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); timer.unref?.(); }),
      ]).then((meta) => {
        if (hasMembers(meta)) { stat.read += 1; return meta; }
        stat.empty += 1;
        return undefined;
      }).catch(() => { stat.failed += 1; return undefined; })
        .finally(() => { clearTimeout(timer); out.delete(jid); });
      out.set(jid, p);
      return p;
    },
    stats: () => ({ ...stat, out: out.size }),
  };
}
