// 爆炸威力与特效验证：单发炮弹/导弹/鱼雷毁伤多格 + 拦截爆炸 + 爆炸粒子数量
import puppeteer from 'puppeteer-core';
import fs from 'fs';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = './test/shots';
if (!fs.existsSync(out)) fs.mkdirSync(out, { recursive: true });

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); }
  else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); }
};

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', protocolTimeout: 240000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 3).join(' | ')); });
page.on('console', m => { if (m.type() === 'error') console.log('[cerr]', m.text().slice(0, 220)); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);

// ============ 1. 构造测试场景：3 级舰互相对射（仅做爆炸试验，AI 关闭） ============
const setup = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  if (app.battle) { app.battle.dispose(); app.battle = null; }
  app.ais = [];
  app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: makeShip(3, 7, '炮手舰'), ais: [{ tier: 3, ally: false, name: '靶舰', sd: makeShip(3, 8, '靶舰') }] });
  const bt = app.battle;
  bt.paused = true; bt.active = false;
  const P = bt.ships[0], E = bt.ships[1];
  if (P.ai) P.ai = null; if (E.ai) E.ai = null;
  P.speed = 0; E.speed = 0;
  // 两舰摆到固定位置，靶舰静止
  E.x = 0; E.z = 0; E.heading = 0; E.pos.set(0, 0, 0); E.syncWorld(0); E.speed = 0;
  P.x = -90; P.z = 40; P.heading = 0; P.pos.set(-90, 0, 40); P.syncWorld(0); P.speed = 0;
  return { nP: P.blocks.length, nE: E.blocks.length, wE: +E.stats0.weight.toFixed(1) };
});
console.log('scene', JSON.stringify(setup));

// 工具：在靶舰某个方块表面外 10m 处生成炮弹并推进到命中
const gunTest = await page.evaluate(async () => {
  const app = window.__app, bt = app.battle;
  const THREE = await import('../lib/three.module.js');
  const P = bt.ships[0], E = bt.ships[1];
  // 选一个暴露在水线上方、靠船中部的方块
  const blk = E.blocks.find(b => b.alive && b.type === 'hull' && Math.abs(b.lx) < 6 && b.ly > 0) || E.blocks.find(b => b.alive && b.type === 'hull');
  const wp = new THREE.Vector3(blk.lx, blk.ly, blk.lz).applyMatrix4(E.body.matrixWorld);
  // 从 +z 方向 14m 外正对射入
  const origin = wp.clone().add(new THREE.Vector3(0, 0.15, 14));
  const dir = new THREE.Vector3(0, -0.02, -1).normalize();
  for (let i = 0; i < 240; i++) bt.effects.update(0.05); // 清空上一轮残留特效
  const lost0 = E.lostCells, fx0 = bt.effects.active.length, pool0 = bt.effects.pool.length;
  const sh = bt.weapons.spawn(P, 'gun', origin, dir, { caliber: 127, params: { caliber: 127 } });
  let hitFrame = -1, maxActive = 0, minPool = pool0;
  for (let i = 0; i < 60; i++) {
    bt.weapons.update(1 / 60);
    maxActive = Math.max(maxActive, bt.effects.active.length);
    minPool = Math.min(minPool, bt.effects.pool.length);
    if (E.lostCells > lost0) { hitFrame = i; break; }
  }
  const r = {
    hitFrame, lostDelta: E.lostCells - lost0, fxSpritesNow: bt.effects.active.length, maxActive, poolUsed: pool0 - minPool,
    dmg: bt.weapons.list.length, shells: bt.weapons.list.filter(w => w.kind === 'shell').length,
  };
  // 再补两发看累计
  return r;
});
ok('127mm 舰炮单发命中即摧毁多个方块', gunTest.lostDelta >= 2, JSON.stringify(gunTest));
ok('舰炮命中产生多层爆炸特效（火球+冲击波+火花+烟）', gunTest.poolUsed >= 18, `消耗粒子 ${gunTest.poolUsed}`);
await page.screenshot({ path: out + '/X01_gun_blast.png' });

// 让主循环渲染几帧把爆炸演出来，再截一张爆炸高峰
await page.evaluate(() => { const bt = __app.battle; bt.paused = false; });
await sleep(90);
await page.screenshot({ path: out + '/X02_gun_blast2.png' });
await page.evaluate(() => { const bt = __app.battle; bt.paused = true; });

// ============ 2. VLS 导弹命中：大范围破坏 + 二次爆点 ============
const missileTest = await page.evaluate(async () => {
  const app = window.__app, bt = app.battle;
  const THREE = await import('../lib/three.module.js');
  const P = bt.ships[0], E = bt.ships[1];
  for (let i = 0; i < 240; i++) bt.effects.update(0.05);
  const lost0 = E.lostCells, fx0 = bt.effects.active.length, pool0 = bt.effects.pool.length;
  // 从靶舰侧方 300m 处发射，锁定靶舰（无敌方拦截，纯验伤）
  const origin = new THREE.Vector3(E.x + 60, 22, E.z + 300);
  const m = bt.weapons.spawn(P, 'vls', origin, new THREE.Vector3(0, 1, 0), { target: E });
  let hitFrame = -1, maxActive = 0, minPool = pool0, blastAdd = 0, hitFx = 0;
  for (let i = 0; i < 60 * 16; i++) {
    if (E.lostCells > lost0 && !hitFx) hitFx = pool0 - bt.effects.pool.length;
    bt.weapons.update(1 / 60);
    maxActive = Math.max(maxActive, bt.effects.active.length);
    minPool = Math.min(minPool, bt.effects.pool.length);
    if (m.dead || E.lostCells > lost0) { hitFrame = i; break; }
  }
  // 再推进 0.3 秒让延迟二次爆点播出来
  for (let i = 0; i < 18; i++) bt.weapons.update(1 / 60);
  return { hitFrame, lostDelta: E.lostCells - lost0, maxActive, poolUsed: hitFx || (pool0 - minPool), blast: m.blast, dmg: m.dmg, status: E.status, flood: +E.floodRatio().toFixed(2) };
});
ok('VLS 导弹命中摧毁一大片方块（≥20 格）', missileTest.lostDelta >= 20, JSON.stringify(missileTest));
ok('VLS 导弹爆炸粒子规模大（≥40 个精灵）', missileTest.poolUsed >= 40, `消耗粒子 ${missileTest.poolUsed}`);

// 截一张导弹爆炸的画面（重新发射一枚，在命中前放慢）
await page.evaluate(async () => {
  const app = window.__app, bt = app.battle;
  const THREE = await import('../lib/three.module.js');
  const P = bt.ships[0], E = bt.ships[1];
  bt.effects.active.forEach(a => { /* keep */ });
  bt.paused = true;
  // 直接把相机放到靶舰侧前方，朝靶舰看
  bt._camOverride = true;
  bt.camera.position.set(E.x + 42, 16, E.z + 42);
  bt.camera.lookAt(E.x, 5, E.z);
});

// ============ 3. 鱼雷命中：水下大爆炸 + 多格毁伤 ============
const torpTest = await page.evaluate(async () => {
  const app = window.__app, bt = app.battle;
  const THREE = await import('../lib/three.module.js');
  const P = bt.ships[0], E = bt.ships[1];
  for (let i = 0; i < 240; i++) bt.effects.update(0.05);
  const lost0 = E.lostCells, wet0 = E.lostWet, pool0 = bt.effects.pool.length;
  // 鱼雷从靶舰侧方 34m 处发射，朝 -z 入水直航
  const tx = E.x + (E.maxX - E.minX) * 0.28; // 从船首一侧（未被前面的爆炸炸空）切入
  const origin = new THREE.Vector3(tx, 0.4, E.z - 34);
  const t = bt.weapons.spawn(P, 'torpedo', origin, new THREE.Vector3(0, 0, 1), { range: 300 });
  let maxActive = 0, minPool = pool0, hitFrame = -1, stateSeen = [];
  for (let i = 0; i < 60 * 12; i++) {
    bt.weapons.update(1 / 60);
    if (stateSeen[stateSeen.length - 1] !== t.state) stateSeen.push(t.state);
    maxActive = Math.max(maxActive, bt.effects.active.length);
    minPool = Math.min(minPool, bt.effects.pool.length);
    if (t.dead || E.lostCells > lost0) { hitFrame = i; break; }
  }
  return { hitFrame, states: stateSeen, lostDelta: E.lostCells - lost0, wetDelta: E.lostWet - wet0, maxActive, poolUsed: pool0 - minPool, status: E.status, flood: +E.floodRatio().toFixed(2) };
});
ok('鱼雷入水后直线航行并命中（air→water）', torpTest.states.includes('water') && torpTest.hitFrame > 0, JSON.stringify(torpTest));
ok('鱼雷命中炸毁大量方块（≥30 格）且多为水线以下', torpTest.lostDelta >= 30 && torpTest.wetDelta >= 15, JSON.stringify(torpTest));
ok('鱼雷爆炸有水柱+火球（大量粒子）', torpTest.poolUsed >= 55, `消耗粒子 ${torpTest.poolUsed}`);
await page.screenshot({ path: out + '/X03_torpedo_blast.png' });

// ============ 4. 导弹被拦截也要有爆炸动画 ============
const interceptTest = await page.evaluate(async () => {
  const app = window.__app, bt = app.battle;
  const THREE = await import('../lib/three.module.js');
  const P = bt.ships[0], E = bt.ships[1];
  for (let i = 0; i < 240; i++) bt.effects.update(0.05); // 清空残留特效，保证粒子池充裕
  // 敌方发射一枚来袭导弹，飞起来后由我方近防炮（拦截弹）在 6m 外对撞
  const m = bt.weapons.spawn(E, 'vls', new THREE.Vector3(P.x + 40, 26, P.z + 40), new THREE.Vector3(0, 1, 0), { target: P });
  for (let i = 0; i < 40; i++) bt.weapons.update(1 / 60);
  const pos = m.pos.clone();
  const pool0 = bt.effects.pool.length, act0 = bt.effects.active.length;
  const inc0 = bt.stats.intercepted;
  const dir = new THREE.Vector3(-1, -0.03, 0).normalize();
  const cw = bt.weapons.spawn(P, 'ciws', pos.clone().add(new THREE.Vector3(6, 0.2, 0)), dir, {});
  let f = -1;
  for (let i = 0; i < 20; i++) {
    bt.weapons.update(1 / 60);
    if (m.dead) { f = i; break; }
  }
  return {
    hitFrame: f, missileDead: !!m.dead, poolUsed: pool0 - bt.effects.pool.length,
    activeNow: bt.effects.active.length, act0, interceptedDelta: bt.stats.intercepted - inc0,
    cwDead: !!cw.dead, explosions: bt.effects.active.filter(a => a.sp.visible).length,
  };
});
ok('近防炮拦截来袭导弹（导弹被摧毁）', interceptTest.missileDead, JSON.stringify(interceptTest));
ok('导弹被拦截时触发爆炸演出（≥25 个爆炸精灵）', interceptTest.poolUsed >= 25, `消耗粒子 ${interceptTest.poolUsed}`);
ok('拦截计入统计', interceptTest.interceptedDelta >= 1, `intercepted +${interceptTest.interceptedDelta}`);

// 拦截爆炸画面截图
await page.evaluate(async () => {
  const app = window.__app, bt = app.battle;
  const THREE = await import('../lib/three.module.js');
  const P = bt.ships[0], E = bt.ships[1];
  const p = new THREE.Vector3(E.x + 30, 22, E.z + 30);
  bt.effects.explosion(p, 2.4, { color: 0xffb040, core: 0xfff4d0 });
  bt.camera.position.set(E.x + 62, 26, E.z + 62);
  bt.camera.lookAt(E.x + 30, 22, E.z + 30);
  bt.renderer.render(bt.scene, bt.camera);
});
await sleep(60);
await page.screenshot({ path: out + '/X04_intercept_blast.png' });

// ============ 5. 真实对局中：带特效与爆炸伤害后仍能正常打完 ============
const live = await page.evaluate(async () => {
  const app = window.__app;
  if (app.battle) { app.battle.dispose(); app.battle = null; }
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  const { initAI } = await import('./js/ai.js');
  app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: makeShip(2, 21, 'A'), ais: [{ tier: 2, ally: false, name: 'B', sd: makeShip(2, 22, 'B') }] });
  const bt = app.battle; bt.paused = true; bt.active = false;
  const A = bt.ships[0], B = bt.ships[1];
  initAI(A, { skill: 3 }); initAI(B, { skill: 3 });
  let frames = 0, maxActive = 0, err = null;
  try {
    for (let i = 0; i < 60 * 180; i++) {
      bt.fixedUpdate(1 / 60); frames++;
      maxActive = Math.max(maxActive, bt.effects.active.length);
      if (bt.ended) break;
    }
  } catch (e) { err = e.message; }
  return { t: +bt.time.toFixed(1), ended: bt.ended, err, maxActive, A: A.status, B: B.status, aLost: A.lostCells, bLost: B.lostCells };
});
ok('新爆炸/伤害下 AI 对局可正常打完且无异常', !live.err && (live.ended || live.A === 'sinking' || live.B === 'sinking'), JSON.stringify(live));

console.log(`\n== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
if (errs.length) console.log(errs.slice(0, 5).join('\n'));
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
