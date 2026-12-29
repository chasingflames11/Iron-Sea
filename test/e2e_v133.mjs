// v0.1.1 回归：
//  A. 螺旋桨堆叠受动力系统上限约束（涡轮总功率封顶；辅助动力；建造器统计/提示；运行时功率随涡轮损毁下降）
//  B. 船只碰撞：不再穿模 + 撞击时按接触方块结构强度比拼决定损伤（强的一方损失更小）；同队只碰撞不扣血
//  C. 甲板倾斜时舰载机贴合甲板平面运动（起飞滑跑/着舰滑跑姿态与位置跟随甲板纵倾/横倾）
//  D. 结构完整性：中间方块被炸毁后，与主船体不连通的悬空残块整体脱落，不再飘在空中
import puppeteer from 'puppeteer-core';
const CHROME = process.env.CHROME_PATH || 'C:/Users/王钿/AppData/Local/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BOAT_BASE || 'http://127.0.0.1:8765';
const PAGE_URL = BASE + '/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); }
  else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); }
};
const errs = [];
async function newPage(browser, tag) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on('pageerror', e => { errs.push(tag + ': ' + e.message); console.log('[pageerror ' + tag + ']', e.message); });
  page.on('console', m => { if (m.type() === 'error') console.log('[cerr ' + tag + ']', m.text().slice(0, 300)); });
  page.on('dialog', d => d.dismiss().catch(() => { }));
  await page.goto(PAGE_URL, { waitUntil: 'load', timeout: 120000 });
  await sleep(1000);
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
}

let browser, H;
try {
  let ping = null;
  try { ping = await (await fetch(BASE + '/api/ping')).json(); } catch (e) { }
  ok('联机服务器在线', !!(ping && ping.ok && ping.app === 'iron-sea-signal'), BASE);
  if (!ping || !ping.ok) throw new Error('请先运行 python server.py --port 8765');

  browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
    args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox',
      '--autoplay-policy=no-user-gesture-required'],
  });
  H = await newPage(browser, 'H');

  const resA = await H.evaluate(async () => {
    const checks = [];
    const okc = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const { ShipData, fullStats, computeStats, powerThrustCap, PROP_AUX_THRUST, PROP_THRUST_PER_MW } = await import('./js/shipdata.js?v=0.1.1');
    const { makeTemplate, autoDesignShip } = await import('./js/designs.js?v=0.1.1');
    const { Battle } = await import('./js/game.js?v=0.1.1');
    const app = window.__app;
    const out = {};

    // 通用船体：带 1 个涡轮机 + n 个船尾螺旋桨
    function capShip(nProps, turbinePower = 300) {
      const sd = new ShipData();
      const L = 16, W = 6, H = 5;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        sd.add('wood', x, 0, z); sd.add('deck', x, H, z);
      }
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        const e = x === 0 || x === L - 1 || z === 0 || z === W - 1;
        for (let y = 1; y < H; y++) if (e) sd.add('hull', x, y, z); else sd.add('light', x, y, z);
      }
      sd.add('turbine', 8, 1, 1, { power: turbinePower }, undefined, 2);
      for (let i = 0; i < nProps; i++) {
        const px = -1 - Math.floor(i / 4) * 2;
        const pz = i % 4;
        const b = sd.add('propeller', px, 1, pz, { blades: 1.0 }, undefined, 2);
        b._testIdx = i;
      }
      return sd;
    }

    // A1. 功率上限公式
    out.formula = { aux: PROP_AUX_THRUST, perMw: PROP_THRUST_PER_MW, p0: powerThrustCap(0), p300: powerThrustCap(300), p1000: powerThrustCap(1000) };
    okc('A1 动力上限公式：辅助 100 + 涡轮总功率 × 7（0MW=100，300MW=2200，1000MW=7100）',
      out.formula.aux === 100 && out.formula.perMw === 7 && out.formula.p0 === 100 && out.formula.p300 === 2200 && out.formula.p1000 === 7100, out.formula);

    // A2. 固定涡轮功率下堆叠螺旋桨：有效推力封顶在动力上限，不会无限增大
    const rows = [];
    for (const n of [1, 2, 4, 8, 12]) {
      const sd = capShip(n, 300);
      const st = fullStats(sd);
      rows.push({ n, raw: +st.rawThrust.toFixed(1), cap: +st.powerCap.toFixed(1), thrust: +st.thrust.toFixed(1), speed: +st.speed.toFixed(2), sat: !!st.powerSaturated, count: sd.blocks.filter(b => b.type === 'propeller').length });
    }
    out.rows = rows;
    const r1 = rows.find(r => r.n === 1), r4 = rows.find(r => r.n === 4), r8 = rows.find(r => r.n === 8), r12 = rows.find(r => r.n === 12);
    okc('A2 固定 300MW 涡轮（上限 2200）：4 桨未封顶=1604；8/12 桨原始推力 2870/3939 均被封顶到 2200，速度不再随桨数上升（12 桨因重量反而更慢）',
      r1 && r4 && r8 && r12 && rows.every(r => Math.abs(r.thrust - Math.min(r.raw, r.cap)) < 0.15 && r.thrust <= 2200.01) &&
      !r4.sat && r4.thrust === 1604 && r8.sat && r12.sat && r8.thrust === 2200 && r12.thrust === 2200 &&
      r8.raw > 2200 && r12.raw > r8.raw && r8.speed > r4.speed && r12.speed <= r8.speed + 0.01,
      rows);

    // A3. 只有提高动力（涡轮功率）才能提高有效推力与最高速度
    const lowP = fullStats(capShip(8, 200));
    const highP = fullStats(capShip(8, 600));
    out.power = {
      low: { cap: +lowP.powerCap.toFixed(0), thrust: +lowP.thrust.toFixed(0), speed: +lowP.speed.toFixed(2), sat: lowP.powerSaturated },
      high: { cap: +highP.powerCap.toFixed(0), thrust: +highP.thrust.toFixed(0), speed: +highP.speed.toFixed(2), sat: highP.powerSaturated },
    };
    okc('A3 同样 8 个螺旋桨：200MW 上限 1500 被封顶（原始 2870）；600MW 上限 4300 可发挥全部 2949 推力，速度明显更高',
      lowP.powerCap === 1500 && highP.powerCap === 4300 && Math.abs(lowP.thrust - 1500) < 0.5 && lowP.powerSaturated === true &&
      Math.abs(highP.thrust - 2949) < 1 && !highP.powerSaturated && highP.speed > lowP.speed * 1.3 && lowP.speed > 15,
      out.power);

    // A4. 无涡轮机时只有辅助动力上限 100：单桨够用、多桨封顶
    const noTurb1 = fullStats((() => { const sd = capShip(8, 0); for (const b of sd.blocks) if (b.type === 'turbine') b.type = 'light'; return sd; })());
    out.noTurb = { cap: +noTurb1.powerCap.toFixed(0), thrust: +noTurb1.thrust.toFixed(0), raw: +noTurb1.rawThrust.toFixed(0), sat: noTurb1.powerSaturated };
    okc('A4 无涡轮机时动力上限=辅助 100：螺旋桨再多也只剩 100 推力（动力系统上限约束）',
      noTurb1.powerCap === 100 && Math.abs(noTurb1.thrust - 100) < 0.5 && noTurb1.rawThrust > 100 && noTurb1.powerSaturated === true, out.noTurb);

    // A5. 模板 1~5 与 AI 自动设计船不受影响（不饱和、航速仍达标且未变慢）
    const tpl = [];
    for (const t of [1, 2, 3, 4, 5]) {
      const st = fullStats(makeTemplate(t));
      tpl.push({ t, speed: +st.speed.toFixed(1), raw: +st.rawThrust.toFixed(0), cap: +st.powerCap.toFixed(0), sat: st.powerSaturated });
    }
    const ai = [];
    for (const t of [1, 2, 3, 4, 5]) {
      const sd = autoDesignShip(t, 4242, 'AI');
      const st = fullStats(sd);
      ai.push({ t, speed: +st.speed.toFixed(1), sat: st.powerSaturated, sunk: st.sunk });
    }
    out.compat = { tpl, ai };
    okc('A5 模板 1~5 级与 AI 设计船：均未触发功率封顶（速度与之前一致），不影响既有战舰',
      tpl.every((x, i) => !x.sat && x.speed > [14, 12, 14, 11, 9][i] - 0.5 && x.speed < [16, 14, 17, 13, 11][i] + 1) && ai.every(x => !x.sat && !x.sunk && x.speed > 9),
      out.compat);

    // A6. 运行时：螺旋桨数量远超动力上限时满速仍等于上限速度；涡轮全毁推力归零（不被多余螺旋桨顶替）
    {
      const sd = capShip(8, 300);
      app.ais = [{ tier: 1, ally: false, name: '靶船', sd: makeTemplate(1) }];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0]; P.ai = null; P.speed = 0; P.throttle = 0;
      const tr0 = P.thrustRatio(), ms0 = P.maxSpeedNow();
      for (const b of P.blocks) if (b.type === 'turbine') { b.alive = false; }
      const tr1 = P.thrustRatio(), ms1 = P.maxSpeedNow();
      out.runtime = { tr0: +tr0.toFixed(3), ms0: +ms0.toFixed(2), tr1: +tr1.toFixed(3), ms1: +ms1.toFixed(2), statsCap: +P.stats0.powerCap.toFixed(0), statsThrust: +P.stats0.thrust.toFixed(0) };
      okc('A6 运行时：8 桨满状态推力比例=1（受功率上限约束）；涡轮全部损毁后动力归零，多余螺旋桨无法顶替',
        tr0 > 0.99 && Math.abs(ms0 - P.stats0.speed) < 0.01 && P.stats0.thrust === 2200 && tr1 === 0 && ms1 === 0, out.runtime);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    return { checks, out };
  });
  for (const c of resA.checks) ok(c.name, c.ok, c.detail);

  // ===== B. 船只碰撞 =====
  console.log('--- B. 船只碰撞与结构强度比拼 ---');
  const resB = await H.evaluate(async () => {
    const checks = [];
    const okc = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const THREE = await import('./lib/three.module.js?v=0.1.1');
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.1');
    const { Battle } = await import('./js/game.js?v=0.1.1');
    const { makeTemplate } = await import('./js/designs.js?v=0.1.1');
    const app = window.__app;
    const out = {};

    function mkRam(bowMat) {
      const L = 16, W = 9, H = 5;
      const sd = new ShipData();
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { sd.add('wood', x, 0, z); sd.add('deck', x, H, z); }
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        const e = x === 0 || x === L - 1 || z === 0 || z === W - 1;
        for (let y = 1; y < H; y++) {
          if (!e) sd.add('light', x, y, z);
          else if (x >= L - 2) sd.add(bowMat, x, y, z);
          else sd.add('hull', x, y, z);
        }
      }
      sd.add('turbine', 6, 1, 1, { power: 300 }, undefined, 2);
      sd.add('propeller', -1, 1, 1, { blades: 1.2 }, undefined, 2);
      sd.add('propeller', -1, 1, 3, { blades: 1.2 }, undefined, 2);
      return sd;
    }
    // 用 Battle 构造两艘自定义舰船
    function battleWith(sdA, sdB) {
      // 用模板占位构造 Battle，再替换 ships
      app.ais = [];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: sdA, ais: [{ tier: 1, ally: false, name: 'B', sd: sdB }] });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const A = bt.ships[0], B = bt.ships[1];
      for (const s of [A, B]) { s.ai = null; s.speed = 0; s.throttle = 0; s.steer = 0; s.x = 0; s.z = 0; s.heading = 0; }
      return { bt, A, B };
    }
    // 测试用 OBB 重叠检测（与游戏内逻辑同公式），返回穿透深度（0=不重叠）
    function overlapDepth(A, B) {
      const obb = (s) => {
        const cx = (s.minX + s.maxX) / 2, cz = (s.minZ + s.maxZ) / 2;
        const c = Math.cos(s.heading), sn = Math.sin(s.heading);
        return { cx: s.x + cx * c + cz * sn, cz: s.z - cx * sn + cz * c, hx: (s.maxX - s.minX) / 2, hz: (s.maxZ - s.minZ) / 2, ax: c, az: -sn, bx: sn, bz: c };
      };
      const a = obb(A), b = obb(B);
      const dx = b.cx - a.cx, dz = b.cz - a.cz;
      let minOv = 1e9;
      for (const [ux, uz] of [[a.ax, a.az], [a.bx, a.bz], [b.ax, b.az], [b.bx, b.bz]]) {
        const ra = a.hx * Math.abs(a.ax * ux + a.az * uz) + a.hz * Math.abs(a.bx * ux + a.bz * uz);
        const rb = b.hx * Math.abs(b.ax * ux + b.az * uz) + b.hz * Math.abs(b.bx * ux + b.bz * uz);
        const ov = ra + rb - Math.abs(dx * ux + dz * uz);
        if (ov <= 0) return 0;
        if (ov < minOv) minOv = ov;
      }
      return minOv;
    }
    const hpOf = s => s.blocks.filter(b => b.alive).reduce((n, b) => n + b.hp, 0);
    const aliveN = s => s.blocks.filter(b => b.alive).length;

    // B1. 强度比拼：强装甲舰艏 vs 木制舰艏，同样以 12m/s 对撞 → 木船掉块更多
    {
      const { bt, A, B } = battleWith(mkRam('armor3'), mkRam('wood'));
      // A 朝 +x，B 朝 -x（船头对船头），让两船艏部重叠 0.6m
      B.x = A.maxX + B.maxX - 0.6; B.z = 0; B.heading = Math.PI;
      A.z = 0; A.heading = 0;
      A.speed = 12; B.speed = 12;
      A.syncWorld(0); B.syncWorld(0);
      const before = { ov: overlapDepth(A, B), aAlive: aliveN(A), bAlive: aliveN(B), aHp: hpOf(A), bHp: hpOf(B), aW: A.stats0.weight, bW: B.stats0.weight };
      bt.resolveShipCollisions(1 / 60);
      const after = { ov: overlapDepth(A, B), aAlive: aliveN(A), bAlive: aliveN(B), aHp: hpOf(A), bHp: hpOf(B), aCd: A._collisionCd, bCd: B._collisionCd, aLost: A.lostCells, bLost: B.lostCells, aSpeed: +A.speed.toFixed(2), bSpeed: +B.speed.toFixed(2) };
      out.duel = { before, after };
      okc('B1 两船相撞后不再重叠（OBB 穿透深度归零）且高速对撞后双方速度被消去',
        before.ov > 0.3 && after.ov === 0 && Math.abs(after.aSpeed) < 0.5 && Math.abs(after.bSpeed) < 0.5,
        { before, after });
      okc('B2 结构强度比拼：装甲3舰艏（强）只掉少量血/不掉块，木舰艏（弱）被撞碎多块，弱的一方损伤明显更大',
        after.bLost > after.aLost && after.bLost >= 1 && after.aHp < before.aHp && after.aAlive >= before.aAlive - 1 && after.bAlive < before.bAlive,
        { aAlive: [before.aAlive, after.aAlive], bAlive: [before.bAlive, after.bAlive], aHp: [Math.round(before.aHp), Math.round(after.aHp)], bHp: [Math.round(before.bHp), Math.round(after.bHp)], aLost: after.aLost, bLost: after.bLost });
      // 冷却：立刻再叠一次并发生碰撞也不会连续第二次扣血
      B.x = A.maxX + B.maxX - 0.6; B.heading = Math.PI; A.heading = 0; A.speed = 12; B.speed = 12;
      const aHp1 = hpOf(A), bHp1 = hpOf(B);
      bt.resolveShipCollisions(1 / 60);
      out.cool = { aHpSame: Math.abs(hpOf(A) - aHp1) < 1e-6, bHpSame: Math.abs(hpOf(B) - bHp1) < 1e-6, bLost: B.lostCells };
      okc('B3 撞击伤害冷却生效：冷却期内再次顶撞不会连续二次扣血（防一帧多次结算）', out.cool.aHpSame && out.cool.bHpSame, out.cool);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // B4. 同队船只相撞：只推挤不扣血
    {
      const { bt, A, B } = battleWith(mkRam('hull'), mkRam('hull'));
      A.team = 0; B.team = 0;
      B.x = A.maxX + B.maxX - 0.6; B.z = 0; B.heading = Math.PI; A.z = 0; A.heading = 0;
      A.speed = 12; B.speed = 12; A.syncWorld(0); B.syncWorld(0);
      const before = { aHp: hpOf(A), bHp: hpOf(B), aAlive: aliveN(A), bAlive: aliveN(B), ov: overlapDepth(A, B) };
      bt.resolveShipCollisions(1 / 60);
      const after = { aHp: hpOf(A), bHp: hpOf(B), aAlive: aliveN(A), bAlive: aliveN(B), ov: overlapDepth(A, B), aLost: A.lostCells, bLost: B.lostCells };
      out.friendly = { before, after };
      okc('B4 同队船只相撞：只做防穿模分离、双方不掉血不掉块',
        before.ov > 0.3 && after.ov === 0 && after.aHp === before.aHp && after.bHp === before.bHp && after.aLost === 0 && after.bLost === 0, out.friendly);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // B5. 持续对撞：两船开足油门迎面对开数秒，全程无穿模、不互相穿过，并累计撞击损伤
    {
      const { bt, A, B } = battleWith(mkRam('armor2'), mkRam('armor2'));
      A.x = 0; A.z = 0; A.heading = 0; A.throttle = 1; A.speed = 6;
      B.x = 46; B.z = 0; B.heading = Math.PI; B.throttle = 1; B.speed = 6;
      A.syncWorld(0); B.syncWorld(0);
      const hpA0 = hpOf(A), hpB0 = hpOf(B);
      let maxOv = 0, crossed = false, touchedSteps = 0, minCenter = 1e9;
      for (let i = 0; i < 420; i++) {
        bt.fixedUpdate(1 / 60);
        const ov = overlapDepth(A, B);
        if (ov > maxOv) maxOv = ov;
        if (ov > 0.02) touchedSteps++;
        const dx = B.x - A.x, dz = B.z - A.z;
        const sep = Math.hypot(dx, dz);
        if (sep < minCenter) minCenter = sep;
        if (dx < 0) crossed = true; // B 应始终在 A 的 +x 一侧，若跑到后面即穿模穿过
        if (A.status !== 'ok' || B.status !== 'ok') break;
      }
      const hpA1 = hpOf(A), hpB1 = hpOf(B);
      out.ram = { maxOv: +maxOv.toFixed(3), crossed, touchedSteps, minCenter: +minCenter.toFixed(1), hpLossA: Math.round(hpA0 - hpA1), hpLossB: Math.round(hpB0 - hpB1), lostA: A.lostCells, lostB: B.lostCells, xA: +A.x.toFixed(1), xB: +B.x.toFixed(1), spA: +A.speed.toFixed(1), spB: +B.speed.toFixed(1), t: +bt.time.toFixed(1) };
      okc('B5 持续迎面对撞（7 秒）：任意帧重叠深度≈0（不穿模）、两船不互相穿过、且发生真实撞击损伤',
        maxOv <= 0.01 && !crossed && hpA0 - hpA1 + hpB0 - hpB1 > 10, out.ram);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    return { checks, out };
  });
  for (const c of resB.checks) ok(c.name, c.ok, c.detail);

  // ===== C. 甲板倾斜时舰载机贴合甲板 =====
  console.log('--- C. 倾斜甲板上的舰载机 ---');
  const resC = await H.evaluate(async () => {
    const checks = [];
    const okc = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const THREE = await import('./lib/three.module.js?v=0.1.1');
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.1');
    const { Battle } = await import('./js/game.js?v=0.1.1');
    const { makeShip } = await import('./js/designs.js?v=0.1.1');
    const app = window.__app;
    const out = {};

    function carrier(opts = {}) {
      const L = opts.L ?? 36, W = 9, D = 4;
      const sd = new ShipData();
      sd.meta = { name: '航母' };
      const inElev = (x, z) => x >= 2 && x <= 4 && z >= 3 && z <= 5;
      const inArr = (x, z) => x === 1 && z >= 3 && z <= 5;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        sd.add('wood', x, 0, z); sd.add('wood', x, 1, z);
        const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
        for (let y = 2; y < D; y++) if (edge) sd.add('hull', x, y, z);
        if (!(inElev(x, z) || inArr(x, z))) sd.add('deck', x, D, z);
      }
      sd.add('turbine', Math.min(6, Math.max(0, L - 4)), 0, 1, { power: 400 }, undefined, 2);
      sd.add('turbine', 10, 0, 6, { power: 400 }, undefined, 2);
      sd.add('propeller', -1, 0, 2, { blades: 1.2 }, undefined, 2);
      sd.add('propeller', -1, 0, 5, { blades: 1.2 }, undefined, 2);
      sd.add('elevator', 2, D, 3);
      sd.add('arrestor', 1, D, 3);
      sd.add('fighter', L - 8, 2, 0, { bombs: 2, belt: 90 });
      return sd;
    }
    function setup(sd) {
      app.ais = [{ tier: 1, ally: false, name: '靶船', sd: makeShip(1, 11, 'T') }];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0], E = bt.ships[1];
      P.ai = null; E.ai = null; P.x = 0; P.z = 0; P.heading = 0; E.x = 900; E.z = 900; E.heading = 0;
      for (const s of [P, E]) { s.speed = 0; s.throttle = 0; for (const b of s.blocks) if (b.alive && ['aa', 'ciws'].includes(b.type)) b.autoOn = false; }
      P.syncWorld(0); E.syncWorld(0);
      bt.air.sync();
      return { bt, P, E };
    }
    const upOfMesh = f => new THREE.Vector3(0, 1, 0).applyQuaternion(f.mesh.quaternion);
    const fwdOfMesh = f => new THREE.Vector3(1, 0, 0).applyQuaternion(f.mesh.quaternion);
    const deckNormal = P => new THREE.Vector3(0, 1, 0).transformDirection(P.body.matrixWorld).clone();
    const localDeckY = (P, pos) => {
      const lp = P.body.worldToLocal(pos.clone());
      return lp.y + P.origin.y;
    };

    // C1. 横倾 + 纵倾：舰载机生成时姿态贴合甲板（不再水平）
    {
      const { bt, P } = setup(carrier());
      P.roll = 0.26; P.pitch = 0.15; P.syncWorld(0); // 横向倾斜 + 纵向倾斜
      const n = deckNormal(P);
      const fb = P.blocks.find(b => b.type === 'fighter');
      const f = bt.air.fighterForBlock(fb);
      const r = bt.air.launch(f, null, { manual: true });
      const up = upOfMesh(f), fwd = fwdOfMesh(f);
      const shipFwd = new THREE.Vector3(1, 0, 0).transformDirection(P.body.matrixWorld);
      const deckY = localDeckY(P, f.pos);
      out.spawn = {
        launch: r.ok, state: f.state,
        normal: { x: +n.x.toFixed(3), y: +n.y.toFixed(3), z: +n.z.toFixed(3) },
        upDot: +up.dot(n).toFixed(5), fwdDot: +fwd.dot(shipFwd).toFixed(5),
        upY: +up.y.toFixed(3), deckY: +deckY.toFixed(3),
        pitch: +f.pitch.toFixed(3), roll: +f.roll.toFixed(3),
      };
      okc('C1 甲板横倾+纵倾时，平台上生成的舰载机机腹严格贴合甲板法线、机头沿甲板纵轴（不再保持水平）',
        r.ok && f.state === 'takeoff' && out.spawn.upDot > 0.999 && out.spawn.fwdDot > 0.999 && Math.abs(out.spawn.upY - 1) > 0.03 && out.spawn.upY > 0.8,
        out.spawn);

      // C2. 沿倾斜甲板滑跑：局部离台高度恒定、世界高度随甲板斜面变化、姿态全程贴合甲板；可正常起飞
      const el2 = bt.air.shipDeck(P).elevator;
      f.cmd.thr = 1;
      let maxUpErr = 0, maxFwdErr = 0, maxLocalYErr = 0, minWorldY = 1e9, maxWorldY = -1e9, steps = 0, flew = false;
      let y0 = null;
      for (let i = 0; i < 60 * 8; i++) {
        bt.fixedUpdate(1 / 60);
        steps++;
        if (f.state === 'takeoff') {
          const nn = deckNormal(P);
          const u = upOfMesh(f), fw = fwdOfMesh(f);
          const sf = new THREE.Vector3(1, 0, 0).transformDirection(P.body.matrixWorld);
          maxUpErr = Math.max(maxUpErr, 1 - u.dot(nn));
          maxFwdErr = Math.max(maxFwdErr, 1 - fw.dot(sf));
          const ly = P.body.worldToLocal(f.pos.clone()).y + P.origin.y;
          if (i > 2) maxLocalYErr = Math.max(maxLocalYErr, Math.abs(ly - (el2.y + 1 + 0.62)));
          minWorldY = Math.min(minWorldY, f.pos.y); maxWorldY = Math.max(maxWorldY, f.pos.y);
        }
        if (f.state === 'fly') { flew = true; break; }
        if (f.state === 'crashed') break;
      }
      out.takeoff = { flew, state: f.state, steps, maxUpErr: +maxUpErr.toExponential(2), maxFwdErr: +maxFwdErr.toExponential(2), maxLocalYErr: +maxLocalYErr.toFixed(4), worldYRise: +(maxWorldY - minWorldY).toFixed(2), rollDist: +f.rollDist.toFixed(1) };
      okc('C2 沿倾斜甲板滑跑起飞：全程贴合甲板（姿态误差≈0、甲板法向高度恒定 0.62），世界高度随斜面上升 ≥0.5m 并正常离地',
        flew && f.state === 'fly' && maxUpErr < 1e-3 && maxFwdErr < 1e-3 && maxLocalYErr < 0.06 && (maxWorldY - minWorldY) > 0.5,
        out.takeoff);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // C3. 着舰滑跑在倾斜甲板上：姿态和位置同样贴合甲板，并正常减速回收
    {
      const { bt, P } = setup(carrier());
      P.roll = -0.22; P.pitch = -0.12; P.syncWorld(0);
      const deck = bt.air.shipDeck(P), el = deck.elevator;
      const fb = P.blocks.find(b => b.type === 'fighter');
      const f = bt.air.fighterForBlock(fb);
      // 直接进入着舰滑跑状态（模拟已钩住阻拦索）
      f.state = 'rollout'; f.mesh.visible = true; f.speed = 22; f.rollX = 8.5; f.rollGZ = el.z + el.size[2] * 0.5;
      f.deckGX = f.rollX; f.deckGZ = f.rollGZ;
      f.auto = false; f.fuel = 100;
      let maxUpErr = 0, maxLocalYErr = 0, minY = 1e9, maxY = -1e9, landed = false;
      const startY = P.body.localToWorld(new THREE.Vector3(8.5 - P.origin.x, el.y + 1 + 0.62 - P.origin.y, f.rollGZ - P.origin.z)).y;
      for (let i = 0; i < 120; i++) {
        bt.fixedUpdate(1 / 60);
        if (f.state === 'rollout') {
          const nn = deckNormal(P);
          const u = upOfMesh(f);
          maxUpErr = Math.max(maxUpErr, 1 - u.dot(nn));
          const ly = P.body.worldToLocal(f.pos.clone()).y + P.origin.y;
          maxLocalYErr = Math.max(maxLocalYErr, Math.abs(ly - (el.y + 1 + 0.62)));
          minY = Math.min(minY, f.pos.y); maxY = Math.max(maxY, f.pos.y);
        }
        if (f.state === 'ready') { landed = true; break; }
        if (f.state === 'crashed') break;
      }
      out.rollout = { landed, state: f.state, maxUpErr: +maxUpErr.toExponential(2), maxLocalYErr: +maxLocalYErr.toFixed(4), yChange: +(maxY - minY).toFixed(2), startY: +startY.toFixed(2), maxUpDot: +(1 - maxUpErr).toFixed(5) };
      okc('C3 倾斜甲板着舰滑跑：姿态紧跟甲板倾斜、甲板法向高度恒定，滑跑减速后正常回收为储备',
        landed && f.state === 'ready' && maxUpErr < 1e-3 && maxLocalYErr < 0.06 && (maxY - minY) > 0.15,
        out.rollout);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // C4. 船体视觉倾斜轴校验：roll 应为横向倾斜（左右舷）、pitch 应为纵向倾斜（艏艉），与物理判定一致
    {
      const { bt, P } = setup(carrier());
      P.roll = 0.25; P.pitch = 0; P.syncWorld(0);
      const zAxis = new THREE.Vector3(0, 0, 1).transformDirection(P.body.matrixWorld);
      const xAxis = new THREE.Vector3(1, 0, 0).transformDirection(P.body.matrixWorld);
      const rollTilt = { zY: +zAxis.y.toFixed(3), xY: +xAxis.y.toFixed(3) };
      P.roll = 0; P.pitch = 0.2; P.syncWorld(0);
      const zAxis2 = new THREE.Vector3(0, 0, 1).transformDirection(P.body.matrixWorld);
      const xAxis2 = new THREE.Vector3(1, 0, 0).transformDirection(P.body.matrixWorld);
      const pitchTilt = { zY: +zAxis2.y.toFixed(3), xY: +xAxis2.y.toFixed(3) };
      out.axes = { rollTilt, pitchTilt };
      okc('C4 船体倾斜轴一致：roll 绕纵轴左右横倾（+z 舷下降）、pitch 绕横轴艏艉纵倾（+x 船首上升）',
        Math.abs(rollTilt.zY) > 0.2 && Math.abs(rollTilt.xY) < 1e-3 && Math.abs(pitchTilt.xY) > 0.15 && Math.abs(pitchTilt.zY) < 1e-3, out.axes);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    return { checks, out };
  });
  for (const c of resC.checks) ok(c.name, c.ok, c.detail);

  // ===== D. 悬空结构脱落 =====
  console.log('--- D. 结构完整性（悬空残块脱落） ---');
  const resD = await H.evaluate(async () => {
    const checks = [];
    const okc = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const THREE = await import('./lib/three.module.js?v=0.1.1');
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.1');
    const { Battle } = await import('./js/game.js?v=0.1.1');
    const { makeShip, makeTemplate } = await import('./js/designs.js?v=0.1.1');
    const app = window.__app;
    const out = {};

    function mkTowerShip() {
      const L = 12, W = 5, H = 4;
      const sd = new ShipData();
      // 实心轻木/船壳主船体
      const inTurb = (x, y, z) => x >= 3 && x <= 5 && y >= 1 && y <= 2 && z >= 1 && z <= 2; // 涡轮机 3x2x2 舱位（不重叠）
      for (let x = 0; x < L; x++) for (let y = 0; y < H; y++) for (let z = 0; z < W; z++) {
        if (inTurb(x, y, z)) continue;
        sd.add(y === 0 ? 'wood' : (y === H - 1 ? 'deck' : 'hull'), x, y, z);
      }
      sd.add('turbine', 3, 1, 1, { power: 300 }, undefined, 2);
      sd.add('propeller', -1, 1, 1, { blades: 1.2 }, undefined, 2);
      // 单点支撑的塔楼：连接块在 (6,4,2)，其上是柱子 (6,5..8,2) 与横臂 (4..8,8,2)
      sd.add('deck', 6, 4, 2); // 支撑连接块（被炸后上方全部悬空）
      for (let y = 5; y <= 8; y++) sd.add('deck', 6, y, 2);
      for (let x = 4; x <= 8; x++) if (x !== 6) sd.add('deck', x, 8, 2);
      // 另一处正常贴甲板的装饰（不应受影响）
      sd.add('light', 2, 4, 2);
      return sd;
    }
    function setup(sd) {
      app.ais = [{ tier: 1, ally: false, name: '靶船', sd: makeShip(1, 11, 'T') }];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0], E = bt.ships[1];
      P.ai = null; E.ai = null; P.x = 0; P.z = 0; P.heading = 0; E.x = 900; E.z = 900; P.syncWorld(0);
      for (const s of [P, E]) for (const b of s.blocks) if (b.alive && ['aa', 'ciws'].includes(b.type)) b.autoOn = false;
      return { bt, P, E };
    }
    const towerKeys = [[6, 4, 2], [6, 5, 2], [6, 6, 2], [6, 7, 2], [6, 8, 2], [4, 8, 2], [5, 8, 2], [7, 8, 2], [8, 8, 2]];
    const keySet = new Set(towerKeys.map(k => k.join(',')));

    // D1. 炸掉单点支撑块 → 整座塔楼（9 块）全部脱落消失，主船体其余方块保持完好
    {
      const { bt, P } = setup(mkTowerShip());
      const support = P.blocks.find(b => b.alive && b.x === 6 && b.y === 4 && b.z === 2);
      const towerBlocks = P.blocks.filter(b => keySet.has([b.x, b.y, b.z].join(',')));
      const totalBefore = P.blocks.filter(b => b.alive).length;
      const lostBefore = P.lostCells;
      const wp = new THREE.Vector3(support.lx, support.ly, support.lz).applyMatrix4(P.body.matrixWorld);
      P.takeHit(wp, 999, { block: support, killer: P, silent: true });
      const aliveKeys = towerBlocks.filter(b => b.alive).map(b => [b.x, b.y, b.z].join(','));
      const aliveAfter = P.blocks.filter(b => b.alive).length;
      const supportAlive = support.alive;
      // 主船体应仍在（损失恰为支撑块 + 9 个悬空塔块 = 10 个方块）
      const mainAlive = aliveAfter;
      const towerLeft = P.blocks.filter(b => keySet.has([b.x, b.y, b.z].join(',')) && b.alive).length;
      const cellDirty = towerBlocks.some(b => !b.alive && b.cells.some(c => P.cellMap.get(c.join(',')) === b));
      out.tower = { totalBefore, totalAfter: aliveAfter, towerCount: towerBlocks.length, towerAliveAfter: aliveKeys, supportAlive, towerLeft, cellDirty, mainAlive, lostDelta: P.lostCells - lostBefore };
      okc('D1 支撑块被炸毁后：上方 8 块塔楼整体脱落（全部 alive=false 且不再占用命中格），主船体其余方块保留',
        !supportAlive && towerLeft === 0 && !cellDirty && aliveAfter === totalBefore - 9 && P.lostCells - lostBefore === 9 && !!P.blocks.find(b => b.alive && b.x === 2 && b.y === 4 && b.z === 2),
        out.tower);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // D2. 炸掉非关键位置的表面方块 → 不应误判导致正常方块脱落
    {
      const { bt, P } = setup(mkTowerShip());
      const deckEdge = P.blocks.find(b => b.alive && b.x === 0 && b.y === 3 && b.z === 2); // 船壳侧面方块，不影响连通
      const before = P.blocks.filter(b => b.alive).length;
      const wp = new THREE.Vector3(deckEdge.lx, deckEdge.ly, deckEdge.lz).applyMatrix4(P.body.matrixWorld);
      P.takeHit(wp, 999, { block: deckEdge, killer: P, silent: true });
      const after = P.blocks.filter(b => b.alive).length;
      out.one = { before, after, lost: before - after, towerAlive: P.blocks.filter(b => keySet.has([b.x, b.y, b.z].join(',')) && b.alive).length };
      okc('D2 炸掉不破坏连通性的方块：只损失该块本身，不误伤其它结构（塔楼仍连在船体上）',
        before - after === 1 && out.one.towerAlive === 9, out.one);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // D3. 有冗余支撑（两点支撑）时炸掉其中一条支撑 → 仍保持连通，不脱落
    {
      const sd = mkTowerShip();
      // 再给横臂加一根立柱接到甲板 (8,4..7,2) 形成第二支点（(8,8,2) 已在横臂端点，补 8,4..7）
      for (let y = 4; y <= 7; y++) sd.add('deck', 8, y, 2);
      const { bt, P } = setup(sd);
      const sup1 = P.blocks.find(b => b.alive && b.x === 6 && b.y === 4 && b.z === 2);
      const wp = new THREE.Vector3(sup1.lx, sup1.ly, sup1.lz).applyMatrix4(P.body.matrixWorld);
      P.takeHit(wp, 999, { block: sup1, killer: P, silent: true });
      const armAlive = P.blocks.filter(b => b.alive && b.x === 8 && b.y === 8 && b.z === 2).length;
      const colAlive = P.blocks.filter(b => b.alive && b.x === 6 && b.y === 8 && b.z === 2).length;
      out.redundant = { sup1Alive: sup1.alive, armAlive, colAlive, lostDelta: P.lostCells };
      okc('D3 冗余支撑：炸掉一根立柱后横臂仍通过另一根立柱连接主船体，不会错误脱落',
        !sup1.alive && armAlive === 1 && colAlive === 1 && P.lostCells === 1, out.redundant);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    // D4. 大船被炸出大缺口后若把船体截断，远端残段脱落（用模板船测试性能与行为）
    {
      const { bt, P } = setup(makeTemplate(2));
      const N0 = P.blocks.filter(b => b.alive).length;
      // 找到船体中部一个横向切面，把该切面全部存活方块用范围伤害炸掉（模拟炮弹炸断）
      const midX = 9;
      const cut = P.blocks.filter(b => b.alive && (b.x <= midX && b.x + b.size[0] > midX));
      // 沿切面逐个摧毁（用直接伤害避免爆炸半径误差）
      for (const b of cut) if (b.alive) P.takeHit(new THREE.Vector3(b.lx, b.ly, b.lz).applyMatrix4(P.body.matrixWorld), 9999, { block: b, silent: true, killer: P, blast: false });
      // 切面摧毁后可能切成两段：保留较大一段，另一段全部脱落
      const N1 = P.blocks.filter(b => b.alive).length;
      const aboveB = P.blocks.filter(b => b.alive);
      // 检查存活方块连通性（应只剩一个连通块）
      const cellSet = new Map();
      for (const b of aboveB) for (const c of b.cells) cellSet.set(c.join(','), b);
      const vis = new Set(); let comps = 0;
      for (const b of aboveB) {
        if (vis.has(b)) continue; comps++; const st = [b]; vis.add(b);
        while (st.length) {
          const cur = st.pop();
          for (const c of cur.cells) for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
            const nb = cellSet.get((c[0] + d[0]) + ',' + (c[1] + d[1]) + ',' + (c[2] + d[2]));
            if (nb && !vis.has(nb)) { vis.add(nb); st.push(nb); }
          }
        }
      }
      out.cut = { N0, N1, comps, cutN: cut.length, lost: P.lostCells };
      okc('D4 护卫舰被整面截断后：剩余存活方块自动收敛为单一连通主船体（被截断的远端残段整体脱落，无悬空块）',
        N1 < N0 && comps === 1 && P.lostCells >= cut.length, out.cut);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    return { checks, out };
  });
  for (const c of resD.checks) ok(c.name, c.ok, c.detail);

  ok('运行过程中无未捕获页面错误', errs.length === 0, errs.join(' | ').slice(0, 300));
} finally {
  try { if (H) { await H.goto('about:blank').catch(() => { }); await H.close().catch(() => { }); } } catch (e) { }
  try { if (browser) await browser.close(); } catch (e) { }
}
console.log(`\n== v0.1.1 新功能: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
