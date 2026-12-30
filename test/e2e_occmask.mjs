// 验证：按用户截图还原的 13×5 矩形船（甲板 2列×3行 挖 1 层槽 + 近侧舷缘 z=4 两格低一层缺口 + 右侧齐平木条 + 压载 vls）
// 早期掩码（rim=top，无溢流种子/无甲板基准）vs 当前掩码（船体外沿溢流种子 + 甲板基准）：
// 统计各浪相位下「槽格（x∈{6,7}, z∈{1,2,3}）内仍被绘制的海面片元」像素数（正常情况必须为 0）。
import puppeteer from 'puppeteer-core';
import fs from 'fs';
const CHROME = process.env.CHROME_PATH || 'C:/Users/王钿/AppData/Local/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8799';
const VER = process.env.VER || '0.1.4';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 900, height: 650 });
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto(BASE + '/index.html', { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 900));
const res = await page.evaluate(async (VER) => {
  window.alert = () => {};
  const app = window.__app;
  const { ShipData, fullStats, cellsOf } = await import('./js/shipdata.js?v=' + VER);
  const { Battle } = await import('./js/game.js?v=' + VER);
  const { waveHeight } = await import('./js/naval.js?v=' + VER);
  const THREE = await import('./lib/three.module.js');
  const TX = [6, 7], TZ = [1, 2, 3];
  const sd = new ShipData();
  for (let x = 0; x < 13; x++) for (let z = 0; z < 5; z++) {
    sd.add('hull', x, 0, z);
    if (TX.includes(x) && TZ.includes(z)) sd.add((x === 7 && z === 2) || (x === 6 && z === 1) ? 'hull' : 'wood', x, 1, z);
    else sd.add('wood', x, 1, z);
    const ring = x === 0 || x === 12 || z === 0 || z === 4;
    const lowNear = z === 4 && TX.includes(x);   // 近侧舷缘缺口：比甲板低一层（top=2）
    const dug = TX.includes(x) && TZ.includes(z); // 甲板挖出的槽（top=2）
    if (!lowNear && !dug) sd.add(ring ? 'hull' : 'deck', x, 2, z);
    if (x === 8 && z >= 1 && z <= 3) sd.add('wood', x, 2, z); // 槽右侧齐平木条
  }
  sd.add('vls', 4, 3, 2); // 压载使水线 ≈ 2.1（槽底 2.0 附近，正好复现“忽干忽湿”）
  sd._occ = null;
  const st = fullStats(sd);
  if (app.battle) { app.battle.dispose(); app.battle = null; }
  app.ais = []; app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: sd, ais: [] });
  const bt = app.battle; bt.paused = true; bt.active = false;
  const P = bt.ships[0]; P.ai = null; P.x = 0; P.z = 0; P.heading = 0; P.speed = 0; P.throttle = 0; P.syncWorld(0);
  const occ = P._occ;
  // 早期旧掩码（rim = 自身顶面，无溢流种子、无甲板基准）
  const Lx = occ.Lx, Ly = occ.Ly, Lz = occ.Lz, top = new Int16Array(Lx * Lz);
  for (const b of sd.blocks) for (const c of cellsOf(b.type, b.x, b.y, b.z, b.dir || 0)) { const ix = c[0] - st.minX, iy = c[1] - st.minY, iz = c[2] - st.minZ; if (iy + 1 > top[iz * Lx + ix]) top[iz * Lx + ix] = iy + 1; }
  const oldRows = new Uint8Array(Lx * Ly * Lz);
  for (let iz = 0; iz < Lz; iz++) for (let ix = 0; ix < Lx; ix++) for (let iy = 0; iy < Math.min(Ly, top[iz * Lx + ix]); iy++) oldRows[(iy * Lz + iz) * Lx + ix] = 255;
  for (const comp of st.airComps) for (const c of comp.cells) { const ix = c[0] - st.minX, iy = c[1] - st.minY, iz = c[2] - st.minZ; oldRows[(iy * Lz + iz) * Lx + ix] = 255; }
  const newRows = occ.orig.slice();
  const colStr = (rows, gx, gz) => { const ix = gx - occ.minX, iz = gz - occ.minZ; let s = ''; for (let iy = 0; iy < occ.Ly; iy++) s += rows[(iy * occ.Lz + iz) * occ.Lx + ix] ? '1' : '0'; return s; };
  const mask = {
    newT: [colStr(newRows, 6, 1), colStr(newRows, 7, 1), colStr(newRows, 6, 2), colStr(newRows, 7, 2), colStr(newRows, 6, 3), colStr(newRows, 7, 3)].join('|'),
    oldT: [colStr(oldRows, 6, 1), colStr(oldRows, 7, 1), colStr(oldRows, 6, 2), colStr(oldRows, 7, 2), colStr(oldRows, 6, 3), colStr(oldRows, 7, 3)].join('|'),
    newN: [colStr(newRows, 6, 4), colStr(newRows, 7, 4)].join('|'),
    oldN: [colStr(oldRows, 6, 4), colStr(oldRows, 7, 4)].join('|'),
  };
  const Wd = 900, Hd = 650;
  const cam = bt.camera; cam.fov = 45;
  const placeCam = () => {
    const c = new THREE.Vector3(7 - st.com.x, 1.5 - st.com.y, 2 - st.com.z).applyMatrix4(P.body.matrixWorld);
    cam.position.set(c.x - 1.5, c.y + 12, c.z - 12.5); cam.up.set(0, 1, 0); cam.lookAt(c.x + 0.5, c.y, c.z + 0.5);
    cam.updateMatrixWorld(true); cam.updateProjectionMatrix();
  };
  const gl = bt.renderer.getContext();
  const grab = () => { const b = new Uint8Array(Wd * Hd * 4); gl.readPixels(0, 0, Wd, Hd, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
  const m = bt.ocean.mat;
  const origFrag = m.fragmentShader;
  // 调试：槽格内“存活”的海面片元涂洋红（其余照常着色/丢弃）
  m.fragmentShader = origFrag.replace('if (texture2D(uOcc, uv).r > 0.5) discard;',
    'float mv = texture2D(uOcc, uv).r; if (mv > 0.5) discard; if (step(6.0, cc.x) * step(cc.x, 7.0) * step(1.0, cc.z) * step(cc.z, 3.0) > 0.5) { gl_FragColor = vec4(1.0, 0.0, 1.0, 1.0); return; }');
  m.needsUpdate = true;
  let t = 0; for (let i = 0; i < 120; i++) { t += 1 / 60; P.update(1 / 60, t); }
  const setRows = (rows) => { for (let i = 0; i < rows.length; i++) { occ.rows[i] = rows[i]; occ.orig[i] = rows[i]; } occ.dirty = true; occ.sig = ''; };
  const phases = 40;
  const sweep = (rows) => {
    setRows(rows);
    let nWet = 0, maxPx = 0, shot = null, wetK = -1; const seas = [];
    for (let k = 0; k < phases; k++) {
      t += 0.31; for (let i = 0; i < 9; i++) { t += 1 / 60; P.update(1 / 60, t); }
      bt.time = t; P.syncWorld(t); placeCam(); P.body.updateWorldMatrix(true, false); bt.ocean.update(cam.position, t, bt.ships);
      const wc = new THREE.Vector3(6.5 - st.com.x, 0, 2 - st.com.z).applyMatrix4(P.body.matrixWorld);
      const inv = new THREE.Matrix4().copy(P.body.matrixWorld).invert();
      const seaY = new THREE.Vector3(wc.x, waveHeight(wc.x, wc.z, t), wc.z).applyMatrix4(inv).y + occ.oy;
      seas.push(seaY);
      bt.renderer.render(bt.scene, cam); const buf = grab();
      let n = 0;
      for (let y = 0; y < Hd; y++) for (let x = 0; x < Wd; x++) { const i = ((Hd - 1 - y) * Wd + x) * 4; if (buf[i] > 200 && buf[i + 1] < 60 && buf[i + 2] > 200) n++; }
      if (n > 0) { nWet++; if (n > maxPx) { maxPx = n; wetK = k; } }
    }
    return { nWet, maxPx, wetK, seaMin: Math.min(...seas), seaMax: Math.max(...seas) };
  };
  const oldR = sweep(oldRows);
  const newR = sweep(newRows);
  // 真实着色器截图：旧、新掩码各在「旧掩码漏海像素最多的相位」拍一张
  m.fragmentShader = origFrag; m.needsUpdate = true;
  const shoot = (rows, targetK) => {
    // 重放同一时间轴到 targetK
    let tt = 0; for (let i = 0; i < 120; i++) { tt += 1 / 60; P.update(1 / 60, tt); }
    setRows(rows);
    for (let k = 0; k <= targetK; k++) { tt += 0.31; for (let i = 0; i < 9; i++) { tt += 1 / 60; P.update(1 / 60, tt); } }
    bt.time = tt; P.syncWorld(tt); placeCam(); P.body.updateWorldMatrix(true, false); bt.ocean.update(cam.position, tt, bt.ships);
    bt.renderer.render(bt.scene, cam);
    return bt.renderer.domElement.toDataURL('image/png');
  };
  const k0 = oldR.wetK >= 0 ? oldR.wetK : 0;
  const shotOld = oldR.wetK >= 0 ? shoot(oldRows, k0) : null;
  const shotNew = shoot(newRows, k0);
  return { wl: +st.waterlineY.toFixed(2), air: st.airVolume, mask,
    oldR: { nWet: oldR.nWet, maxPx: oldR.maxPx, seaMin: +oldR.seaMin.toFixed(2), seaMax: +oldR.seaMax.toFixed(2) },
    newR: { nWet: newR.nWet, maxPx: newR.maxPx, seaMin: +newR.seaMin.toFixed(2), seaMax: +newR.seaMax.toFixed(2) },
    shotOld, shotNew };
}, VER);
console.log(`wl=${res.wl} air=${res.air}`);
console.log(`槽列掩码  新=${res.mask.newT}  旧=${res.mask.oldT}`);
console.log(`缺口列掩码 新=${res.mask.newN}  旧=${res.mask.oldN}`);
console.log(`旧掩码: 漏海相位 ${res.oldR.nWet}/${40} maxpx=${res.oldR.maxPx} seaY=${res.oldR.seaMin}~${res.oldR.seaMax}`);
console.log(`新掩码: 漏海相位 ${res.newR.nWet}/${40} maxpx=${res.newR.maxPx} seaY=${res.newR.seaMin}~${res.newR.seaMax}`);
if (res.shotOld) fs.writeFileSync('test/shots/v135_occ_old.png', Buffer.from(res.shotOld.split(',')[1], 'base64'));
if (res.shotNew) fs.writeFileSync('test/shots/v135_occ_new.png', Buffer.from(res.shotNew.split(',')[1], 'base64'));
await browser.close();
