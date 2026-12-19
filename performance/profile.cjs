// Run against a local Vite server: node performance/profile.cjs before
const { chromium } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const label = process.argv[2] || 'sample';
const baseURL = process.env.STROOD_PROFILE_URL || 'http://127.0.0.1:5173';
const duration = 8000;
const fixture = `setcpm(132/4)
const master = .25
const solo = 'all'
const track = (name, pattern, {gain = 1, mute = false} = {}) => pattern.mul({gain: master * gain * (!mute && (solo === 'all' || solo === name) ? 1 : 0)})
const bassNotes = note("<c2 eb2 g1 bb1>*4")
const bassVoice = bassNotes.sound("sawtooth").lpf(600).decay(.12).sustain(0)
const leadNotes = note("c4 eb4 g4 bb4 c5 g4 eb5 bb4*2")
const leadVoice = leadNotes.sound("sine").decay(.15).sustain(0)
const padNotes = note("<[c3,eb3,g3] [bb2,d3,f3]>").slow(2)
const padVoice = padNotes.sound("triangle").attack(.2).release(.3).lpf(1800)
const clicks = s("white*8").hpf(6000).decay(.03).sustain(0).gain(.2)
// @track bass | Bass
bass$: track('bass', bassVoice.orbit(1).color('#6fd6ff')._scope({width:400,height:100}))
// @track lead | Lead
lead$: track('lead', leadVoice.orbit(2).color('#7dffb0')._phase({size:200}))
// @track pad | Pad
pad$: track('pad', padVoice.orbit(3).color('#f2b475')._interference({size:200}))
// @track clicks | Clicks
clicks$: track('clicks', clicks.orbit(4).color('#ee75bf')._pendulum({size:200}))`;
async function main() {
  const browser = await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  const results = [];
  try {
    for (let trial = 0; trial < 3; trial++) {
      const page = await browser.newPage({viewport:{width:1440,height:900}});
      await page.route('**/api/songs/ms%20jackson', route => route.fulfill({body:fixture,contentType:'text/plain',headers:{etag:'"profile"'}}));
      await page.addInitScript(code => {localStorage.setItem('strudel_code',code);localStorage.setItem('strudel_song_name','ms jackson');}, fixture);
      await page.goto(baseURL);
      await page.getByRole('textbox',{name:'Song code',exact:true}).waitFor();
      await page.waitForTimeout(1000);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Performance.enable');
      await cdp.send('Profiler.enable');
      for (const mode of ['code-playing','graph-playing','graph-stopped']) {
        if (mode === 'code-playing') {await page.getByRole('button',{name:'Play',exact:true}).click();await page.getByRole('button',{name:'Pause',exact:true}).waitFor();}
        if (mode === 'graph-playing') await page.getByRole('button',{name:'Graph',exact:true}).click();
        if (mode === 'graph-stopped') await page.getByRole('button',{name:'Stop',exact:true}).click();
        await page.waitForTimeout(1500);
        const metrics = async()=>Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
        const before = await metrics();
        await cdp.send('Profiler.start');
        await page.waitForTimeout(duration);
        const {profile} = await cdp.send('Profiler.stop');
        const after = await metrics();
        const byId = new Map(profile.nodes.map(n=>[n.id,n]));
        const counts = new Map();
        profile.samples.forEach((id,i)=>{const f=byId.get(id).callFrame;const key=`${f.functionName || '(anonymous)'} ${f.url.replace(baseURL,'')}:${f.lineNumber+1}`;counts.set(key,(counts.get(key)||0)+profile.timeDeltas[i]);});
        const top = [...counts].sort((a,b)=>b[1]-a[1]).slice(0,18).map(([name,us])=>({name,ms:Math.round(us/1000)}));
        const result={trial,mode,seconds:after.Timestamp-before.Timestamp,taskMs:1000*(after.TaskDuration-before.TaskDuration),scriptMs:1000*(after.ScriptDuration-before.ScriptDuration),layoutMs:1000*(after.LayoutDuration-before.LayoutDuration),styleMs:1000*(after.RecalcStyleDuration-before.RecalcStyleDuration),heapMB:after.JSHeapUsedSize/1e6,top};
        results.push(result);
        console.log(JSON.stringify(result));
      }
      await page.close();
    }
  } finally {await browser.close();await fs.writeFile(path.join(__dirname,'results',`${label}.json`),JSON.stringify(results,null,2));}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
