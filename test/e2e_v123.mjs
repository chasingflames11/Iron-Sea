// v1.23 回归：岛屿遮挡 / 聚簇出生与开局标注 / 螺旋桨露出与动力损坏 / 水上方块<5 沉没 /
// 舰载机=弹药（升降平台刷新、第一人称、投弹/机枪/补充）/ 防空炮拦截战机 / 统一雷达与 AI 火控（不随等级）
import puppeteer from 'puppeteer-core';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
page.on('console', m => { if (m.type() === 'error') { errs.push(m.text()); console.log('[console.error]', m.text().slice(0, 300)); } });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);

const res = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const checks = [];
  const ok = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
  const out = {};
  const { ShipData } = await import('./js/shipdata.js');
  const { computeStats, propWeights } = await import('./js/shipdata.js');
  const { makeShip, AI_RADAR_RANGE } = await import('./js/designs.js');
  const { TT, AMMO_KEYS, WEAPON_KEYS } = await import('./js/data.js');
  const { AI_SKILL } = await import('./js/ai.js');
  const { Battle } = await import('./js/game.js');

  function carrier(opts = {}) {
    const L = opts.L ?? 36, W = 9, D = 4;
    const raise = opts.raise || 0;
    const sd = new ShipData();
    sd.meta = { name: '航母' };
    const inElev = (x, z) => x >= 2 && x <= 4 && z >= 3 && z <= 5;
    const inArr = (x, z) => !opts.noArrestor && x === 1 && z >= 3 && z <= 5;
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      sd.add('wood', x, 0, z); sd.add('wood', x, 1, z);
      const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
      for (let y = 2; y < D; y++) if (edge) sd.add('hull', x, y, z);
      // 齐平时升降平台/阻拦索嵌在甲板同一层（顶面与甲板齐平），从甲板层挖掉它们占的格子
      if (!(raise === 0 && (inElev(x, z) || inArr(x, z)))) sd.add('deck', x, D, z);
    }
    sd.add('turbine', Math.min(6, Math.max(0, L - 4)), 0, 1, { power: 400 }, undefined, 2);
    if (L >= 20) sd.add('turbine', 10, 0, 6, { power: 400 }, undefined, 2);
    sd.add('propeller', -1, 0, 2, { blades: 1.2 }, undefined, 2);
    sd.add('propeller', -1, 0, 5, { blades: 1.2 }, undefined, 2);
    sd.add('elevator', 2, D + raise, 3);
    if (!opts.noArrestor) sd.add('arrestor', 1, D + raise, 3);
    const fx = L - 8; // 虚拟航空弹药储备（放在舰体内部，不占甲板）
    sd.add('fighter', fx, 2, 0, { bombs: opts.bombs ?? 2, belt: opts.belt ?? 90 });
    if (opts.two) sd.add('fighter', fx + 3, 2, 0, { bombs: 2, belt: 90 });
    return sd;
  }
  function setup(sd, tierE = 1, seedE = 11, ex = 430) {
    app.ais = [{ tier: tierE, ally: false, name: '靶船', sd: makeShip(tierE, seedE, 'T') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    P.x = 0; P.z = 0; P.heading = 0; P.syncWorld(0); P.speed = 0; P.throttle = 0;
    E.x = ex; E.z = 0; E.heading = Math.PI; E.syncWorld(0); E.speed = 0; E.throttle = 0;
    for (const s of [P, E]) for (const b of s.blocks) if (b.alive && ['aa', 'ciws'].includes(b.type)) b.autoOn = false;
    bt.air.sync();
    return { bt, P, E };
  }

  try {
    // ===== A. 统一雷达与 AI 火控（等级不带来优势） =====
    {
      const rad = [], radarBlocks = [];
      for (let t = 1; t <= 5; t++) {
        const sd = makeShip(t, 3 + t, 'A' + t);
        const st = computeStats(sd);
        const r = sd.blocks.filter(b => b.type === 'radar').map(b => b.params.range);
        rad.push(r); radarBlocks.push(st.radarRange);
      }
      out.radar = { AI_RADAR_RANGE, rad, radarBlocks };
      ok('A 1~5 级 AI 预设舰雷达范围全部相同（640m）', rad.every(a => a.length && a.every(v => v === AI_RADAR_RANGE)), rad);
      // 不同等级 AI 同场：AI 技能统一、雷达范围统一、探测距离不随等级变化
      app.ais = [1, 2, 3, 4, 5].map((t, i) => ({ tier: t, ally: i % 2 === 1, name: 'T' + t, sd: makeShip(t, 20 + t, 'X' + t) }));
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: x.ally, name: x.name, sd: x.sd })) });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const ais = bt.ships.filter(s => s.ai);
      const info = ais.map(s => ({ tier: s.name, skill: s.ai.skill, radar: Math.max(s.radarRange, 450) }));
      out.ai = info;
      ok('A 不同等级 AI 火控技能统一为 AI_SKILL（2）', ais.length === 5 && ais.every(s => s.ai.skill === AI_SKILL), info);
      ok('A 不同等级 AI 实际探测距离完全相同', new Set(info.map(x => x.radar)).size === 1, info);
      // AI 损管不再有技能门槛：低技能 AI 同样会修复方块
      const low = ais[0]; low.ai.skill = 1;
      const { updateAI } = await import('./js/ai.js');
      let destroyed = 0;
      for (const b of low.blocks) { if (destroyed >= 10) break; if (b.alive && b.type === 'hull') { low.destroyBlock(b, { silent: true }); destroyed++; } }
      const lost0 = low.lostCells; low.ai.repairTimer = 0.05;
      updateAI(bt, low, 0.1);
      out.repair = { lost0, lost1: low.lostCells };
      ok('A 低技能 AI 也有损管修复（不再需要技能≥4）', lost0 >= 10 && low.lostCells < lost0, out.repair);
      bt.dispose();
    }

    // ===== B. 岛屿山脉遮挡 =====
    {
      const bt0 = new Battle(app, { playerSd: makeShip(1, 1, 'P') }); bt0.paused = true; bt0.active = false;
      const isl = bt0.islands.list;
      const peak = bt0.islandHeightAt(268, 452);
      // 穿越东岚岛主峰（(268,452)）与无遮挡航线
      const blocked = bt0.losBlocked({ x: 120, y: 0, z: 300 }, { x: 420, y: 0, z: 600 });
      const clear = bt0.losBlocked({ x: 0, y: 0, z: 0 }, { x: 600, y: 0, z: 0 });
      // 位于山后方的舰船不会被 AI 选为目标
      const E = bt0.ships.find(s => s.ai) || bt0.player;
      out.islands = { n: isl.length, peak: +peak.toFixed(1), blocked, clear };
      ok('B 岛屿为柔和起伏的小岛（主峰 10~30m），仍足以遮挡低空视线', isl.length >= 5 && peak > 10 && peak < 30, out.islands);
      ok('B 视线穿越山体被判遮挡，开阔航线不遮挡', blocked === true && clear === false, { blocked, clear });
      // 岛上种树（全部实例化合批，3 个 InstancedMesh）
      const tms = bt0.islands.treeMeshes || [];
      ok('B 岛上种了树（实例化合批，树木分布在各岛草坡上）', bt0.islands.treeCount > 200 && tms.length === 3 && tms.every(m => m.isInstancedMesh && m.count === bt0.islands.treeCount), { trees: bt0.islands.treeCount, meshes: tms.length });
      // 炮弹 / 掠海导弹 / 鱼雷都会被岛屿挡住：沿飞行线段采样 + 爆炸点贴地，不再穿岛
      const isl0 = isl[0];
      const V3 = bt0.player.pos.constructor;
      bt0.weapons.spawn(bt0.player, 'gun', new V3(isl0.cx - 130, 6, isl0.cz), new V3(1, 0, 0), { dmg: 0, caliber: 127 });
      const sh = bt0.weapons.list[bt0.weapons.list.length - 1];
      let shHit = null;
      for (let i = 0; i < 200 && !sh.dead; i++) { bt0.weapons.update(1 / 60); if (sh.dead) shHit = sh.pos.clone(); }
      const shOk = !!shHit && shHit.x < isl0.cx && bt0.islandHeightAt(shHit.x, shHit.z) > 3;
      const ms = bt0.weapons.spawn(bt0.player, 'vls', new V3(isl0.cx - 300, 5, isl0.cz), new V3(1, 0, 0), { dmg: 0, targetPoint: new V3(isl0.cx + 420, 5, isl0.cz) });
      let msHit = null;
      for (let i = 0; i < 900 && !ms.dead; i++) { const rem = bt0.weapons.updMissile(ms, 1 / 60); if (rem) { msHit = ms.pos.clone(); bt0.weapons.remove(ms); } }
      const msOk = !!msHit && msHit.x < isl0.cx && ms.cruiseAlt <= 20 && bt0.islandHeightAt(msHit.x, msHit.z) > msHit.y - 3;
      bt0.weapons.spawn(bt0.player, 'torpedo', new V3(isl0.cx - 150, 6, isl0.cz), new V3(1, 0, 0), { dmg: 0, team: 0 });
      const tp = bt0.weapons.list[bt0.weapons.list.length - 1];
      tp.state = 'water'; tp.yaw = 0; tp.depth = 1; tp.speed = 38; tp.maxLife = 99;
      let tpHit = null;
      for (let i = 0; i < 600 && !tp.dead; i++) { const rem = bt0.weapons.updTorpedo(tp, 1 / 60); if (rem) { tpHit = tp.pos.clone(); bt0.weapons.remove(tp); } }
      ok('B 炮弹 / 掠海导弹 / 鱼雷都会被岛屿挡住（沿飞行线段采样、爆炸点贴地）', shOk && msOk && !!tpHit && tpHit.x < isl0.cx, { shell: shHit && [+shHit.x.toFixed(0), +shHit.y.toFixed(1)], missile: msHit && [+msHit.x.toFixed(0), +msHit.y.toFixed(1)], torp: tpHit && +tpHit.x.toFixed(0) });
      bt0.dispose();
    }

    // ===== C. 同阵营聚簇出生 + 开局标注 =====
    {
      app.ais = [
        { tier: 2, ally: true, name: '友1', sd: makeShip(2, 3, '友1') },
        { tier: 2, ally: true, name: '友2', sd: makeShip(2, 4, '友2') },
        { tier: 3, ally: false, name: '敌1', sd: makeShip(3, 5, '敌1') },
        { tier: 3, ally: false, name: '敌2', sd: makeShip(3, 6, '敌2') },
        { tier: 3, ally: false, name: '敌3', sd: makeShip(3, 8, '敌3') },
      ];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: x.ally, name: x.name, sd: x.sd })) });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0];
      const blue = bt.ships.filter(s => s.team === 0), red = bt.ships.filter(s => s.team === 1);
      const spread = arr => Math.max(...arr.flatMap(a => arr.map(b => Math.hypot(a.x - b.x, a.z - b.z))));
      out.spawn = {
        blue: blue.map(s => [+s.x.toFixed(0), +s.z.toFixed(0)]), red: red.map(s => [+s.x.toFixed(0), +s.z.toFixed(0)]),
        blueSpread: +spread(blue).toFixed(0), redSpread: +spread(red).toFixed(0), dist: +Math.abs(red[0].x - P.x).toFixed(0),
      };
      ok('C 同阵营聚簇出生：蓝方全在 -X 且彼此距离紧凑（<300m）', blue.every(s => s.x < -700) && spread(blue) < 300, out.spawn);
      ok('C 同阵营聚簇出生：红方全在 +X 且彼此距离紧凑（<300m），两军相向', red.every(s => s.x > 700 && s.heading > 3) && spread(red) < 300 && P.heading === 0, out.spawn);
      // 开局标注：数秒内显示敌我标签，随后隐藏
      bt.updateCamera(0, true); bt.camera.updateMatrixWorld(true);
      bt.updateStartLabels(0.016);
      const box = bt.dom.startLabels;
      const tags = [...box.querySelectorAll('.sl-tag')];
      const vis = tags.filter(t => t.style.display !== 'none');
      const txt = vis.map(t => t.textContent);
      out.labels = { total: tags.length, vis: vis.length, txt };
      ok('C 开局标注：前方显示敌军标签', bt.startLabelT > 0 && vis.length >= 1 && txt.some(t => /敌军/.test(t)) && tags.length === bt.ships.length, out.labels);
      // 相机掉头看向后方编队：友军标签入镜
      bt.cam.theta = Math.PI; bt.updateCamera(0, true); bt.camera.updateMatrixWorld(true); bt.startLabelT = Math.max(bt.startLabelT, 3); bt.updateStartLabels(0.016);
      const allyVis = [...box.querySelectorAll('.sl-tag')].filter(t => t.style.display !== 'none').map(t => t.textContent);
      ok('C 开局标注：转向后方编队显示友军标签', allyVis.length >= 1 && allyVis.some(t => /友军/.test(t)), { allyVis });
      for (let i = 0; i < 400; i++) bt.updateStartLabels(0.02);
      ok('C 开局标注数秒后自动隐藏', box.style.display === 'none', { display: box.style.display, t: +bt.startLabelT.toFixed(2) });
      bt.dispose();
    }

    // ===== D. 螺旋桨露出水面 / 涡轮全部损毁 → 失去动力 =====
    {
      const sd = makeShip(3, 7, 'P');
      const st = computeStats(sd);
      const prop = sd.blocks.find(b => b.type === 'propeller');
      const wSub = propWeights(prop, st);
      const wOut = propWeights({ ...prop, y: st.waterlineY + 80 }, st);
      out.prop = { wl: +st.waterlineY.toFixed(2), thrustSub: +wSub.thrust.toFixed(0), thrustOut: +wOut.thrust.toFixed(0) };
      ok('D 螺旋桨浸没时有推力、完全露出水面推力/转向归零', wSub.thrust > 0 && wOut.thrust === 0 && wOut.turn === 0, out.prop);
      const { bt, P } = setup(makeShip(3, 7, 'P'), 1, 11, 430);
      const tr0 = P.thrustRatio(), ms0 = P.maxSpeedNow();
      for (const b of P.blocks) if (b.type === 'turbine') b.alive = false;
      const tr1 = P.thrustRatio(), ms1 = P.maxSpeedNow(), er1 = P.engineRatio();
      out.engine = { tr0: +tr0.toFixed(2), ms0: +ms0.toFixed(1), tr1, ms1, er1 };
      ok('D 涡轮（动力源）全部损毁后引擎比例/推力归零，失去动力', tr0 > 0 && er1 === 0 && tr1 === 0 && ms0 > 0 && ms1 === 0, out.engine);
      bt.dispose();
    }

    // ===== E. 水线以上存活方块 <5 → 沉没 =====
    {
      const { bt, P } = setup(makeShip(3, 7, 'P'), 1, 11, 430);
      const above = P.blocks.filter(b => b.alive && b.y + b.size[1] > P.stats0.waterlineY + 0.02);
      // 只保留 6 个水上方块 → 不沉
      for (let i = 6; i < above.length; i++) above[i].alive = false;
      P.lostCells = P.totalCells - P.blocks.filter(b => b.alive).length;
      P.checkSunk();
      const s6 = { above: P.aboveWaterBlocks(), sinking: P.sinking };
      // 再毁掉 2 个 → 剩 4 个 → 沉
      above[4].alive = false; above[5].alive = false;
      P.lostCells = P.totalCells - P.blocks.filter(b => b.alive).length;
      P.checkSunk();
      const s4 = { above: P.aboveWaterBlocks(), sinking: P.sinking, status: P.status };
      out.sink = { s6, s4 };
      ok('E 水上方块剩 6 个不沉；剩 4 个（<5）立即判定沉没', s6.above === 6 && s6.sinking === false && s4.above === 4 && s4.sinking === true, out.sink);
      bt.dispose();
    }

    // ===== F. 虚拟舰载机（弹药）：不占甲板/无独立分页；登机时在升降平台生成；W 加速起飞；第一人称 =====
    {
      ok('F 战斗机为「弹药」类别，不单独设分页', TT.fighter.cat === 'ammo' && AMMO_KEYS.includes('fighter') && WEAPON_KEYS.indexOf('fighter') < 0, { cat: TT.fighter.cat, ammo: AMMO_KEYS });
      const sdc = carrier({ bombs: 2, belt: 100, two: true });
      const { bt, P, E } = setup(sdc, 1, 11, 430);
      bt.fixedUpdate(1 / 60);
      const fbs = P.blocks.filter(b => b.type === 'fighter');
      const fA = bt.air.fighterForBlock(fbs[0]), fB = bt.air.fighterForBlock(fbs[1]);
      ok('F 虚拟储备：开局不显示实体战机（不占甲板停机位）', fA.state === 'ready' && fB.state === 'ready' && !fA.mesh.visible && !fB.mesh.visible, { A: [fA.state, fA.mesh.visible], B: [fB.state, fB.mesh.visible] });
      const el = bt.air.shipDeck(P).elevator;
      const deckBlk = P.blocks.find(b => b.alive && b.type === 'deck' && b.x >= 10);
      ok('F 升降平台高度恰好 1 格（3×1×3），与甲板同层齐平衔接', el.size[0] === 3 && el.size[1] === 1 && el.size[2] === 3 && el.y === deckBlk.y, { el: [el.x, el.y], deckY: deckBlk.y });
      // 登机：虚拟舰载机在升降平台生成
      bt.active = true; bt.paused = false;
      const elc = fA.deckWorld(P, el.x + el.size[0] * 0.5, el.y + 1 + 0.62, el.z + el.size[2] * 0.5);
      bt.enterFP(fbs[0]);
      bt.updateCamera(0.016);
      const fp0 = { type: bt.fp && bt.fp.type, state: fA.state, vis: fA.mesh.visible, dist: +fA.pos.distanceTo(elc).toFixed(2), fov: +bt.camera.fov.toFixed(0), camDist: +bt.camera.position.distanceTo(fA.pos).toFixed(2), thr: fA.cmd.thr, speed: fA.speed };
      ok('F 点击武器槽登机：在升降平台生成战机（可见）并切入第三人称追尾视角', fp0.type === 'fighter' && fp0.state === 'takeoff' && fp0.vis && fp0.dist < 0.05 && fp0.fov === 66 && fp0.camDist > 10 && fp0.camDist < 16 && fp0.thr === 0, fp0);
      // 不加油门：停在平台不动（不需要空格起飞）
      for (let i = 0; i < 60; i++) { bt.playerControls(1 / 60); bt.fixedUpdate(1 / 60); }
      const idle = { state: fA.state, speed: +fA.speed.toFixed(2), roll: +fA.rollDist.toFixed(2), dist: +fA.pos.distanceTo(elc).toFixed(2) };
      ok('F 不加油门停在升降平台不动（起飞不需要空格）', idle.state === 'takeoff' && idle.speed < 0.1 && idle.roll < 0.05 && idle.dist < 1.0, idle);
      // 按住 W：加速滑跑并自然离地
      bt.keys.KeyW = true;
      for (let i = 0; i < 60 * 6; i++) { bt.playerControls(1 / 60); bt.fixedUpdate(1 / 60); if (fA.state === 'fly') break; }
      bt.keys.KeyW = false;
      const lift = { state: fA.state, speed: +fA.speed.toFixed(1), rollDist: +fA.rollDist.toFixed(1) };
      ok('F 按住 W 加速滑跑后自动离地起飞（无额外按键、无需空格）', fA.state === 'fly' && fA.speed >= 18 && fA.rollDist > 8, lift);
      ok('F 另一架仍为虚拟储备隐藏（不会滞留在甲板显示）', fB.state === 'ready' && !fB.mesh.visible, { B: fB.state, vis: fB.mesh.visible });
      // 鼠标控制机头
      const h0 = fA.heading, p0 = fA.pitch;
      bt.applyFPMouse(120, -140);
      for (let i = 0; i < 60; i++) { bt.fixedUpdate(1 / 60); bt.playerControls(1 / 60); }
      const dH = fA.heading - h0, dP = fA.pitch - p0, roll = fA.roll;
      ok('F 第一人称鼠标操控：右移右转、上移抬头并带滚转', dH < -0.15 && dP > 0.04 && Math.abs(roll) > 0.01, { dH: +dH.toFixed(3), dP: +dP.toFixed(3), roll: +roll.toFixed(3) });
      // W/S 油门：先减速 → W 加速 → S 再减速
      bt.keys.KeyS = true; for (let i = 0; i < 40; i++) { bt.playerControls(1 / 60); bt.fixedUpdate(1 / 60); } bt.keys.KeyS = false;
      const thrA = fA.cmd.thr, spA = fA.speed;
      bt.keys.KeyW = true; for (let i = 0; i < 100; i++) { bt.playerControls(1 / 60); bt.fixedUpdate(1 / 60); } bt.keys.KeyW = false;
      const thrB = fA.cmd.thr, spB = fA.speed;
      bt.keys.KeyS = true; for (let i = 0; i < 100; i++) { bt.playerControls(1 / 60); bt.fixedUpdate(1 / 60); } bt.keys.KeyS = false;
      const thrC = fA.cmd.thr, spC = fA.speed;
      ok('F 第一人称 W/S 油门：W 加速提速、S 减速降速', thrB > thrA && spB > spA && thrC < thrB && spC < spB, { thrA: +thrA.toFixed(2), thrB: +thrB.toFixed(2), thrC: +thrC.toFixed(2), spA: +spA.toFixed(1), spB: +spB.toFixed(1), spC: +spC.toFixed(1) });
      // 左键机枪
      bt._onMouseDown({ button: 0 });
      const mg0 = fA.mg; for (let i = 0; i < 60; i++) bt.fixedUpdate(1 / 60);
      bt._onMouseUp({ button: 0 });
      ok('F 第一人称左键机枪开火并消耗机枪弹', mg0 - fA.mg > 0, { fired: mg0 - fA.mg, left: fA.mg });
      // 空格投弹
      const b0 = fA.bombs; bt.fighterAction();
      ok('F 第一人称空格投弹', b0 - fA.bombs === 1, { b0, b1: fA.bombs });
      // Esc 退出：自动飞控接管返航着舰
      bt.exitFP();
      bt.updateCamera(0.016);
      ok('F Esc 退出第三人称驾驶：自动飞控接管、视角恢复', bt.fp === null && fA.auto === true && fA.sub === 'toBase' && +bt.camera.fov.toFixed(0) === 58, { auto: fA.auto, sub: fA.sub, fov: +bt.camera.fov.toFixed(0), upY: +bt.camera.up.y.toFixed(2) });
      // Esc 在平台未起飞时退出 → 收回为虚拟储备（模型消失）
      bt.active = false; bt.dispose();
    }
    // F2. 平台未起飞退出收回 + 击落 16s 补充 + 再次登机重新在平台生成
    {
      const s2 = setup(carrier({ bombs: 2, belt: 100 }), 1, 11, 430);
      const bt2 = s2.bt, P2 = s2.P;
      const fb2 = P2.blocks.find(b => b.type === 'fighter');
      const f2 = bt2.air.fighterForBlock(fb2);
      bt2.active = true; bt2.paused = false;
      bt2.enterFP(fb2);
      ok('F 登机即在升降平台生成（单机）', f2.state === 'takeoff' && f2.mesh.visible, { state: f2.state });
      bt2.exitFP();
      ok('F 未起飞就退出：收回为虚拟储备（模型消失、可再次登机）', f2.state === 'ready' && !f2.mesh.visible && f2.speed === 0, { state: f2.state, vis: f2.mesh.visible });
      // 再次登机并自动放飞，击落后 16s 补充
      bt2.air.launch(f2, s2.E);
      for (let i = 0; i < 60 * 2; i++) bt2.fixedUpdate(1 / 60);
      bt2.air.destroyFighter(f2, null, 'shot');
      const crash = { state: f2.state, rt: f2.respawnT, vis: f2.mesh.visible };
      let reappear = 0;
      for (let i = 0; i < 60 * 22; i++) { bt2.fixedUpdate(1 / 60); if (f2.state === 'ready') { reappear = +bt2.time.toFixed(1); break; } }
      const re = { reappear, state: f2.state, vis: f2.mesh.visible, bombs: f2.bombs, mg: f2.mg, fuel: Math.round(f2.fuel) };
      ok('F 被击落后 16s 补充完毕回到虚拟储备（隐藏、弹药/燃油回满）', crash.state === 'crashed' && crash.rt === 16 && re.state === 'ready' && re.vis === false && re.bombs === 2 && re.mg === 100 && re.fuel === 150, { crash, re });
      // 再次使用：重新在升降平台生成
      const rr = bt2.air.launch(f2, s2.E);
      const el2 = bt2.air.shipDeck(P2).elevator;
      const deckW = f2.deckWorld(P2, el2.x + el2.size[0] * 0.5, el2.y + 1 + 0.62, el2.z + el2.size[2] * 0.5);
      ok('F 补充后再次放飞：重新在升降平台生成', rr.ok && f2.state === 'takeoff' && f2.mesh.visible && f2.pos.distanceTo(deckW) < 0.05, { ok: rr.ok, state: f2.state, dist: +f2.pos.distanceTo(deckW).toFixed(2) });
      bt2.active = false; bt2.dispose();
    }

    // ===== G. 自动任务：平台生成→滑跑起飞→投弹命中→返航→拦阻着舰→回收整备 =====
    {
      const { bt, P, E } = setup(carrier({ bombs: 2, belt: 90 }), 1, 11, 430);
      const f = bt.air.fighterForBlock(P.blocks.find(b => b.type === 'fighter'));
      bt.air.launch(f, E);
      const seen = [];
      let back = false;
      for (let i = 0; i < 60 * 160; i++) {
        bt.fixedUpdate(1 / 60);
        if (!seen.includes(f.state)) seen.push(f.state);
        if (f.state === 'ready' && seen.includes('fly')) { back = true; break; }
      }
      out.auto = { seen, back, state: f.state, t: +bt.time.toFixed(1), enemyLost: E.lostCells, bombs: f.bombs, mg: f.mg, vis: f.mesh.visible };
      ok('G 自动放飞：滑跑起飞→投弹命中→返航拦阻着舰→回收为隐藏储备并重置弹药（全程不坠机）', seen[0] === 'takeoff' && seen.includes('fly') && seen.includes('rtb') && !seen.includes('crashed') && E.lostCells > 0 && back && !f.mesh.visible && f.bombs === 2 && f.mg === 90, out.auto);
      bt.dispose();
    }
    // G2. 手动驾驶飞回航母舰尾对准跑道 → 自动下滑着舰并回收（无需额外按键）
    {
      const { bt, P, E } = setup(carrier({ bombs: 2, belt: 90 }), 1, 11, 430);
      const fb = P.blocks.find(b => b.type === 'fighter');
      const f = bt.air.fighterForBlock(fb);
      bt.active = true; bt.paused = false;
      bt.enterFP(fb);
      const deck = bt.air.shipDeck(P), el = deck.elevator;
      const zc = el.z + el.size[2] * 0.5 - P.origin.z;
      const lx0 = -(P.L * 0.5 + 55);
      const wp = f.deckWorld(P, lx0 + P.origin.x, el.y + 1 + 7, zc + P.origin.z);
      f.state = 'fly'; f.auto = false; f.speed = 38; f.cmd.thr = 0.5; f.heading = P.heading; f.pitch = 0; f.roll = 0; f.fuel = 120;
      f.pos.copy(wp); f.vel.set(Math.cos(P.heading) * 38, 0, -Math.sin(P.heading) * 38);
      let assisted = false, landed = false;
      for (let i = 0; i < 60 * 50; i++) {
        bt.fixedUpdate(1 / 60);
        if (f.state === 'rtb' || f.state === 'rollout') assisted = true;
        if (assisted && f.state === 'ready') { landed = true; break; }
        if (f.state === 'crashed') break;
      }
      out.manualLand = { assisted, landed, state: f.state, vis: f.mesh.visible, bombs: f.bombs, t: +bt.time.toFixed(1) };
      ok('G 手动飞回舰尾对准跑道：自动下滑着舰并回收（无需额外按键）', assisted && landed && !f.mesh.visible && f.bombs === 2, out.manualLand);
      if (bt.fp) bt.exitFP();
      bt.active = false; bt.dispose();
    }
    // G3. 不预算净空：甲板不够长 / 平台凸出甲板 1 格 → 滑跑时自然冲出甲板或失去甲板支撑坠毁
    {
      const sShort = setup(carrier({ L: 10, bombs: 2, belt: 50 }), 1, 11, 430);
      const fS = sShort.bt.air.fighterForBlock(sShort.P.blocks.find(b => b.type === 'fighter'));
      const rS = sShort.bt.air.launch(fS, sShort.E);
      for (let i = 0; i < 60 * 8; i++) { sShort.bt.fixedUpdate(1 / 60); if (fS.state === 'crashed') break; }
      ok('G 甲板过短：不预先拦截，滑跑冲出甲板自然坠海', rS.ok && fS.state === 'crashed' && fS.respawnT > 0, { launch: rS, state: fS.state, rollDist: +fS.rollDist.toFixed(1), speed: +fS.speed.toFixed(1) });
      sShort.bt.dispose();
      const sRaised = setup(carrier({ raise: 1, bombs: 2, belt: 50 }), 1, 11, 430);
      const fR = sRaised.bt.air.fighterForBlock(sRaised.P.blocks.find(b => b.type === 'fighter'));
      const rR = sRaised.bt.air.launch(fR, sRaised.E);
      for (let i = 0; i < 60 * 8; i++) { sRaised.bt.fixedUpdate(1 / 60); if (fR.state === 'crashed') break; }
      ok('G 升降平台凸出甲板 1 格：仍可生成，但离台即失去甲板支撑自然坠毁', rR.ok && fR.state === 'crashed', { launch: rR, state: fR.state, rollDist: +fR.rollDist.toFixed(1) });
      sRaised.bt.dispose();
    }

    // ===== H. 防空炮自动拦截敌机（空爆） =====
    {
      const { bt, P, E } = setup(carrier({ bombs: 2, belt: 90 }), 3, 11, 430);
      const aaB = E.blocks.filter(b => b.alive && b.type === 'aa');
      for (const b of aaB) { b.autoOn = true; b.ammo = Math.max(b.ammo, 50); }
      const aa0 = aaB.reduce((s, b) => s + b.ammo, 0);
      const f = bt.air.fighterForBlock(P.blocks.find(b => b.type === 'fighter'));
      bt.air.launch(f, E);
      // 手动把飞机放到敌舰附近高空，直线飞行
      f.state = 'fly'; f.auto = false; f.phase = 'approach'; f.sub = '';
      f.pos.set(E.x - 260, 70, E.z + 40); f.heading = 0; f.pitch = 0; f.roll = 0; f.vel.set(60, 0, 0); f.cmd.yaw = 0; f.cmd.pitch = 0; f.cmd.thr = 0.8; f.speed = 60;
      const { updateAAAuto } = await import('./js/weaponsys.js');
      let aaFired = false, aaSeen = 0;
      for (let i = 0; i < 60 * 6; i++) {
        for (const b of aaB) updateAAAuto(bt, E, b, 1 / 60, { skill: 2 });
        bt.fixedUpdate(1 / 60);
        aaSeen = Math.max(aaSeen, bt.weapons.list.filter(w => w.kind === 'aa').length);
        if (aaB.reduce((s, b) => s + b.ammo, 0) < aa0) { aaFired = true; break; }
        if (f.state === 'crashed') break;
      }
      out.aa = { aaBlocks: aaB.length, aa0, aaLeft: aaB.reduce((s, b) => s + b.ammo, 0), aaFired, aaSeen, fState: f.state, fHp: f.hp };
      ok('H 敌舰防空炮自动对空开火（消耗弹药、发射空爆弹）', aaB.length >= 1 && aaFired && aaSeen > 0, out.aa);
      bt.dispose();
    }

    // ===== H2. 防空炮：对舰大幅削弱（只适合防空/反导），空爆有明显硝烟 =====
    {
      const { bt, P, E } = setup(carrier(), 3, 11, 520);
      for (const s of [P, E]) for (const b of s.blocks) if (b.alive) b.autoOn = false;
      if (E.ai) E.ai = null;
      const { updateAAAuto } = await import("./js/weaponsys.js");
      const aaB = E.blocks.filter(b => b.alive && b.type === 'aa');
      for (const b of aaB) b.ammo = 400;
      // 远距离 520m：防空炮自动火控不浪费弹药打船
      let farFire = false;
      for (let i = 0; i < 90; i++) {
        for (const b of aaB) if (updateAAAuto(bt, E, b, 1 / 60, { skill: 2, shipTarget: P })) farFire = true;
        bt.fixedUpdate(1 / 60);
      }
      const farAmmo = aaB.reduce((s, b) => s + b.ammo, 0);
      // 近距离 230m：自卫射击，但持续 6 秒对舰伤害极低
      E.x = P.x + 230; E.z = P.z; E.heading = Math.PI; E.syncWorld(0);
      const hpSum = ship => ship.blocks.reduce((n, b) => n + b.hp, 0);
      const hp0 = hpSum(P);
      let nearFired = false, shellsSeen = 0;
      for (let i = 0; i < 60 * 6; i++) {
        for (const b of aaB) if (updateAAAuto(bt, E, b, 1 / 60, { skill: 2, shipTarget: P })) nearFired = true;
        bt.fixedUpdate(1 / 60);
        shellsSeen = Math.max(shellsSeen, bt.weapons.list.filter(w => w.kind === 'aa').length);
      }
      const hp1 = hpSum(P), dmgFrac = (hp0 - hp1) / Math.max(1, hp0);
      ok('H2 防空炮远距离不自动对海开火；近距离自卫对舰伤害极低（不再是打船神器）', !farFire && farAmmo === 400 * aaB.length && nearFired && shellsSeen > 0 && dmgFrac < 0.03, { farFire, farAmmo, nearFired, shellsSeen, dmgFrac: +dmgFrac.toFixed(4) });
      // 单发防空炮弹直接命中敌舰：伤害只有 0.15 倍、破片半径很小
      const V3 = bt.player.pos.constructor;
      const shipE = bt.ships[1];
      const blk = shipE.blocks.filter(b => b.alive).sort((a, b) => b.ly - a.ly)[0];
      const bw = new V3(blk.lx, blk.ly, blk.lz).applyMatrix4(shipE.body.matrixWorld);
      const hs0 = hpSum(shipE);
      bt.weapons.spawn(bt.ships[0], 'aa', bw.clone().add(new V3(-60, 0, 0)), new V3(1, 0, 0), { dmg: 30, team: 0, caliber: 40 });
      for (let i = 0; i < 40; i++) bt.weapons.update(1 / 60);
      const shotLoss = hs0 - hpSum(shipE);
      ok('H2 单发防空炮弹对舰伤害极低（约 0.15 倍且破片半径仅约 1m）', shotLoss > 0 && shotLoss <= 15, { shotLoss: +shotLoss.toFixed(1) });
      // 空爆硝烟：aaBurst 产生多团 2.4s 以上的灰黑烟团
      const calls = [];
      const origSmoke = bt.effects.smoke.bind(bt.effects);
      bt.effects.smoke = (pos, size, color, dur, vel) => { calls.push({ size, dur: dur ?? 1.5 }); return origSmoke(pos, size, color, dur, vel); };
      bt.weapons.aaBurst({ team: 0, dmg: 30, blast: 3, falloff: 0.6, prevPos: new V3(0, 40, 0) }, new V3(0, 40, 0));
      bt.effects.smoke = origSmoke;
      const bigSmoke = calls.filter(c => c.dur >= 2.4).length;
      ok('H2 防空炮空爆有明显硝烟特效（多团灰黑烟团、停留 2.4s 以上）', calls.length >= 6 && bigSmoke >= 5, { smokeCalls: calls.length, bigSmoke });
      bt.dispose();
    }

    // ===== I. 建造面板：不设独立「弹药」分页；舰载机归入「航空」分页，无实体飞机模型 =====
    {
      app.gotoBuilder();
      await new Promise(r => setTimeout(r, 200));
      const tabs = [...document.querySelectorAll('.ptab')].map(x => x.dataset.cat);
      const hasAmmoTab = tabs.includes('ammo');
      const avTab = document.querySelector('.ptab[data-cat="aviation"]');
      if (avTab) avTab.click();
      await new Promise(r => setTimeout(r, 80));
      const btns = [...document.querySelectorAll('#palette-grid [data-type]')].map(x => x.dataset.type);
      out.ui = { tabs, hasAmmoTab, btns };
      ok('I 建造面板没有单独的「弹药」分页，舰载机与升降平台/阻拦索同在「航空」分页', !hasAmmoTab && tabs.includes('aviation') && btns.includes('fighter') && btns.includes('elevator') && btns.includes('arrestor'), out.ui);
      // 选中舰载机：说明里明确是虚拟舰载机
      const dlg = document.getElementById('palette-detail');
      const fb = [...document.querySelectorAll('#palette-grid [data-type]')].find(x => x.dataset.type === 'fighter');
      if (fb) fb.click();
      await new Promise(r => setTimeout(r, 60));
      const detailTxt = (document.getElementById('palette-detail').textContent || '').slice(0, 160);
      ok('I 舰载机面板说明为虚拟舰载机（弹药）', /虚拟舰载机/.test(detailTxt), detailTxt);
      // 升降平台点在甲板顶面：自动下沉嵌入甲板层（与甲板同层、顶面齐平），替换该格甲板方块；撤销可恢复
      const b = app.builder;
      const { ShipData } = await import('./js/shipdata.js');
      const sd2 = new ShipData();
      for (let x = 0; x < 12; x++) for (let z = 0; z < 7; z++) { sd2.add('wood', x, 0, z); sd2.add('wood', x, 1, z); sd2.add('deck', x, 2, z); }
      b.setShip(sd2);
      b.selectType('elevator');
      b.target = { hit: 'block', cell: [4, 2, 3], normal: [0, 1, 0], block: b.sd.at(4, 2, 3) };
      b.updateGhost();
      const gY = b.ghostRoot.position.y, emb = b.embed, val = b.valid;
      b.tryPlace();
      const el = b.sd.blocks.find(k => k.type === 'elevator');
      const deckLeft = b.sd.blocks.filter(k => k.type === 'deck').length;
      b.undo();
      const deckUndo = b.sd.blocks.filter(k => k.type === 'deck').length, elevUndo = b.sd.blocks.filter(k => k.type === 'elevator').length;
      ok('I 升降平台点在甲板顶面时自动嵌入甲板层（与甲板同层、顶面齐平，替换 9 格甲板；撤销可恢复）', val && emb && Math.abs(gY - 2.5) < 1e-6 && !!el && el.y === 2 && deckLeft === 84 - 9 && deckUndo === 84 && elevUndo === 0, { gY, emb, el: el && [el.x, el.y, el.z], deckLeft, deckUndo, elevUndo });
    }
  } catch (e) { out.error = e.stack || String(e); }
  return { checks, out };
});

let pass = 0, fail = 0;
for (const c of res.checks) {
  console.log((c.ok ? 'PASS  ' : 'FAIL  ') + c.name + (c.detail ? '  ' + c.detail : ''));
  c.ok ? pass++ : fail++;
}
if (res.out.error) { console.log('ERROR', res.out.error); fail++; }
console.log(`\n== v0.1.1 功能回归: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
if (errs.length) console.log(errs.slice(0, 5).join('\n'));
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
