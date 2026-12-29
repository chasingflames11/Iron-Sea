import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
page.on('pageerror', e => console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 4).join(' | ')));
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 600));
const res = await page.evaluate(async () => {
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { initAI } = await import('./js/ai.js');
  app.ais = [{ tier: 3, ally: false, name: '敌A', sd: makeShip(3, 3, '敌A') }];
  app.startBattle();
  const b = app.battle;
  b.paused = true;
  initAI(b.player, { skill: 3 });
  initAI(b.ships[1], { skill: 3 });
  // instrument
  const stats = { hits: 0, dmg: 0, byKind: {}, spawnCnt: {}, near: {}, hitDetail: [] };
  const origTake = b.player.takeHit.bind(b.player);
  for (const s of b.ships) {
    const o = s.takeHit.bind(s);
    s.takeHit = (p, d, o2) => { const r = o(p, d, o2); if (r && r.hit) { stats.hits++; stats.dmg += d; } return r; };
  }
  const origSpawn = b.weapons.spawn.bind(b.weapons);
  b.weapons.spawn = (owner, kind, origin, dir, opts) => { stats.spawnCnt[kind] = (stats.spawnCnt[kind] || 0) + 1; return origSpawn(owner, kind, origin, dir, opts); };
  // record min distances of shells to enemies
  const minD = {};
  for (let i = 0; i < 60 * 90 && !b.ended; i++) {
    b.fixedUpdate(1 / 60);
    if (i % 6 === 0) {
      for (const w of b.weapons.list) {
        if (w.kind === 'shell' && !w.interceptor) {
          for (const s of b.ships) {
            if (s.team === w.team) continue;
            const d = Math.hypot(w.pos.x - s.pos.x, w.pos.z - s.pos.z);
            const key = 'gun';
            if (!minD[key] || d < minD[key].d) minD[key] = { d: +d.toFixed(1), y: +w.pos.y.toFixed(1), sy: +s.pos.y.toFixed(1), t: +b.time.toFixed(1) };
          }
        }
      }
    }
  }
  const g = b.player.blocks.filter(x => x.type === 'gun').map(x => ({ ammo: x.ammo, alive: x.alive, cd: +x.cd.toFixed(2), yaw: +b.player.ctrl(x).yaw.toFixed(2), wy: +b.player.ctrl(x).wantYaw.toFixed(2), p: +b.player.ctrl(x).pitch.toFixed(2), wp: +b.player.ctrl(x).wantPitch.toFixed(2) }));
  return { t: b.time, stats, minD, g, ships: b.ships.map(s => ({ n: s.name, st: s.status, hp: Math.round((1 - s.damageRatio()) * 100) })), dist: Math.hypot(b.ships[0].x - b.ships[1].x, b.ships[0].z - b.ships[1].z) };
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
