// 回归测试：实战诊断追踪器（js/diag.js）+ 服务器 /api/diag 落盘
// 场景：16×6×6 空心船，甲板完整；从舷侧看船内海面（被舷墙挡住 → 无命中）；
//       打掉水线附近的舷侧方块（形成破口，但暂不推进进水/保持干舱遮挡）后，从破口能看到被 occ 丢弃的海面片元：
//  1) 射线探测 scanNow({ndc}) 应命中该遮挡格，sev='masked'、kind='air'、expectedMasked=true
//  2) 反方向（另一侧舷墙完好）探测应被挡住、无命中
//  3) 篡改 occ.rows 制造“漂移”，scanNow({drift:true}).drift.stale ≥ 1
//  4) 高密度自动扫描 + tick 触发自动上传（auto-masked）：/api/diag 落盘 json + jpg
//  5) F4 手动抓拍（manual）：落盘 json（含全部船 occDump）+ jpg
// 运行：先启动服务器（python server.py），再 node test/e2e_diag.mjs（支持 BASE / CHROME_PATH）
import puppeteer from 'puppeteer-core';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const BASE = process.env.BASE || 'http://127.0.0.1:8765';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIAG_DIR = path.resolve(HERE, '..', 'diag');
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
const listDiag = () => { try { return new Set(fs.readdirSync(DIAG_DIR)); } catch (e) { return new Set(); } };
const waitNew = async (before, kw, ms = 6000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const now = listDiag();
    for (const f of now) if (!before.has(f) && f.includes(kw) && f.endsWith('.json') && now.has(f.replace(/\.json$/, '.jpg'))) return f;
    await sleep(120);
  }
  return null;
};

const before = listDiag();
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
  const THREE = await import('./lib/three.module.js');
  const { ShipData } = await import('./js/shipdata.js?v=0.1.4');
  const { Battle } = await import('./js/game.js?v=0.1.4');
  const L = 16, W = 6, H = 6;
  const sd = new ShipData();
  // x=7 列底层用钢块压载，把吃水加深到设计 y≈2.61（水线落在船舱格 y=2 内，便于从舷侧破口看到舱内海面）
  for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { if (x === 7) sd.add('steel', x, 0, z); else sd.add('wood', x, 0, z); sd.add('wood', x, 1, z); }
  for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
    const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
    if (edge) for (let y = 2; y < H - 1; y++) sd.add('hull', x, y, z);
  }
  for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) sd.add('deck', x, H - 1, z);
  if (app.battle) { app.battle.dispose(); app.battle = null; }
  app.ais = []; app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: sd, ais: [] });
  const bt = app.battle; bt.paused = true; bt.active = false;
  const P = bt.ships[0]; P.ai = null; P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
  bt.ships = [P]; bt.updateCamera = () => {};
  const out = { hasTracer: !!bt.diag, enabled: !!(bt.diag && bt.diag.enabled) };
  if (!bt.diag) return out;
  const cam = bt.camera;
  cam.aspect = 1280 / 720; cam.updateProjectionMatrix();
  // 设计坐标 → 世界坐标（船体在原点，但船体会随浪上下浮动）
  const toW = (dx, dy, dz) => new THREE.Vector3(dx - P.origin.x, dy - P.origin.y, dz - P.origin.z).applyMatrix4(P.body.matrixWorld);
  // 相机在 z<0 一侧，透过 z=0 舷墙上的破口看船内海面（水线约在设计 y=2.15）
  const aimW = toW(7.5, 2.4, 3.5);
  const camW = toW(7.5, 6.5, -11);
  cam.position.copy(camW); cam.lookAt(aimW); cam.updateMatrixWorld(true);
  const v = aimW.clone().project(cam);
  out.ndc = [+v.x.toFixed(3), +v.y.toFixed(3)];
  // 1) 完好：被舷墙挡住
  const r0 = bt.diag.scanNow({ ndc: [[v.x, v.y]] });
  out.hits0 = r0.hits.length;
  // 打掉破口方块 (7,3,0)（水线以上一格的舷侧方块 → 形成破口，但暂不推进进水，舱内仍是干舱遮挡）
  let nb = 0;
  for (const b of P.blocks) if (b.alive && b.cells && b.cells.some(c => c[0] === 7 && c[1] === 3 && c[2] === 0)) { P.destroyBlock(b, { silent: true }); nb++; }
  P._occSync(true);
  out.destroyed = nb; out.flooded = P.airComps.map(c => +(c.flooded || 0).toFixed(3));
  // 2) 破口后：命中
  const r1 = bt.diag.scanNow({ ndc: [[v.x, v.y]] });
  out.hits1 = r1.hits.length;
  out.hit = r1.hits[0] || null;
  // 3) 对侧（z>0 舷墙完好）看同一内海面：应被挡住
  const aimW2 = toW(7.5, 2.6, 1.5);
  const camW2 = toW(7.5, 6.5, 11);
  cam.position.copy(camW2); cam.lookAt(aimW2); cam.updateMatrixWorld(true);
  const v2 = aimW2.clone().project(cam);
  const r2 = bt.diag.scanNow({ ndc: [[v2.x, v2.y]] });
  out.hitsBehind = r2.hits.length;
  cam.position.copy(camW); cam.lookAt(aimW); cam.updateMatrixWorld(true);
  // 4) 遮挡漂移：篡改 rows 制造 stale
  const occ = P._occ, keep0 = occ.rows[0];
  occ.rows[0] = 255;
  const rd = bt.diag.scanNow({ drift: true });
  out.drift = rd.drift ? { total: rd.drift.total, stale: rd.drift.stale, missing: rd.drift.missing, topDrift: rd.drift.topDrift } : null;
  occ.rows[0] = keep0;
  // 5) 自动上传：加密扫描网格，保证自动扫描能扫到破口；先渲染一帧再 tick（tick 里截图）
  bt.diag.gridX = 160; bt.diag.gridY = 90;
  bt.diag._nextScan = 0;
  bt.renderer.render(bt.scene, cam);
  bt.diag.tick(performance.now() + 1e6);
  out.statsAfterAuto = { ...bt.diag.stats };
  // 6) 手动抓拍（直接调用）
  bt.diag.manual();
  bt.renderer.render(bt.scene, cam);
  bt.diag.tick(performance.now() + 2e6);
  out.statsAfterManual = { ...bt.diag.stats };
  // 7) F4 热键（真实键盘事件 → bindInput → diag.manual）
  bt.active = true; bt.paused = true;
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F4', key: 'F4', bubbles: true }));
  out.f4Flag = bt.diag._manual === true;
  bt.renderer.render(bt.scene, cam);
  bt.diag.tick(performance.now() + 3e6);
  out.statsAfterF4 = { ...bt.diag.stats };
  bt.active = false;
  return out;
});

ok('战斗实例带诊断追踪器', res.hasTracer && res.enabled);
ok('完好船体：视线被舷墙挡住，无命中', res.hits0 === 0, `hits0=${res.hits0} ndc=${JSON.stringify(res.ndc)}`);
ok('打掉舷侧方块后：看到被丢弃的海面片元 → 命中遮挡格', res.destroyed > 0 && res.hits1 > 0 && !!res.hit, `destroyed=${res.destroyed} hits1=${res.hits1} hit=${JSON.stringify(res.hit && { cell: res.hit.cell, kind: res.hit.kind, sev: res.hit.sev, rule: res.hit.rule, waterY: res.hit.waterY })}`);
ok('命中信息完整（air 舱格 / masked / 规则期望遮挡 / 位于水线附近）', !!res.hit && res.hit.kind.startsWith('air') && res.hit.sev === 'masked' && res.hit.rule.expectedMasked === true && res.hit.cell[1] === 2 && res.hit.cell[2] >= 1, JSON.stringify(res.hit && { kind: res.hit.kind, sev: res.hit.sev, rule: res.hit.rule }));
ok('另一侧舷墙完好：同一内海面被挡住，无命中', res.hitsBehind === 0, `hitsBehind=${res.hitsBehind}`);
ok('篡改掩码后漂移检查报 stale', !!res.drift && res.drift.stale >= 1, JSON.stringify(res.drift));
ok('自动扫描触发上传（stats.hits>0, uploads>=1）', res.statsAfterAuto && res.statsAfterAuto.hits > 0 && res.statsAfterAuto.uploads >= 1, JSON.stringify(res.statsAfterAuto));
ok('手动抓拍触发上传（uploads>=2）', res.statsAfterManual && res.statsAfterManual.uploads >= 2, JSON.stringify(res.statsAfterManual));
ok('F4 热键触发手动抓拍（uploads>=3）', res.f4Flag === true && res.statsAfterF4 && res.statsAfterF4.uploads >= 3, JSON.stringify(res.statsAfterF4));

const fAuto = await waitNew(before, 'auto-masked');
const fMan = await waitNew(before, 'manual');
let jAuto = null, jMan = null;
try { jAuto = fAuto && JSON.parse(fs.readFileSync(path.join(DIAG_DIR, fAuto), 'utf8')); } catch (e) { }
try { jMan = fMan && JSON.parse(fs.readFileSync(path.join(DIAG_DIR, fMan), 'utf8')); } catch (e) { }
ok('服务器落盘自动事件 json + jpg', !!fAuto && fs.existsSync(path.join(DIAG_DIR, fAuto.replace(/\.json$/, '.jpg'))), fAuto || '(未找到)');
ok('自动事件含命中 / 船只摘要 / 遮挡 dump / 采样环', !!jAuto && Array.isArray(jAuto.hits) && jAuto.hits.length > 0 && Array.isArray(jAuto.ships) && jAuto.ships.length === 1 && jAuto.occDump && jAuto.occDump['0'] && typeof jAuto.occDump['0'].rowsB64 === 'string' && Array.isArray(jAuto.samples), jAuto ? `hits=${jAuto.hits.length} ships=${(jAuto.ships || []).length} occKeys=${Object.keys(jAuto.occDump || {}).length}` : '');
ok('自动事件截图非空（jpg > 8KB）', !!fAuto && fs.existsSync(path.join(DIAG_DIR, fAuto.replace(/\.json$/, '.jpg'))) && fs.statSync(path.join(DIAG_DIR, fAuto.replace(/\.json$/, '.jpg'))).size > 8000, fAuto ? fs.statSync(path.join(DIAG_DIR, fAuto.replace(/\.json$/, '.jpg'))).size + 'B' : '');
ok('手动抓拍落盘（manual json + jpg，全量 occDump）', !!fMan && !!jMan && jMan.kind === 'manual' && jMan.occDump && Object.keys(jMan.occDump).length === 1 && fs.existsSync(path.join(DIAG_DIR, fMan.replace(/\.json$/, '.jpg'))), fMan || '(未找到)');
ok('全程无 JS 报错', errs.length === 0, errs.slice(0, 2).join(' | '));

console.log(`\n汇总: ${pass} 通过 / ${fail} 失败`);
await browser.close();
process.exit(fail ? 1 : 0);
