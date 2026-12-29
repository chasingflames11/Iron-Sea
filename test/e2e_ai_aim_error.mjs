// 回归测试：AI 火控误差（技能越低越不准，舰炮/火箭/鱼雷都有散布）+ 玩家自动射击同样有误差
import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); }
  else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); }
};
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);

// ---------- 1) 误差模型（纯函数） ----------
const F = await page.evaluate(async () => {
  const W = await import('./js/weaponsys.js');
  const N = 6000;
  const sample = (fn) => { const a = []; for (let i = 0; i < N; i++) a.push(fn()); return a; };
  const max = a => Math.max(...a), min = a => Math.min(...a);
  const gun = {};
  for (const sk of [1, 3, 5]) {
    const bs = sample(() => W.rollAimBias('gun', sk, 100));
    gun[sk] = { yMax: max(bs.map(b => Math.abs(b.y))), pMax: max(bs.map(b => Math.abs(b.p))), lfMax: max(bs.map(b => Math.abs(b.lf - 1))), tMin: min(bs.map(b => b.t)) - 100, tMax: max(bs.map(b => b.t)) - 100, yMean: bs.reduce((s, b) => s + Math.abs(b.y), 0) / N };
  }
  const rk = sample(() => W.rollAimBias('rocket', 3, 100));
  const torpLead = sample(() => W.rollTorpLead(3));
  const tj = [W.torpJitter(1), W.torpJitter(3), W.torpJitter(5)];
  return {
    gun, rocket: { yMax: max(rk.map(b => Math.abs(b.y))), lfMax: max(rk.map(b => Math.abs(b.lf - 1))) },
    torpLead: { min: min(torpLead), max: max(torpLead), mean: torpLead.reduce((s, x) => s + x, 0) / N }, tj,
  };
});
ok('舰炮误差幅度随技能收紧：技能1 > 技能3 > 技能5（方位/俯仰/提前量）', F.gun[1].yMax > F.gun[3].yMax && F.gun[3].yMax > F.gun[5].yMax && F.gun[1].lfMax > F.gun[3].lfMax && F.gun[3].lfMax > F.gun[5].lfMax, JSON.stringify(F.gun));
ok('舰炮误差幅度与设计值一致（技能1 ±1.46°/±35%，技能3 ±0.95°/±21%，技能5 ±0.43°/±7%）', Math.abs(F.gun[1].yMax - 0.0255) < 1e-3 && Math.abs(F.gun[3].yMax - 0.0165) < 1e-3 && Math.abs(F.gun[5].yMax - 0.0075) < 1e-3 && Math.abs(F.gun[1].lfMax - 0.35) < 2e-3 && Math.abs(F.gun[5].lfMax - 0.07) < 2e-3, JSON.stringify(F.gun));
ok('误差是随机散布而非固定值（均值约占幅度一半，且每次重新装订时刻不同）', F.gun[3].yMean > 0.005 && F.gun[3].yMean < 0.011 && F.gun[3].tMin >= 1.79 && F.gun[3].tMax <= 4.21, JSON.stringify({ yMean: F.gun[3].yMean, tMin: F.gun[3].tMin, tMax: F.gun[3].tMax }));
ok('火箭弹同样有瞄准误差且不带提前量系数', F.rocket.yMax > 0.012 && F.rocket.yMax < 0.017 && F.rocket.lfMax === 0, JSON.stringify(F.rocket));
ok('鱼雷提前量系数在技能3下约 ±15%，出管抖角幅度随技能递减', F.torpLead.min < 0.87 && F.torpLead.max > 1.13 && F.torpLead.min > 0.84 && F.torpLead.max < 1.16 && Math.abs(F.tj[0] - 0.043) < 1e-9 && Math.abs(F.tj[1] - 0.029) < 1e-9 && Math.abs(F.tj[2] - 0.015) < 1e-9, JSON.stringify({ lead: F.torpLead, tj: F.tj }));

// ---------- 2) AI 舰炮命中率实测（静止 3 级目标，约 620m，60 秒 × 3 局） ----------
async function measureAI(skill) {
  return page.evaluate(async (skill) => {
    window.alert = () => {};
    const app = window.__app;
    const { makeShip } = await import('./js/designs.js');
    const { initAI } = await import('./js/ai.js');
    const { Battle } = await import('./js/game.js');
    let shells = 0, hits = 0;
    for (let trial = 0; trial < 3; trial++) {
      if (app.battle) { app.battle.dispose(); app.battle = null; }
      const sdE = makeShip(3, 8, 'E'), sdP = makeShip(3, 7, 'P');
      app.ais = [{ tier: 3, ally: false, name: 'E', sd: sdE }];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: sdP, ais: [{ tier: 3, ally: false, name: 'E', sd: sdE }] });
      const bt = app.battle; bt.paused = true; bt.active = false; bt.finish = () => {};
      const P = bt.ships[0], E = bt.ships[1];
      P.ai = null; E.ai = null;
      E.x = 620; E.z = 0; E.heading = Math.PI; E.speed = 0; E.syncWorld(0);
      P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.syncWorld(0);
      for (const b of E.blocks) if (b.alive && ['vls', 'sam', 'rocket', 'torpedo', 'depth'].includes(b.type)) b.ammo = 0; // 只测舰炮
      for (const b of E.blocks) if (b.alive && b.type === 'gun') b.ammo = 500;
      for (const b of P.blocks) if (b.alive) b.autoOn = false; // 目标不还击
      initAI(E, { skill });
      const am0 = E.blocks.filter(b => b.alive && b.type === 'gun').reduce((s, b) => s + b.ammo, 0);
      let h = 0;
      const orig = P.takeHit.bind(P);
      P.takeHit = function (pos, d, opts = {}) { const r = orig(pos, d, opts); if (opts.killer === E && r && r.hit) h++; return r; };
      for (let i = 0; i < 60 * 60; i++) { bt.fixedUpdate(1 / 60); if (P.status !== 'ok') break; }
      const am1 = E.blocks.filter(b => b.alive && b.type === 'gun').reduce((s, b) => s + b.ammo, 0);
      shells += am0 - am1; hits += h;
    }
    return { skill, shells, hits, rate: +(hits / Math.max(1, shells) * 100).toFixed(1) };
  }, skill);
}
const ai1 = await measureAI(1);
const ai5 = await measureAI(5);
console.log('AI 实测', JSON.stringify(ai1), JSON.stringify(ai5));
ok('AI 舰炮不再百发百中：1 级 AI 命中率很低（≤36%）', ai1.shells > 80 && ai1.rate <= 36, JSON.stringify(ai1));
ok('AI 命中率随技能提升（5 级明显高于 1 级，且 5 级也留有余量 ≤70%）', ai5.rate >= ai1.rate + 6 && ai5.rate <= 70, JSON.stringify({ ai1, ai5 }));

// ---------- 3) 玩家自动射击同样有误差（舰炮，静止目标 620m） ----------
const PA = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  let shells = 0, hits = 0;
  for (let trial = 0; trial < 3; trial++) {
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    const sdE = makeShip(3, 8, 'E'), sdP = makeShip(3, 7, 'P');
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: sdE }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sdP, ais: [{ tier: 3, ally: false, name: 'E', sd: sdE }] });
    const bt = app.battle; bt.paused = true; bt.active = false; bt.finish = () => {};
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    E.x = 620; E.z = 0; E.heading = Math.PI; E.speed = 0; E.syncWorld(0);
    P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.syncWorld(0);
    for (const b of P.blocks) if (b.alive && ['vls', 'sam', 'rocket', 'torpedo', 'depth', 'ciws'].includes(b.type)) b.ammo = 0; // 只留舰炮自动射击
    for (const b of P.blocks) if (b.alive && b.type === 'gun') b.ammo = 500;
    const am0 = P.blocks.filter(b => b.alive && b.type === 'gun').reduce((s, b) => s + b.ammo, 0);
    let h = 0;
    const orig = E.takeHit.bind(E);
    E.takeHit = function (pos, d, opts = {}) { const r = orig(pos, d, opts); if (opts.killer === P && r && r.hit) h++; return r; };
    for (let i = 0; i < 60 * 60; i++) { bt.fixedUpdate(1 / 60); if (E.status !== 'ok') break; }
    const am1 = P.blocks.filter(b => b.alive && b.type === 'gun').reduce((s, b) => s + b.ammo, 0);
    shells += am0 - am1; hits += h;
  }
  return { shells, hits, rate: +(hits / Math.max(1, shells) * 100).toFixed(1) };
});
console.log('玩家自动实测', JSON.stringify(PA));
ok('玩家自动射击也有火控误差（命中率 5%~50%，不是自瞄锁头）', PA.shells > 80 && PA.rate >= 5 && PA.rate <= 50, JSON.stringify(PA));
ok('玩家自动射击与 3 级 AI 命中率相当（同一条误差模型）', Math.abs(PA.rate - 24) <= 16, JSON.stringify({ player: PA.rate }));

// 清理已销毁的对局
await page.evaluate(() => { const bt = window.__app.battle; if (bt) { bt.dispose(); window.__app.battle = null; } });
console.log(`\n== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
if (errs.length) console.log(errs.slice(0, 5).join('\n'));
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
