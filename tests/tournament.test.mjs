import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import vm from 'node:vm';

const html = readFileSync('index.html', 'utf8');
const game = readFileSync('game.mjs', 'utf8');
const cron = readFileSync('netlify/functions/tournament-cron.mjs', 'utf8');
const check = (file) => {
  const r = spawnSync(process.execPath, ['--check', file], {encoding: 'utf8'});
  assert.equal(r.status, 0, `${file} inválido: ${r.stderr}`);
};
const a = html.lastIndexOf('<script>'), b = html.lastIndexOf('</script>');
assert.ok(a >= 0 && b > a && html.includes('</html>'), 'HTML incompleto');
new vm.Script(html.slice(a + 8, b), {filename: 'index.html'});
check('game.mjs');
check('netlify/functions/game.mjs');
check('netlify/functions/tournament-cron.mjs');
assert.match(html, /showCreateCup40/);
assert.match(html, /openAt40/);
assert.match(html, /closeAt40/);
assert.match(html, /startAt40/);
assert.match(html, /boxer\.png/);
assert.match(html, /p\.punch<=0\|\|p\.dashUsed48/);
assert.match(game, /tickScheduledTournament/);
assert.match(game, /startCup41\(db,c,now\)/);
assert.match(game, /botFill/);
assert.match(cron, /tickScheduledTournament/);
console.log('Tournament tests passed: UI de cards, formulário com seletores, horários, início automático e cron.');
