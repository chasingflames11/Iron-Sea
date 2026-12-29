// 回归测试：近防炮拦截必须彻底无伤 + 单发导弹/鱼雷不再“一下就沉”
import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);

// 每一步都重新建对局，避免互相影响
async function scenario(fn, arg) {
  return page.evaluate(async (src, arg) => {
    window.alert = () => {};
    const app = window.__app;
    const { makeShip } = await import('./js/designs.js');
    const { Battle } = await import('./js/game.js');
    const { launchMissile } = await import('./js/weaponsys.js');
    const THREE = await import('../lib/three.module.js');
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    E.x = 0; E.z = 0; E.heading = 0; E.pos.set(0, 0, 0); E.syncWorld(0); E.speed = 0;
    P.x = -260; P.z = 0; P.heading = 0; P.pos.set(-260, 0, 0); P.syncWorld(0); P.speed = 0;
    P.throttle = 0; P.steer = 0;
    // v1.21 起玩家武器默认自动射击：本测试只验证近防炮拦截，先静音 P 的进攻武器（保留近防炮自动）
    for (const b of P.blocks) if (b.alive && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth', 'aa'].includes(b.type)) b.autoOn = false;
    const ctx = { bt, P, E, THREE, launchMissile };
    const body = new Function('ctx', `return (${src})(ctx, ${JSON.stringify(arg)});`);
    return await body(ctx);
  }, fn.toString(), arg);
}

// 1) 静止舰：连续 3 发来袭导弹全部被近防炮拦截，舰体零损伤
const r1 = await scenario(({ bt, P, E, THREE, launchMissile }) => {
  const launch = () => {
    const b = E.blocks.find(x => x.alive && x.type === 'vls' && x.ammo > 0);
    launchMissile(bt, E, b, P, { cruiseAlt: 45 });
  };
  const ev = [];
  let launchAt = [20, 140, 260], li = 0;
  for (let i = 0; i < 60 * 40; i++) {
    if (li < launchAt.length && i === launchAt[li]) { launch(); li++; }
    bt.fixedUpdate(1 / 60);
    if (P.lostCells > 0) { ev.push({ t: +bt.time.toFixed(2), lost: P.lostCells }); break; }
  }
  return { lost: P.lostCells, intercepted: bt.stats.intercepted, status: P.status, t: +bt.time.toFixed(1), ciwsAmmo: P.blocks.filter(x => x.type === 'ciws').map(x => x.ammo) };
}, null);
ok('静止舰 3 枚来袭导弹全部拦截', r1.intercepted === 3, JSON.stringify(r1));
ok('被拦截导弹对舰体零损伤', r1.lost === 0 && r1.status === 'ok', `lost=${r1.lost}`);

// 2) 航行中的舰（满油门转向机动）：来袭来袭导弹，拦截成功时舰体零损伤
const r2 = await scenario(({ bt, P, E, launchMissile }) => {
  P.throttle = 1; P.steer = 0.25;
  const b = E.blocks.find(x => x.alive && x.type === 'vls' && x.ammo > 0);
  let launched = 0, interceptAtSpeed = [];
  let hits = 0, lastLost = 0;
  const beforeSpeeds = [];
  for (let i = 0; i < 60 * 45; i++) {
    if (launched < 3 && i % 130 === 30) { launchMissile(bt, E, b, P, { cruiseAlt: 45 }); launched++; }
    bt.fixedUpdate(1 / 60);
  }
  return { launched, intercepted: bt.stats.intercepted, lost: P.lostCells, status: P.status, speed: +P.speed.toFixed(1), moved: +Math.hypot(P.x + 260, P.z).toFixed(0), ciwsAmmo: P.blocks.filter(x => x.type === 'ciws').map(x => x.ammo) };
}, null);
ok('机动中的舰艇仍能拦截来袭导弹', r2.intercepted >= 2, JSON.stringify(r2));
ok('机动拦截过程中零损伤/未沉没', r2.lost === 0 && r2.status === 'ok', `lost=${r2.lost}`);

// 3) 近防炮炮弹“扫掠碰撞”：一帧内跨过导弹也能命中（不再穿透漏判）
const r3 = await scenario(({ bt, P, E, THREE }) => {
  const ws = bt.weapons;
  const m = ws.spawn(E, 'vls', new THREE.Vector3(P.x - 40, 22, P.z), new THREE.Vector3(0, 1, 0), { target: P });
  m.state = 'cruise'; m.vel.set(-82, 0, 0);
  // 第 40 帧：直接把一枚拦截弹放在导弹前方 4.5m 处、朝它飞（单帧位移 5.67m，会整帧跨过导弹）
  for (let i = 0; i < 40; i++) ws.update(1 / 60);
  m.vel.set(-82, 0, 0);
  const before = { lost: P.lostCells, dead: !!m.dead };
  // 炮弹从导弹前方 4.5m 处朝导弹飞：本帧移动 5.67m 后越过导弹
  const s = ws.spawn(P, 'ciws', m.pos.clone().add(new THREE.Vector3(1, 0, 0)).addScaledVector(m.vel.clone().normalize(), 4.5), m.vel.clone().normalize().negate(), {});
  s.vel.copy(m.vel).negate().normalize().multiplyScalar(340);
  ws.update(1 / 60);
  return { before, missileDead: !!m.dead, interceptedFlag: !!m.intercepted, lost: P.lostCells, inter: bt.stats.intercepted };
}, null);
ok('高速拦截弹跨帧扫掠碰撞可命中（不穿透）', r3.missileDead && r3.interceptedFlag, JSON.stringify(r3));
ok('该次拦截不损伤舰体', r3.lost === 0, `lost=${r3.lost}`);

// 4) 健康的三级舰被一发 VLS 直接命中后 25 秒内不沉没（仍然重创）
const r4 = await scenario(({ bt, P, E, THREE }) => {
  // 关闭我方近防炮，纯验证“被命中”的毁伤
  for (const c of P.blocks) if (c.type === 'ciws') c.ammo = 0;
  const blk = P.blocks.find(b => b.alive && b.type === 'hull' && Math.abs(b.lx) < 8 && b.ly < 1.5 && b.ly > -2) || P.blocks.find(b => b.alive && b.ly < 0);
  const wp = new THREE.Vector3(blk.lx, blk.ly, blk.lz).applyMatrix4(P.body.matrixWorld);
  const m = bt.weapons.spawn(E, 'vls', wp.clone().add(new THREE.Vector3(120, 22, 0)), new THREE.Vector3(0, 1, 0), { target: null, targetPoint: wp.clone() });
  let hitT = null, lostAtHit = 0;
  for (let i = 0; i < 60 * 60; i++) {
    bt.fixedUpdate(1 / 60);
    if (hitT === null && P.lostCells > 0) { hitT = bt.time; lostAtHit = P.lostCells; }
    if (hitT !== null && bt.time - hitT >= 25) break;
    if (P.status !== 'ok') break;
  }
  return { hitT: hitT && +hitT.toFixed(1), lostAtHit, status: P.status, t: +bt.time.toFixed(1), fl: +P.floodRatio().toFixed(2), lost: P.lostCells };
}, null);
ok('单发 VLS 命中仍造成多格重创', r4.lostAtHit >= 10, JSON.stringify(r4));
ok('单发 VLS 命中后 25 秒内不会沉没', r4.hitT !== null && r4.status === 'ok' && r4.t - r4.hitT >= 24.9, `dt=${r4.hitT !== null ? (r4.t - r4.hitT).toFixed(1) : 'n/a'}s status=${r4.status}`);

console.log(`\n== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
if (errs.length) console.log(errs.slice(0, 5).join('\n'));
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
