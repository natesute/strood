const { chromium } = require('@playwright/test');
const fs = require('node:fs/promises');

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.addInitScript(() => localStorage.setItem('strudel_song_name', 'after hours'));
    await page.goto('http://127.0.0.1:5173');
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('AFTER HOURS'));
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    await page.waitForTimeout(4000);
    const meter = await page.evaluate(async () => (await import('/src/audio-engine.js')).readMasterMeter());
    await page.getByRole('button', { name: 'Graph', exact: true }).click();
    await page.waitForTimeout(1000);
    const graph = await page.evaluate(() => ({
      nodes: document.querySelectorAll('.graph-node').length,
      visualisers: document.querySelectorAll('.graph-visualizer-node').length,
      sections: [...document.querySelectorAll('.graph-section')].map(element => element.dataset.section),
      diagnostic: document.getElementById('diagnostics').hidden ? null : document.getElementById('diagnostic-message').textContent,
    }));
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await page.goto('http://127.0.0.1:5173/performance/render-song.html');
    await page.waitForFunction(() => typeof window.inspectSong === 'function');
    const sections = await page.evaluate(() => window.inspectSong('after hours'));
    console.log(JSON.stringify({ meter, graph, sections, errors }, null, 2));
    await fs.writeFile('performance/results/after-hours-check.json', JSON.stringify({ meter, graph, sections, errors }, null, 2));
    if (errors.length || graph.diagnostic || meter.peak <= 0) throw new Error('Live song validation failed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
