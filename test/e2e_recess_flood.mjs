// 回归测试：甲板凹槽/刻意挖的洞（occ.recess）的海面遮挡
// 场景 A（浅槽，槽底高于水线）：
//  * 完好：保持遮挡（干槽）
//  * 受创但水面未盖过槽底：仍遮挡
//  * 进水使水面盖过槽底：解除遮挡（海面灌进洞里）；排水后恢复干槽；沉没阶段解除
// 场景 B（深洞/敞口舱，洞底沉在水面以下）：
//  * 完好：保持遮挡（干洞）
//  * 船体被炸开（只掉方块、尚未进水、status 仍为 ok）：解除遮挡，海水灌满洞内
// 场景 C（凹槽槽底方块被打掉回归）：
//  * 完好：凹槽列整体遮挡
//  * 槽底方块被打掉（仍未进水）：该列槽底格 + 下方空气舱格解除遮挡（不再透过洞口看到船内/海面缺口）
//  * 未受创的甲板列下方干舱格仍保持遮挡
// 场景 D（龙骨在 y<0 的船）：
//  * 凹槽 floor 按设计坐标记录（槽底顶面设计 y），受创且水面已过槽底即解除遮挡（不再整体偏移 -minY 米）
// 运行：先启动服务器，再 node test/e2e_recess_flood.mjs（支持 BASE / CHROME_PATH）
import puppeteer from 'puppeteer-core';
import fs from 'fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8765';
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
if (!CHROME) { console.error('未找到 Chrome，请设置 CHROME_PATH'); process.exit(2); }

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', protocolTimeout: 240000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage();
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
await page.goto(BASE + '/index.html', { waitUntil: 'load' });
await sleep(900);

const res = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.4');
  const { Battle } = await import('./js/game.js?v=0.1.4');
  const L = 16, W = 6, H = 6;
  // 通用骨架：16×6×6 空心船，底 2 层木、四周舷墙、x=4/12 两道横舱壁
  const skeleton = (addDeckHook) => {
    const sd = new ShipData();
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { sd.add('wood', x, 0, z); sd.add('wood', x, 1, z); }
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
      if (edge) for (let y = 2; y < H - 1; y++) sd.add('hull', x, y, z);
    }
    for (const bx of [4, 12]) for (let z = 0; z < W; z++) for (let y = 2; y < H - 1; y++) sd.add('hull', bx, y, z);
    addDeckHook(sd);
    return sd;
  };
  const mkBattle = (sd) => {
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = []; app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sd, ais: [] });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0]; P.ai = null; P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
    bt.ships = [P]; bt.updateCamera = () => {};
    return { bt, P };
  };
  const reader = (P) => {
    const o = P._occ;
    return (gx, gy, gz) => o.rows[((gy - o.minY) * o.Lz + (gz - o.minZ)) * o.Lx + (gx - o.minX)];
  };
  const out = {};

  // ---------- 场景 A：浅槽，槽底顶面 = H-1 = 5（高于水线） ----------
  {
    const sd = skeleton((sd) => {
      const inHole = (x, z) => x >= 6 && x <= 8 && z >= 2 && z <= 4;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        if (inHole(x, z)) { sd.add('wood', x, H - 2, z); continue; } // 槽底抬到 H-2
        sd.add('deck', x, H - 1, z);
      }
    });
    const st = fullStats(sd);
    const { P } = mkBattle(sd);
    const cell = reader(P);
    const cells = [[7, H - 1, 2], [8, H - 1, 3], [7, H - 2, 2]]; // 洞内空气格 ×2 + 槽底实心格 ×1
    const read = () => cells.map(c => cell(...c));
    out.A = { wl: +st.waterlineY.toFixed(2), recessN: (P._occ.recess || []).length };
    out.A.healthy = read();
    P.extraCells = 20; P.update(0.016, 1); // 受创但水面尚未盖过槽底
    out.A.dmgShallow = read(); out.A.wlDmgShallow = +(st.waterlineY + P.sinkDepth()).toFixed(2);
    P.extraCells = 400; P.update(0.016, 1); // 水面盖过槽底
    out.A.dmgDeep = read(); out.A.wlDmgDeep = +(st.waterlineY + P.sinkDepth()).toFixed(2);
    P.extraCells = 0; P.update(0.016, 1); // 排水后重新浮起
    out.A.drained = read();
    P.triggerSinking(); P.update(0.016, 1); // 沉没阶段
    out.A.sinking = read();
  }

  // ---------- 场景 C：凹槽槽底方块被打掉后，该列（槽底格 + 下方空气舱格）不再遮挡 ----------
  // 这是“透视”问题的根因：槽底格被炸飞后该列已成敞口，若仍按“干槽/封闭舱”遮挡海面，
  // 从洞口看进去会看到海面缺一块、露出船内。完好的凹槽列不受影响（仍是干槽）。
  {
    const sd = skeleton((sd) => {
      const inHole = (x, z) => x >= 6 && x <= 8 && z >= 2 && z <= 4;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        if (inHole(x, z)) { sd.add('wood', x, H - 2, z); continue; }
        sd.add('deck', x, H - 1, z);
      }
    });
    const { P } = mkBattle(sd);
    const cell = reader(P);
    const holeCol = [[7, 2, 3], [7, 3, 3], [7, 4, 3], [7, 5, 3]]; // 空气舱 y=2,3 + 槽底实心格 y=4 + 槽内空气 y=5
    const dryCol = [[11, 2, 3], [11, 3, 3], [11, 4, 3]]; // 未受创的甲板列（x=11）下的干空气舱格
    const read = (arr) => arr.map(c => cell(...c));
    out.C = { healthy: read(holeCol), other: read(dryCol) };
    let n = 0;
    for (const b of P.blocks) if (b.alive && b.x === 7 && b.y === H - 2 && b.z === 3) { P.destroyBlock(b, { silent: true }); n++; }
    P.update(0.016, 1);
    out.C.destroyed = n; out.C.status = P.status; out.C.extra = +P.extraCells.toFixed(3);
    out.C.holeAfter = read(holeCol); out.C.otherAfter = read(dryCol);
  }

  // ---------- 场景 B：深洞（洞底 y=2 沉在水面以下），船体被炸开但还没进水 ----------
  {
    const sd = skeleton((sd) => {
      const inHole = (x, z) => x >= 7 && x <= 10 && z >= 2 && z <= 4;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        if (inHole(x, z)) continue; // 不铺甲板 → 直通舰内的敞口洞
        sd.add('deck', x, H - 1, z);
      }
    });
    // 逐步压载（y=2 的钢块，避开洞口），把吃水加深到洞底位于海面以下约 1m
    let wlNow = fullStats(sd).waterlineY;
    outer: for (let x = 1; x <= 3; x++) for (let z = 1; z <= W - 2; z++) {
      if (wlNow >= 3.1) break outer;
      sd.add('steel', x, 2, z); wlNow = fullStats(sd).waterlineY;
    }
    const st = fullStats(sd);
    const { bt, P } = mkBattle(sd);
    const cell = reader(P);
    const cells = [[8, 4, 3], [9, 3, 3], [8, 2, 3]]; // 洞内空气格（2..5 层）
    const read = () => cells.map(c => cell(...c));
    out.B = { wl: +st.waterlineY.toFixed(2), recessN: (P._occ.recess || []).length };
    out.B.healthy = read();
    // 只炸掉水线以上的前半段（x<4 且 y>=H-2），不掉进水线以下的方块 → 不进水、status 仍 ok
    let n = 0;
    for (const b of P.blocks) if (b.alive && b.x < 4 && b.y >= H - 2) { P.destroyBlock(b, { silent: true }); n++; }
    P.update(0.016, 1);
    out.B.destroyed = n; out.B.status = P.status; out.B.sinking = P.sinking; out.B.extra = +P.extraCells.toFixed(3);
    out.B.lost = P.lostCells;
    out.B.afterDamage = read();
    app.battle.dispose(); app.battle = null;
  }
  // ---------- 场景 D：龙骨低于 y=0（minY<0）的船，凹槽槽底必须按设计坐标比较水位 ----------
  // 真实战舰的 y=0 不是船底（minY 为负）。若 recess.floor 直接用网格索引（= 设计坐标 - minY），
  // 解除水位会整体偏高 -minY 米：进水后水面早已淹过槽底，槽里却仍按“干槽”遮挡海面 → 从上方看是海面缺一块/透视。
  {
    const inWell = (x, z) => x >= 6 && x <= 8 && z >= 2 && z <= 4;
    const sd = new ShipData();
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      sd.add('wood', x, -8, z); sd.add('wood', x, -7, z);       // 船底 -8 / -7
      if (inWell(x, z)) { for (let y = -6; y <= -1; y++) sd.add('wood', x, y, z); continue; } // 井底实心柱：顶面 y=0
      if (z === 0 || z === W - 1 || x === 0 || x === L - 1 || x === 4 || x === 12) {
        for (let y = -6; y <= 4; y++) sd.add('hull', x, y, z);  // 舷墙 + 两道横舱壁
      }
    }
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      if (inWell(x, z)) continue;                               // 井口不铺甲板（甲板挖穿）
      sd.add('deck', x, 5, z);                                  // 主甲板 y=5
    }
    // 舱内压载（钢块）把水线压到井底 y=0 以上（真实巡洋舰的水线就在井底之上）
    let wl = fullStats(sd).waterlineY;
    outerD: for (let y = -6; y <= -2; y++) for (let x = 1; x <= 3; x++) for (let z = 1; z <= W - 2; z++) {
      if (wl >= 0.6) break outerD;
      if (sd.blocks.some(b => b.x === x && b.y === y && b.z === z)) continue;
      sd.add('steel', x, y, z); wl = fullStats(sd).waterlineY;
    }
    const st = fullStats(sd);
    const { P } = mkBattle(sd);
    const cell = reader(P);
    const well = [[7, 1, 3], [7, 3, 3], [7, 4, 3]]; // 井内空气格（y=1..4）
    const read = () => well.map(c => cell(...c));
    out.D = { wl: +st.waterlineY.toFixed(2), minY: st.minY, recessN: (P._occ.recess || []).length };
    out.D.healthy = read();
    // 打掉远处一块【甲板】（水线以上、不引起进水）：lostCells>0 → 船体不再完好
    let n = 0;
    for (const b of P.blocks) if (b.alive && b.x === 1 && b.y === 5 && b.z === 1) { P.destroyBlock(b, { silent: true }); n++; }
    P.update(0.016, 1);
    out.D.destroyed = n; out.D.status = P.status; out.D.extra = +P.extraCells.toFixed(3);
    out.D.afterDamage = read();
    out.D.justAtFloor = [];
    // 槽底仍在局部水面之上时（把右侧/左侧倾斜抹掉，只看静水线）：应保持遮挡
    P.extraCells = 0;
    out.D.ruleFloor = (P._occ.recess || []).filter(r => r.ix === 7 && r.iz === 3).map(r => r.floor);
    app.battle.dispose(); app.battle = null;
  }
  app.showScreen('menu');
  return out;
});

const masked = a => a.every(v => v === 255), open = a => a.every(v => v === 0);
ok('A 浅槽被登记为凹槽遮挡格（recess>0）', res.A.recessN > 0, `recessN=${res.A.recessN} wl=${res.A.wl}`);
ok('A 完好的船：洞内保持遮挡（干槽，不冒海水）', masked(res.A.healthy), JSON.stringify(res.A.healthy));
ok('A 受创但水面未盖过槽底：仍保持遮挡', res.A.wlDmgShallow < 5 && masked(res.A.dmgShallow), `wl=${res.A.wlDmgShallow} ${JSON.stringify(res.A.dmgShallow)}`);
ok('A 进水使水面盖过槽底：解除遮挡（海面灌进洞里）', res.A.wlDmgDeep > 5 && open(res.A.dmgDeep), `wl=${res.A.wlDmgDeep} ${JSON.stringify(res.A.dmgDeep)}`);
ok('A 排水后重新漂浮：洞重新变干（恢复遮挡）', masked(res.A.drained), JSON.stringify(res.A.drained));
ok('A 沉没阶段：洞被解除遮挡（随船体没入海面）', open(res.A.sinking), JSON.stringify(res.A.sinking));
ok('B 深洞船浮态：洞底（y=2）位于水面以下', res.B.wl > 3 && res.B.recessN > 0, `wl=${res.B.wl} recessN=${res.B.recessN}`);
ok('B 完好的船：深洞保持遮挡（干洞）', masked(res.B.healthy), JSON.stringify(res.B.healthy));
ok('B 前段被炸掉（尚未进水、status 仍 ok）：深洞解除遮挡，海水灌满洞内', res.B.destroyed > 0 && res.B.status === 'ok' && res.B.extra < 0.05 && open(res.B.afterDamage), `destroyed=${res.B.destroyed} status=${res.B.status} extra=${res.B.extra} ${JSON.stringify(res.B.afterDamage)}`);
ok('C 完好：凹槽列（槽内空气 + 槽底格 + 下方空气舱格）保持遮挡', masked(res.C.healthy), JSON.stringify(res.C.healthy));
ok('C 槽底方块被打掉后：该列槽底格与下方空气舱格解除遮挡（不再从洞口透视）',
  res.C.destroyed > 0 && res.C.status === 'ok' && res.C.extra < 0.05 && open(res.C.holeAfter.slice(0, 3)),
  `destroyed=${res.C.destroyed} status=${res.C.status} extra=${res.C.extra} ${JSON.stringify(res.C.holeAfter)}`);
ok('C 未受创的甲板列下干舱格仍保持遮挡', masked(res.C.otherAfter), JSON.stringify(res.C.otherAfter));
ok('D 龙骨在 y<0 的船：浮态水线落在凹槽槽底（设计 y=0）之上', res.D.minY < 0 && res.D.wl > 0.2, `minY=${res.D.minY} wl=${res.D.wl} recessN=${res.D.recessN}`);
ok('D 完好的船：井内保持遮挡（干槽）', masked(res.D.healthy), JSON.stringify(res.D.healthy));
ok('D 凹槽 floor 按设计坐标记录（槽底顶面 0，而非网格索引 8）', res.D.ruleFloor.length > 0 && res.D.ruleFloor.every(f => Math.abs(f) <= 0.01), JSON.stringify(res.D.ruleFloor));
ok('D 受创后水面已盖过槽底：井内解除遮挡（不再从井口透视）',
  res.D.destroyed > 0 && res.D.status === 'ok' && res.D.extra < 0.05 && open(res.D.afterDamage),
  `destroyed=${res.D.destroyed} status=${res.D.status} extra=${res.D.extra} ${JSON.stringify(res.D.afterDamage)}`);
ok('全程无 JS 报错', errs.length === 0, errs.slice(0, 2).join(' | '));

console.log(`\n汇总: ${pass} 通过 / ${fail} 失败`);
await browser.close();
process.exit(fail ? 1 : 0);
