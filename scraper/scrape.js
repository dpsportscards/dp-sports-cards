// DP Sports Cards — Whatnot Show Scraper (v2, rebuilt Dec 2026)
//
// What changed vs. v1:
//  • Waits for the show cards to actually load (and scrolls to trigger lazy loading)
//  • Reads each show from its own card (link + text) instead of depending on the
//    "Upcoming Shows" heading or an exact line order
//  • Understands dates with a year ("Mon, Jan 4, 2027, 5:00 PM")
//  • Tries several strategies (desktop, profile page, mobile) before giving up
//  • Can also read show data embedded in the page / network responses as a fallback
//  • NEVER blanks the site: if nothing is found, shows.json is left untouched
//    and the run is marked as failed (so GitHub emails you)

const puppeteer = require('puppeteer-core');
const fs   = require('fs');
const path = require('path');

const PROFILE   = 'https://www.whatnot.com/user/polakoff';
const SHOWS_URL = process.env.TEST_SHOWS_URL || (PROFILE + '/shows');
const OUT_PATH  = path.join(__dirname, '..', 'shows.json');

const DAYS   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DAY_MAP = { mon:'Monday', tue:'Tuesday', wed:'Wednesday', thu:'Thursday', fri:'Friday', sat:'Saturday', sun:'Sunday' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────────────────────── date / title parsing (pure functions) ─────────────────────────

function etNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
}
function fmtEtDate(d) { return `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`; }

// Matches lines like:
//   "Mon, Jun 15, 5:00 PM"   "Mon, Jan 4, 2027, 5:00 PM"   "Mon 5:00 PM"
//   "Today 3:45 PM"          "Tomorrow 5:00 PM"            "Monday, Dec 14 at 5:00 PM"
const DATE_RE = /^(?:(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\.?,?\s+(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2}:\d{2}\s*[AP]M)|(Today|Tomorrow),?\s+(?:at\s+)?(\d{1,2}:\d{2}\s*[AP]M))\b/i;

function cleanTime(t) {
  return t.replace(/\s+/g, '').toUpperCase().replace(/(\d)(AM|PM)/, '$1 $2');
}

function parseDateLine(line) {
  const m = (line || '').trim().match(DATE_RE);
  if (!m) return null;
  if (m[6]) {
    const et = etNow();
    if (/tomorrow/i.test(m[6])) et.setDate(et.getDate() + 1);
    return { date: fmtEtDate(et), time: cleanTime(m[7]) + ' ET' };
  }
  const dayName = DAY_MAP[m[1].toLowerCase()];
  if (m[2] && m[3]) {
    const mon = m[2].slice(0, 3);
    const monFmt = mon.charAt(0).toUpperCase() + mon.slice(1).toLowerCase();
    return { date: `${dayName}, ${monFmt} ${parseInt(m[3], 10)}`, time: cleanTime(m[5]) + ' ET' };
  }
  return { date: dayName, time: cleanTime(m[5]) + ' ET' };
}

function classifyType(title, date) {
  const t = (title || '').toLowerCase();
  const d = (date  || '').toLowerCase();
  if (d.includes('monday') || t.includes('big show')) return 'big';
  if (t.includes('modern') || t.includes('value') || t.includes('prizm') || t.includes('chrome')) return 'modern';
  return 'popup';
}

const NOISE_LINE = /^(polakoff|live|upcoming|upcoming shows.*|shows|past shows|follow|following|remind me|reminded|set reminder|notify me|share|•|·|\d+|[\d.,]+\s*[km]?)$/i;

// Given the text lines belonging to ONE show card, pull out date/time + title.
function parseCardLines(lines) {
  lines = lines.map(l => l.trim()).filter(Boolean);
  const di = lines.findIndex(l => DATE_RE.test(l));
  if (di === -1) return null;
  const dt = parseDateLine(lines[di]);

  // Title = first meaningful line after the date line (falls back to lines before it)
  const after  = lines.slice(di + 1);
  const before = lines.slice(0, di).reverse();
  const title = [...after, ...before].find(l => !NOISE_LINE.test(l) && !DATE_RE.test(l) && l.length > 2);
  if (!title) return null;
  return { title: title.replace(/\s+/g, ' ').trim(), ...dt };
}

function liveId(href) {
  const m = (href || '').match(/\/live\/([0-9a-f-]{8,})/i);
  return m ? m[1] : null;
}

// Fallback: loose parse of the whole page text (no heading / "polakoff" line required).
// Returns shows without URLs (URLs get matched later by title).
function parseBodyTextLoose(bodyText) {
  const lines = bodyText.split('\n').map(l => l.trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!DATE_RE.test(lines[i])) continue;
    const card = parseCardLines(lines.slice(i, i + 4));
    if (card) out.push(card);
  }
  return out;
}

// ───────────────────────── embedded JSON fallback ─────────────────────────

function showsFromJson(root) {
  const found = [];
  const seen = new Set();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  (function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > 25 || seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node)) {
      const id = ['id', 'uuid', 'liveId', 'livestreamId'].map(k => node[k]).find(v => typeof v === 'string' && UUID.test(v));
      const title = ['title', 'name', 'label'].map(k => node[k]).find(v => typeof v === 'string' && v.length > 3);
      const timeKey = Object.keys(node).find(k => /(start|sched)/i.test(k) && (typeof node[k] === 'string' || typeof node[k] === 'number'));
      if (id && title && timeKey && /polakoff/i.test(JSON.stringify(node).slice(0, 4000))) {
        let v = node[timeKey];
        if (typeof v === 'number') v = v < 1e12 ? v * 1000 : v;
        const d = new Date(v);
        if (!isNaN(d) && d.getTime() > Date.now() - 3 * 3600 * 1000) {
          const et = new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
          const time = d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
          found.push({ title, date: fmtEtDate(et), time: time + ' ET', ts: d.getTime(), url: `https://www.whatnot.com/live/${id}` });
        }
      }
    }
    for (const k of Object.keys(node)) walk(node[k], depth + 1);
  })(root, 0);
  return found.sort((a, b) => a.ts - b.ts).map(({ ts, ...s }) => s);
}

// ───────────────────────── browser work ─────────────────────────

const STRATEGIES = [
  { name: 'desktop /shows',  url: SHOWS_URL, mobile: false },
  { name: 'desktop profile', url: PROFILE,   mobile: false },
  { name: 'mobile /shows',   url: SHOWS_URL, mobile: true  },
];

async function autoScroll(page) {
  await page.evaluate(async () => {
    for (let y = 0; y < 6; y++) {
      window.scrollBy(0, 700);
      await new Promise(r => setTimeout(r, 500));
    }
    window.scrollTo(0, 0);
  });
}

async function tryStrategy(browser, strat, attempt) {
  console.log(`\n--- Attempt ${attempt}: ${strat.name} ---`);
  const page = await browser.newPage();
  const jsonBodies = [];
  try {
    const realUA = (await browser.userAgent()).replace(/HeadlessChrome/g, 'Chrome');
    if (strat.mobile) {
      await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1');
      await page.setViewport({ width: 414, height: 896, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    } else {
      await page.setUserAgent(realUA);
      await page.setViewport({ width: 1440, height: 900 });
    }
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      Object.defineProperty(navigator, 'plugins',   { get: () => [1, 2, 3, 4, 5] });
      window.chrome = window.chrome || { runtime: {} };
    });

    page.on('response', async res => {
      try {
        const ct = res.headers()['content-type'] || '';
        if (!ct.includes('json')) return;
        const text = await res.text();
        if (text.length < 3000000 && /polakoff/i.test(text)) jsonBodies.push({ url: res.url(), text });
      } catch (_) {}
    });

    await page.goto(strat.url, { waitUntil: 'networkidle2', timeout: 60000 });
    console.log('Page title:', await page.title());

    // Give the shows time to appear; scroll to trigger lazy loading.
    try { await page.waitForSelector('a[href*="/live/"]', { timeout: 25000 }); }
    catch (_) { console.log('No /live/ links appeared after 25s'); }
    await autoScroll(page);
    await sleep(2500);

    const bodyText = await page.evaluate(() => document.body ? document.body.innerText : '');
    console.log(`Body text length: ${bodyText.length}`);

    // ── Method 1: one card per /live/ link ──
    const cards = await page.evaluate(() => {
      const out = [];
      const idOf = h => { const m = (h || '').match(/\/live\/([0-9a-f-]{8,})/i); return m ? m[1] : null; };
      const anchors = [...document.querySelectorAll('a[href*="/live/"]')];
      for (const a of anchors) {
        const id = idOf(a.href);
        // Climb to the biggest container that still holds ONLY this show's links
        // (that's the whole card: image + date badge + title + tags).
        let el = a;
        for (let i = 0; i < 8 && el.parentElement; i++) {
          const p = el.parentElement;
          const ids = new Set([...p.querySelectorAll('a[href*="/live/"]')].map(x => idOf(x.href)));
          if (ids.size > 1 || (p.innerText || '').length > 700) break;
          el = p;
        }
        out.push({ href: a.href, text: (el.innerText || a.innerText || '').trim(), aria: a.getAttribute('aria-label') || '' });
      }
      return out;
    });
    console.log(`/live/ links found: ${cards.length}`);

    const byId = new Map();
    for (const c of cards) {
      const id = liveId(c.href);
      if (!id || byId.has(id)) continue;
      let parsed = parseCardLines(c.text.split('\n'));
      if (!parsed && c.aria) parsed = parseCardLines(c.aria.split(/[\n|]/));
      if (parsed) byId.set(id, { ...parsed, url: `https://www.whatnot.com/live/${id}` });
    }
    let shows = [...byId.values()];
    console.log(`Method 1 (cards): ${shows.length} shows`);

    // ── Method 2: loose text parse + match titles to links ──
    if (shows.length === 0) {
      const loose = parseBodyTextLoose(bodyText);
      const links = await page.evaluate(() =>
        [...document.querySelectorAll('a[href*="/live/"]')].map(a => ({ href: a.href, text: (a.innerText || a.textContent || '').trim() })));
      shows = loose.map(s => {
        const t = s.title.toLowerCase();
        const hit = links.find(l => l.text.toLowerCase().includes(t) || (t.length > 20 && l.text.toLowerCase().includes(t.slice(0, 20))));
        return { ...s, url: hit ? hit.href.split('?')[0] : PROFILE };
      });
      console.log(`Method 2 (text): ${shows.length} shows`);
    }

    // ── Method 3: data embedded in the page / network responses ──
    if (shows.length === 0) {
      const fromJson = [];
      try {
        const nextData = await page.evaluate(() => {
          const el = document.getElementById('__NEXT_DATA__');
          return el ? el.textContent : null;
        });
        if (nextData) fromJson.push(...showsFromJson(JSON.parse(nextData)));
      } catch (_) {}
      for (const j of jsonBodies) {
        try { fromJson.push(...showsFromJson(JSON.parse(j.text))); } catch (_) {}
      }
      const seenIds = new Set();
      shows = fromJson.filter(s => !seenIds.has(s.url) && seenIds.add(s.url));
      console.log(`Method 3 (embedded data): ${shows.length} shows (from ${jsonBodies.length} JSON responses)`);
    }

    if (shows.length === 0) {
      // Diagnostics so we can see exactly what the headless browser was served
      console.log('\n⚠ Nothing found. DEBUG INFO (paste this log if you need help):');
      console.log('Final URL:', page.url());
      console.log('Body text (first 2500 chars):\n' + bodyText.slice(0, 2500));
      const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).slice(0, 60));
      console.log('First links:', JSON.stringify(links));
    }
    return { shows, bodyText };
  } finally {
    await page.close().catch(() => {});
  }
}

async function scrape() {
  console.log('=== DP Sports Cards — Show Scraper v2 ===');
  console.log('TZ:', process.env.TZ, '| now (ET):', fmtEtDate(etNow()));

  const CHROME_PATH = process.env.CHROME_PATH;
  if (!CHROME_PATH) throw new Error('CHROME_PATH not set');

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--disable-blink-features=AutomationControlled', '--window-size=1440,900', '--lang=en-US'
    ]
  });

  let shows = [];
  try {
    for (let i = 0; i < STRATEGIES.length && shows.length === 0; i++) {
      try {
        const r = await tryStrategy(browser, STRATEGIES[i], i + 1);
        shows = r.shows;
        if (shows.length === 0 && /no shows|nothing at the moment/i.test(r.bodyText)) console.log('Whatnot served a "no shows" page — will retry (this page can be flaky).');
      } catch (e) {
        console.log(`Attempt ${i + 1} error: ${e.message}`);
      }
      if (shows.length === 0 && i < STRATEGIES.length - 1) await sleep(20000);
    }
  } finally {
    await browser.close();
  }

  // Deduplicate (by URL, then title+date), cap at 20
  const seen = new Set();
  shows = shows.filter(s => {
    const k = s.url && s.url !== PROFILE ? s.url : `${s.title}|${s.date}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, 20).map(s => ({
    title: s.title, date: s.date, time: s.time, type: classifyType(s.title, s.date), url: s.url || PROFILE
  }));

  if (shows.length === 0) {
    // Never wipe the site over an empty/odd page load — keep the last good list and fail loudly.
    console.error('\n✖ No shows found on any attempt. Leaving shows.json unchanged.');
    process.exit(1);
  }

  fs.writeFileSync(OUT_PATH, JSON.stringify({ lastUpdated: new Date().toISOString(), shows }, null, 2));
  console.log(`\n=== SAVED ${shows.length} shows ===`);
  shows.forEach(s => console.log(`  [${s.type}] "${s.title}" | ${s.date} | ${s.time} | ${s.url.replace('https://www.whatnot.com', '')}`));
}

if (require.main === module) {
  scrape().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
}

module.exports = { parseDateLine, parseCardLines, parseBodyTextLoose, showsFromJson, liveId };
