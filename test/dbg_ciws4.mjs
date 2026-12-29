import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 240000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);
const r = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  const THREE = await import('../lib/three.module.js');
  const out = { log: [] };
  app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
  app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
  const bt = app.battle; bt.paused = true; bt.active = false;
  const P = bt.ships[0], E = bt.ships[1];
  P.ai = null; E.ai = null;
  E.x = 0; E.z = 0; E.heading = 0; E.pos.set(0, 0, 0); E.syncWorld(0); E.speed = 0;
  P.x = -260; P.z = 0; P.heading = 0; P.pos.set(-260, 0, 0); P.syncWorld(0); P.speed = 0;
  P.throttle = 0; P.steer = 0;
  for (const b of P.blocks) if (b.alive && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth'].includes(b.type)) b.autoOn = false;
  out.auto = P.blocks.filter(b => b.alive && (b.autoOn !== false) && ['ciws', 'aa', 'radar'].includes(b.type)).map(b => b.type + ':' + b.ammo);
  for (const c of P.blocks) if (c.type === 'ciws') c.ammo = 0;
  for (const c of P.blocks) if (c.type === 'aa') c.autoOn = false;
  const blk = P.blocks.find(b => b.alive && b.type === 'hull' && Math.abs(b.lx) < 8 && b.ly < 1.5 && b.ly > -2) || P.blocks.find(b => b.alive && b.ly < 0);
  const wp = new THREE.Vector3(blk.lx, blk.ly, blk.lz).applyMatrix4(P.body.matrixWorld);
  out.wp = wp.toArray().map(v => +v.toFixed(1)); out.blk = [blk.lx, blk.ly, blk.lz];
  const m = bt.weapons.spawn(E, 'vls', wp.clone().add(new THREE.Vector3(120, 22, 0)), new THREE.Vector3(0, 1, 0), { target: null, targetPoint: wp.clone() });
  out.m0 = m && { pos: m.pos.toArray().map(v => +v.toFixed(1)), state: m.state, speed: m.speed, turn: m.turn };
  let hitT = null;
  for (let i = 0; i < 60 * 40; i++) {
    bt.fixedUpdate(1 / 60);
    if (i % 60 === 0 && i < 60 * 20) out.log.push([+bt.time.toFixed(1), +(m.dead ? 'dead' : m.pos.x.toFixed(1)), m.dead ? '-' : +m.pos.y.toFixed(1), m.dead ? '-' : +m.pos.z.toFixed(1), m.dead ? '-' : m.state, m.dead ? '-' : +m.life.toFixed(2), P.lostCells, bt.weapons.list.length]);
    if (hitT === null && P.lostCells > 0) { hitT = +bt.time.toFixed(2); break; }
    if (m.dead) break;
  }
  out.hitT = hitT; out.lost = P.lostCells;
  bt.dispose();
  return out;
});
console.log(JSON.stringify(r, null, 1));
await browser.close();
