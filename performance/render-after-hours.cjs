const { chromium } = require('@playwright/test');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const chunks = [];
  const errors = [];
  try {
    for (let start = 0; start < 56; start += 8) {
      const end = Math.min(start + 8, 56);
      const begin = Math.max(0, start - 2);
      const page = await browser.newPage();
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await page.goto('http://127.0.0.1:5173/performance/render-song.html');
      await page.waitForFunction(() => typeof window.renderSong === 'function');
      const [download, result] = await Promise.all([
        page.waitForEvent('download', { timeout: 120000 }),
        page.evaluate(({ begin, end }) => window.renderSong('after hours', begin, end, 134), { begin, end }),
      ]);
      const raw = `performance/results/after-hours-raw-${start}.wav`;
      const part = `performance/results/after-hours-part-${start}.wav`;
      await download.saveAs(raw);
      await page.close();
      const duration = (end - start) * 240 / 134;
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-af',
        `atrim=start=${(start - begin) * 240 / 134}:duration=${duration},asetpts=PTS-STARTPTS,afade=t=in:d=0.002,afade=t=out:st=${duration - .002}:d=0.002`, part]);
      chunks.push({ start, end, result, file: part });
      console.log(`Rendered bars ${start}-${end}: ${result.peakDb.toFixed(2)} dBFS peak`);
      if (errors.length || result.peakDb >= 0) throw new Error('Audio errors or clipping');
    }
    await fs.writeFile('performance/results/after-hours-concat.txt', chunks.map(chunk => `file 'after-hours-part-${chunk.start}.wav'`).join('\n'));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', 'performance/results/after-hours-concat.txt', '-c', 'copy', 'performance/results/after-hours.wav']);
    await fs.writeFile('performance/results/after-hours-render.json', JSON.stringify({
      method: 'Eight-bar offline sections with two bars of effect pre-roll and 2 ms boundary fades. Full single-pass export exceeded 180 seconds; short sections bound the scheduled audio graph. Export bypasses the app output compressor/limiter.',
      bpm: 134, bars: 56, seconds: 56 * 240 / 134, chunks, errors,
    }, null, 2));
    for (const chunk of chunks) {
      await fs.unlink(`performance/results/after-hours-raw-${chunk.start}.wav`);
      await fs.unlink(chunk.file);
    }
    await fs.unlink('performance/results/after-hours-concat.txt');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
