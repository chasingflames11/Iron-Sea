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
  const ws = await import('./js/weaponsys.js');
  app.ais = [{ tier: 3, ally: false, name: '敌A', sd: makeShip(3, 3, '敌A') }];
  app.startBattle();
  const b = app.battle; b.paused = true;
  initAI(b.player, { skill: 3 }); initAI(b.ships[1], { skill: 3 });
  const P = b.player, T = b.ships[1];
  const recs = [];
  const origSpawn = b.weapons.spawn.bind(b.weapons);
  b.weapons.spawn = (owner, kind, origin, dir, opts) => {
    const w = origSpawn(owner, kind, origin, dir, opts);
    if (kind === 'gun' && owner === P && recs.length < 10 && b.time > 15) {
      const gun = P.blocks.find(x => x.type === 'gun');
      const pred = ws.predictAimPoint(P, gun, T, ws.muzzleSpeedOf(gun) * 1.05);
      const guns = P.blocks.filter(x => x.type === 'gun').map(x => { const c = P.ctrl(x); return { id: x.id, yaw: +c.yaw.toFixed(3), wy: +c.wantYaw.toFixed(3), p: +c.pitch.toFixed(3), wp: +c.wantPitch.toFixed(3), bias: x.aiBias && [+x.aiBias.y.toFixed(4), +x.aiBias.p.toFixed(4)], cd: +x.cd.toFixed(2) }; });
      recs.push({ t: +b.time.toFixed(2), origin: origin.toArray().map(v => +v.toFixed(1)), dir: dir.toArray().map(v => +v.toFixed(3)), v: +w.vel.length().toFixed(0), pred: [pred.x, pred.z].map(v => +v.toFixed(1)), T0: [T.x, T.z, +T.heading.toFixed(2), +T.turnRate.toFixed(2)], minD: 1e9, w, guns });
    }
    return w;
  };
  for (let i = 0; i < 60 * 40 && recs.length < 6; i++) {
    b.fixedUpdate(1 / 60);
    for (const r of recs) {
      if (r.w.dead || r.done) continue;
      const d = Math.hypot(r.w.pos.x - T.x, r.w.pos.z - T.z);
      if (d < r.minD) { r.minD = +d.toFixed(1); r.minY = +r.w.pos.y.toFixed(1); r.dt = +(b.time - r.t).toFixed(2); r.Tat = [T.x, T.z].map(v => +v.toFixed(1)); r.Sat = [r.w.pos.x, r.w.pos.y, r.w.pos.z].map(v => +v.toFixed(1)); }
      if (r.w.pos.y < 0.2) r.done = true;
    }
  }
  return recs.map(({ w, ...rest }) => rest);
});
res.forEach(r => console.log(JSON.stringify(r)));
await browser.close();
