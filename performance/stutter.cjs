// Measures main-thread stalls, frame gaps and audio render load while using Strood.
// node stutter.cjs <label> [song names...]
const { chromium } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const label = process.argv[2] || 'run';
const songs = process.argv.slice(3).length ? process.argv.slice(3) : ['after hours', 'kids v2 - mgmt'];
const baseURL = process.env.STROOD_URL || 'http://localhost:5173';

function instrument() {
  const s = (window.__stutter = { phase: 'load', longTasks: [], frameGaps: [], capacity: [], contexts: [], phases: [] });
  s.mark = (name) => { s.phase = name; s.phases.push({ name, at: performance.now() }); };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) s.longTasks.push({ phase: s.phase, ms: Math.round(e.duration), at: Math.round(e.startTime) });
  }).observe({ entryTypes: ['longtask'] });
  let last = 0;
  const tick = (now) => {
    if (last && now - last > 34) s.frameGaps.push({ phase: s.phase, ms: Math.round(now - last) });
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const Native = window.AudioContext;
  window.AudioContext = class extends Native {
    constructor(...args) {
      super(...args);
      s.contexts.push(this);
      s.contextArgs = args;
      try {
        this.renderCapacity.addEventListener('update', (e) => s.capacity.push({
          phase: s.phase, avg: +e.averageLoad.toFixed(3), peak: +e.peakLoad.toFixed(3), underrun: +e.underrunRatio.toFixed(4),
        }));
        this.renderCapacity.start({ updateInterval: 1 });
      } catch (error) { s.capacityError = String(error); }
    }
  };
}

async function runSong(browser, song) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const consoleCounts = {};
  let currentPhase = 'load';
  page.on('console', (m) => {
    const text = m.text();
    const key = /skip query|too late|still loading|error/i.test(text) ? text.slice(0, 80) : null;
    if (key) { const k = `${currentPhase}: ${key}`; consoleCounts[k] = (consoleCounts[k] || 0) + 1; }
  });
  await page.addInitScript(instrument);
  await page.addInitScript((name) => { localStorage.removeItem('strudel_code'); localStorage.setItem('strudel_song_name', name); }, song);
  await page.goto(baseURL);
  await page.getByRole('textbox', { name: 'Song code', exact: true }).waitFor();
  await page.waitForTimeout(2500);
  const mark = (name) => (currentPhase = name, page.evaluate((n) => window.__stutter.mark(n), name));

  await mark('start');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await page.waitForTimeout(1500);
  await mark('code-playing');
  await page.waitForTimeout(8000);

  await mark('to-graph');
  await page.locator('#graph-view-btn').click();
  await page.waitForTimeout(2000);
  await mark('graph-playing');
  await page.waitForTimeout(6000);

  await mark('graph-zoom-pan');
  await page.mouse.move(720, 500);
  for (let i = 0; i < 24; i++) {
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, i < 12 ? -120 : 120);
    await page.keyboard.up('Control');
    await page.waitForTimeout(60);
  }
  for (let i = 0; i < 24; i++) { await page.mouse.wheel(i % 2 ? 90 : 0, i % 2 ? 0 : 90); await page.waitForTimeout(60); }
  await page.waitForTimeout(1500);

  await mark('to-code');
  await page.locator('#code-view-btn').click();
  await page.waitForTimeout(2000);

  await mark('scroll-code');
  await page.mouse.move(500, 500);
  for (let i = 0; i < 30; i++) { await page.mouse.wheel(0, i < 15 ? 400 : -400); await page.waitForTimeout(80); }
  await page.waitForTimeout(1000);

  await mark('edit-update');
  await page.getByRole('textbox', { name: 'Song code', exact: true }).click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type('\n// probe');
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(5000);

  await mark('stop');
  await page.locator('#stop-btn').click();
  await page.waitForTimeout(1000);

  const data = await page.evaluate(() => {
    const s = window.__stutter;
    const c = s.contexts[0];
    return {
      longTasks: s.longTasks, frameGaps: s.frameGaps, capacity: s.capacity, capacityError: s.capacityError,
      contextCount: s.contexts.length, contextArgs: s.contextArgs,
      baseLatency: c?.baseLatency, outputLatency: c?.outputLatency, sampleRate: c?.sampleRate,
    };
  });
  await page.close();
  return { song, consoleCounts, ...data };
}

function summarise(r) {
  const phases = ['start', 'code-playing', 'to-graph', 'graph-playing', 'graph-zoom-pan', 'to-code', 'scroll-code', 'edit-update', 'stop'];
  console.log(`\n== ${r.song}  ctx=${r.contextCount} args=${JSON.stringify(r.contextArgs)} baseLatency=${r.baseLatency} sr=${r.sampleRate}`);
  console.log('console:', JSON.stringify(r.consoleCounts));
  for (const p of phases) {
    const lt = r.longTasks.filter((x) => x.phase === p).map((x) => x.ms);
    const fg = r.frameGaps.filter((x) => x.phase === p).map((x) => x.ms);
    const cap = r.capacity.filter((x) => x.phase === p);
    const max = (a) => (a.length ? Math.max(...a) : 0);
    console.log(
      p.padEnd(15),
      `long n=${String(lt.length).padStart(2)} max=${String(max(lt)).padStart(4)} sum=${String(lt.reduce((a, b) => a + b, 0)).padStart(5)}`,
      `| gaps>34ms n=${String(fg.length).padStart(3)} max=${String(max(fg)).padStart(4)}`,
      `| audio avg=${max(cap.map((x) => x.avg)).toFixed(2)} peak=${max(cap.map((x) => x.peak)).toFixed(2)} underrun=${max(cap.map((x) => x.underrun)).toFixed(3)}`,
    );
  }
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
  const results = [];
  try {
    for (const song of songs) {
      const r = await runSong(browser, song);
      results.push(r);
      summarise(r);
    }
  } finally {
    await browser.close();
    await fs.writeFile(path.join(__dirname, 'results', `stutter-${label}.json`), JSON.stringify(results, null, 2));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
