// Recreate the measured baseline without modifying the working checkout.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const target = path.join(__dirname, 'reference');
const revision = 'ef0e9619da5bf8e54108c0c0586add50a0a6ba68';
for (const name of execFileSync('git', ['ls-tree', '-r', '--name-only', revision], {cwd:root,encoding:'utf8'}).trim().split('\n')) {
  if (name.startsWith('public/') || name.startsWith('.claude/') || name.startsWith('.codex/')) continue;
  const destination = path.join(target,name);
  fs.mkdirSync(path.dirname(destination),{recursive:true});
  fs.writeFileSync(destination,execFileSync('git',['show',`${revision}:${name}`],{cwd:root,maxBuffer:16*1024*1024}));
}
// The preceding polish pass did not affect these playback measurements.
// Keep its app shell and styling equal on both sides of the comparison.
for (const name of ['main.js','style.css']) fs.copyFileSync(path.join(root,name),path.join(target,name));
for (const name of ['node_modules','public']) {
  if (!fs.existsSync(path.join(target,name))) fs.symlinkSync(path.join(root,name),path.join(target,name),'dir');
}
console.log(`Reference ready at ${target}`);
