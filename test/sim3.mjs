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
  // 只保留玩家开火，观察炮弹与目标的关系
  const P = b.player, T = b.ships[1];
  const samples = [];
  const shells = new Map();
  const origSpawn = b.weapons.spawn.bind(b.weapons);
  b.weapons.spawn = (owner, kind, origin, dir, opts) => {
    const w = origSpawn(owner, kind, origin, dir, opts);
    if (kind === 'gun' && owner === P && samples.length < 6) {
      const tv = { x: Math.cos(T.heading) * T.speed, z: -Math.sin(T.heading) * T.speed };
      shells.set(w, { launchT: b.time, origin: origin.toArray().map(x => +x.toFixed(1)), dir: dir.toArray().map(x => +x.toFixed(3)), tgt: [T.x, T.z].map(x => +x.toFixed(1)), tv: [tv.x, tv.z].map(x => +x.toFixed(1)), tp: T.pos.toArray().map(x => +x.toFixed(1)), minD: 1e9 });
    }
    return w;
  };
  let n = 0;
  for (let i = 0; i < 60 * 40 && !b.ended && samples.length < 6; i++) {
    b.fixedUpdate(1 / 60);
    for (const [w, rec] of shells) {
      if (w.dead) { if (!rec.done) { rec.done = true; rec.endT = +(b.time - rec.launchT).toFixed(2); rec.end = w.pos.toArray().map(x => +x.toFixed(1)); } continue; }
      const d = Math.hypot(w.pos.x - T.x, w.pos.z - T.z);
      if (d < rec.minD) { rec.minD = +d.toFixed(2); rec.minY = +w.pos.y.toFixed(1); rec.minT = +(b.time - rec.launchT).toFixed(2); rec.tposAtMin = [T.x, T.z, T.speed, +T.heading.toFixed(2)].map(x => +x.toFixed(1)); rec.shellAtMin = [w.pos.x, w.pos.y, w.pos.z].map(x => +x.toFixed(1)); }
    }
    if (i % 3600 === 3500) {
      const alive = [...shells.entries()].filter(([w, r]) => r.done);
      for (const [w, r] of alive) { samples.push(r); }
      if (samples.length >= 6) break;
    }
  }
  const arr = [...shells.values()].map(r => ({ ...r, origin: r.origin, dir: r.dir }));
  return arr.slice(0, 8);
});
res.forEach(r => console.log(JSON.stringify(r)));
await browser.close();
