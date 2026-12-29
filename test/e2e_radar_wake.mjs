// 回归：雷达显示射出/来袭鱼雷（不显示近防炮弹）+ 鱼雷水中显眼尾迹 + 近防炮曳光弹/炮口焰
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

async function scenario(fn) {
  return page.evaluate(async (src) => {
    window.alert = () => {};
    const app = window.__app;
    const { makeShip } = await import('./js/designs.js');
    const { Battle } = await import('./js/game.js');
    const THREE = await import('../lib/three.module.js');
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    E.x = 0; E.z = 0; E.heading = 0; E.speed = 0; E.throttle = 0; E.syncWorld(0);
    P.x = -260; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
    // v1.21 起玩家武器默认自动射击：本测试只测雷达/尾迹，静音玩家进攻武器以免自动射出的鱼雷干扰计数（保留近防炮，后面用例要测拦截）
    for (const b of P.blocks) if (b.alive && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth'].includes(b.type)) b.autoOn = false;
    const ctx = { bt, P, E, THREE };
    const body = new Function('ctx', `return (${src})(ctx);`);
    return await body(ctx);
  }, fn.toString());
}

// ============ 1) 鱼雷雷达显影 + 水中尾迹 + 近防炮弹不上雷达 ============
const r1 = await scenario(({ bt, P, E, THREE }) => {
  const ws = bt.weapons;
  const tP = ws.spawn(P, 'torpedo', new THREE.Vector3(-230, 2, 20), new THREE.Vector3(1, 0, 0), { range: 800 });
  const tE = ws.spawn(E, 'torpedo', new THREE.Vector3(-30, 2, -20), new THREE.Vector3(-1, 0, 0), { range: 800 });
  for (let i = 0; i < 60 * 3; i++) bt.fixedUpdate(1 / 60);
  // 雷达上不应显示的弹药：近防炮拦截弹 + 普通舰炮炮弹
  const cs = ws.spawn(P, 'ciws', new THREE.Vector3(P.x + 2, 5, P.z), new THREE.Vector3(0, 0, 1), {});
  const gs = ws.spawn(P, 'gun', new THREE.Vector3(P.x + 2, 5, P.z), new THREE.Vector3(0, 0, 1), { caliber: 127 });
  bt.refreshContacts();
  const torps = bt.contacts.filter(c => c.kind === 'weapon' && c.sub === 'torpedo');
  const cTp = torps.find(c => c.ref === tP), cTe = torps.find(c => c.ref === tE);
  const badShells = bt.contacts.filter(c => c.kind === 'weapon' && (c.ref === cs || c.ref === gs || c.ref?.interceptor)).length;
  let radarDrawn = false;
  try { bt.drawRadar(); radarDrawn = true; } catch (e) {}
  const wi = (t) => {
    const wk = t.wake;
    if (!wk || !wk.parent) return { has: false };
    const arr = wk.geometry.attributes.position.array;
    const n = arr.length / 3;
    const hx = arr[0], hz = arr[2];
    const ti = (n - 2) * 3;
    const tx = arr[ti], tz = arr[ti + 2];
    const ys = [];
    for (let i = 1; i < arr.length; i += 3) ys.push(arr[i]);
    return { has: true, verts: n, len: +Math.hypot(tx - hx, tz - hz).toFixed(1), tex: !!wk.material?.map, yMin: +Math.min(...ys).toFixed(2), yMax: +Math.max(...ys).toFixed(2) };
  };
  return {
    tPState: tP.state, tEState: tE.state, tPx: +tP.pos.x.toFixed(1), tEx: +tE.pos.x.toFixed(1),
    torps: torps.length, ownP: cTp ? cTp.own : null, ownE: cTe ? cTe.own : null,
    badShells, radarAlert: bt.alertText, radarDrawn, wakeP: wi(tP), wakeE: wi(tE),
  };
});
console.log('RAW1', JSON.stringify(r1));
ok('两枚鱼雷均入水航行', r1.tPState === 'water' && r1.tEState === 'water', `xP=${r1.tPx} xE=${r1.tEx}`);
ok('雷达同时显示我方射出与敌方来袭鱼雷', r1.torps === 2 && r1.ownP === true && r1.ownE === false, JSON.stringify({ torps: r1.torps, ownP: r1.ownP, ownE: r1.ownE }));
ok('雷达不显示近防炮弹与普通炮弹', r1.badShells === 0, `badShells=${r1.badShells}`);
ok('来袭警报只统计来袭弹药（不含己方鱼雷）', /来袭弹药/.test(r1.radarAlert), r1.radarAlert);
ok('雷达含鱼雷接触时正常绘制无报错', r1.radarDrawn);
ok('我方鱼雷水中泡沫尾迹存在、贴浪且长度克制（≤20m）', r1.wakeP.has && r1.wakeP.tex && r1.wakeP.len > 10 && r1.wakeP.len <= 20 && r1.wakeP.yMin > -1 && r1.wakeP.yMax < 1.5, JSON.stringify(r1.wakeP));
ok('敌方鱼雷水中泡沫尾迹存在、贴浪且长度克制（≤20m）', r1.wakeE.has && r1.wakeE.tex && r1.wakeE.len > 10 && r1.wakeE.len <= 20 && r1.wakeE.yMin > -1 && r1.wakeE.yMax < 1.5, JSON.stringify(r1.wakeE));

// ============ 2) 近防炮曳光弹 + 拦截爆炸更明显 ============
const r2 = await scenario(({ bt, P, E, THREE }) => {
  const ws = bt.weapons;
  for (const c of P.blocks) if (c.type === 'ciws') c.ammo = 100;
  const m = ws.spawn(E, 'vls', new THREE.Vector3(P.x + 34, 18, P.z), new THREE.Vector3(0, 1, 0), { target: P });
  m.state = 'cruise'; m.vel.set(-78, 0, 0);
  let maxShells = 0, sawGroup = false, coreColor = 0, haloColor = 0, peak = 0;
  for (let i = 0; i < 90; i++) {
    bt.fixedUpdate(1 / 60);
    const sh = ws.list.filter(w => w.kind === 'shell' && w.interceptor);
    if (sh.length > maxShells) maxShells = sh.length;
    if (!sawGroup && sh.length) {
      const g = sh[0].mesh;
      if (g && g.isGroup && g.children.length === 2) {
        sawGroup = true;
        coreColor = g.children[0].material.color.getHex();
        haloColor = g.children[1].material.color.getHex();
      }
    }
    peak = Math.max(peak, bt.effects.active.length);
    if (m.dead && i > 10) break;
  }
  bt.refreshContacts();
  return {
    intercepted: bt.stats.intercepted, maxShells, sawGroup, coreColor, haloColor, peak,
    interceptorContacts: bt.contacts.filter(c => c.ref?.interceptor).length, lost: P.lostCells,
  };
});
console.log('RAW2', JSON.stringify(r2));
ok('近防炮成功拦截来袭导弹', r2.intercepted >= 1 && r2.lost === 0, `intercepted=${r2.intercepted} lost=${r2.lost}`);
ok('近防炮弹丸为亮芯+光晕曳光弹模型', r2.maxShells >= 1 && r2.sawGroup && r2.coreColor === 0xffffd0 && r2.haloColor === 0xffa321, JSON.stringify({ shells: r2.maxShells, group: r2.sawGroup, core: r2.coreColor.toString(16), halo: r2.haloColor.toString(16) }));
ok('近防炮开火与拦截有可见爆炸/炮口特效粒子', r2.peak >= 8, `peak=${r2.peak}`);
ok('拦截弹在战斗中不进入雷达接触列表', r2.interceptorContacts === 0, `n=${r2.interceptorContacts}`);

console.log(`\n==== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ====`);
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
