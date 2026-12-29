// 验证：① 鱼雷管安装朝向（建造时可旋转、装后固定、存档保留、战斗按安装方向发射）
//       ② 船坞性能：合批渲染后的绘制调用数 / 帧耗时 / 鼠标移动处理耗时
import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const out = 'test/shots';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 240000, args: ['--window-size=1600,900', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
const errors = [];
page.on('console', m => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console error]', m.text().slice(0, 300)); } });
page.on('pageerror', e => { errors.push(e.message); console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 5).join(' | ')); });
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, pass: !!cond, info }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}  ${info}`); };

await page.goto(URL, { waitUntil: 'load' });
await page.evaluate(() => localStorage.clear());
await page.reload({ waitUntil: 'load' });
await sleep(900);
await page.click('#btn-goto-builder');
await sleep(1200);

// ================= 1. 船坞性能（默认模板 3，约 1300 方块） =================
const perf = await page.evaluate(async () => {
  const b = __app.builder;
  const r = b.renderer;
  const info = { blocks: b.sd.blocks.length, struct: b.batch.count, models: b.models.size, calls: r.info.render.calls, tris: r.info.render.triangles, sceneChildren: b.scene.children.length };
  // afterChange（放置/删除一次的全量重算）耗时
  let t0 = performance.now();
  for (let i = 0; i < 5; i++) b.afterChange(true);
  info.afterChangeMs = +((performance.now() - t0) / 5).toFixed(2);
  // 鼠标移动处理耗时（拾取 + 幽灵 + 足印 + 悬停文案）
  const rect = b.canvas.getBoundingClientRect();
  t0 = performance.now();
  const N = 120;
  for (let i = 0; i < N; i++) {
    const e = { clientX: rect.left + rect.width * (0.35 + 0.3 * (i % 10) / 10), clientY: rect.top + rect.height * (0.45 + 0.1 * ((i * 7) % 10) / 10) };
    b.onPointerMove(e);
  }
  info.moveMs = +((performance.now() - t0) / N).toFixed(3);
  // 一帧 JS 侧（不含 GPU 光栅）的主要开销：合批 flush + 场景矩阵更新
  t0 = performance.now();
  for (let i = 0; i < 20; i++) { b.batch.dirty = true; b.batch.flush(); }
  info.flushMs = +((performance.now() - t0) / 20).toFixed(2);
  t0 = performance.now();
  for (let i = 0; i < 20; i++) { b.camera.updateMatrixWorld(); b.scene.updateMatrixWorld(true); }
  info.matrixMs = +((performance.now() - t0) / 20).toFixed(2);
  // 帧间隔（软件渲染下仅供参考）
  const ts = [];
  await new Promise(res => { let n = 0; const step = (t) => { ts.push(t); if (++n < 40) requestAnimationFrame(step); else res(); }; requestAnimationFrame(step); });
  info.frameMs = +(((ts[ts.length - 1] - ts[0]) / (ts.length - 1))).toFixed(1);
  return info;
});
console.log('PERF', JSON.stringify(perf));
ok('结构方块走合批渲染（不再是每块独立模型）', perf.struct > 1000 && perf.models < 120, `结构合批 ${perf.struct}，独立模型 ${perf.models}`);
ok('画布绘制调用数很低', perf.calls < 190, `draw calls ${perf.calls}（三棱面 ${perf.tris}）`);
ok('鼠标移动处理很轻', perf.moveMs < 3, `${perf.moveMs} ms/次`);
ok('放置一次后的重算很快', perf.afterChangeMs < 30, `${perf.afterChangeMs} ms`);

// ================= 2. 鱼雷管朝向：界面 + 按键 =================
await page.evaluate(() => document.querySelector('.ptab[data-cat="weapon"]').click()); await sleep(200);
await page.evaluate(() => document.querySelector('.pal-item[data-type="torpedo"]').click()); await sleep(300);
const dirUI = await page.evaluate(() => ({
  btns: document.querySelectorAll('#palette-detail [data-dir-pick]').length,
  val: document.getElementById('pd-dir-val')?.textContent,
  dir: __app.builder.pending.dir,
}));
ok('鱼雷管面板显示 4 个朝向按钮', dirUI.btns === 4 && dirUI.dir === 0 && /船首/.test(dirUI.val), JSON.stringify(dirUI));
await page.keyboard.press('KeyR'); await sleep(150);
let d = await page.evaluate(() => ({ dir: __app.builder.pending.dir, val: document.getElementById('pd-dir-val').textContent, ghostRot: +__app.builder.ghost.rotation.y.toFixed(3) }));
ok('按 R 旋转待放置鱼雷管朝向', d.dir === 1 && /右舷/.test(d.val) && Math.abs(d.ghostRot + Math.PI / 2) < 0.002, JSON.stringify(d));
await page.evaluate(() => document.querySelector('#palette-detail [data-dir-pick="2"]').click()); await sleep(150);
d = await page.evaluate(() => ({ dir: __app.builder.pending.dir, val: document.getElementById('pd-dir-val').textContent }));
ok('点击按钮选择朝船尾', d.dir === 2 && /船尾/.test(d.val), JSON.stringify(d));
await page.evaluate(() => document.querySelector('#palette-detail [data-dir-pick="1"]').click()); await sleep(150);

// 在模板舰的空旷水面直接放一个右舷朝向的鱼雷管：检查占地 1×1×2（沿 z）
const placed = await page.evaluate(() => {
  const b = __app.builder;
  // 找一块远离现有方块的水面格
  let spot = null;
  for (let z = 30; z < 44 && !spot; z++) for (let x = 8; x < 30 && !spot; x++) if (b.sd.canPlace('torpedo', x, 0, z, undefined, 1)) spot = [x, 0, z];
  if (!spot) return { ok: false };
  b.target = { hit: 'ground', cell: spot, normal: [0, 1, 0], block: null };
  b.updateGhost();
  const ghost = { rot: +b.ghost.rotation.y.toFixed(3), gx: b.ghostRoot.position.x, gz: b.ghostRoot.position.z };
  b.tryPlace();
  const blk = b.sd.blocks[b.sd.blocks.length - 1];
  const [x, y, z] = spot;
  const at = (a, c, e) => { const t = b.sd.at(a, c, e); return t ? t.id : null; };
  const model = b.models.get(blk.id);
  return {
    ok: blk.type === 'torpedo' && blk.dir === 1 && at(x, y, z) === blk.id && at(x, y, z + 1) === blk.id && at(x + 1, y, z) !== blk.id,
    dir: blk.dir, spot, ghost, mx: model ? +model.rotation.y.toFixed(3) : null, modelsHas: !!model,
    cells: [...b.sd.occupied().entries()].filter(([, id]) => id === blk.id).map(([k]) => k),
    nUndo: b.undoStack.length,
  };
});
ok('右舷朝向鱼雷管占地沿 Z 轴（1×1×2），模型旋转 -90°', placed.ok && placed.modelsHas && Math.abs(placed.mx + Math.PI / 2) < 0.002, JSON.stringify(placed));

// 按 F 打开编辑面板 → 旋转已装好的鱼雷管到左舷；若旋转后重叠则给出提示
const edit = await page.evaluate(async () => {
  const { blockDims } = await import('./js/data.js');
  const b = __app.builder;
  const blk = b.sd.blocks[b.sd.blocks.length - 1];
  b.openBlockEditor(blk.id);
  const hasBtns = document.querySelectorAll('#palette-detail [data-dir-pick]').length;
  // 找一个空位让它能转：先尝试直接转到左舷 dir=3
  const okRot = b.sd.canPlace(blk.type, blk.x, blk.y, blk.z, blk.id, 3);
  b.rotateBlock(blk, 3);
  const model = b.models.get(blk.id);
  // dir 1→3 占地尺寸相同（1×1×2 沿 z），原地翻转模型；旋转到与其它方块重叠的方向应被拒绝
  b.rotateBlock(blk, 0); // dir 3 → 0 会变成 2×1×1 沿 x，(8,0,30..31) → (8..9,0,30)，应可用（30,31 本身是自己的格）
  const after0 = { dir: blk.dir, mrot: +b.models.get(blk.id).rotation.y.toFixed(3), size: blockDims(blk.type, blk.dir).join('x') };
  b.rotateBlock(blk, 3);
  const after = { dir: blk.dir, mrot: model ? +b.models.get(blk.id).rotation.y.toFixed(3) : null, at30: b.sd.at(8, 0, 30)?.id === blk.id, at31: b.sd.at(8, 0, 31)?.id === blk.id };
  const edBtns = document.querySelectorAll('#palette-detail [data-dir-pick]').length;
  return { hasBtns, okRot, after, after0, edBtns, dirUi: document.getElementById('pd-dir-val')?.textContent };
});
ok('F 编辑面板可再次旋转已安装的鱼雷管（右舷→左舷 / 船首）', edit.hasBtns === 4 && edit.okRot && edit.after.dir === 3 && edit.after.mrot != null && Math.abs((((edit.after.mrot % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI / 2) < 0.002 && edit.after.at30 && edit.after.at31 && edit.after0.dir === 0 && edit.after0.size === '2x1x1', JSON.stringify(edit));
await page.screenshot({ path: out + '/T01_torpedo_dir_builder.png' });

// ================= 3. 存档保留朝向 =================
const saveInfo = await page.evaluate(() => {
  const b = __app.builder;
  b.sd.meta = { ...(b.sd.meta || {}), name: '朝向测试舰' };
  __app.onShipChanged(b.sd);
  __app.saveCurrentShip('朝向测试');
  const raw = JSON.parse(localStorage.getItem('ironsea.saves.v1'))['朝向测试'];
  const t = raw.blocks.filter(x => x.type === 'torpedo').map(x => x.dir);
  return { saved: t, n: raw.blocks.length };
});
ok('存档 JSON 保留鱼雷管朝向', saveInfo.saved.includes(3) && saveInfo.n >= 1343, JSON.stringify(saveInfo));
await page.reload({ waitUntil: 'load' }); await sleep(900);
const loaded = await page.evaluate(async () => {
  const store = await import('./js/store.js');
  const sd = store.loadSave('朝向测试');
  return sd.blocks.filter(x => x.type === 'torpedo').map(x => ({ dir: x.dir, x: x.x, y: x.y, z: x.z }));
});
ok('读档后朝向不丢失', loaded.some(t => t.dir === 3 && t.x === 8 && t.z === 30), JSON.stringify(loaded));

// ================= 4. 战斗：按安装朝向发射鱼雷、第一人称视角基准方向 =================
const battleInfo = await page.evaluate(async () => {
  const { ShipData, fullStats, computePropulsion } = await import('./js/shipdata.js');
  window.alert = () => {}; // 防止无头环境被 alert 阻塞
  const sd = new ShipData();
  sd.meta = { name: '鱼雷朝向测试舰' };
  const skip = (x, y, z) => (x >= 1 && x <= 3 && y <= 1 && z >= 2 && z <= 3); // 给涡轮机留位
  for (let x = 0; x < 16; x++) for (let y = 0; y < 4; y++) for (let z = 0; z < 7; z++) if (!skip(x, y, z)) sd.add('hull', x, y, z);
  sd.add('turbine', 1, 0, 2, { power: 300 });
  sd.add('propeller', -1, 0, 2, { blades: 1.4 });
  sd.add('gun', 1, 4, 2, { caliber: 127 });
  // 右舷朝向鱼雷管 (9,4,0) 占 (9,4,0..1)；船尾朝向鱼雷管 (13,4,5) 占 (12..13,4,5)
  sd.add('torpedo', 9, 4, 0, { tubes: 2 }, 6, 1);
  sd.add('torpedo', 13, 4, 5, { tubes: 2 }, 6, 2);
  const st = fullStats(sd); computePropulsion(sd, st);
  __app.shipData = sd;
  __app.ais = [];
  // 直接开战（配置 1 个敌方 AI 用最低级模板，通过 makeShip 生成）
  const { makeShip } = await import('./js/designs.js');
  const enemy = makeShip(1, 1234, '测试敌艇');
  __app.ais.push({ tier: 1, ally: false, name: '测试敌艇', sd: enemy, info: '' });
  __app.startBattle();
  const b = __app.battle;
  const p = b.player;
  const torps = p.blocks.filter(x => x.type === 'torpedo');
  const infos = torps.map(t => ({ id: t.id, dir: t.dir, size: t.size, mz: p.muzzleWorld(t, p.ctrl(t)).dir.toArray().map(v => +v.toFixed(3)) }));
  // 第一人称：右舷鱼雷管
  const right = torps.find(t => t.dir === 1);
  b.enterFP(right);
  b.paused = true; // 进入第一人称后停住时间，仅手动步进
  b.fp.aimYaw = 0.2;
  const cam = b.camera.position.clone();
  b.updateCamera(0.016, true);
  const camFwd = b.camera.getWorldDirection(new (cam.constructor)());
  b.fireTorpedo();
  const spawned = b.spawnQueue[b.spawnQueue.length - 1];
  return {
    st: { w: +st.weight.toFixed(1), sunk: st.sunk, speed: +st.speed.toFixed(1) },
    infos, spawn: spawned ? { kind: spawned.kind, dir: spawned.dir.toArray().map(v => +v.toFixed(3)), origin: spawned.origin.toArray().map(v => +v.toFixed(2)) } : null,
    cam: cam.toArray().map(v => +v.toFixed(2)), camFwd: camFwd.toArray().map(v => +v.toFixed(3)),
    playerPos: [+p.x.toFixed(1), +p.z.toFixed(1)], heading: +p.heading.toFixed(3),
    torpAmmo: right.ammo, fpType: b.fp?.type,
  };
});
console.log('BATTLE', JSON.stringify(battleInfo));
ok('测试舰可正常下水（不沉没）', !battleInfo.st.sunk && battleInfo.st.speed > 1, JSON.stringify(battleInfo.st));
ok('战斗中方块尺寸按朝向计算（右舷 1×1×2 / 船尾 2×1×1）', battleInfo.infos.some(t => t.dir === 1 && t.size[0] === 1 && t.size[2] === 2) && battleInfo.infos.some(t => t.dir === 2 && t.size[0] === 2 && t.size[2] === 1), JSON.stringify(battleInfo.infos));
// 右舷管的世界朝向 = 舰体局部 +Z 经航向旋转后的方向；发射方向应为它再绕 Y 偏转 aimYaw=0.2
const rightMuzzle = battleInfo.infos.find(t => t.dir === 1).mz;
const baseYaw = Math.atan2(-rightMuzzle[2], rightMuzzle[0]);
const expYaw = baseYaw + 0.2;
const sp = battleInfo.spawn;
ok('鱼雷发射方向 = 安装朝向 + 鼠标微调（右舷管世界朝向再偏 0.2rad）', !!sp && Math.abs(sp.dir[0] - Math.cos(expYaw)) < 0.02 && Math.abs(sp.dir[2] + Math.sin(expYaw)) < 0.02 && sp.dir[1] > 0 && sp.dir[1] < 0.2, `右舷管世界朝向 ${JSON.stringify(rightMuzzle)} 期望 [${Math.cos(expYaw).toFixed(3)},..,${(-Math.sin(expYaw)).toFixed(3)}] 实际 ${JSON.stringify(sp && sp.dir)}`);
ok('右舷鱼雷第一人称相机沿发射方向看', Math.abs(battleInfo.camFwd[0] - Math.cos(expYaw)) < 0.02 && Math.abs(battleInfo.camFwd[2] + Math.sin(expYaw)) < 0.02, `camFwd ${JSON.stringify(battleInfo.camFwd)} expYaw ${expYaw.toFixed(3)}`);
await page.screenshot({ path: out + '/T02_torpedo_fp_side.png' });

// 让鱼雷飞一会儿：确认其沿 +Z 方向直线/落体前进（不被强制改成船首方向）
const fly = await page.evaluate(() => {
  const b = __app.battle;
  b.weapons.update(1 / 60); // 先消费 spawnQueue 生成鱼雷
  const o = b.weapons.list.find(x => x.kind === 'torpedo');
  const p0 = o ? o.pos.clone() : null;
  // 手动再步进 1.2 秒
  for (let i = 0; i < 72; i++) { b.weapons.update(1 / 60); b.time += 1 / 60; }
  const w = b.weapons.list.find(x => x.kind === 'torpedo');
  return w ? { state: w.state, pos: w.pos.toArray().map(v => +v.toFixed(2)), p0: p0.toArray().map(v => +v.toFixed(2)), yaw: +w.yaw.toFixed(3) } : null;
});
ok('右舷鱼雷入水后沿其朝向直线航行（不被强制改成船首方向）', (() => {
  if (!fly) return false;
  const hx = battleInfo.spawn.dir[0], hz = battleInfo.spawn.dir[2], hl = Math.hypot(hx, hz);
  const dx = fly.pos[0] - fly.p0[0], dz = fly.pos[2] - fly.p0[2];
  const moved = dx * hx / hl + dz * hz / hl;      // 沿发射方向的位移
  const lateral = Math.abs(dx * hz / hl - dz * hx / hl);
  const expYaw0 = Math.atan2(-hz, hx);
  const dyaw = Math.abs(Math.atan2(Math.sin(fly.yaw - expYaw0), Math.cos(fly.yaw - expYaw0)));
  return fly.state === 'water' && moved > 3 && lateral < 0.8 && dyaw < 0.02;
})(), JSON.stringify(fly) + ' spawnDir ' + JSON.stringify(battleInfo.spawn.dir));
await page.screenshot({ path: out + '/T03_torpedo_in_water.png' });

console.log('JS ERRORS:', errors.length);
ok('无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | '));
const pass = results.filter(r => r.pass).length;
console.log(`\n==== ${pass}/${results.length} 通过 ====`);
await browser.close();
process.exit(pass === results.length ? 0 : 1);
