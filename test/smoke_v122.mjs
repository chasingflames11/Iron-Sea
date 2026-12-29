import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 240000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
page.on('console', m => { if (m.type() === 'error') console.log('[console.error]', m.text()); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);
const r = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  const out = {};
  try {
    app.ais = [{ tier: 3, ally: false, name: 'E1', sd: makeShip(3, 8, 'E1') }, { tier: 2, ally: true, name: 'A1', sd: makeShip(2, 3, 'A1') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: x.ally, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    out.ships = bt.ships.map(s => ({ name: s.name, team: s.team, x: +s.x.toFixed(0), z: +s.z.toFixed(0), h: +s.heading.toFixed(2), blocks: s.blocks.length, above: s.aboveWaterBlocks(), sinking: s.sinking, ai: !!s.ai, power: +s.thrustRatio().toFixed(2) }));
    out.islands = bt.islands.list.map(i => ({ n: i.name, cx: i.cx, cz: i.cz, h: +bt.islandHeightAt(i.cx, i.cz).toFixed(1) }));
    out.losTest = [bt.losBlocked({ x: 0, y: 0, z: 0 }, { x: 268, y: 0, z: 452 }), bt.losBlocked({ x: 0, y: 0, z: 0 }, { x: 600, y: 0, z: 0 })];
    for (let i = 0; i < 90; i++) bt.fixedUpdate(1 / 60);
    out.after = bt.ships.map(s => ({ name: s.name, x: +s.x.toFixed(0), z: +s.z.toFixed(0), spd: +s.speed.toFixed(1), status: s.status }));
    out.time = +bt.time.toFixed(2);
    out.startLabels = bt.dom.startLabels ? bt.dom.startLabels.children.length : -1;
    out.weaponTypes = [...new Set(bt.ships.flatMap(s => s.blocks.map(b => b.type)))];
    bt.dispose();
  } catch (e) { out.error = e.stack || String(e); }
  return out;
});
console.log(JSON.stringify(r, null, 1));
console.log('errs', errs);
await browser.close();
