// 回归测试：玩家舰炮第一人称瞄准 = 弹道解算（炮管自动抬高出补偿下坠），远距离开火可命中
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

const res = await page.evaluate(async () => {
  window.alert = () => { };
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  const THREE = await import('../lib/three.module.js');
  const { gunMuzzleSpeed, rangeOf } = await import('./js/data.js');

  const run = (D, cal) => {
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    E.x = D; E.z = 0; E.heading = 0; E.speed = 0; E.throttle = 0; E.syncWorld(0);
    P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
    const guns = P.blocks.filter(b => b.alive && b.type === 'gun');
    const b = guns[0];
    b.params.caliber = cal; b.ammo = 60;
    // 把其余武器清空并关闭自动射击，避免干扰测量（v1.21 起玩家武器默认自动开火）
    for (const o of P.blocks) if (o !== b && o.alive) { o.autoOn = false; if (o.type === 'ciws' || o.type === 'vls' || o.type === 'sam' || o.type === 'rocket' || o.type === 'torpedo') o.ammo = 0; }
    bt.active = true; bt.paused = false;
    bt.enterFP(b);
    bt.paused = true;
    const f = bt.fp;
    // 鼠标视线指向敌舰水线：yaw=+x 方向（heading=0 时船首 +x），pitch 取视线到水线略上方
    f.rawYaw = 0;
    for (let i = 0; i < 90; i++) bt.fixedUpdate(1 / 60);   // 让炮塔先跟随稳定
    const mz0 = P.muzzleWorld(b, P.ctrl(b));
    f.rawPitch = Math.atan2(1.2 - mz0.pos.y, D);
    for (let i = 0; i < 60; i++) bt.fixedUpdate(1 / 60);   // 视线对准后解算仰角
    const c = P.ctrl(b);
    const elevDiff = c.wantPitch - f.rawPitch;
    // 开火
    bt.setFiring(true);
    let hitAt = -1, hitPos = null, shellsSeen = 0, minMiss = 1e9;
    const lost0 = E.lostCells;
    for (let i = 0; i < 60 * 8; i++) {
      bt.fixedUpdate(1 / 60);
      for (const w of bt.weapons.list) {
        if (w.kind !== 'shell' || w.interceptor) continue;
        shellsSeen++;
        const d = Math.hypot(w.pos.x - D, w.pos.y - 1.2, w.pos.z);
        if (d < minMiss) minMiss = d;
      }
      if (hitAt < 0 && E.lostCells > lost0) { hitAt = bt.time; hitPos = [E.x, E.z]; break; }
    }
    bt.setFiring(false);
    const shotsFired = 60 - b.ammo;
    const v = gunMuzzleSpeed(cal);
    return { D, cal, v, shotsFired, elevDiffDeg: +(elevDiff * 180 / Math.PI).toFixed(2), hitAt: hitAt < 0 ? -1 : +hitAt.toFixed(2), lost: E.lostCells - lost0, status: E.status, minMiss: +minMiss.toFixed(2), shellsSeen };
  };
  // 移动靶测试：敌舰横移 14 m/s，鼠标准星实时跟住敌舰当前船体中心，验证瞄准解算会加上提前量
  const runMoving = () => {
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    const D = 700;
    E.x = D; E.z = 0; E.heading = Math.PI / 2; E.speed = 14; E.throttle = 0; E.velSX = 0; E.velSZ = -14; E.syncWorld(0);
    P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
    const b = P.blocks.filter(x => x.alive && x.type === 'gun')[0];
    b.params.caliber = 127; b.ammo = 60;
    for (const o of P.blocks) if (o !== b && o.alive) { o.autoOn = false; if (o.type === 'ciws' || o.type === 'vls' || o.type === 'sam' || o.type === 'rocket' || o.type === 'torpedo') o.ammo = 0; }
    bt.active = true; bt.paused = false;
    bt.enterFP(b);
    bt.paused = true;
    const f = bt.fp;
    // leadMode=false：准星指当前船体中心（不提前量，应打空）；true：玩家自行按 速度×飞行时间 提前（应命中）
    const aimAt = (lead) => {
      const dist = Math.hypot(E.x - P.x, E.z - P.z);
      const tFly = dist / (gunMuzzleSpeed(127) * 1.05); // 玩家船有 1 座锅炉，+5% 初速
      const tz = E.z + (lead ? E.velSZ * tFly : 0);
      const lp = new THREE.Vector3(E.x, 1.6, tz).applyMatrix4(new THREE.Matrix4().copy(P.body.matrixWorld).invert());
      f.rawYaw = Math.atan2(-lp.z, lp.x);
      f.rawPitch = Math.max(-0.35, Math.min(0.6, Math.atan2(lp.y, Math.hypot(lp.x, lp.z))));
    };
    const stepE = () => { E.speed = 14; E.throttle = 0; E.heading = Math.PI / 2; };
    let hitAt = -1, hitZ0 = E.z;
    // 阶段一：不提前量，持续开火 3.5 秒，应全部脱靶
    const lost0 = E.lostCells;
    bt.setFiring(true);
    for (let i = 0; i < 60 * 3.5; i++) { stepE(); aimAt(false); bt.fixedUpdate(1 / 60); }
    bt.setFiring(false);
    for (let i = 0; i < 30; i++) { stepE(); aimAt(false); bt.fixedUpdate(1 / 60); }
    const lostNoLead = E.lostCells - lost0;
    // 阶段二：玩家自己算提前量（瞄目标当前速度×弹丸飞行时间后的位置），应命中
    bt.setFiring(true);
    const lost1 = E.lostCells;
    for (let i = 0; i < 60 * 8; i++) {
      stepE(); aimAt(true);
      bt.fixedUpdate(1 / 60);
      if (hitAt < 0 && E.lostCells > lost1) { hitAt = bt.time; break; }
    }
    bt.setFiring(false);
    return { D, v: gunMuzzleSpeed(127), hitAt: hitAt < 0 ? -1 : +hitAt.toFixed(2), lostNoLead, lost: E.lostCells - lost1, moved: +(hitZ0 - E.z).toFixed(1), targetSpeed: 14 };
  };
  return { r600: run(600, 127), r1000: run(1000, 127), r1400: run(1400, 203), r300: run(300, 127), moving: runMoving() };
});
console.log(JSON.stringify(res));

for (const [k, label] of [['r300', '300m'], ['r600', '600m'], ['r1000', '1000m'], ['r1400', '1400m(203mm)']]) {
  const r = res[k];
  ok(`舰炮 ${label}：开火即打出炮弹`, r.shotsFired > 0, `shots=${r.shotsFired}`);
  ok(`舰炮 ${label}：弹道平直（不抬高炮管补偿重力）`, Math.abs(r.elevDiffDeg) < 0.2, `炮管与准星夹角 ${r.elevDiffDeg}° (初速 ${r.v.toFixed(0)}m/s)`);
  ok(`舰炮 ${label}：炮弹命中敌舰造成多格破坏`, r.lost >= 3, `命中用时 ${r.hitAt}s 损毁方块 ${r.lost} 最近脱靶 ${r.minMiss}m`);
}
const mv = res.moving;
ok('舰炮移动靶：不自己算提前量会打空（不自动补提前量）', mv.lostNoLead === 0, `连续开火 3.5s 损毁 ${mv.lostNoLead} 块`);
ok('舰炮移动靶：玩家自行计算提前量后命中', mv.hitAt > 0, `命中用时 ${mv.hitAt}s 损毁方块 ${mv.lost} 期间目标横移 ${mv.moved}m`);
console.log(`\n==== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ====`);
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
