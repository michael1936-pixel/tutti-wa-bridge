// npm test (node --test test/*.test.js)  — the groups a number cannot read (2026-12-04); no WhatsApp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRestricted, restrictedNote, withRestrictedNote, RESTRICTED_NOTE_DEFAULT, RESTRICTED_DEFAULTS } from '../restricted.js';

const G1 = '120363000000000001@g.us';
const G2 = '120363000000000002@g.us';
const clock = (start = Date.UTC(2026, 11, 4, 0, 0)) => { let t = start; const now = () => t; now.add = (ms) => { t += ms; }; return now; };

test('restricted: three empty messages put a group on the map, and it is said once', () => {
  const said = [];
  const r = makeRestricted({ now: clock(), onChange: (ev, g) => said.push([ev, g.jid, g.drops]) });
  assert.equal(r.drop(G1, 'a@lid'), false);
  assert.equal(r.drop(G1, 'b@lid'), false);
  assert.equal(r.is(G1), false);
  assert.equal(r.drop(G1, 'a@lid'), true);
  assert.equal(r.is(G1), true);
  r.drop(G1, 'c@lid');
  assert.deepEqual(said, [['restricted', G1, 3]]);
  assert.deepEqual(r.list().map((g) => [g.jid, g.drops, g.senders]), [[G1, 4, 3]]);
  assert.equal(r.is(G2), false);
});

test('restricted: one empty message in a group that reads well does not mark it (..0291435, one message)', () => {
  const r = makeRestricted({ now: clock() });
  r.drop(G1, 'a@lid');
  for (let i = 0; i < 5; i++) r.read(G1);
  r.drop(G1, 'a@lid');
  r.drop(G1, 'a@lid');
  assert.equal(r.is(G1), false);          // counted anew after the readable ones
  assert.equal(r.size(), 0);
});

test('restricted: the admins turned the setting off — five readable messages in a row take the group off the map', () => {
  const said = [];
  const r = makeRestricted({ now: clock(), onChange: (ev, g) => said.push([ev, g.jid]) });
  for (let i = 0; i < 4; i++) r.drop(G1, 'a@lid');
  for (let i = 0; i < 4; i++) assert.equal(r.read(G1), false);
  assert.equal(r.is(G1), true);           // not yet
  r.drop(G1, 'a@lid');                    // an empty one in between: the row starts over
  for (let i = 0; i < 4; i++) r.read(G1);
  assert.equal(r.is(G1), true);
  assert.equal(r.read(G1), true);
  assert.equal(r.is(G1), false);
  assert.deepEqual(said, [['restricted', G1], ['readable', G1]]);
  // a group that was never on the map: reading it says nothing
  assert.equal(r.read(G2), false);
});

test('restricted: the map survives a restart, and only groups are taken from the file', () => {
  const now = clock();
  const before = makeRestricted({ now });
  for (let i = 0; i < 7; i++) before.drop(G1, `s${i}@lid`);
  before.drop(G2, 'a@lid');               // one only: not on the map, not saved
  const saved = JSON.parse(JSON.stringify(before.toJSON()));
  assert.deepEqual(Object.keys(saved.groups), [G1]);
  const said = [];
  const after = makeRestricted({ now, saved: { groups: { ...saved.groups, 'x@s.whatsapp.net': { drops: 9 } } }, onChange: (ev) => said.push(ev) });
  assert.equal(after.is(G1), true);
  assert.equal(after.size(), 1);
  assert.equal(after.list()[0].senders, 7);
  assert.equal(after.list()[0].since, saved.groups[G1].since);
  assert.deepEqual(said, []);             // known already: not said again
});

test('restricted: a group nothing came from for three days is forgotten', () => {
  const now = clock();
  const r = makeRestricted({ now });
  for (let i = 0; i < 3; i++) r.drop(G1, 'a@lid');
  now.add(RESTRICTED_DEFAULTS.forgetMs - 1);
  assert.equal(r.sweep(), 0);
  now.add(2);
  assert.equal(r.sweep(), 1);
  assert.equal(r.is(G1), false);
});

test('note: the line a post to a restricted group ends with — once, and it can be changed or turned off', () => {
  assert.equal(restrictedNote({}), RESTRICTED_NOTE_DEFAULT);
  assert.equal(restrictedNote({ RESTRICTED_NOTE: 'off' }), '');
  assert.equal(restrictedNote({ RESTRICTED_NOTE: 'בקשות בפרטי בלבד' }), 'בקשות בפרטי בלבד');
  const post = '13:15 ים פת 220';
  const sent = withRestrictedNote(post, RESTRICTED_NOTE_DEFAULT);
  assert.equal(sent, `${post}\n\n${RESTRICTED_NOTE_DEFAULT}`);
  assert.equal(withRestrictedNote(sent, RESTRICTED_NOTE_DEFAULT), sent);      // an edit of the post: not twice
  assert.equal(withRestrictedNote(`${post}\n\n`, RESTRICTED_NOTE_DEFAULT), sent);
  assert.equal(withRestrictedNote(post, ''), post);
});
