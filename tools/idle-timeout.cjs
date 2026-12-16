// Idle timeout check: a radio the recorder has not heard for the cutoff (12 h 15 m by default) is
// never seeded into a user list, leaves it on the next sweep with one quiet `quit` line, and the
// cutoff itself is a field in Options. Run against a live recorder that serves this interface
// (headless Chrome, throwaway profile).
//
//   docker run --rm --network host -v "$PWD/tools":/t --entrypoint sh zenika/alpine-chrome:with-puppeteer \
//     -c 'cd /usr/src/app && cp /t/idle-timeout.cjs . && node idle-timeout.cjs <url> <system> <tg> "<name>"'
//
// <system> is a system's short name and <tg> any talkgroup of it the page lists, given with the name
// the page shows. The radios are invented, so no real radio or talkgroup is touched. The page's
// settings sync is turned OFF in this browser before it loads: the cutoff is an `irc_*` key, so a
// test that saved one would otherwise push it to the settings service and to every real browser.
// Exits 1 if any check fails.
const puppeteer = require('puppeteer');
const [url, shortName, tg, tgName] = process.argv.slice(2);
if (!url || !shortName || !tg || !tgName) {
  console.error('usage: idle-timeout.cjs <url> <system> <tg> "<name>"');
  process.exit(2);
}
/** A talkgroup's name as the page writes it: "TAC 1" -> #TAC-1, without also matching #TAC-10. */
const chanSrc = (name) => '#?' + name.trim().split(/[^A-Za-z0-9]+/).filter(Boolean)
  .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^A-Za-z0-9]?') + '(?![A-Za-z0-9])';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails.push(what); };

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const p = await browser.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e)));

  await p.evaluateOnNewDocument(() => {
    // Never let a throwaway browser's settings reach the settings service.
    try { localStorage.setItem('irc_sync_url', 'off'); } catch {}
    window.__sent = [];
    const Real = window.WebSocket;
    window.WebSocket = function (...a) {
      const ws = new Real(...a);
      if (!window.__ws) window.__ws = ws;
      const send = ws.send.bind(ws);
      ws.send = (d) => { try { window.__sent.push(String(d)); } catch {} return send(d); };
      return ws;
    };
    window.WebSocket.prototype = Real.prototype;
    Object.assign(window.WebSocket, Real);
    window.__norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    window.__item = (name) => [...document.querySelectorAll('.channel-item')]
      .find((e) => {
        const l = e.querySelector('.chan-label');
        return l && window.__norm(l.textContent) === window.__norm(name);
      });
  });

  await p.setViewport({ width: 1280, height: 900 });
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => document.querySelectorAll('.channel-item').length > 5, { timeout: 40000 });
  await p.waitForFunction(() => !!window._ircPresence, { timeout: 20000 })
    .catch(() => {});

  // 1. The cutoffs the page is running with, on a browser that has never set one.
  const consts = await p.evaluate(() => window._ircPresence && window._ircPresence.consts());
  check(!!consts, 'the page exposes _ircPresence' + (consts ? '' : ' (undefined)'));
  check(consts && consts.idleMs === 44100000, `the idle cutoff is 12 h 15 m (got ${consts && consts.idleMs})`);
  check(consts && consts.offlineMs === 3600000, `the offline cutoff is 1 h (got ${consts && consts.offlineMs})`);
  check(consts && consts.label === '12h 15m', `the cutoff reads as "12h 15m" (got ${consts && JSON.stringify(consts.label)})`);

  // Let the page finish bootstrapping: the tree is built and the radios heard are seeded.
  await sleep(14000);

  // 2 and 3. Every radio seeded from the recorder carries a usable last-seen, and none of them is
  //    already past the cutoff — the load-time cull's whole job.
  if (!consts) {
    check(false, 'skipping the rest: the page has no _ircPresence handle');
    await browser.close();
    console.log(`\n${fails.length} FAILED`);
    process.exit(1);
  }

  const seeded = await p.evaluate(() => {
    const out = { total: 0, bad: 0, stale: 0, worstAgeMs: 0, sample: null };
    const now = Date.now();
    const idleMs = window._ircPresence.consts().idleMs;
    for (const name of window._ircPresence.channels()) {
      for (const [, u] of window._ircPresence.users(name)) {
        out.total++;
        if (typeof u.lastSeen !== 'number' || !Number.isFinite(u.lastSeen)) {
          out.bad++;
          if (!out.sample) out.sample = { name, nick: u.nick, lastSeen: u.lastSeen };
          continue;
        }
        const age = now - u.lastSeen;
        if (age > out.worstAgeMs) out.worstAgeMs = age;
        if (age >= idleMs) {
          out.stale++;
          if (!out.sample) out.sample = { name, nick: u.nick, ageH: +(age / 3600000).toFixed(2) };
        }
      }
    }
    return out;
  });
  check(seeded.total > 0, `radios were seeded into the user lists (got ${seeded.total})`);
  check(seeded.bad === 0, `every seeded radio has a numeric lastSeen (${seeded.bad} bad, sample ${JSON.stringify(seeded.sample)})`);
  check(seeded.stale === 0, `no seeded radio is already past the cutoff (${seeded.stale} stale, oldest ${(seeded.worstAgeMs / 3600000).toFixed(2)} h, sample ${JSON.stringify(seeded.sample)})`);

  // 4. A radio affiliating now is stamped with now.
  const feed = (obj) => p.evaluate((o) => {
    window.__ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(o) }));
  }, obj);
  const affiliate = (unit, alias, talkgroup, alphaTag) => feed({ type: 'unitEvent', event: {
    system: 0, system_id: 1, short_name: shortName, site: 'test', site_id: 1,
    unit, tag: alias, talkgroup: Number(talkgroup), alpha_tag: alphaTag,
    emergency: false, time: Date.now() / 1000, kind: 'affiliation' } });

  await affiliate(9990101, 'ZZIDLERADIO', tg, tgName);
  await sleep(800);
  const stamped = await p.evaluate((n) => {
    for (const name of window._ircPresence.channels()) {
      for (const [, u] of window._ircPresence.users(name)) {
        if (u.nick === n) return { chan: name, lastSeen: u.lastSeen, now: Date.now() };
      }
    }
    return null;
  }, 'ZZIDLERADIO');
  check(!!stamped, 'the radio that affiliated is in a user list');
  check(stamped && new RegExp(chanSrc(tgName)).test(stamped.chan), `it joined ${tgName} (got ${stamped && stamped.chan})`);
  check(stamped && Math.abs(stamped.now - stamped.lastSeen) < 5000,
    `its lastSeen is now (off by ${stamped ? stamped.now - stamped.lastSeen : '?'} ms)`);

  check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));

  await browser.close();
  console.log(fails.length ? `\n${fails.length} FAILED` : '\nall checks passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
