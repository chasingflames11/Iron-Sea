// 爆炸特效实拍：开战后把靶舰摆到镜头前，触发舰炮/导弹/鱼雷/拦截爆炸并截图
import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const out = 'test/shots';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1400,800', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 800 });
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto(URL, { waitUntil: 'load' }); await sleep(900);
await page.click('#btn-goto-setup').catch(() => {}); await sleep(400);
// 没有存档时主菜单直接“快速开战”即可；若已在 setup 就加个 AI 开战
const started = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  app.shipData = makeShip(3, 5, '我的战舰');
  app.ais = [{ tier: 3, ally: false, name: '敌巡洋舰', sd: makeShip(3, 9, '敌巡洋舰'), info: '' }];
  app.startBattle();
  return !!app.battle;
});
await sleep(1500);
// 暂停并把敌舰摆到玩家正前方 60m
const placed = await page.evaluate(() => {
  const b = __app.battle, p = b.player, e = b.ships.find(s => s !== p);
  b.paused = true;
  if (p.ai) p.ai = null; if (e.ai) e.ai = null;
  p.speed = 0; e.speed = 0; p.throttle = 0;
  const fx = Math.cos(p.heading), fz = -Math.sin(p.heading);
  e.x = p.x + fx * 62 + 8; e.z = p.z + fz * 62 - 10; e.heading = p.heading + Math.PI * 0.6; e.speed = 0;
  e.pos.set(e.x, 0, e.z); e.syncWorld(b.time);
  return { p: [p.x, p.z].map(v => +v.toFixed(1)), e: [e.x, e.z].map(v => +v.toFixed(1)) };
});
console.log('placed', JSON.stringify(placed));
await sleep(300);
await page.screenshot({ path: out + '/Y01_before.png' });

// 1) 舰炮命中 + 水面爆炸：炸在敌舰侧舷水线附近
await page.evaluate(async () => {
  const THREE = await import('../lib/three.module.js');
  const b = __app.battle, p = b.player, e = b.ships.find(s => s !== p);
  const wp = new THREE.Vector3(e.x, 2.0, e.z);
  b.effects.explosion(wp, 1.8, { color: 0xffb347, core: 0xfff6d8, water: true });
  b.sfx.explosion(wp, 1.6);
});
await sleep(110);
await page.screenshot({ path: out + '/Y02_gun_hit.png' });
await sleep(420);
await page.screenshot({ path: out + '/Y03_gun_hit_smoke.png' });

// 2) 敌方导弹命中（大爆炸 + 二次爆点）
await page.evaluate(async () => {
  const THREE = await import('../lib/three.module.js');
  const b = __app.battle, p = b.player, e = b.ships.find(s => s !== p);
  const wp = new THREE.Vector3(e.x + 1, 5.5, e.z - 1);
  b.effects.explosion(wp, 2.9, { color: 0xffb040, core: 0xfff6d8, water: true });
  b.deferred.push({ t: 0.14, fn: () => { b.effects.explosion(wp.clone().add(new THREE.Vector3(1.2, 1.2, -0.8)), 1.7, { color: 0xff8a33 }); b.sfx.explosion(wp, 2.2); } });
  b.sfx.explosion(wp, 3.4);
});
await sleep(150);
await page.screenshot({ path: out + '/Y04_missile_hit.png' });
await sleep(450);
await page.screenshot({ path: out + '/Y05_missile_hit_late.png' });

// 3) 空中拦截爆炸（导弹在半空被打爆）
await page.evaluate(async () => {
  const THREE = await import('../lib/three.module.js');
  const b = __app.battle, p = b.player, e = b.ships.find(s => s !== p);
  const wp = new THREE.Vector3((p.x + e.x) / 2, 16, (p.z + e.z) / 2 + 6);
  const m = b.weapons.spawn(e, 'vls', wp.clone(), new THREE.Vector3(0, 1, 0), { target: p });
  b.weapons.destroyIncoming(m, p.team);
});
await sleep(140);
await page.screenshot({ path: out + '/Y06_intercept.png' });
// 4) 近景特写：玩家舰首前方 20m 处命中大爆炸
await page.evaluate(async () => {
  const THREE = await import('../lib/three.module.js');
  const b = __app.battle, p = b.player;
  for (let i = 0; i < 200; i++) b.effects.update(0.05);
  const fx = Math.cos(p.heading), fz = -Math.sin(p.heading);
  const wp = new THREE.Vector3(p.x + fx * 20 + 6, 0.8, p.z + fz * 20);
  b.effects.explosion(wp, 2.2, { color: 0xffb040, core: 0xfff6d8, water: true });
  b.deferred.push({ t: 0.14, fn: () => { b.effects.explosion(wp.clone().add(new THREE.Vector3(1, 1.5, -1)), 1.4, { color: 0xff8a33 }); } });
  b.sfx.explosion(wp, 3);
});
await sleep(130);
await page.screenshot({ path: out + '/Y07_closeup.png' });
await sleep(260);
await page.screenshot({ path: out + '/Y08_closeup_late.png' });
console.log('done');
await browser.close();
