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
  const P = b.player, T = b.ships[1], gun = P.blocks.find(x => x.type === 'gun');
  const out = [];
  for (let i = 0; i < 60 * 30; i++) {
    b.fixedUpdate(1 / 60);
    if (i === 60 * 20) {
      // 预测 1.5s 后的位置，然后实际推进 1.5s
      const lead = ws.predictAimPoint(P, gun, T, ws.muzzleSpeedOf(gun) * 1.05);
      const dist0 = Math.hypot(T.x - P.x, T.z - P.z);
      const st0 = { h: T.heading, tr: T.turnRate, sp: T.speed, x: T.x, z: T.z };
      for (let k = 0; k < 90; k++) b.fixedUpdate(1 / 60);
      out.push({ dist0: +dist0.toFixed(0), pred: [lead.x, lead.z].map(v => +v.toFixed(1)), actual: [T.x, T.z].map(v => +v.toFixed(1)), err: +Math.hypot(lead.x - T.x, lead.z - T.z).toFixed(1), st0: { h: +st0.h.toFixed(2), tr: +st0.tr.toFixed(2), sp: +st0.sp.toFixed(1) }, st1: { h: +T.heading.toFixed(2), tr: +T.turnRate.toFixed(2), sp: +T.speed.toFixed(1) } });
    }
    if (i === 60 * 25) {
      const lead = ws.predictAimPoint(P, gun, T, ws.muzzleSpeedOf(gun) * 1.05);
      const st0 = { h: T.heading, tr: T.turnRate, sp: T.speed };
      for (let k = 0; k < 90; k++) b.fixedUpdate(1 / 60);
      out.push({ pred: [lead.x, lead.z].map(v => +v.toFixed(1)), actual: [T.x, T.z].map(v => +v.toFixed(1)), err: +Math.hypot(lead.x - T.x, lead.z - T.z).toFixed(1), st0: { h: +st0.h.toFixed(2), tr: +st0.tr.toFixed(2), sp: +st0.sp.toFixed(1) }, st1: { h: +T.heading.toFixed(2), tr: +T.turnRate.toFixed(2), sp: +T.speed.toFixed(1) } });
    }
  }
  return out;
});
res.forEach(r => console.log(JSON.stringify(r)));
await browser.close();
