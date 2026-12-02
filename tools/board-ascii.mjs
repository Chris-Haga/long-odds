// Play one bot game and print the board at a given wave. node tools/board-ascii.mjs bot mapSeed seed wave
import { loadLO } from '../test/load.mjs';
import { makeBot } from '../test/bot.mjs';
const LO = loadLO();
const [bot = 'planner', mapSeed = 'bal1', seed = 1, atWave = 30] = process.argv.slice(2);
const g = LO.createGame({ seed: +seed, mapSeed, difficulty: 'normal' });
const act = makeBot(LO, g, bot);
let t = 0;
while (g.state.wave.current < +atWave && g.state.phase === 'playing') { if (t++ % 10 === 0) act(); g.step(); }
const S = g.state, G = g.geo, C = LO.CELL;
const ch = { [C.WATER]: '~', [C.GROUND]: '.', [C.ROAD]: '#', [C.BEACON]: 'B', [C.ROCK]: '^', [C.POND]: 'o', [C.GROVE]: 't' };
const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const lab = new Map(); S.units.forEach((u, i) => lab.set(u, letters[i % letters.length]));
let out = '';
for (let r = 0; r < G.rows; r++) { let l = ''; for (let c = 0; c < G.cols; c++) { const i = r * G.cols + c, u = S.board[i]; l += u ? lab.get(u) : G.cellKind(i) === C.BUILD ? '_' : ch[G.cellKind(i)]; } out += l + '\n'; }
console.log(`wave ${S.wave.current} phase ${S.phase} units ${S.units.length} credits ${S.economy.credits} enemies ${S.enemyCount}`);
console.log(out);
console.log(S.units.map((u) => lab.get(u) + ':' + u.def + '(' + u.rarity[0] + ',' + u.shape + ')').join(' '));
console.log('can buy gold:', JSON.stringify(g.can.buyTicket('gold')), 'levels of free cells:', G.buildableCells.filter((c) => !S.board[c]).map((c) => G.cellLevel(c)).join(''));
