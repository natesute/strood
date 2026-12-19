const {chromium}=require('@playwright/test');
const fs=require('node:fs/promises');
(async()=>{const browser=await chromium.launch();try{
 const page=await browser.newPage({viewport:{width:1000,height:650}});
 await page.goto('http://127.0.0.1:5173/performance/render-song.html');
 const results=await page.evaluate(async()=>{
  const before=await import('/performance/reference/src/graph-background.js');
  const after=await import('/src/graph-background.js');
  const controllers=[before,after].map(module=>{const viewport=document.createElement('div');viewport.style.cssText='position:fixed;width:1000px;height:650px;left:0;top:0';document.body.append(viewport);const bg=module.createGraphBackground({viewport});bg.setMode('sky');bg.setActive(true);bg.setCamera(0,0,.4);return bg;});
  // Let font/resize work settle before measuring synchronous, interleaved tiles.
  await document.fonts.ready;
  await new Promise(resolve=>setTimeout(resolve,500));
  const samples=[[],[]];
  for(let i=0;i<24;i++)for(let offset=0;offset<2;offset++){
   const j=(i+offset)%2;const start=performance.now();controllers[j].setCamera((i+1)*-2200,0,.4);const duration=performance.now()-start;if(i>=4)samples[j].push(duration);
  }
  controllers.forEach(c=>c.destroy());
  return {method:'20 paired forced tile renders at 1000x650, scale .4; alternating order after four warmup tiles',beforeMs:samples[0],afterMs:samples[1]};
 });
 console.log(results);await fs.writeFile('performance/results/clouds.json',JSON.stringify(results,null,2));
}finally{await browser.close();}})().catch(e=>{console.error(e);process.exitCode=1;});
