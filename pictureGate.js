// A profile picture WhatsApp does not answer about.
//
// Michael, 2026-11-28/29 («כן, תבנה תיקון»). The query trace's first catch: every restart for
// "query_timeouts" since the trace went up — 053-375-3887 four times, 058-711-5623 once — was
// ten unanswered PICTURE reads in a minute, while the number heard its groups the whole time.
// In 8 hours 3887 had 174 unanswered questions, 172 of them pictures (of 439 asked); 5623 60
// of 430; 055-988-8002 4 of 313 — for the same people, asked at the same moment. The app asks
// every number for each picture and waits 3.5 s; the bridge waited 15 s, then asked again by
// the man's LID and waited 15 s more. Nothing was stuck: WhatsApp simply does not answer some
// picture reads (Baileys' own note: a picture read carrying a token WhatsApp does not accept
// "causes the server to never respond").
//
// Three things, all here and pure (test/pictureGate.test.js):
//   - a picture read waits 4 s, not 15: nobody is listening after 3.5;
//   - no answer by his phone → he is not asked again by his LID;
//   - a number that got no answer to several reads in a minute rests from pictures for two
//     minutes — asked reads are answered 429 at once, the other numbers go on answering.
// That an unanswered picture read is not counted towards a stuck socket is queryTrace.js
// (countsAsStuck) and session.js (healthLogger).

export const PICTURE = { timeoutMs: 4_000, silences: 4, windowMs: 60_000, pauseMs: 2 * 60_000 };

/**
 * One number's picture reads.
 *   admit()        → { ok: true } | { ok: false, retryInMs }   (resting: not asked)
 *   note(outcome)  — 'url' | 'none' (WhatsApp answered: no photo / hidden) | 'silent'
 *   stats()        — for /diag
 */
export function makePictureGate({ silences = PICTURE.silences, windowMs = PICTURE.windowMs, pauseMs = PICTURE.pauseMs, now = Date.now } = {}) {
  let silent = [];
  let restUntil = 0;
  const n = { asked: 0, url: 0, none: 0, silent: 0, notAsked: 0, rests: 0 };
  return {
    admit() {
      const t = now();
      if (t < restUntil) { n.notAsked += 1; return { ok: false, retryInMs: restUntil - t }; }
      n.asked += 1;
      return { ok: true };
    },
    note(outcome) {
      const t = now();
      if (outcome === 'url') n.url += 1;
      else if (outcome === 'silent') {
        n.silent += 1;
        silent = silent.filter((x) => t - x <= windowMs);
        silent.push(t);
        if (silent.length >= silences && t >= restUntil) {
          restUntil = t + pauseMs;
          n.rests += 1;
          silent = [];
        }
      } else n.none += 1;
    },
    stats() {
      const t = now();
      return { ...n, resting: t < restUntil, restLeftSec: t < restUntil ? Math.ceil((restUntil - t) / 1000) : 0 };
    },
  };
}

/** Did this try end with no answer at all? Baileys: a "Timed Out" (408) with no WhatsApp code, or nothing after the whole wait. */
export function silentTry({ url, error, waitedMs, timeoutMs }) {
  if (url) return false;
  if (error) {
    if (typeof error.data === 'number') return false; // WhatsApp answered with a code: 401 hidden, 404 none
    return error?.output?.statusCode === 408 || /timed out/i.test(String(error?.message || ''));
  }
  return waitedMs >= timeoutMs - 250;
}

/**
 * One picture read of one number, as POST /profile-pic answers it.
 *   ask(jid)   → the picture's address or nothing; throws what Baileys throws
 *   findLid()  → his LID if this number knows or can learn it ({ lid, attempt? })
 * → { code, body }.
 *   ok true   — WhatsApp answered: the address, or url null for a photo he hides or has none
 *               (the app keeps that answer for a week);
 *   ok false  — it did not: "no_answer" (silence) or "failed" (the read broke, e.g. the socket
 *               closed under it) — the app asks again tomorrow instead of keeping "no photo";
 *   429       — the number is resting from pictures; nothing was asked.
 */
export async function readPicture({ digits, ask, findLid, gate, timeoutMs = PICTURE.timeoutMs, now = Date.now }) {
  const pass = gate.admit();
  if (!pass.ok) return { code: 429, body: { ok: false, error: 'pictures_resting', retryInMs: pass.retryInMs } };
  const attempts = [];
  /** → 'url' | 'none' (WhatsApp said so) | 'silent' | 'failed' */
  const tryJid = async (jid) => {
    const t0 = now();
    let url = null;
    let error = null;
    try { url = (await ask(jid)) || null; } catch (e) { error = e || new Error('unknown'); }
    const answeredNo = !!error && typeof error.data === 'number';
    const end = url ? 'url' : silentTry({ url, error, waitedMs: now() - t0, timeoutMs }) ? 'silent' : error && !answeredNo ? 'failed' : 'none';
    if (end === 'url') attempts.push({ jid, type: 'image', got: 'url' });
    else if (end === 'silent') attempts.push({ jid, type: 'image', got: 'no_answer' });
    else if (error) attempts.push({ jid, type: 'image', err: answeredNo ? error.data : (error?.output?.statusCode ?? error?.message ?? String(error)) });
    else attempts.push({ jid, type: 'image', got: 'empty' });
    gate.note(end === 'failed' ? 'none' : end);
    return { url, end };
  };
  const notAnswered = (end) => ({ code: 200, body: { ok: false, url: null, error: end === 'silent' ? 'no_answer' : 'failed', attempts } });
  try {
    const first = await tryJid(`${digits}@s.whatsapp.net`);
    if (first.url) return { code: 200, body: { ok: true, url: first.url, attempts } };
    // WhatsApp said nothing about him: asking again under his other name got the same silence
    // 15 s later, every time — and whoever asked has stopped waiting.
    if (first.end !== 'none') return notAnswered(first.end);
    const found = (await findLid()) || {};
    if (found.attempt) attempts.push(found.attempt);
    if (!found.lid) return { code: 200, body: { ok: true, url: null, attempts } };
    const second = await tryJid(String(found.lid));
    if (second.url) return { code: 200, body: { ok: true, url: second.url, attempts } };
    if (second.end !== 'none') return notAnswered(second.end);
    return { code: 200, body: { ok: true, url: null, attempts } };
  } catch (e) {
    return { code: 500, body: { ok: false, error: e?.message || String(e), attempts } };
  }
}
