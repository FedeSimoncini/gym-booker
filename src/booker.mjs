// Gym booker: finds the classes in config.json whose booking window opens soon,
// waits for the exact second, and books them for each chosen account.
//
//   node src/booker.mjs              normal run (what GitHub Actions does). Logs in only around a real opening;
//                                    other runs decide from config + saved opening times without contacting bsport
//   node src/booker.mjs --plan       show the next openings, book nothing
//   node src/booker.mjs --dry-run    full run with waiting, but never sends a booking
//   node src/booker.mjs --test <offerId> [--account mamma]
//                                    book that (already open) class now, then cancel it
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bsport, ERR_NOT_OPEN_YET, ERR_ALREADY_BOOKED } from './bsport.mjs';
import { notify } from './telegram.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

// Schedule and results live in the private gym-booker-config repo, checked out into ./cfg
const CONFIG_FILE = process.env.CONFIG_FILE || path.join(ROOT, 'cfg', 'config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const COMPANY = config.companyId ?? 1871;
const DAYS_BEFORE = Number(config.daysBefore ?? 14);
const MAX_SHIFT = Number(config.maxShiftMinutes ?? 120);
const LOOKAHEAD_MIN = Number(process.env.LOOKAHEAD_MIN ?? config.lookaheadMinutes ?? 65);
const SCAN_EVERY_H = 12;        // look at bsport's class list (no login) at least this often, to learn real opening times
const LATE_GRACE_MIN = 10;      // a run that starts a bit after the opening still tries
const FIRE_EARLY_MS = 400;      // start firing this long before the opening (early tries are harmless)
const FIRE_FOR_MS = 25_000;     // keep trying this long after the opening
const EARLY_MARGIN_MS = 1500;   // answers to requests sent before opening + this never count as failures (clock error, late opening)
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_IT = { sun: 'domenica', mon: 'lunedì', tue: 'martedì', wed: 'mercoledì', thu: 'giovedì', fri: 'venerdì', sat: 'sabato' };

const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, ms)));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const norm = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');

function romeToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date()); // YYYY-MM-DD
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n, 12)).toISOString().slice(0, 10);
}
function weekday(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return DAYS[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
}
function prettyOffer(o) {
  const d = o.date_start.slice(0, 10);
  const [, mm, dd] = d.split('-');
  return `${o.activity_name} ${DAY_IT[weekday(d)]} ${dd}/${mm} ore ${o.date_start.slice(11, 16)}`;
}
/** UTC ms of a wall-clock time in Rome (DST-aware). */
function romeMs(ymd, hhmm) {
  const [y, m, d] = ymd.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Rome', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).map(x => [x.type, x.value]));
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return guess - (shown - guess);
}
/**
 * Offline: when the wanted classes should open, from config alone (class time, daysBefore earlier;
 * +-maxShift because a "closest time" class may be picked instead). No request to bsport.
 */
function expectedOpenings(today) {
  const out = [];
  for (const row of config.classes || []) {
    if (row.enabled === false) continue;
    for (let d = addDays(today, -1); d <= addDays(today, DAYS_BEFORE + 2); d = addDays(d, 1)) {
      if (weekday(d) !== row.day || (row.date && row.date !== d)) continue;
      const at = romeMs(addDays(d, -DAYS_BEFORE), row.time);
      out.push({ from: at - MAX_SHIFT * 60_000, to: at + MAX_SHIFT * 60_000, what: `${row.day} ${d} ${row.time}` });
    }
  }
  return out;
}
function openingMs(o) {
  if (o.booking_window_start_datetime) return Date.parse(o.booking_window_start_datetime);
  return Date.parse(o.date_start) - DAYS_BEFORE * 86_400_000;
}

function accountsFromEnv() {
  const out = {};
  for (const key of Object.keys(config.accounts || {})) {
    const K = key.toUpperCase();
    const email = process.env[`${K}_EMAIL`];
    const password = process.env[`${K}_PASSWORD`];
    if (email && password) out[key] = { key, name: config.accounts[key], email, password };
    else log(`! no credentials for "${key}" (set ${K}_EMAIL and ${K}_PASSWORD)`);
  }
  return out;
}

/**
 * For every wanted (row, date), the offers to try in order: exact time first (parallel classes
 * at the same hour included), then the closest times within MAX_SHIFT minutes.
 */
function buildTargets(offers, fromDate, toDate) {
  const byDate = new Map();
  for (const o of offers) {
    if (o.manager_only || o.available === false) continue;
    const d = o.date_start.slice(0, 10);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(o);
  }
  const targets = [];
  for (const row of config.classes || []) {
    if (row.enabled === false) continue;
    for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
      if (weekday(d) !== row.day) continue;
      if (row.date && row.date !== d) continue;
      const want = toMin(row.time);
      const cands = (byDate.get(d) || [])
        .filter(o => !row.activity || norm(o.activity_name) === norm(row.activity))
        .map(o => ({ o, shift: Math.abs(toMin(o.date_start.slice(11, 16)) - want) }))
        .filter(c => c.shift <= MAX_SHIFT)
        .sort((a, b) => a.shift - b.shift || a.o.validated_booking_count - b.o.validated_booking_count);
      targets.push({ row, date: d, candidates: cands.map(c => c.o), exact: cands[0]?.shift === 0 });
    }
  }
  return targets;
}

// ---------------------------------------------------------------- status file (shown in the UI)
const STATUS_FILE = process.env.STATUS_FILE || path.join(path.dirname(CONFIG_FILE), 'status.json');
function loadStatus() {
  try { return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch { return { results: [] }; }
}
const resultKey = (acct, t) => `${acct.key}|${t.date}|${t.row.time}`;
function alreadyHandled(key) { return (loadStatus().results || []).some(r => r.key === key); }
function saveResult(entry) {
  const s = loadStatus();
  s.results = [entry, ...(s.results || [])].slice(0, 60);
  s.lastResultAt = new Date().toISOString();
  fs.writeFileSync(STATUS_FILE, JSON.stringify(s, null, 2) + '\n');
}
/** Saves the real opening time of every wanted class, so later runs can decide offline. */
function rememberOpenings(targets) {
  const s = loadStatus();
  const seen = new Set();
  s.openings = [];
  for (const t of targets) {
    for (const o of t.candidates) {
      const at = new Date(openingMs(o)).toISOString();
      if (Date.parse(at) < Date.now() - 86_400_000 || seen.has(at)) continue;
      seen.add(at);
      s.openings.push({ at, what: `${t.row.day} ${t.date} ${o.date_start.slice(11, 16)}` });
    }
  }
  s.openings.sort((a, b) => a.at.localeCompare(b.at));
  s.scannedAt = new Date().toISOString();
  fs.writeFileSync(STATUS_FILE, JSON.stringify(s, null, 2) + '\n');
}
function heartbeatIfStale() {
  // GitHub turns off scheduled workflows in repos with no commits for 60 days: touch the file weekly.
  const s = loadStatus();
  if (!s.heartbeat || Date.now() - Date.parse(s.heartbeat) > 7 * 86_400_000) {
    s.heartbeat = new Date().toISOString();
    fs.writeFileSync(STATUS_FILE, JSON.stringify(s, null, 2) + '\n');
  }
}

// ---------------------------------------------------------------- firing
/**
 * Hammers user_registration for one account around the opening time, moving on to the next
 * candidate when a class turns out to be full. Returns { offer, attempts } or { error, attempts }.
 */
async function fire(client, acct, candidates, packId, openAtServerMs, offsetMs, dryRun, { forMs = FIRE_FOR_MS, stats = null } = {}) {
  const serverNow = () => Date.now() + offsetMs;
  const end = openAtServerMs + forMs;
  let idx = 0;
  let done = null;
  let attempts = 0;
  let inFlight = 0;
  let locked = 0;
  const codesSeen = new Map(); // offerId -> {code: count}

  await sleep(openAtServerMs - FIRE_EARLY_MS - serverNow());

  const attempt = async (offer) => {
    attempts++; inFlight++;
    try {
      if (dryRun) { await sleep(150); return; }
      const sentAfterOpen = serverNow() - openAtServerMs;
      const r = await client.register(offer.id, packId);
      stats?.push({ sentAfterOpen, ms: r.ms, codes: r.errorCodes, locked: !!r.locked, booked: r.booked });
      if (r.locked) { locked++; return; }
      if (r.booked || r.errorCodes.includes(ERR_ALREADY_BOOKED)) {
        done ??= { offer, attempts, at: new Date(serverNow()).toISOString(), ms: r.ms, afterOpenMs: serverNow() - openAtServerMs };
        return;
      }
      // Before the opening bsport says "no" with different codes (2020, or 1 with a pack that starts
      // later), so answers to early requests never count as failures.
      if (sentAfterOpen < EARLY_MARGIN_MS) return;
      for (const c of r.errorCodes) {
        if (c === ERR_NOT_OPEN_YET) continue;
        const m = codesSeen.get(offer.id) || {};
        m[c] = (m[c] || 0) + 1;
        codesSeen.set(offer.id, m);
      }
      if (r.errorCodes.some(c => c !== ERR_NOT_OPEN_YET) && candidates[idx]?.id === offer.id) {
        // Not a "too early" error: is the class full? Then move on to the next candidate.
        const fresh = await client.offer(offer.id).catch(() => null);
        const failures = Object.values(codesSeen.get(offer.id)).reduce((a, b) => a + b, 0);
        if ((fresh && (fresh.full || fresh.validated_booking_count >= fresh.effectif)) || failures >= 8) {
          if (candidates[idx]?.id === offer.id) {
            log(`[${acct.key}] ${prettyOffer(offer)} not bookable (codes ${JSON.stringify(codesSeen.get(offer.id))}${fresh?.full ? ', full' : ''}) -> next`);
            idx++;
          }
        }
      }
    } catch (e) {
      log(`[${acct.key}] attempt error: ${e.message}`);
    } finally { inFlight--; }
  };

  while (!done && idx < candidates.length && serverNow() < end) {
    const sinceOpen = serverNow() - openAtServerMs;
    // bsport locks a class while it handles one registration, so more parallel requests only block each other
    if (inFlight < 2) attempt(candidates[idx]);
    await sleep(sinceOpen < 4000 ? 25 : 400);
    if (dryRun && sinceOpen > 1000) break;
  }
  while (inFlight > 0) await sleep(20);
  if (done) return { ...done, locked };
  if (dryRun) return { dry: true, attempts };
  return {
    error: idx >= candidates.length ? 'tutte le lezioni candidate sono piene' : 'tempo scaduto senza conferma',
    codes: Object.fromEntries(codesSeen), attempts, locked,
  };
}

async function handleOpening(group, accounts, dryRun) {
  // group: all targets that open at the same moment
  const openAt = group.openAt;
  log(`== opening at ${new Date(openAt).toISOString()} (in ${Math.round((openAt - Date.now()) / 1000)}s)`);

  // Wake up ~2 min before: log in, pick packs, skip what is already booked.
  await sleep(openAt - Date.now() - 120_000);
  const jobs = [];
  for (const t of group.targets) {
    for (const who of t.row.who || []) {
      const acct = accounts[who];
      if (!acct) { log(`! skipping ${who}: no credentials`); continue; }
      jobs.push({ t, acct });
    }
  }
  const prepared = await Promise.all(jobs.map(async ({ t, acct }) => {
    if (alreadyHandled(resultKey(acct, t))) return { t, acct, skip: 'già gestito da una esecuzione precedente', quiet: true };
    const client = new Bsport({ companyId: COMPANY, label: acct.key });
    try {
      await client.login(acct.email, acct.password);
      const already = (await client.myUpcomingBookings()).find(b => t.candidates.some(c => c.id === b.offer));
      if (already) return { t, acct, skip: `già prenotato/a (${b2s(already)})`, quiet: true };
      const packs = await client.compatiblePacks(t.candidates[0]);
      if (!packs.length) return { t, acct, error: 'nessun pacchetto valido per quella data' };
      return { t, acct, client, packId: packs[0].id };
    } catch (e) {
      return { t, acct, error: `login/preparazione fallita: ${e.message}` };
    }
  }));

  const ready = prepared.filter(p => p.client);
  let offsetMs = 0;
  if (ready.length) {
    await sleep(openAt - Date.now() - 20_000);
    const c = await ready[0].client.clockOffsetMs();
    offsetMs = c.offsetMs;
    log(`clock: server - local = ${offsetMs} ms (rtt ${c.rttMs} ms${c.coarse ? ', coarse' : ''})`);
  }

  const results = await Promise.all(prepared.map(async (p) => {
    if (!p.client) return p;
    log(`[${p.acct.key}] firing for ${prettyOffer(p.t.candidates[0])} (${p.t.candidates.length} candidates, pack ${p.packId})`);
    return { ...p, res: await fire(p.client, p.acct, p.t.candidates, p.packId, openAt, offsetMs, dryRun) };
  }));

  for (const p of results) {
    const wanted = `${DAY_IT[p.t.row.day]} ${p.t.date.slice(8, 10)}/${p.t.date.slice(5, 7)} ore ${p.t.row.time}`;
    let msg, ok = false;
    if (p.skip) msg = `ℹ️ ${p.acct.name}: ${wanted} — ${p.skip}`;
    else if (p.error) msg = `❌ ${p.acct.name}: ${wanted} — ${p.error}. Prova a prenotare a mano!`;
    else if (p.res?.dry) msg = `🧪 ${p.acct.name}: prova (dry-run) per ${prettyOffer(p.t.candidates[0])}`;
    else if (p.res?.offer) {
      ok = true;
      const shifted = p.res.offer.date_start.slice(11, 16) !== p.t.row.time;
      msg = `✅ ${p.acct.name}: prenotato ${prettyOffer(p.res.offer)}` + (shifted ? ` (l'orario ${p.t.row.time} non c'era: preso il più vicino)` : '');
    } else msg = `❌ ${p.acct.name}: ${wanted} — ${p.res?.error}. Prova a prenotare a mano!`;
    if (p.t.row.test && p.res?.offer && !dryRun) {
      const b = (await p.client.myUpcomingBookings()).find(x => x.offer === p.res.offer.id);
      if (b) await p.client.cancelBooking(b.id);
      msg = `🧪 TEST ${p.acct.name}: prenotato ${b ? 'e subito cancellato ' : '(⚠️ NON cancellato!) '}${prettyOffer(p.res.offer)}`
        + ` — ${p.res.afterOpenMs} ms dopo l'apertura, ${p.res.attempts} tentativi`;
    } else if (p.t.row.test) msg = `🧪 TEST ${msg}`;
    log(msg, p.res ? JSON.stringify({ attempts: p.res.attempts, codes: p.res.codes, at: p.res.at, afterOpenMs: p.res.afterOpenMs, locked: p.res.locked }) : '');
    if (p.quiet) continue;
    if (!dryRun) {
      saveResult({ when: new Date().toISOString(), key: resultKey(p.acct, p.t), account: p.acct.key, wanted, ok, message: msg, attempts: p.res?.attempts ?? 0 });
    }
    if (!p.t.row.test) await notify(msg);
  }
}
function b2s(b) { return `${b.name} ${b.offer_date_start.slice(0, 10)} ${b.offer_date_start.slice(11, 16)}`; }

// ---------------------------------------------------------------- main
async function main() {
  const accounts = accountsFromEnv();
  if (!Object.keys(accounts).length) throw new Error('No account credentials configured');

  if (flag('--probe')) return probe(accounts[opt('--account') || 'papa']);
  if (opt('--test')) return testBook(Number(opt('--test')), accounts[opt('--account') || 'mamma']);

  const today = romeToday();
  const horizon = Math.max(DAYS_BEFORE, 14) + 3;
  const realRun = !flag('--plan') && !process.env.FAKE_OPEN_IN_SEC;

  // 1) Offline check: most runs stop here without contacting bsport at all.
  //    Windows come from config, plus the real opening times remembered from the last class-list scan
  //    (some classes open 10 or 15 days before instead of daysBefore).
  const status = loadStatus();
  const t0 = Date.now();
  const near = (from, to) => to >= t0 - LATE_GRACE_MIN * 60_000 && from <= t0 + LOOKAHEAD_MIN * 60_000;
  const soon = [
    ...expectedOpenings(today).filter(w => near(w.from, w.to)).map(w => `${w.what} (from config)`),
    ...(status.openings || []).filter(o => near(Date.parse(o.at), Date.parse(o.at))).map(o => `${o.what} (from last scan)`),
  ];
  const scanStale = !status.scannedAt || t0 - Date.parse(status.scannedAt) > SCAN_EVERY_H * 3_600_000;
  if (realRun && !soon.length && !scanStale) {
    log(`nothing opens in the next ${LOOKAHEAD_MIN} min (checked offline, no request to bsport)`);
    heartbeatIfStale();
    return;
  }
  if (realRun) log(soon.length ? `possible opening soon: ${soon.join(', ')}` : `refreshing opening times (last scan ${status.scannedAt || 'never'})`);

  // 2) Class list, without logging in (bsport shows it publicly).
  let offers;
  try {
    offers = await new Bsport({ companyId: COMPANY, label: 'public' }).offers(today, addDays(today, horizon));
  } catch (e) {
    if (realRun && !soon.length) { log(`! class list not available right now (${e.message}); nothing due, will retry next run`); return; }
    throw e;
  }
  const targets = buildTargets(offers, today, addDays(today, horizon));
  if (realRun) rememberOpenings(targets);

  if (flag('--plan')) {
    log(`${offers.length} classes found between ${today} and ${addDays(today, horizon)}`);
    for (const t of targets.sort((a, b) => a.date.localeCompare(b.date))) {
      const wanted = `${t.row.day} ${t.date} ${t.row.time} ${t.row.activity || '(any)'} for ${t.row.who.join('+')}`;
      if (!t.candidates.length) { console.log(`  ${wanted}\n     -> no matching class: nothing will be done`); continue; }
      const o = t.candidates[0];
      console.log(`  ${wanted}\n     -> ${prettyOffer(o)} [${o.validated_booking_count}/${o.effectif}, ${o.booking_window_status}]`
        + `${t.exact ? '' : '  (closest time)'}\n        opens ${new Date(openingMs(o)).toLocaleString('it-IT', { timeZone: 'Europe/Rome' })}`
        + `  | ${t.candidates.length} candidate(s)`);
    }
    return;
  }

  const now = Date.now();
  if (process.env.FAKE_OPEN_IN_SEC) {
    // test only: pretend a target opens in N seconds (real bookings only for test rows, which cancel)
    const t = flag('--dry-run') ? targets.find(t => t.candidates[0]?.booking_window_status === 'not_yet_open')
      : targets.find(t => t.row.test && t.candidates.length);
    if (!t) throw new Error('FAKE_OPEN_IN_SEC: no usable target');
    for (const o of t.candidates) o.booking_window_start_datetime = new Date(now + Number(process.env.FAKE_OPEN_IN_SEC) * 1000).toISOString();
    targets.splice(0, targets.length, t);
  }
  const due = targets.filter(t => t.candidates.length)
    .map(t => {
      const openAt = openingMs(t.candidates[0]);
      // fallbacks that open later than the wanted class would only answer "not open yet"
      return { ...t, openAt, candidates: t.candidates.filter((o, i) => i === 0 || openingMs(o) <= openAt) };
    })
    .filter(t => t.openAt >= now - LATE_GRACE_MIN * 60_000 && t.openAt <= now + LOOKAHEAD_MIN * 60_000)
    .filter(t => t.candidates[0].booking_window_status !== 'closed');
  for (const t of targets.filter(t => !t.candidates.length)) {
    log(`no class matches ${t.row.day} ${t.date} ${t.row.time} ${t.row.activity}: skipping`);
  }
  if (!due.length) {
    log(`nothing opens in the next ${LOOKAHEAD_MIN} min`);
    heartbeatIfStale();
    return;
  }
  const groups = new Map();
  for (const t of due) {
    if (!groups.has(t.openAt)) groups.set(t.openAt, { openAt: t.openAt, targets: [] });
    groups.get(t.openAt).targets.push(t);
  }
  for (const g of [...groups.values()].sort((a, b) => a.openAt - b.openAt)) {
    await handleOpening(g, accounts, flag('--dry-run'));
  }
}

/**
 * Accuracy test that cannot book: fires real booking requests, with the real timing, at a class whose
 * window is still >20 min from opening, pretending it opens in 60 s. bsport answers "not open yet" (2020).
 */
async function probe(acct) {
  if (!acct) throw new Error('unknown --account');
  const c = new Bsport({ companyId: COMPANY, label: acct.key });
  await c.login(acct.email, acct.password);
  const today = romeToday();
  const offers = await c.offers(addDays(today, 15), addDays(today, 20));
  const safe = offers.filter(o => o.booking_window_status === 'not_yet_open' && openingMs(o) > Date.now() + 20 * 60_000)
    .sort((a, b) => openingMs(b) - openingMs(a));
  const o = safe[0];
  if (!o) throw new Error('no class safely far from its opening');
  const packs = await c.compatiblePacks(o);
  log(`probe target: ${prettyOffer(o)} (really opens ${new Date(openingMs(o)).toISOString()})`);
  const fakeOpen = Date.now() + 60_000;
  await sleep(fakeOpen - Date.now() - 20_000);
  const clk = await c.clockOffsetMs();
  log(`clock: server - runner = ${clk.offsetMs} ms, rtt ${clk.rttMs} ms`);
  const stats = [];
  // fakeOpen is in local time; convert it to server time like a real opening would be
  const res = await fire(c, acct, [o], packs[0]?.id, fakeOpen + clk.offsetMs, clk.offsetMs, false, { forMs: 1000, stats });
  if (res.offer) {
    const b = (await c.myUpcomingBookings()).find(x => x.offer === o.id);
    if (b) await c.cancelBooking(b.id);
    log('!!! UNEXPECTED: the class got booked; cancelled it:', !!b);
  }
  const lat = stats.filter(x => !x.locked).map(x => x.ms).sort((a, b) => a - b);
  const codes = [...new Set(stats.flatMap(x => x.codes))];
  log(`first request sent ${stats[0]?.sentAfterOpen} ms vs opening (planned -${FIRE_EARLY_MS})`);
  log(`requests in the first second after opening: ${stats.filter(x => x.sentAfterOpen >= 0 && x.sentAfterOpen < 1000).length}`);
  log(`answer time: min ${lat[0]} / median ${lat[Math.floor(lat.length / 2)]} / max ${lat.at(-1)} ms; locked ${stats.filter(x => x.locked).length}; codes ${JSON.stringify(codes)}`);
  const gaveUp = !res.offer && res.error && stats.at(-1)?.sentAfterOpen < 900;
  log(!res.offer && !gaveUp && codes.every(x => x === ERR_NOT_OPEN_YET || x === 1)
    ? 'PROBE OK: kept firing through the whole window, nothing booked' : 'PROBE: check the lines above');
}

async function testBook(offerId, acct) {
  if (!acct) throw new Error('unknown --account');
  const c = new Bsport({ companyId: COMPANY, label: acct.key });
  await c.login(acct.email, acct.password);
  const offer = await c.offer(offerId);
  log('offer:', prettyOffer(offer), `${offer.validated_booking_count}/${offer.effectif}`, offer.booking_window_status);
  const packs = await c.compatiblePacks(offer);
  log('packs:', packs.map(p => `${p.id} ${p.starting_date}..${p.ending_date}`).join(', '));
  const clk = await c.clockOffsetMs();
  log('clock offset:', clk);
  const r1 = await c.register(offerId, packs[0].id);
  log('book #1:', r1.booked, r1.errorCodes, `${r1.ms}ms`);
  const r2 = await c.register(offerId, packs[0].id);
  log('book #2 (same class again):', r2.booked, r2.errorCodes);
  const b = (await c.myUpcomingBookings()).find(x => x.offer === offerId);
  if (b) { await c.cancelBooking(b.id); log('cancelled booking', b.id); }
  else log('no booking to cancel');
}

main().catch(async (e) => {
  console.error(e);
  await notify(`⚠️ Il bot prenotazioni ha avuto un errore: ${e.message}`).catch(() => {});
  process.exit(1);
});
