// 回归测试：战舰水线必须与海面对齐（高重心/吃水浅的空心船不能被整艘“按进水里”）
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
await page.goto((process.env.BASE || 'http://127.0.0.1:8765') + '/index.html', { waitUntil: 'load' });
await sleep(900);

// 建造一艘「高重心、吃水浅」的巨型空心船（与用户反馈的船型一致）：32×10 足印、12m 高、顶部大甲板+重武器
const buildTall = `(ShipData) => {
  const sd = new ShipData();
  const L = 32, W = 10, H = 12;
  for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
    sd.add('wood', x, 0, z); sd.add('wood', x, 1, z);
    for (let y = 2; y < H; y++) {
      const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
      if (edge) sd.add('wood', x, y, z);
    }
  }
  for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) sd.add('wood', x, H - 1, z);
  sd.add('vls', 10, H, 3, { cells: 4 }, { vls: 16 });
  sd.add('vls', 16, H, 3, { cells: 4 }, { vls: 16 });
  sd.add('gun', 24, H, 3, { caliber: 203 }, { gun: 60 });
  sd.add('torpedo', 28, H, 1, { tubes: 2 }, { torpedo: 6 }, 0);
  sd.add('radar', 6, H, 3, { range: 1200 });
  return sd;
}`;

const res = await page.evaluate(async (buildTallSrc) => {
  window.alert = () => {};
  const app = window.__app;
  const { Battle } = await import('./js/game.js');
  const { ShipData, fullStats } = await import('./js/shipdata.js');
  const { makeShip } = await import('./js/designs.js');
  const { waveHeight } = await import('./js/naval.js');
  const THREE = await import('../lib/three.module.js');
  const buildTall = eval(buildTallSrc);

  const measure = (sd, label) => {
    const st = fullStats(sd);
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0]; P.ai = null;
    P.x = 0; P.z = 0; P.heading = 0; P.syncWorld(0); P.update(0, 0);
    P.group.updateMatrixWorld(true);
    const wave = waveHeight(0, 0, 0);
    // 网格坐标 -> 世界坐标：方块模型以重心 com 为原点（grid - com），必须经过 body 的完整世界矩阵
    const gridToWorld = (X, Y, Z) => P.body.localToWorld(new THREE.Vector3(X - st.com.x, Y - st.com.y, Z - st.com.z)).y;
    const wy = gridToWorld(10, st.waterlineY, 5);
    const by = gridToWorld(10, st.minY, 5);
    const ty = gridToWorld(10, st.maxY, 5);
    // 实测渲染模型的真实世界坐标（不依赖上面推导）：取一块结构方块（合批）与一块非结构方块（独立 Mesh）
    const sb = P.blocks.find(b => b.alive && !b.local);
    const it = sb && P.batch.items.get(sb.id);
    const meshY = it ? P.body.localToWorld(new THREE.Vector3(it.x, it.y, it.z)).y : NaN;
    const meshExpect = wave + ((sb ? sb.y + sb.size[1] / 2 : 0) - st.waterlineY);
    const mb = P.blocks.find(b => b.alive && b.local && b.local.isObject3D);
    let objY = NaN, objExpect = NaN;
    if (mb) { mb.local.updateMatrixWorld(true); objY = mb.local.getWorldPosition(new THREE.Vector3()).y; objExpect = wave + ((mb.y + mb.size[1] / 2) - st.waterlineY); }
    bt.updateCamera(0.016, true); bt.updateHUD(0.016);
    return {
      label, hl: st.maxY - st.minY, blocks: st.count, weight: +st.weight.toFixed(0), wl: +st.waterlineY.toFixed(2),
      comY: +st.com.y.toFixed(2), wlRel: +P.wlRel.toFixed(2), groupY: +P.group.position.y.toFixed(2), wave: +wave.toFixed(2),
      worldWaterline: +wy.toFixed(2), worldBottom: +by.toFixed(2), worldTop: +ty.toFixed(2),
      meshErr: +(meshY - meshExpect).toFixed(2), objErr: +(objY - objExpect).toFixed(2),
      draft: +st.draft.toFixed(2), free: +st.freeboard.toFixed(2), sunk: st.sunk,
      lookY: +bt.cam.look.y.toFixed(2), draftText: document.getElementById('dash-draft')?.textContent ?? '',
    };
  };

  // 最后测量高重心大船，便于将它的正常浮态截图留档
  const t3 = measure(makeShip(3, 7, 'P'), 't3');
  const t5 = measure(makeShip(5, 7, 'P'), 't5');
  const tall = measure(buildTall(ShipData), 'tall');
  return { tall, t3, t5 };
}, buildTall);

for (const r of [res.tall, res.t3, res.t5]) {
  const tag = r.label === 'tall' ? '高重心空心大船' : r.label.toUpperCase();
  ok(`${tag}：设计水线正好落在海面上`, Math.abs(r.worldWaterline - r.wave) <= 0.05, JSON.stringify({ wlRel: r.wlRel, worldWaterline: r.worldWaterline, wave: r.wave, groupY: r.groupY }));
  ok(`${tag}：船底/船顶与吃水、干舷一致`, Math.abs((r.wave - r.worldBottom) - r.draft) <= 0.12 && Math.abs((r.worldTop - r.wave) - r.free) <= 0.12, `bottom=${r.worldBottom} top=${r.worldTop} draft=${r.draft} free=${r.free}`);
  // 高重心/吃水浅的船：浮在水面上的部分应占船高的大半（不能被按进水里、只露雷达）；普通深吃水军舰至少要露出上层建筑
  const above = r.worldTop - r.wave;
  ok(`${tag}：船体正常露出水面`, r.label === 'tall' ? above > r.hl * 0.6 : above > 1.5, `露出水面 ${above.toFixed(1)}m / 总高 ${r.hl}m`);
  ok(`${tag}：第三人称取景焦点在水面之上且在船体高度内`, r.lookY > r.wave + 0.5 && r.lookY <= r.worldTop + 0.5, `lookY=${r.lookY}`);
  ok(`${tag}：实际渲染的方块模型与设计坐标一致（无二次重心偏移）`, Math.abs(r.meshErr) <= 0.05 && Math.abs(r.objErr) <= 0.05, `结构块误差=${r.meshErr}m 武器块误差=${r.objErr}m`);
}
ok('高重心场景确实会触发水线偏移（wlRel 明显为负）', res.tall.wlRel < -2, `wlRel=${res.tall.wlRel} comY=${res.tall.comY} wl=${res.tall.wl}`);

// 截图留档（大船正常浮在水面）
await page.evaluate(async () => {
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const bt = app.battle;
  const P = bt.ships[0];
  bt.ships = bt.ships.filter(s => s === P);
  bt.cam.theta = 0.6; bt.cam.phi = 0.32; bt.cam.dist = 48;
  bt.start(); bt.updateCamera(0.016, true);
});
await sleep(1200);
await page.screenshot({ path: 'test/shots/L_waterline_tall.png' });

console.log(`\n==== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ====`);
await browser.close();
process.exit(fail ? 1 : 0);
