// libsignal's own console lines, counted instead of printed.
//
// 2026-12-02, reading the Railway logs for 058-711-5623's deaf hours (the <status> stanzas
// no one acknowledged, 19888ab): libsignal (Baileys' Signal code, node_modules/libsignal)
// writes straight to the console — not through pino — every time a session is opened,
// closed or replaced, and on every message it cannot decrypt:
//
//   Closing session: SessionEntry { ... privKey: <Buffer ...>, rootKey: <Buffer ...> ... }
//   Removing old closed session: SessionEntry { ... }
//   Decrypted message with closed session.
//   Closing open session in favor of incoming prekey bundle
//   Failed to decrypt message with any known session...
//   Session error:Error: Bad MAC  Error: Bad MAC\n    at ... (a stack trace)
//
// On shard "b" (compassionate-blessing) that was hundreds of lines a minute: a SessionEntry is
// printed whole, so the number's PRIVATE keys went into the Railway log, and Railway's 500
// lines a second ("Railway rate limit reached") dropped the bridge's own lines — the ones
// that tell what happened — right when they were needed.
//
// Now each such line is only counted, by kind, and once a minute one pino line says how many
// of each there were (libsignal_console); a SessionEntry is never printed. Every other console
// line goes out as before. Pure, apart from installSignalConsoleFilter, which swaps the
// console's methods; test/signalNoise.test.js. SIGNAL_LOG_FILTER=off: as before.

// Each libsignal line by how it starts (its first argument, always a string literal there).
// node_modules/libsignal/src: session_record.js, session_cipher.js, session_builder.js,
// curve.js, queue_job.js.
const STARTS = [
  ['Closing session:', 'closing_session'],
  ['Opening session:', 'opening_session'],
  ['Removing old closed session:', 'removing_old_session'],
  ['Session already closed', 'session_already_closed'],
  ['Session already open', 'session_already_open'],
  ['Decrypted message with closed session.', 'decrypted_with_closed_session'],
  ['Closing open session in favor of incoming prekey bundle', 'closing_open_session_for_prekey'],
  ['Failed to decrypt message with any known session', 'decrypt_failed_all_sessions'],
  ['Migrating session to:', 'migrating_session'],
  ['V1 session storage migration error', 'session_migration_error'],
  ['WARNING: Expected pubkey of length 33', 'bad_pubkey_length'],
  ['Unhandled bucket type (for naming):', 'unhandled_bucket_type'],
];

/**
 * The kind of a console line if libsignal wrote it, else null (the line is someone else's).
 * "Session error:" + e is named by its error: bad_mac, key_used (MessageCounterError) or
 * session_error.
 */
export function signalLineKind(args) {
  const first = Array.isArray(args) ? args[0] : undefined;
  if (typeof first !== 'string') return null;
  if (first.startsWith('Session error:')) {
    if (/Bad MAC/i.test(first)) return 'bad_mac';
    if (/Key used already|MessageCounterError/i.test(first)) return 'key_used';
    return 'session_error';
  }
  for (const [start, kind] of STARTS) if (first.startsWith(start)) return kind;
  return null;
}

/** Counts by kind; take() hands over what was counted since the last take (null: nothing). */
export function makeSignalNoiseCounter() {
  let counts = Object.create(null);
  let total = 0;
  return {
    add(kind) {
      counts[kind] = (counts[kind] || 0) + 1;
      total += 1;
    },
    take() {
      if (!total) return null;
      const out = { total, counts: { ...counts } };
      counts = Object.create(null);
      total = 0;
      return out;
    },
    get total() { return total; },
  };
}

/** SIGNAL_LOG_FILTER=off turns the filter off (libsignal prints as it always did). */
export function signalFilterOn(env = process.env) {
  return String(env.SIGNAL_LOG_FILTER || 'on').toLowerCase() !== 'off';
}

const METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'];

/**
 * Swaps console.log/info/warn/error/debug/trace for ones that count libsignal's lines and pass
 * every other line to the original. onSummary({ total, counts, periodSec }) is called every
 * everyMs when anything was counted (and at flush()). Returns { flush, uninstall, counter }.
 */
export function installSignalConsoleFilter({
  target = console,
  onSummary = () => {},
  everyMs = 60_000,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const counter = makeSignalNoiseCounter();
  const originals = {};
  let since = now();
  for (const m of METHODS) {
    const orig = target[m];
    if (typeof orig !== 'function') continue;
    originals[m] = orig;
    target[m] = function signalFiltered(...args) {
      let kind = null;
      try { kind = signalLineKind(args); } catch (_) { kind = null; }
      if (kind) { counter.add(kind); return; }
      return orig.apply(this, args);
    };
  }
  const flush = () => {
    const t = now();
    const got = counter.take();
    const periodSec = Math.max(0, Math.round((t - since) / 1000));
    since = t;
    if (!got) return null;
    const summary = { ...got, periodSec };
    try { onSummary(summary); } catch (_) { /* a summary never breaks the console */ }
    return summary;
  };
  const timer = setIntervalFn(flush, everyMs);
  timer?.unref?.();
  return {
    counter,
    flush,
    uninstall() {
      clearIntervalFn(timer);
      for (const [m, orig] of Object.entries(originals)) target[m] = orig;
    },
  };
}
