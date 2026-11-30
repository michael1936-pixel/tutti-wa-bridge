import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasMembers, makeAloneReader, withKeptMembers } from '../sendGroups.js';

// 2026-11-30, Michael «למה זה שוב קורה?» / «כן, תבנה»: our 19:00 post of 5623 stood
// «בהמתנה להודעה זו». The all-groups read hands the big groups over with no members
// (39 of his 41 groups of 780+), the send cache kept the empty list, and the post left
// with no device list - the group's key went to nobody (ownTrace listed_none|key_none: 20
// posts, all failed on his own phone).

const session = readFileSync(new URL('../session.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const BIG = '972539236511-1567164800@g.us';
const members = (n) => Array.from({ length: n }, (_, i) => ({ id: `${1000 + i}@lid` }));

test('an empty list is not a list', () => {
  assert.equal(hasMembers({ participants: [] }), false);
  assert.equal(hasMembers({}), false);
  assert.equal(hasMembers(undefined), false);
  assert.equal(hasMembers({ participants: members(1) }), true);
});

test('a group handed over empty gets its kept members; one with members is left as it is', () => {
  const t = 1_000_000;
  const kept = new Map([[BIG, { participants: members(979), addressingMode: 'lid', at: t - 60_000 }]]);
  const all = { [BIG]: { id: BIG, subject: 'big', participants: [] }, 'small@g.us': { id: 'small@g.us', participants: members(7) } };
  const { map, empty, filled } = withKeptMembers(all, kept, { now: t });
  assert.equal(empty, 1);
  assert.equal(filled, 1);
  assert.equal(map.get(BIG).participants.length, 979);
  assert.equal(map.get(BIG).subject, 'big');
  assert.equal(map.get(BIG).addressingMode, 'lid');
  assert.equal(map.get('small@g.us'), all['small@g.us']);
});

test('nothing kept, or kept too long ago: it stays empty in the list - and is read alone on a post', () => {
  const t = 10 * 60 * 60_000;
  const all = { [BIG]: { id: BIG, participants: [] } };
  assert.equal(withKeptMembers(all, new Map(), { now: t }).filled, 0);
  assert.equal(withKeptMembers(all, undefined, { now: t }).map.get(BIG).participants.length, 0);
  const old = new Map([[BIG, { participants: members(5), at: t - 7 * 60 * 60_000 }]]);
  assert.equal(withKeptMembers(all, old, { now: t }).filled, 0);
});

test('a group is read alone once at a time; no answer, an empty answer and a failure give nothing', async () => {
  const r = makeAloneReader({ timeoutMs: 30 });
  let calls = 0;
  const read = async () => { calls += 1; await new Promise((ok) => setTimeout(ok, 5)); return { id: BIG, participants: members(3) }; };
  const [a, b] = await Promise.all([r.read(BIG, read), r.read(BIG, read)]);
  assert.equal(calls, 1);
  assert.equal(a.participants.length, 3);
  assert.equal(b, a);
  assert.equal(await r.read(BIG, async () => ({ id: BIG, participants: [] })), undefined);
  assert.equal(await r.read(BIG, async () => { throw new Error('rate-overlimit'); }), undefined);
  assert.equal(await r.read(BIG, () => new Promise(() => {})), undefined); // never answered
  assert.deepEqual(r.stats(), { asked: 4, read: 1, empty: 1, failed: 2, waited: 1, out: 0 });
});

test('session.js: Baileys never gets a group without members from the cache', () => {
  // every answer of the cache goes through the alone read
  assert.ok(session.includes('cachedGroupMetadata: (jid) => sendGroupMeta(s, jid),'));
  assert.ok(session.includes('return sendGroupAlone(s, jid, await sendGroupListed(s, jid));'));
  const alone = session.slice(session.indexOf('async function sendGroupAlone('), session.indexOf('async function sendGroupMeta('));
  assert.ok(alone.includes('if (hasMembers(g) || !g || !s.sock) return g;'));
  // no answer -> undefined: Baileys asks itself, never the empty list
  assert.ok(alone.includes('if (!meta) return undefined;'));
  // what was read is kept for the next all-groups read and for this list
  assert.ok(alone.includes('.set(jid, { participants: meta.participants, addressingMode: meta.addressingMode, at: Date.now() });'));
  assert.ok(alone.includes('if (s.sendGroups?.map.has(jid)) s.sendGroups.map.set(jid, meta);'));
  // the all-groups read keeps kept members
  assert.ok(session.includes('const { map, empty, filled } = withKeptMembers(all, s.memberCache, { ttlMs: MEMBERS_FILL.ttlMs });'));
});

test('session.js: a group whose members changed loses its kept members too; /groups keeps after its fill', () => {
  const drop = session.slice(session.indexOf('function dropSendGroup('), session.indexOf('function dropSendGroup(') + 300);
  assert.ok(drop.includes('s.sendGroups?.map.delete(jid);'));
  assert.ok(drop.includes('s.memberCache?.delete(jid);'));
  const route = session.slice(session.indexOf("app.get('/groups'"));
  assert.ok(route.indexOf('await fillMissingMembers(s, all)') < route.indexOf('keepSendGroups(s, all);'));
  assert.ok(session.includes('sendGroups: { ...(s.sendGroupsStat || {}), alone: s.aloneReader ? s.aloneReader.stats() : null },'));
});
