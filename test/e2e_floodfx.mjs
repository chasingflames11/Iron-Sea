// 回归测试：进水动效（破口射流 / 水线翻涌泡沫 / 舱内翻涌水体 / 沉没泡沫与水花 / 进水音效电平）
// 运行方式：先启动本地服务器（python server.py，默认 8765 端口），再执行 node test/e2e_floodfx.mjs
// 可用环境变量：BASE（默认 http://127.0.0.1:8765）、CHROME_PATH（Chrome 可执行文件路径）
import puppeteer from 'puppeteer-core';
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://127.0.0.1:8765';
const CHROME = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '',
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
  executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
page.on('console', m => { if (m.type() === 'error') { errs.push(m.text()); console.log('[cerr]', m.text().slice(0, 240)); } });
await page.goto(BASE + '/index.html', { waitUntil: 'load' });
await sleep(900);

const res = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.3');
  const { Battle } = await import('./js/game.js?v=0.1.3');
  const { waveHeight } = await import('./js/naval.js?v=0.1.3');

  // 16×6×6 空心船：3 个独立空气舱（与 e2e_hollow_flood 相同）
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
  for (let x = 1; x < L - 1 && n < 22; x++) for (let z = 1; z < W - 1 && n < 22; z++) { if (sd.add('steel', x, H, z)) n++; }
  const st = fullStats(sd);
  if (app.battle) { app.battle.dispose(); app.battle = null; }
  app.ais = []; app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: sd, ais: [] });
  const bt = app.battle; bt.paused = true; bt.active = false;
  const P = bt.ships[0]; P.ai = null; P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
  bt.ships = [P];
  bt.updateCamera = () => {};
  const cam = bt.camera;
  cam.fov = 42; cam.updateProjectionMatrix();
  cam.position.set(-4.5, 4.6, 14.5); cam.up.set(0, 1, 0); cam.lookAt(-0.5, 1.2, 0); cam.updateMatrixWorld(true);

  let simT = 0;
  const step = (sec) => {
    const cnt = Math.round(sec * 60);
    for (let i = 0; i < cnt; i++) {
      simT += 1 / 60; bt.time = simT;
      P.step(1 / 60); P.syncWorld(simT);
      P.update(1 / 60, simT);
      bt.effects.update(1 / 60);
      bt.floodFX.update(1 / 60, simT, bt.ships, cam, P);
      bt.ocean.update(cam.position, simT, bt.ships);
    }
    bt.renderer.render(bt.scene, cam);
    return bt.renderer.domElement.toDataURL('image/png');
  };
  const fx = bt.floodFX;
  const snap = () => ({
    stats: { ...fx.stats }, parts: fx.parts.length, foams: fx.foams.length,
    flood: +P.floodRatio().toFixed(3), ex: +P.extraCells.toFixed(2), sinking: P.sinking,
    audio: +fx.audioLevel.toFixed(2),
    // 已进水舱格解除海面遮挡的格数（海面在舱内连续显示，不再有逐格“白沫贴片”）
    open: (() => { const o = P._occ; let n = 0; for (const c of P.airComps) for (const cell of c.cells) { const ix = cell[0] - o.minX, iy = cell[1] - o.minY, iz = cell[2] - o.minZ; if (ix >= 0 && ix < o.Lx && iy >= 0 && iy < o.Ly && iz >= 0 && iz < o.Lz && !o.rows[(iy * o.Lz + iz) * o.Lx + ix]) n++; } return n; })(),
    rate: +P.airComps.reduce((a, c) => a + (c.rate || 0), 0).toFixed(2),
  });
  const out = { wl: +st.waterlineY.toFixed(2), air: st.airVolume, comps: st.airCompCount };
  out.initial = snap();
  step(0.2);

  // 舷侧 2×2 破口（下半在水下、上半贴近水线），触发水柱喷溅 + 舱室进水
  const targets = P.blocks.filter(b => b.alive && b.type === 'hull' && b.z === 5 && (b.x === 2 || b.x === 3) && (b.y === 2 || b.y === 3));
  for (const b of targets) P.destroyBlock(b, { silent: true });
  step(0.06);
  out.burst = snap();
  out.shotBreach = step(0.5);

  step(1.2);
  out.flood = snap();
  out.shotFlood = (() => {
    cam.position.set(-2.5, 4.4, 13.5); cam.lookAt(0, 1.0, 0); cam.updateMatrixWorld(true);
    return step(0.1);
  })();

  // 触发沉没：泡沫圈 / 瀑布水花 / 气泡爆裂 / 进水音效电平
  out.preSink = snap();
  if (!P.sinking) P.triggerSinking();
  out.shotSink = step(0.35);
  out.sink = snap();
  step(0.9);
  out.sink2 = snap();

  // 释放：清理粒子池与场景节点
  const beforeDispose = { parts: fx.parts.length, foams: fx.foams.length };
  app.battle.dispose(); app.battle = null;
  out.dispose = { beforeDispose, fxRemoved: !bt.scene.getObjectByName('floodFX') };
  app.showScreen('menu');
  return out;
});

const shot = (name, dataUrl) => {
  if (!dataUrl) return;
  fs.writeFileSync(path.join(HERE, 'shots', name), Buffer.from(dataUrl.split(',')[1], 'base64'));
};
shot('v136_flood_breach.png', res.shotBreach);
shot('v136_flood_inflow.png', res.shotFlood);
shot('v136_flood_sink.png', res.shotSink);

ok('空心船识别出 3 个舱室 / 水线正常', res.air === 144 && res.comps === 3 && res.wl > 3, `wl=${res.wl} air=${res.air}`);
ok('进水前无任何进水特效粒子', res.initial.stats.drops === 0 && res.initial.stats.foam === 0 && res.initial.parts === 0 && res.initial.open === 0, JSON.stringify(res.initial.stats));
ok('水线下破口被击穿：立即触发喷溅（bursts≥2）并产生水花/泡沫', res.burst.stats.bursts >= 2 && res.burst.stats.drops > 0 && res.burst.stats.foam > 0, JSON.stringify(res.burst.stats));
ok('持续进水：破口射流与翻涌泡沫持续生成，粒子池活跃', res.flood.stats.jets > 50 && res.flood.foams > 0 && res.flood.parts > 0 && res.flood.rate > 0, `jets=${res.flood.stats.jets} foamsActive=${res.flood.foams} parts=${res.flood.parts} rate=${res.flood.rate}`);
ok('舱内进水：已进水舱室整舱解除遮挡（海面连续）且进水比例上升', res.flood.open > 0 && res.flood.flood > res.initial.flood && res.flood.ex > 0, `open=${res.flood.open} flood=${res.flood.flood} ex=${res.flood.ex}`);
ok('进水音效电平随进水强度抬升', res.flood.audio > 0.02, `audio=${res.flood.audio}`);
ok('沉没阶段：泡沫/水花/气泡爆裂全面触发', res.sink.stats.bubbles > 0 && res.sink.stats.drops > res.preSink.stats.drops + 100 && res.sink.foams >= 8 && res.sink.audio >= 0.5, `bubbles=${res.sink.stats.bubbles} drops=${res.sink.stats.drops} foamsActive=${res.sink.foams} audio=${res.sink.audio}`);
ok('沉没后持续翻涌（1 秒后仍有泡沫与水花）', res.sink2.foams > 0 && res.sink2.parts > 0, `foamsActive=${res.sink2.foams} parts=${res.sink2.parts}`);
ok('释放战斗实例：特效组从场景移除', res.dispose.fxRemoved === true, JSON.stringify(res.dispose.beforeDispose));
ok('全程无 JS 报错', errs.length === 0, errs.slice(0, 3).join(' | '));

console.log(`\n汇总: ${pass} 通过 / ${fail} 失败`);
await browser.close();
process.exit(fail ? 1 : 0);
