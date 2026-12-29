import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 4).join(' | ')); });
page.on('console', m => { if (m.type() === 'error') console.log('[cerr]', m.text().slice(0, 200)); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 600));
const res = await page.evaluate(async () => {
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { initAI } = await import('./js/ai.js');
  const out = [];
  // 用 3 级驱逐舰模板作为玩家
  app.ais = [];
  const cfgs = [{ tier: 3, ally: false }, { tier: 4, ally: false }, { tier: 3, ally: true }];
  cfgs.forEach((c, i) => app.ais.push({ tier: c.tier, ally: c.ally, name: ['敌A', '敌B', '友C'][i], sd: makeShip(c.tier, i * 77 + 3, ['敌A', '敌B', '友C'][i]) }));
  app.startBattle();
  const b = app.battle;
  b.paused = true; // 停止 rAF 模拟推进，手动步进
  // 玩家也交给 AI 控制，模拟真实交火
  initAI(b.player, { skill: 2 });
  const log = [];
  let steps = 0;
  for (let i = 0; i < 60 * 150 && !b.ended; i++) {
    b.fixedUpdate(1 / 60); steps++;
    if (i % 600 === 0) {
      log.push({ t: +b.time.toFixed(0), ships: b.ships.map(s => `${s.name}:${s.status}:hp${Math.round((1 - s.damageRatio()) * 100)}:fl${Math.round(s.floodRatio() * 100)}:v${s.speed.toFixed(1)}`), w: b.weapons.list.length, st: { ...b.stats, time: +b.stats.time.toFixed(0) } });
    }
  }
  log.push({ end: true, t: +b.time.toFixed(1), ended: b.ended, stats: b.stats, ships: b.ships.map(s => `${s.name}:${s.status}:hp${Math.round((1 - s.damageRatio()) * 100)}:roll${s.roll.toFixed(2)}:lost${s.lostCells}:flood${Math.round(s.floodRatio() * 100)}`) });
  return log;
});
res.forEach(r => console.log(JSON.stringify(r)));
console.log('ERRS', errs.length);
await browser.close();
