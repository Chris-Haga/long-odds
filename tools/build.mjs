// Reassemble src/ into one self-contained HTML file: dist/long-odds.html
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
const r = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const mods = JSON.parse(r('modules.json'));
const out = [
  r('head.html').trimEnd(),
  '<style>', r('style.css').trimEnd(), '</style>', '',
  r('body.html').trimEnd(),
  '<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>',
  "<script>if (!window.THREE) { document.documentElement.classList.add('no-three'); window.LO_NO_THREE = true; }</script>",
  '<script>',
  ...mods.map((m) => '/* ===== ' + m + ' ===== */\n' + r(m).trimEnd()),
  '</script>', '',
].join('\n');
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'long-odds.html'), out);
console.log('dist/long-odds.html', (out.length / 1024).toFixed(0) + ' KB', out.split('\n').length + ' lines');
