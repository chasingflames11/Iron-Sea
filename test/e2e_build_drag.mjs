// 回归：船坞拖拽连续放置 / 视角可压低到水面以下 / 右键与 Alt 旋转 / AI 自主设计舰船
import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = process.env.TEST_URL || 'http://127.0.0.1:8765/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); }
  else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); }
};
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new', protocolTimeout: 240000,
  args: ['--window-size=1440,860', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 860 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
page.on('console', m => { if (m.type() === 'error') console.log('[console]', m.text()); });
await page.goto(URL, { waitUntil: 'load' });
await sleep(900);
await page.click('#btn-goto-builder');
await sleep(900);

// 重置为空船 + 固定视角，便于按世界坐标投影到屏幕做真实鼠标操作
const prep = await page.evaluate(async () => {
  const { ShipData } = await import('/js/shipdata.js');
  const b = __app.builder;
  b.setShip(new ShipData());
  b.selectType('hull');
  b.cam.theta = 0.55; b.cam.phi = 0.88; b.cam.dist = 26;
  b.camTarget = b.cam.target.clone().set(0, 1, 0);
  b.updateCamera(1); // 立即到位（headless 软件渲染帧率低，避免镜头还在缓动）
  return { n: b.sd.blocks.length };
});
// 固定镜头（目标点 (0,1,0)）并立即到位，使世界坐标投影稳定
const resetView = () => page.evaluate(() => {
  const b = __app.builder;
  b.cam.theta = 0.55; b.cam.phi = 0.88; b.cam.dist = 26;
  b.camTarget = b.cam.target.clone().set(0, 1, 0);
  b.updateCamera(1);
});
// three 在页面里不是全局变量，改用相机自身克隆向量做投影
const proj = async (pts) => page.evaluate((pts) => {
  const b = __app.builder;
  b.camera.updateMatrixWorld();
  const r = b.canvas.getBoundingClientRect();
  return pts.map(([x, y, z]) => {
    const v = b.camera.position.clone().set(x, y, z).project(b.camera);
    return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
  });
}, pts);
const stats = async () => page.evaluate(() => {
  const b = __app.builder;
  return {
    n: b.sd.blocks.length, undo: b.undoStack.length, mode: b.dragMode, dragging: b.dragging,
    phi: +b.cam.phi.toFixed(3), theta: +b.cam.theta.toFixed(3),
    camY: +b.camera.position.y.toFixed(2),
    blocks: b.sd.blocks.map(x => ({ type: x.type, x: x.x, y: x.y, z: x.z })),
    ai: !!b.sd.meta?.aiDesigned, name: b.sd.meta?.name,
  };
});
await sleep(120);

// ---------- 1. 左键拖拽：地面同一平面连续放置（一次大跨度移动也要补齐中间格） ----------
await resetView(); await sleep(60);
let [p0, p1] = await proj([[2.5, 0, 0.5], [8.5, 0, 0.5]]);
await page.mouse.move(p0.x, p0.y); await sleep(120);
await page.mouse.down();
await page.mouse.move(p1.x, p1.y, { steps: 5 });
await sleep(120);
await page.mouse.up(); await sleep(250);
let st = await stats();
const row0 = st.blocks.filter(b => b.type === 'hull' && b.y === 0 && b.z === 0).map(b => b.x).sort((a, b) => a - b);
ok('左键拖动连续放置：一排 7 格一次拖出且无空缺', JSON.stringify(row0) === JSON.stringify([2, 3, 4, 5, 6, 7, 8]), JSON.stringify(row0));
ok('整次拖拽只占一步撤销', st.undo === 1 && st.n === 7, `undo=${st.undo} n=${st.n}`);
await page.screenshot({ path: 'test/shots/B20_drag_row.png' });

// 撤销一步应整排消失
await page.evaluate(() => __app.builder.undo()); await sleep(250);
st = await stats();
ok('撤销一步整排移除', st.n === 0 && st.undo === 0, `n=${st.n}`);

// 重新拖出一排（供后续在方块顶面继续拖拽）
await resetView(); await sleep(60);
[p0, p1] = await proj([[2.5, 0, 0.5], [8.5, 0, 0.5]]);
await page.mouse.move(p0.x, p0.y); await sleep(80);
await page.mouse.down(); await page.mouse.move(p1.x, p1.y, { steps: 2 }); await sleep(80); await page.mouse.up(); await sleep(250);
st = await stats();
ok('重新拖放成功', st.n === 7, `n=${st.n}`);

// ---------- 2. 在方块顶面拖动：锁定在顶面平面（y=1）继续涂一层 ----------
await resetView(); await sleep(60);
const [q0, q1] = await proj([[2.5, 1, 0.5], [8.5, 1, 0.5]]);
await page.mouse.move(q0.x, q0.y); await sleep(150);
await page.mouse.down();
await page.mouse.move(q1.x, q1.y, { steps: 4 });
await sleep(100);
await page.mouse.up(); await sleep(300);
st = await stats();
const row1 = st.blocks.filter(b => b.y === 1).map(b => b.x).sort((a, b) => a - b);
ok('在方块顶面拖拽：锁定 y=1 平面连续放第二层', JSON.stringify(row1) === JSON.stringify([2, 3, 4, 5, 6, 7, 8]), JSON.stringify(row1));
ok('第二层是独立的一次撤销步骤', st.undo === 2 && st.n === 14, `undo=${st.undo} n=${st.n}`);

// ---------- 3. 视角可压低到水面以下 ----------
await page.mouse.move(720, 300); await sleep(100);
const before = await stats();
await page.mouse.down({ button: 'right' });
await page.mouse.move(720, 60, { steps: 12 });
await sleep(120);
await page.mouse.up({ button: 'right' });
await sleep(500);
st = await stats();
ok('右键拖动降低视角：phi 超过水平并可看到船底（>1.6）', st.phi > 1.6, `phi ${before.phi} -> ${st.phi}`);
ok('右键拖动旋转不会删除方块', st.n === 14, `n=${st.n}`);

// 继续压到最低，确认可以低于水面（镜头低于视点）
const minPhi = await page.evaluate(() => {
  const b = __app.builder;
  b.cam.phi = 1.92;
  return b.cam.phi;
});
await sleep(500);
st = await stats();
const camRel = await page.evaluate(() => {
  const b = __app.builder;
  return { camY: +b.camera.position.y.toFixed(2), tgtY: +b.camTarget.y.toFixed(2), phi: +b.cam.phi.toFixed(3) };
});
ok('视角下限放宽：镜头可低于注视点（水面以下仰视放船底）', minPhi >= 1.9 && camRel.camY < camRel.tgtY, JSON.stringify(camRel));
await page.screenshot({ path: 'test/shots/B20_low_angle.png' });

// 复位视角，继续后续测试
await page.evaluate(() => { const b = __app.builder; b.cam.phi = 0.88; b.cam.theta = 0.55; b.updateCamera(1); }); await sleep(80);

// ---------- 4. Alt+左键 旋转视角（不放置） ----------
const beforeAlt = await stats();
await page.keyboard.down('Alt');
await page.mouse.move(720, 420); await sleep(60);
await page.mouse.down();
await page.mouse.move(600, 420, { steps: 6 }); await sleep(80);
await page.mouse.up();
await page.keyboard.up('Alt');
await sleep(350);
st = await stats();
ok('Alt+左键拖动旋转视角且不放置方块', st.n === beforeAlt.n && Math.abs(st.theta - beforeAlt.theta) > 0.2, `n ${beforeAlt.n}->${st.n}, theta ${beforeAlt.theta}->${st.theta}`);

// ---------- 5. 右键原地点击删除 ----------
await resetView(); await sleep(60);
// 顶面第二层最右格（x=8）的顶面中央
const [t0] = await proj([[8.5, 2.0, 0.5]]);
const nBefore = (await stats()).n;
await page.mouse.move(t0.x, t0.y); await sleep(150);
await page.mouse.click(t0.x, t0.y, { button: 'right' }); await sleep(300);
st = await stats();
ok('右键点击删除方块', st.n === nBefore - 1, `n ${nBefore}->${st.n}`);

// ---------- 6. 船坞 AI 自主设计入口 ----------
await page.select('#b-template', 'ai-3'); await sleep(700);
st = await stats();
const aiStats = await page.evaluate(async () => {
  const { fullStats } = await import('/js/shipdata.js');
  const b = __app.builder; const s = fullStats(b.sd);
  const w = {};
  for (const x of b.sd.blocks) w[x.type] = (w[x.type] || 0) + 1;
  return { meta: b.sd.meta, n: s.count, sunk: s.sunk, wl: +s.waterlineY.toFixed(2), free: +s.freeboard.toFixed(2), speed: +s.speed.toFixed(1), ai: Object.keys(w).filter(k => ['gun', 'ciws', 'radar', 'torpedo', 'vls', 'turbine', 'propeller'].includes(k)), toast: document.getElementById('b-toast').textContent, ghost: !!b.ghost };
});
ok('船坞载入 AI 自主设计（3 级）', st.ai && aiStats.meta?.aiDesigned === true && aiStats.n > 200 && !aiStats.sunk, JSON.stringify({ name: st.name, arch: aiStats.meta?.archetype, n: aiStats.n, wl: aiStats.wl, free: aiStats.free }));
ok('AI 设计舰船部件齐全且能浮起来', aiStats.ai.length >= 5 && aiStats.wl > 1.5 && aiStats.free > 3, JSON.stringify(aiStats.ai));
ok('载入后有提示文案', /AI 自主设计/.test(aiStats.toast), aiStats.toast);
await page.screenshot({ path: 'test/shots/B20_ai_builder.png' });

// ---------- 7. 对战配置：生成 AI 战舰 = AI 自主设计，可重设计 ----------
await page.evaluate(() => { __app.builder.flushChanged(); __app.gotoSetup(); }); await sleep(400);
await page.select('#ai-tier', '4'); await page.click('#btn-add-ai'); await sleep(350);
await page.select('#ai-tier', '3'); await page.click('#btn-add-ai'); await sleep(350);
let ais = await page.evaluate(() => __app.ais.map(a => ({ name: a.name, tier: a.tier, info: a.info, arch: a.sd.meta?.archetype, ai: !!a.sd.meta?.aiDesigned, sig: a.sd.blocks.map(b => `${b.type}${b.x},${b.y},${b.z}`).join('|').length })));
const meta4 = await page.evaluate(async () => { const { fullStats } = await import('/js/shipdata.js'); const st = fullStats(__app.ais[0].sd); return { sunk: st.sunk, speed: +st.speed.toFixed(1), free: +st.freeboard.toFixed(2), comps: st.airCompCount, air: st.airVolume, wl: +st.waterlineY.toFixed(2), hull: __app.ais[0].sd.meta.hull }; });
ok('配置对战生成 2 艘 AI 自主设计战舰', ais.length === 2 && ais.every(a => a.ai && a.arch), JSON.stringify(ais.map(a => [a.name, a.tier, a.arch])));
ok('AI 战舰全部可浮、有稳性/速度、带隔舱空心舱', !meta4.sunk && meta4.speed > 9 && meta4.free > 3 && meta4.comps >= 2 && meta4.air > 100 && meta4.wl <= meta4.hull.H - 1.0, JSON.stringify(meta4));
ok('列表显示设计取向与参数', ais.every(a => /型 · \d+ 方块/.test(a.info)), ais[0].info);
await page.screenshot({ path: 'test/shots/B20_setup_ai.png' });

// 重设计：同一艘 AI 重新设计出新船
const beforeSig = ais[0].sig, beforeInfo = ais[0].info;
await page.click('[data-redesign="0"]'); await sleep(400);
const redo = await page.evaluate(() => ({ info: __app.ais[0].info, ai: !!__app.ais[0].sd.meta?.aiDesigned, name: __app.ais[0].name, sig: __app.ais[0].sd.blocks.map(b => `${b.type}${b.x},${b.y},${b.z}`).join('|').length }));
ok('重设计按钮让 AI 重新设计一艘新船（名字不变）', redo.ai && redo.sig !== beforeSig && redo.name === ais[0].name, `${beforeInfo} => ${redo.info}`);

// 多次生成都应有效（不同种子）
const multi = await page.evaluate(async () => {
  const { autoDesignShip } = await import('/js/designs.js');
  const { fullStats } = await import('/js/shipdata.js');
  const out = [];
  for (const t of [1, 2, 3, 4, 5]) {
    for (const s of [11, 222, 3333, 44444]) {
      const sd = autoDesignShip(t, s);
      const st = fullStats(sd);
      out.push({ t, sunk: st.sunk, free: +(sd.meta.hull.H - st.waterlineY).toFixed(2), v: +st.speed.toFixed(1), turn: +st.turnDeg.toFixed(1), blk: st.count, comps: st.airCompCount, arch: sd.meta.archetype, rad: sd.blocks.some(b => b.type === 'radar'), gun: sd.blocks.some(b => b.type === 'gun') });
    }
  }
  return out;
});
ok('AI 自主设计 20 组（1–5 级）全部可浮可战', multi.every(m => !m.sunk && m.free >= 1.0 && m.v >= 9 && m.turn >= 7 && m.blk > 200 && m.comps >= 2 && m.rad && m.gun), JSON.stringify(multi.filter(m => m.sunk || m.free < 1 || m.v < 9 || m.turn < 7)));
const archSet = new Set(multi.map(m => m.arch));
ok('AI 设计取向具有多样性', archSet.size >= 3, [...archSet].join(','));

console.log(`\n汇总: ${pass} 通过 / ${fail} 失败 / JS 错误 ${errs.length}`);
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
