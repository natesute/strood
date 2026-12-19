import { readFileSync, writeFileSync } from 'node:fs';
const load = path => import(`data:text/javascript;base64,${Buffer.from(readFileSync(new URL(path, import.meta.url))).toString('base64')}`);
const { diffLines } = await load('../src/line-diff.js');
const { paintInterferenceValues } = await load('../src/interference-field.js');
const original = await load('./reference/src/line-diff.js');
function compare(functions, iterations = 30) {
  const entries = Object.entries(functions);
  for (const [, fn] of entries) for (let i = 0; i < 15; i++) fn(i);
  const samples = Object.fromEntries(entries.map(([name]) => [name, []]));
  for (let round = 0; round < 9; round++) {
    for (let offset = 0; offset < entries.length; offset++) {
      const [name, fn] = entries[(round + offset) % entries.length];
      const start = performance.now();
      for (let i = 0; i < iterations; i++) fn(i + round * iterations);
      samples[name].push((performance.now() - start) / iterations);
    }
  }
  return Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, {
    medianMs: [...values].sort((a,b)=>a-b)[4], samplesMs: values,
  }]));
}
const code = Array.from({length:1000},(_,i)=>`line ${i}`).join('\n');
const changed = code.replace('line 500','line changed');
const sources = Array.from({length:6},(_,i)=>({fx:30+i*12,fy:50+i*5,k:.2+i*.03,phase:0}));
const moving = Array.from({length:300},(_,i)=>sources.map(s=>({...s,k:s.k+i*.00001,phase:i*.13})));
const fixed = Array.from({length:300},(_,i)=>sources.map(s=>({...s,phase:i*.13})));
const directOutput = new Float32Array(150*150);
function direct(sources) {
  const norm = 1 / sources.length;
  for(let y=0,index=0;y<150;y++) for(let x=0;x<150;x++,index++) {
    let sum=0;
    for(const s of sources) { const dx=x-s.fx,dy=y-s.fy;sum+=Math.cos(Math.sqrt(dx*dx+dy*dy)*s.k-s.phase); }
    directOutput[index]=sum*norm;
  }
  return directOutput;
}
const field={}, changing={};
const results={
  method: 'Nine rounds of 30 calls after warmup, rotating execution order; identical six-source equations and output buffers.',
  diff: compare({before:()=>original.diffLines(code,changed),after:()=>diffLines(code,changed)}),
  heldWave: compare({before:i=>direct(fixed[i]),after:i=>paintInterferenceValues(field,150,150,fixed[i])}),
  changingWave: compare({before:i=>direct(moving[i]),after:i=>paintInterferenceValues(changing,150,150,moving[i])}),
};
console.log(JSON.stringify(results));writeFileSync(new URL('./results/kernels.json',import.meta.url),JSON.stringify(results,null,2));
