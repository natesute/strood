const { chromium } = require('@playwright/test');
const fs = require('node:fs/promises');
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
  await page.addInitScript(()=>localStorage.setItem('strudel_song_name','glass engine'));
  await page.goto('http://127.0.0.1:5173');
  await page.waitForFunction(()=>document.querySelector('.cm-content')?.textContent.includes('GLASS ENGINE'));
  await page.getByRole('button',{name:'Play',exact:true}).click();
  await page.getByRole('button',{name:'Pause',exact:true}).waitFor();
  await page.waitForTimeout(3500);
  const meter=await page.evaluate(async()=>{const {readMasterMeter}=await import('/src/audio-engine.js');return readMasterMeter();});
  await page.getByRole('button',{name:'Graph',exact:true}).click();
  await page.waitForTimeout(1500);
  const graph=await page.evaluate(()=>({nodes:document.querySelectorAll('.graph-node').length,visualisers:document.querySelectorAll('.graph-visualizer-node').length,sections:[...document.querySelectorAll('.graph-section')].map(e=>e.dataset.section),diagnostic:document.getElementById('diagnostics').hidden?null:document.getElementById('diagnostic-message').textContent}));
  await page.screenshot({path:'performance/results/glass-engine.jpg',type:'jpeg',quality:65});
  await page.getByRole('button',{name:'Stop',exact:true}).click();
  console.log(JSON.stringify({meter,graph,errors}));
  await fs.writeFile('performance/results/song-check.json',JSON.stringify({meter,graph,errors},null,2));
  await page.goto('http://127.0.0.1:5173/performance/render-song.html');
  await page.waitForFunction(()=>typeof window.renderSong==='function');
  const download=page.waitForEvent('download',{timeout:180000});
  const render=page.evaluate(()=>window.renderSong('glass engine', 24, 32));
  const [file, result] = await Promise.all([download, render]);
  await file.saveAs('performance/results/glass-engine-excerpt.wav');
  await fs.writeFile('performance/results/song-render.json', JSON.stringify({result, errors}, null, 2));
  console.log(result);
  console.log({errors});
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
