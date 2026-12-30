// 回归测试：空心船体的隔舱进水——击穿哪个舱室只灌哪个舱室；下沉/倾斜让水线上方破口没入后渐进进水；全部空气舱灌满才沉没
import puppeteer from 'puppeteer-core';
import fs from 'fs';
const CHROME = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe' : '',
  'C:/Users/王钿/AppData/Local/Google/Chrome/Application/chrome.exe',
].find(p => p && fs.existsSync(p));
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
page.on('console', m => { if (m.type() === 'error') console.log('[cerr]', m.text().slice(0, 200)); });
await page.goto((process.env.BASE || 'http://127.0.0.1:8765') + '/index.html', { waitUntil: 'load' });
await sleep(900);

const res = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { ShipData, fullStats } = await import('./js/shipdata.js');
  const { Battle } = await import('./js/game.js');
  const { makeShip } = await import('./js/designs.js');

  // 16×6×6 空心船：底 2 层木 + 船壳 + 甲板，x=5/10 两道横向隔舱壁 → 3 个封闭空气舱（各 48m³）
  const buildHollow = (ballast = 22, pumps = 0) => {
    const sd = new ShipData();
    const L = 16, W = 6, H = 6;
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { sd.add('wood', x, 0, z); sd.add('wood', x, 1, z); }
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
      if (edge) for (let y = 2; y < H - 1; y++) sd.add('hull', x, y, z);
    }
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) sd.add('deck', x, H - 1, z);
    for (const bx of [5, 10]) for (let z = 0; z < W; z++) for (let y = 2; y < H - 1; y++) sd.add('hull', bx, y, z);
    let n = 0;
    for (let x = 1; x < L - 1 && n < ballast; x++) for (let z = 1; z < W - 1 && n < ballast; z++) { if (sd.add('steel', x, H, z)) n++; }
    for (let i = 0; i < pumps; i++) sd.add('pump', 1 + i, H + 1, 1, { rate: 6 });
    return sd;
  };

  // 建立战斗实例（玩家=空心船，敌舰=3 级舰但距离远且关闭 AI）
  const makeBattle = (sd) => {
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    E.x = 4000; E.z = 4000; E.speed = 0; E.syncWorld(0);
    P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
    return { bt, P, E };
  };
  const run = (P, sec) => { for (let i = 0; i < Math.round(sec * 60); i++) P.step(1 / 60); };
  const findBlock = (P, type, x, y, z) => P.blocks.find(b => b.alive && b.type === type && b.x === x && b.y === y && b.z === z);
  const snap = (P) => ({
    ex: +P.extraCells.toFixed(2), sd: +P.sinkDepth().toFixed(3), st: P.status, sink: P.sinking,
    comps: P.airComps.map(c => ({ b: c.breached, f: +c.flooded.toFixed(2), open: c.openings.length, rate: +c.rate.toFixed(2) })),
  });

  const out = {};

  // ---------- 0. 基本数据 ----------
  const sd0 = buildHollow(22, 0);
  const st0 = fullStats(sd0);
  out.stats = {
    air: st0.airVolume, comps: st0.airCompCount, vols: st0.airComps.map(c => c.vol),
    weight: +st0.weight.toFixed(1), draft: +st0.draft.toFixed(2), free: +st0.freeboard.toFixed(2), wl: +st0.waterlineY.toFixed(2), sunk: st0.sunk,
  };
  const solidSt = fullStats(makeShip(3, 7, 'S'));
  out.solid = { air: solidSt.airVolume, comps: solidSt.airCompCount };

  // ---------- 1. 水线上方破口：暂不进水（气密舱室） ----------
  {
    const { bt, P } = makeBattle(sd0);
    const s0 = snap(P);
    // 中舱侧壳 y=3 格（破口中心 y=3.5，高于静止水线 3.39）→ 击穿中舱
    P.destroyBlock(findBlock(P, 'hull', 8, 3, 0), { silent: true });
    const s1 = snap(P);
    run(P, 1.0);
    const s2 = snap(P);
    out.dry = {
      airTotal: P.airTotal, max: +P.extraMax().toFixed(1), area: +P.waterplaneArea().toFixed(1), wl: +P.stats0.waterlineY.toFixed(2),
      breached: s1.comps.map(c => c.b), flooded1s: s2.ex, comp1Flood: s2.comps[1].f, rate: s2.comps[1].rate, others: [s2.comps[0].f, s2.comps[2].f],
    };
  }

  // ---------- 2. 隔舱隔离 + 渐进进水 + 沉没 ----------
  {
    const { bt, P } = makeBattle(sd0);
    // 先前已击穿中舱水线上方破口（同上）
    P.destroyBlock(findBlock(P, 'hull', 8, 3, 0), { silent: true });
    // 击穿前舱底部 3 格（y=1 木底，破口中心 1.5m，水深约 1.9m）
    for (const x of [2, 3, 4]) P.destroyBlock(findBlock(P, 'wood', x, 1, 2), { silent: true });
    const t0 = snap(P);
    run(P, 0.5);
    const t05 = snap(P);
    run(P, 0.6);
    const t11 = snap(P); // 前舱开始进水，船体下沉；中舱破口逐渐没入 → 逐渐开始进水
    // 继续跑，记录前舱灌满/中舱渐进进水/后舱保持干燥
    let progressiveAt = -1, t = 1.1;
    for (let i = 0; i < 60 * 30; i++) {
      P.step(1 / 60); t += 1 / 60;
      if (progressiveAt < 0 && P.airComps[1].flooded > 0.5) progressiveAt = t;
    }
    const tEnd = snap(P);
    out.iso = {
      start: t0, t05, t11, end: tEnd, progressiveAt: +progressiveAt.toFixed(2), area: +P.waterplaneArea().toFixed(1),
      q0: +P.airComps[0].vol.toFixed(0), q1: +P.airComps[1].vol.toFixed(0),
      cap: +P.extraMax().toFixed(1), fb: +P.stats0.freeboard.toFixed(2), tEnd: +t.toFixed(1),
      roll: +P.roll.toFixed(3), pitch: +P.pitch.toFixed(3),
    };

    // ---------- 3. 再击穿最后隔离的后舱 → 全部空气灌满 → 沉没 ----------
    const before = snap(P);
    for (const x of [11, 12, 13]) P.destroyBlock(findBlock(P, 'wood', x, 1, 2), { silent: true });
    let sunkAt = -1, t2 = 0;
    for (let i = 0; i < 60 * 30; i++) {
      P.step(1 / 60); t2 += 1 / 60;
      if (sunkAt < 0 && P.sinking) { sunkAt = t2; break; }
    }
    const after = snap(P);
    // 视觉下沉：update 后 group.position.y 应低于静止水面（下沉量 ≈ 进水深度）
    P.update(0.016, 0);
    const restY = P.wlRel, groupY = P.group.position.y, wave = P.group.position.y + P.wlRel + (P.displaySinkY());
    out.final = {
      before: before.comps, beforeEx: before.ex, beforeStatus: before.st,
      sunkAt: +sunkAt.toFixed(2), status: P.status, sinking: P.sinking, ex: after.ex, sd: after.sd, comps: after.comps,
      sunkBase: +(P.sunkBase || 0).toFixed(2), roll: +P.roll.toFixed(2), cap: +P.extraMax().toFixed(1), elemY: +(groupY + P.wlRel).toFixed(2), groupY: +groupY.toFixed(2), wlRel: +restY.toFixed(2),
    };
    void wave;
  }

  // ---------- 4. 排水泵：同样破口下积水明显减少 ----------
  {
    const mk = (pumps) => {
      const { P } = makeBattle(buildHollow(22, pumps));
      for (const x of [2, 3, 4]) P.destroyBlock(findBlock(P, 'wood', x, 1, 2), { silent: true });
      run(P, 1.0);
      return { ex: +P.extraCells.toFixed(2), pump: P.pumpPower(), f0: +P.airComps[0].flooded.toFixed(2) };
    };
    const a = mk(0), b = mk(3);
    out.pump = { none: a, pumps3: b };
  }

  // ---------- 5. 实心船（预设 AI 舰）沿用原有进水模型 ----------
  {
    const { P } = makeBattle(makeShip(3, 7, 'P'));
    out.solidShip = {
      air: P.airTotal, comps: P.airComps.length, max: +P.extraMax().toFixed(2), formula: +(P.stats0.weight * 0.45).toFixed(2),
      baseCap: +Math.max(20, P.stats0.weight * 0.45).toFixed(2),
    };
  }

  if (app.battle) { app.battle.dispose(); app.battle = null; }
  return out;
});

console.log(JSON.stringify(res, null, 1));

// ===== 断言 =====
const s = res.stats;
ok('空心船统计：识别出 3 个独立封闭舱室（各 48m³）', s.comps === 3 && s.air === 144 && s.vols.every(v => v === 48), `air=${s.air} comps=${s.comps} vols=${s.vols}`);
ok('空心船浮态正常（未超载、有干舷）', !s.sunk && s.free > 2, `吃水 ${s.draft} 干舷 ${s.free} 重量 ${s.weight}t`);
ok('预设舰船几乎无封闭空气舱（空气浮力可忽略）', res.solid.air <= 10 && res.solid.comps <= 1, JSON.stringify(res.solid));

const d = res.dry;
ok('水线上方破口：舱室被标记击穿但 1 秒内不进水（保持气密浮力）', d.breached[1] === true && d.flooded1s === 0 && d.comp1Flood === 0 && d.rate === 0, JSON.stringify(d));
ok('进水上限计入空心浮力（extraMax ≥ 空气总容积）', d.max >= d.airTotal && d.airTotal === 144, `max=${d.max} air=${d.airTotal}`);

const q = res.iso;
ok('水线下破口：0.5s 内前舱开始进水，其它舱室保持 0', q.t05.ex > 0 && q.t05.comps[0].f > 0 && q.t05.comps[1].f === 0 && q.t05.comps[2].f === 0, JSON.stringify(q.t05.comps));
ok('隔舱隔离：前舱补水中后舱始终未进水', q.end.comps[2].b === false && q.end.comps[2].f === 0 && q.t05.comps[2].f === 0, `后舱 closed，进水 ${q.end.comps[2].f}`);
ok('物理下沉：进水后船体按 进水量/水线面面积 下沉', q.t05.sd > 0 && Math.abs(q.t05.sd - q.t05.ex / q.area) < 0.01, `sinkDepth=${q.t05.sd}m ex=${q.t05.ex}m³ area=${q.area}m²`);
ok('渐进进水：前舱进水下沉使水线上方破口没入，中舱随之开始进水', q.progressiveAt > 0 && q.end.comps[1].f > 0, `中舱开始进水 t=${q.progressiveAt}s，最终 ${q.end.comps[1].f}m³`);
ok('两个舱进水未达上限：隔离后舱时船仍浮着（不沉）', q.end.st === 'ok' && !q.end.sink, `status=${q.end.st} 进水 ${q.end.ex}m³ / 上限 ${q.cap}m³`);

const f = res.final;
ok('击穿最后一个隔离舱：灌满全部空气舱后触发沉没', f.sunkAt > 0 && f.sinking && f.status === 'sinking', `t=${f.sunkAt}s 进水 ${f.ex}/${f.cap} 舱室 ${JSON.stringify(f.comps)}`);
ok('沉没后仍保持已下沉深度（不先跳回水面）', f.sunkBase > 0.8 && f.groupY < -0.8, `sunkBase=${f.sunkBase} groupY=${f.groupY}`);

const p = res.pump;
ok('排水泵：同样破口下 3 台泵（18t/s）压住进水', p.none.ex > 1 && p.pumps3.ex === 0 && p.pumps3.pump >= 18, `无泵 ${p.none.ex}m³ vs 3 泵 ${p.pumps3.ex}m³ (排水 ${p.pumps3.pump}t/s)`);

const ss = res.solidShip;
ok('实心船沿用原进水上限 weight×0.45（未受微小空气舱影响）', ss.air <= 10 && Math.abs(ss.max - ss.baseCap) < 0.01, `extraMax=${ss.max} = max(20, ${ss.formula})，air=${ss.air}m³`);

ok('全程无 JS 报错', errs.length === 0, errs.slice(0, 3).join(' | '));
console.log(`\n汇总: ${pass} 通过 / ${fail} 失败`);
await browser.close();
process.exit(fail ? 1 : 0);
