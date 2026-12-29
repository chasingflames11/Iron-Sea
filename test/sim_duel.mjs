import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 3).join(' | ')); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 600));
const pairs = [[3,3],[4,3],[5,4],[2,2],[1,1],[3,2],[4,4],[5,5]];
for (const [a, b2] of pairs) {
  const r = await page.evaluate(async (a, b2) => {
    const app = window.__app;
    const { makeShip } = await import('./js/designs.js');
    const { initAI } = await import('./js/ai.js');
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: b2, ally: false, name: 'B', sd: makeShip(b2, 33, 'B') }];
    app.showScreen('battle');
    const { Battle } = await import('./js/game.js');
    app.battle = new Battle(app, { playerSd: makeShip(a, 11, 'A'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const A = bt.ships[0], B = bt.ships[1];
    initAI(A, { skill: 3 }); initAI(B, { skill: 3 });
    let firstHit = null, steps = 0;
    for (let i = 0; i < 60 * 400; i++) {
      bt.fixedUpdate(1 / 60); steps++;
      if (firstHit === null && (A.lostCells > 0 || B.lostCells > 0)) firstHit = +bt.time.toFixed(0);
      if (bt.ended) break;
      if (A.status === 'sinking' || B.status === 'sinking') { if (A.status === 'sinking' && B.status === 'sinking') break; }
    }
    return { pair: `${a}v${b2}`, t: +bt.time.toFixed(0), firstHit, ended: bt.ended, A: `${A.status}:lost${A.lostCells}:fl${Math.round(A.floodRatio() * 100)}:ammo${A.blocks.filter(x => x.type === 'gun').map(g => g.ammo).join('/')}`, B: `${B.status}:lost${B.lostCells}:fl${Math.round(B.floodRatio() * 100)}:ammo${B.blocks.filter(x => x.type === 'gun').map(g => g.ammo).join('/')}`, dist: Math.round(Math.hypot(A.x - B.x, A.z - B.z)) };
  }, a, b2);
  console.log(JSON.stringify(r));
}
console.log('ERRS', errs.length);
await browser.close();
