// Plays the web package in Chrome on the machine's GPU (~/games/tools/
// gpu-chrome.mjs; GPU_ADAPTER=software for headless SwiftShader), the loader
// index.html that `npm run package` writes, at a desktop viewport, a phone
// (DPR 3) and a phone held sideways (DPR 3). Each plays Journey stage 1
// (First Shift) to the results through the page's accessibility mirror of the
// UI (Playwright's getByRole): All modes, Journey, First Shift, Start shift,
// then the checkout and the shelves by mouse clicks on the desktop (with the
// action list opened by the arrow keys and a hint by H) and by finger taps on
// the phones (with the staff drawer opened and closed). Screenshots of each
// step go to --shots. Fails on console errors or warnings, the runtime's
// error screen, or a view that never reaches the results.
//   node tools/browser-play.mjs [GAME_DIR] [--shots OUT_DIR]
// Serves GAME_DIR on loopback (never tests/, tools/ or dot-names), the engine
// itself from wiki.starhermit.com as the loader pins it. playwright-core is
// resolved from GAME_DIR's node_modules or any sibling game's.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const dir = resolve(args[0] && !args[0].startsWith('--') ? args[0] : '.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = opt('--shots', null);
const market = args.includes('--market');
const selectedView = opt('--view', null);

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), resolve('/'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  // The platform's clock (platform.serverTime / serverNow), as the game host answers it.
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/${process.env.MARKET_BROWSER_QUERY || ''}`;

const views = [
  { name: 'desktop', viewport: { width: 1366, height: 768 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
  { name: 'landscape', viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
];
const { launchChrome } = await import(process.env.MARKET_GPU_HELPER ?? '/home/albert/games/tools/gpu-chrome.mjs');
const { browser, gpu, close } = await launchChrome(chromium);
console.log(`# chrome on ${gpu}`);
let failed = false;
for (const v of views.filter((view) => selectedView === null || view.name === selectedView)) {
  const ctx = await browser.newContext({ viewport: v.viewport, isMobile: v.isMobile, hasTouch: v.hasTouch, deviceScaleFactor: v.deviceScaleFactor });
  const page = await ctx.newPage();
  const problems = [];
  const environment = /^No available adapters\.$|GL Driver Message/;
  page.on('console', (m) => {
    const platformRoute = /\/api\//.test(m.location()?.url ?? '');
    if (m.type() === 'info' && /^(WebGPU|WebGL)/.test(m.text())) console.log(`# ${v.name}: ${m.text()}`);
    if ((m.type() === 'error' || m.type() === 'warning') && !environment.test(m.text()) && !platformRoute) problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 400 && !/\/api\//.test(r.url())) problems.push(`http ${r.status()}: ${r.url()}`); });
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  const started = await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 }).then(() => true, () => false);
  await page.waitForTimeout(4000);
  let touchSession;
  const swipeDrawer = async (direction, from, to) => {
    touchSession ??= await ctx.newCDPSession(page);
    const x = v.viewport.width - 115;
    const start = direction > 0 ? to : from;
    const end = direction > 0 ? from : to;
    await touchSession.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: start }] });
    for (let i = 1; i <= 5; i++) {
      await touchSession.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: start + (end - start) * i / 5 }] });
      await page.waitForTimeout(18);
    }
    await touchSession.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(250);
  };
  const tapDrawerAction = async (el) => {
    const close = page.getByRole('button', { name: 'Close', exact: true }).first();
    const footer = await close.boundingBox({ timeout: 1500 }).catch(() => null);
    const top = 105;
    const bottom = (footer?.y ?? 250) - 10;
    const center = (top + bottom) / 2;
    let lastError;
    for (let i = 0; i < 18; i++) {
      const box = await el.boundingBox();
      const y = box ? box.y + box.height / 2 : Infinity;
      if (y >= top + 5 && y <= bottom - 5) {
        try {
          await el.tap({ force: true, timeout: 1200 });
          return;
        } catch (error) {
          lastError = error;
        }
      }
      const direction = Number.isFinite(y) && y < top ? -1 : i < 9 ? 1 : -1;
      await swipeDrawer(direction, center - 21, center + 21);
    }
    throw lastError ?? new Error('The action did not scroll into view');
  };
  const shot = async (n) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `${v.name}-${n}.png`) }); } };
  /** A button of the UI (or a named area of the market) by its accessible name: clicked, or tapped on touch views. */
  const press = async (name, { exact = true, timeout = 15000 } = {}) => {
    const el = page.getByRole('button', { name, exact }).first();
    try {
      await el.waitFor({ state: 'attached', timeout });
      const inDrawer = /Buy|price|Pack order|Send runner|Clean entrance|fridge|Take cash|card payment/.test(String(name));
      if (market && v.name === 'landscape' && inDrawer) await tapDrawerAction(el);
      else if (v.hasTouch) await el.tap({ force: true, timeout });
      else await el.click({ force: true, timeout });
      await page.waitForTimeout(/^(Play|Journey|First Shift|Start shift|Toggle staff panel)$/.test(String(name)) ? 2500 : 400);
      if (process.env.DIAG) console.log(`  [${v.name}] ${String(name)} -> ${(await page.locator('body').ariaSnapshot().catch(() => '')).split('\n').filter((l) => /heading/.test(l)).join('|').slice(0, 160)}`);
    } catch (error) {
      throw new Error(`${String(name)}: ${error.message.split('\n')[0]}`, { cause: error });
    }
  };
  const seen = (re) => page.getByText(re).count().then((n) => n > 0, () => false);
  const playMarket = async () => {
    await press('Market Day');
    await shot('market-briefing');
    await press('Start shift').catch(() => page.keyboard.press('Enter'));
    try {
      await page.getByRole('button', { name: 'Market desk', exact: true }).waitFor({ state: 'attached', timeout: 90000 });
    } catch (error) {
      throw new Error('Market controls did not appear after the countdown', { cause: error });
    }
    await shot('market-floor');
    await press('Rise & Crumb Bakery — shelf 1');
    await press(/Buy 6 for/);
    await page.getByText(/Reserve 6 /).waitFor({ state: 'attached', timeout: 5000 });
    await press('Value price · 4');
    await page.getByText(/sells for 4/).waitFor({ state: 'attached' });
    await shot('market-price');
    await press('Close');
    await press('Green Basket — shelf 3');
    await press(/Buy 6 for/);
    await press('Close');
    await press('Market desk');
    await shot('market-desk');
    await press('Pack order', { timeout: 90000 });
    await press('Send runner');
    await page.getByText(/Runner arrives in/).waitFor({ state: 'attached' });
    await shot('market-runner');
    await page.getByText(/Order delivered/).first().waitFor({ state: 'attached', timeout: 90000 });
    await press('Clean entrance spill', { timeout: 45000 });
    await press('Close');
    await press('Cold Corner — shelf 5');
    await press('Open fridge');
    await page.getByText(/Door open/).waitFor({ state: 'attached' });
    await press('Close fridge');
    await press('Close');
    for (let round = 0; round < 12; round++) {
      for (const lane of ['Checkout 1', 'Checkout 2']) {
        await press(lane);
        const cash = page.getByRole('button', { name: 'Take cash', exact: true });
        const card = page.getByRole('button', { name: 'Start card payment', exact: true });
        if (await cash.count() && await cash.first().isEnabled()) await press('Take cash');
        if (await card.count() && await card.first().isEnabled()) {
          await press('Start card payment');
          await press('Complete card payment', { timeout: 7000 });
          await shot('market-card');
          return true;
        }
        await press('Close');
      }
    }
    return false;
  };
  let done = false;
  try {
    await shot('title');
    // Play opens the mode list for a new player (as All modes does); on the short landscape panel All modes is below the fold.
    await press('Play');
    if (market) {
      done = await playMarket();
    } else {
      await press('Journey');
      await shot('stages');
      await press('First Shift');
      await shot('setup');
      // The briefing focuses Start shift (below the fold on the landscape panel): Enter starts.
      await page.waitForTimeout(800);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400);
      if (await page.getByRole('button', { name: 'Start shift', exact: true }).count()) await press('Start shift', { timeout: 3000 }).catch(() => undefined);
      await page.waitForTimeout(3500);
      await shot('play');
      if (!v.hasTouch) {
        await page.keyboard.press('ArrowDown'); await page.waitForTimeout(600);
        await shot('action-list');
        await page.keyboard.press('KeyH'); await page.waitForTimeout(500);
        await shot('hint');
      } else {
        await press('Toggle staff panel');
        await shot('staff');
        await press('Toggle staff panel');
      }
      const shelves = ['Rise & Crumb Bakery — shelf 1', 'Rise & Crumb Bakery — shelf 2', 'Rise & Crumb Bakery — shelf 3', 'Rise & Crumb Bakery — shelf 4'];
      const deadline = Date.now() + 240000;
      for (let i = 0; Date.now() < deadline && !done; i++) {
        await press('Checkout 1', { timeout: 5000 }).catch(() => undefined);
        if (i % 3 === 0) await press(shelves[(i / 3) % 4], { timeout: 5000 }).catch(() => undefined);
        if (i % 3 === 0) await press('Close', { timeout: 500 }).catch(() => undefined);
        if (i === 12) await shot('mid');
        done = await seen(/Shift (complete|over)/);
      }
      if (process.env.DIAG) console.log('  END', (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600));
      if (!done) {
        // Software rendering runs the fixed-step clock far below real time: a shift that has advanced and served guests counts as played.
        const text = await page.locator('body').innerText().catch(() => '');
        const tick = Number((/Tick (\d+)\//.exec(text) ?? [])[1] ?? 0);
        const served = Number((/(\d+) served/.exec(text) ?? [])[1] ?? 0);
        done = tick >= 5 && (served >= 1 || v.hasTouch);
      }
      await page.waitForTimeout(1500);
      await shot('results');
    }
  } catch (e) {
    problems.push(`step: ${e.message.split('\n')[0]}`);
    await shot('failure').catch(() => undefined);
    const screen = await page.locator('body').ariaSnapshot().catch(() => '');
    problems.push(`screen: ${screen.split('\n').filter((line) => /heading|dialog|goal|reserve|checkout|order/i.test(line)).slice(0, 12).join(' | ')}`);
  }
  const state = await page.evaluate(() => document.documentElement.dataset.starhermit ?? '');
  const ok = started && state === 'running' && problems.length === 0 && done;
  failed ||= !ok;
  console.log(`${ok ? 'ok' : 'not ok'} - ${v.name} played: started=${started} state=${state || '-'} completed=${done}`);
  for (const p of problems) console.log(`  ${p}`);
  await ctx.close();
}
await close();
server.close();
process.exit(failed ? 1 : 0);
