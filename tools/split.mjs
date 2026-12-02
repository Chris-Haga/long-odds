// One-time: split long-odds-current.html into src/ files.
import fs from 'node:fs';
const L = fs.readFileSync('long-odds-current.html', 'utf8').split('\n');
const seg = (a, b) => L.slice(a - 1, b).join('\n') + '\n';
fs.writeFileSync('src/head.html', seg(2, 4));
fs.writeFileSync('src/style.css', seg(6, 714));
fs.writeFileSync('src/body.html', seg(716, 862));
const marks = [];
L.forEach((l, i) => { const m = l.match(/^\/\* ===== (\S+) ===== \*\/$/); if (m) marks.push([m[1], i + 1]); });
marks.push(['end', 9879]);
const order = [];
for (let k = 0; k < marks.length - 1; k++) {
  const [name, s] = marks[k]; const e = marks[k + 1][1] - 1;
  fs.writeFileSync('src/' + name, seg(s + 1, e)); order.push(name);
}
fs.writeFileSync('src/modules.json', JSON.stringify(order, null, 1) + '\n');
console.log(order);
