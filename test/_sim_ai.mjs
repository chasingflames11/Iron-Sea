import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--no-sandbox'] });
const page = await browser.newPage();
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 600));
const pairs = [[1,1],[2,2],[3,3],[4,3],[5,4],[5,5],[2,3],[4,5]];
for (const [a, b2] of pairs) {
  const r = await page.evaluate(async (a, b2) => {
    const app = window.__app;
    const { autoDesignShip } = await import('./js/designs.js');
    const { initAI } = await import('./js/ai.js');
    const { Battle } = await import('./js/game.js');
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    const seedA = Math.floor(Math.random()*999999)+1, seedB = Math.floor(Math.random()*999999)+1;
    const sdA = autoDesignShip(a, seedA, 'A'), sdB = autoDesignShip(b2, seedB, 'B');
    app.ais = [{ tier: b2, ally: false, name: 'B', sd: sdB }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sdA, ais: [{ tier: b2, ally: false, name: 'B', sd: sdB }] });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const A = bt.ships[0], B = bt.ships[1];
    initAI(A, { skill: 3 }); initAI(B, { skill: 3 });
    let firstHit = null;
    for (let i = 0; i < 60 * 420; i++) {
      bt.fixedUpdate(1 / 60);
      if (firstHit === null && (A.lostCells > 0 || B.lostCells > 0)) firstHit = +bt.time.toFixed(0);
      if (bt.ended) break;
      if (A.status === 'sinking' && B.status === 'sinking') break;
    }
    return { pair: `${a}v${b2}`, archA: sdA.meta.archetype, archB: sdB.meta.archetype, t: +bt.time.toFixed(0), firstHit, ended: bt.ended, A: `${A.status}:lost${A.lostCells}:fl${Math.round(A.floodRatio() * 100)}`, B: `${B.status}:lost${B.lostCells}:fl${Math.round(B.floodRatio() * 100)}`, wA: A.stats0.count, wB: B.stats0.count };
  }, a, b2);
  console.log(JSON.stringify(r));
}
console.log('ERRS', errs.length);
await browser.close();
