// 船坞存档跨来源 / 联机服务器地址 / 导入导出测试（boat v0.1.2）
// 场景：房主与客机各自用「自己原来的本地地址」打开页面（两个端口 = 两个来源，各自有本地船坞存档），
// 1) 首页与联机弹窗里原本的本地存档照常可见；联机弹窗填房主信令地址 127.0.0.1:8765 后连上（跨来源 CORS）。
// 2) 主菜单单个导出 / 全部导出 → 新来源页面通过 UI 导入 → 存档出现在列表与出战战舰下拉；重复导入跳过、重名不同内容自动改名。
// 3) 联机弹窗内直接导入存档并自动切换为出战战舰。
// 4) 跨来源联机大厅：房主与客机各选自己本地来源的船坞存档，房间内能看到对方的战舰；开战后双方都加载了彼此的战舰（方块数一致）。
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME_PATH || 'C:/Users/王钿/AppData/Local/Google/Chrome/Application/chrome.exe';
const SIGNAL = process.env.BOAT_SIGNAL || 'http://127.0.0.1:8765';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); }
  else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); }
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };
function staticServer() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://x');
        let p = decodeURIComponent(u.pathname);
        if (p === '/') p = '/index.html';
        const fp = path.join(ROOT, p);
        if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        if (u.searchParams.get('v')) { /* cache-busting query is ignored by static server */ }
        fs.createReadStream(fp).pipe(res);
      } catch (e) { res.writeHead(500); res.end('err'); }
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const originOf = srv => `http://127.0.0.1:${srv.address().port}`;
async function waitFor(page, fn, timeout = 20000, step = 120, arg = null) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true; } catch (e) { }
    await sleep(step);
  }
  return false;
}
const visible = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s); if (!el) return false;
  const st = getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden' && !el.classList.contains('hidden');
}, sel);

// 两艘轻量测试舰（均不沉）：base 舰 10×5；多 1 门炮 / 多 2 门炮（船坞存档用）
const buildFn = async (kind) => {
  const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.2');
  const store = await import('./js/store.js?v=0.1.2');
  const mk = () => {
    const sd = new ShipData();
    const L = 10, W = 5;
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      if (!(z === 1 && (x === 0 || x === 1 || x === 2))) sd.add('wood', x, 1, z);
      sd.add('wood', x, 0, z);
    }
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
      if (edge) for (let y = 2; y < 5; y++) sd.add('hull', x, y, z);
    }
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) sd.add('deck', x, 5, z);
    sd.add('propeller', 0, 1, 1, { blades: 2 }, undefined, 2);
    sd.add('gun', 2, 6, 1, { caliber: 127 }, { gun: 40 });
    sd.add('gun', 6, 6, 1, { caliber: 127 }, { gun: 40 });
    sd.add('ciws', 4, 6, 2, { radar: 46 });
    return sd;
  };
  const base = mk();
  if (kind === 'host') {
    base.add('gun', 0, 6, 2, { caliber: 127 }, { gun: 40 });
    base.meta = { name: '房主本地船' };
    store.saveShip('房主本地船', base);
  } else if (kind === 'guest') {
    base.add('gun', 0, 6, 2, { caliber: 127 }, { gun: 40 });
    base.add('gun', 8, 6, 2, { caliber: 127 }, { gun: 40 });
    base.meta = { name: '客机本地船' };
    store.saveShip('客机本地船', base);
  } else {
    base.meta = { name: '当前战舰' };
  }
  window.__app.shipData = base;
  window.__app.updateMenu();
  const st = fullStats(base);
  return { name: base.meta.name, blocks: base.blocks.length, guns: base.blocks.filter(b => b.type === 'gun').length, sunk: !!st.sunk };
};

const servers = [], browsers = [], errs = [];
async function launch() {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
    args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
  });
  browsers.push(b); return b;
}
async function newPage(browser, url, tag) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on('pageerror', e => { errs.push(tag + ': ' + e.message); console.log('[pageerror ' + tag + ']', e.message); });
  page.on('console', m => { if (m.type() === 'error') console.log('[cerr ' + tag + ']', m.text().slice(0, 300)); });
  await page.goto(url, { waitUntil: 'load' });
  await sleep(900);
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
}
// 打开联机弹窗 → 填写联机服务器地址并应用 → 等待连上
async function openLanWithServer(page, addr) {
  await page.click('#btn-lan-battle');
  await waitFor(page, () => { const m = document.getElementById('lan-modal'); return !!m && !m.classList.contains('hidden') && document.getElementById('lan-ship-select').options.length > 0; }, 9000);
  await page.evaluate(() => { const el = document.getElementById('lan-server-in'); el.value = ''; });
  await page.click('#lan-server-in');
  await page.type('#lan-server-in', addr);
  await page.click('#lan-btn-server');
  await waitFor(page, () => !!(window.__app.lan && window.__app.lan.apiOk === true), 10000);
}
async function selectSave(page, sel, name) {
  const val = await page.evaluate((sel, name) => {
    const s = document.querySelector(sel); if (!s) return '';
    const o = [...s.options].find(x => x.value.indexOf('save:') === 0 && decodeURIComponent(x.value.slice(5)) === name);
    return o ? o.value : '';
  }, sel, name);
  if (!val) return false;
  await page.select(sel, val);
  await sleep(450);
  return true;
}
const snap = (page) => page.evaluate(() => {
  const r = window.__app.room;
  if (!r) return null;
  return {
    code: r.code, role: r.role, phase: r.phase, teamCount: r.teamCount,
    players: r.players.map(p => ({ name: p.name, team: p.team, ready: !!p.ready, host: !!p.host, ship: p.ship ? (p.ship.name + '|' + p.ship.count + '|' + (p.ship.ok ? 'ok' : 'bad')) : '' })),
  };
});
async function waitRoom(page, pred, timeout = 20000, label = '') {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await snap(page); if (last && pred(last)) return last; } catch (e) { }
    await sleep(150);
  }
  console.log('waitRoom timeout:', label, JSON.stringify(last));
  return null;
}

let tmpFile = '';
try {
  // 信令服务器在线
  let pingOk = false;
  try { const r = await fetch(SIGNAL + '/api/ping'); const j = await r.json(); pingOk = !!(j && j.ok && j.app === 'iron-sea-signal'); } catch (e) { }
  ok('房主信令服务器（8765）在线', pingOk, SIGNAL);
  if (!pingOk) throw new Error('请先运行 python server.py --port 8765');

  const sH = await staticServer(), sG = await staticServer(), sC = await staticServer();
  servers.push(sH, sG, sC);
  const oH = originOf(sH), oG = originOf(sG), oC = originOf(sC);
  ok('三个不同来源的页面服务已就绪', oH !== oG && oG !== oC && oH !== oC, `${oH} / ${oG} / ${oC}`);

  const bH = await launch(), bG = await launch(), bC = await launch();
  const H = await newPage(bH, oH + '/index.html', 'H');
  const G = await newPage(bG, oG + '/index.html', 'G');
  const C = await newPage(bC, oC + '/index.html', 'C');
  const addr = SIGNAL.replace(/^https?:\/\//, '');

  // ===== 1. 各自本地存档与页面 =====
  console.log('--- 1. 不同打开地址各自保留本地存档 ---');
  const hs = await H.evaluate(buildFn, 'host');
  const gs = await G.evaluate(buildFn, 'guest');
  ok('房主本地来源保存了存档战舰（不沉）', !hs.sunk && hs.blocks > 0, JSON.stringify(hs));
  ok('客机本地来源保存了存档战舰（不沉）', !gs.sunk && gs.blocks > hs.blocks, JSON.stringify(gs));
  const cBefore = await C.evaluate(() => ({ saves: [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent) }));
  ok('第三个来源（新地址）初始没有船坞存档', cBefore.saves.length === 0, JSON.stringify(cBefore));

  const hMenu = await H.evaluate(() => [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent));
  ok('房主页面的主菜单能看到自己的本地存档', hMenu.includes('房主本地船'), JSON.stringify(hMenu));

  // ===== 2. 导出（单个/全部）=====
  console.log('--- 2. 导出存档 ---');
  const installDlHook = (page) => page.evaluate(() => {
    window.__dl = [];
    if (!window.__dlHooked) {
      window.__dlHooked = true;
      const orig = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (this.download && this.href && this.href.indexOf('blob:') === 0) window.__dl.push({ name: this.download, href: this.href }); else orig.call(this); };
    }
  });
  await installDlHook(H);
  await H.evaluate(() => {
    const row = [...document.querySelectorAll('#menu-saves .save-item')].find(r => r.querySelector('.save-name').textContent === '房主本地船');
    row.querySelector('[data-act=export]').click();
  });
  await sleep(250);
  const dlOne = await H.evaluate(async () => {
    const d = window.__dl[window.__dl.length - 1]; if (!d) return null;
    const txt = await (await fetch(d.href)).text();
    return { name: d.name, json: JSON.parse(txt) };
  });
  const expKeys = dlOne && dlOne.json && dlOne.json.saves ? Object.keys(dlOne.json.saves) : [];
  ok('主菜单单船导出：生成 JSON 下载且只含该存档', !!dlOne && expKeys.length === 1 && expKeys[0] === '房主本地船' && dlOne.json.saves['房主本地船'].blocks.length === hs.blocks && /房主本地船.*\.json$/.test(dlOne.name), dlOne ? dlOne.name + '|' + expKeys.join(',') : 'null');
  await H.evaluate(() => document.getElementById('btn-saves-export-all').click());
  await sleep(250);
  const dlAll = await H.evaluate(async () => {
    const d = window.__dl[window.__dl.length - 1]; if (!d) return null;
    return { name: d.name, json: JSON.parse(await (await fetch(d.href)).text()) };
  });
  ok('主菜单导出全部：包含全部存档', !!dlAll && Object.keys(dlAll.json.saves || {}).join(',') === '房主本地船' && /全部.*\.json$/.test(dlAll.name), dlAll ? dlAll.name : 'null');
  // 客机导出它的本地船，用于后面导入
  await installDlHook(G);
  await G.evaluate(() => { const s = document.getElementById('lan-ship-select'); return s; });
  const guestExport = await G.evaluate(async () => {
    const store = await import('./js/store.js?v=0.1.2');
    return store.exportData(['客机本地船']);
  });
  // 主菜单导出 UI 在客机也测一下（下载 hook）
  await G.evaluate(() => {
    const row = [...document.querySelectorAll('#menu-saves .save-item')].find(r => r.querySelector('.save-name').textContent === '客机本地船');
    row.querySelector('[data-act=export]').click();
  });
  await sleep(200);
  const gDl = await G.evaluate(() => window.__dl && window.__dl[window.__dl.length - 1] ? window.__dl[window.__dl.length - 1].name : '');
  ok('客机在自己的来源同样可以导出本地存档', /客机本地船.*\.json$/.test(gDl), gDl);

  // ===== 3. 新来源页面导入（UI）=====
  console.log('--- 3. 导入存档（主菜单 UI）---');
  tmpFile = path.join(os.tmpdir(), 'boat-saves-' + Date.now() + '.json');
  fs.writeFileSync(tmpFile, JSON.stringify(dlOne.json), 'utf-8');
  // 把上传文件直接放到隐藏 input 上
  await C.evaluate(() => { const inp = document.getElementById('saves-import-file'); inp.style.display = 'block'; });
  const inputEl = await C.$('#saves-import-file');
  await inputEl.uploadFile(tmpFile);
  await sleep(600);
  const cAfter1 = await C.evaluate(() => ({
    saves: [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent),
    msg: document.getElementById('saves-msg').textContent,
    cls: document.getElementById('saves-msg').className,
    curName: window.__app.shipData.meta && window.__app.shipData.meta.name,
  }));
  ok('导入成功后新来源的主菜单出现存档并提示', cAfter1.saves.includes('房主本地船') && cAfter1.msg.indexOf('已导入') >= 0 && cAfter1.cls.indexOf('good') >= 0, JSON.stringify(cAfter1));
  // 重复导入同一文件 → 跳过
  await C.evaluate(() => { const inp = document.getElementById('saves-import-file'); inp.value = ''; });
  await inputEl.uploadFile(tmpFile);
  await sleep(500);
  const cDup = await C.evaluate(() => ({ saves: [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent), msg: document.getElementById('saves-msg').textContent }));
  ok('重复导入相同存档：跳过且不产生副本', cDup.saves.filter(x => x === '房主本地船').length === 1 && cDup.msg.indexOf('无需重复导入') >= 0, JSON.stringify(cDup));

  // 重名不同内容 → 自动改名，不覆盖
  const tmpFile2 = path.join(os.tmpdir(), 'boat-saves2-' + Date.now() + '.json');
  const conflict = JSON.parse(JSON.stringify(dlOne.json));
  conflict.saves && (conflict.saves['房主本地船'] = { ...conflict.saves['房主本地船'], blocks: guestExport.saves['客机本地船'].blocks.map((b, i) => ({ ...b, id: i + 1 })) });
  fs.writeFileSync(tmpFile2, JSON.stringify(conflict), 'utf-8');
  await C.evaluate(() => { document.getElementById('saves-import-file').value = ''; });
  await inputEl.uploadFile(tmpFile2);
  await sleep(500);
  const cConflict = await C.evaluate(() => ({ saves: [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent), msg: document.getElementById('saves-msg').textContent }));
  ok('重名且内容不同的导入：自动改名保留原存档', cConflict.saves.includes('房主本地船') && cConflict.saves.includes('房主本地船(2)') && cConflict.saves.length === 2, JSON.stringify(cConflict));

  // 无效文件
  const badFile = path.join(os.tmpdir(), 'boat-bad-' + Date.now() + '.json');
  fs.writeFileSync(badFile, '{"hello":1}', 'utf-8');
  await C.evaluate(() => { document.getElementById('saves-import-file').value = ''; });
  await inputEl.uploadFile(badFile);
  await sleep(400);
  const cBad = await C.evaluate(() => ({ saves: [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent), msg: document.getElementById('saves-msg').textContent, cls: document.getElementById('saves-msg').className }));
  ok('无效 JSON 内容导入：给出错误提示且不新增存档', cBad.msg.indexOf('导入失败') >= 0 && cBad.cls.indexOf('bad') >= 0 && cBad.saves.length === 2, JSON.stringify(cBad));

  // 菜单行数 / 导出按钮仍在
  const cRowBtns = await C.evaluate(() => [...document.querySelectorAll('#menu-saves .save-item')].map(r => [...r.querySelectorAll('[data-act]')].map(b => b.dataset.act).join(',')));
  ok('导入后的存档行具备 导出/装填/删除 操作', cRowBtns.length === 2 && cRowBtns.every(s => s === 'export,load,del'), JSON.stringify(cRowBtns));

  // ===== 4. 跨来源：填联机服务器地址 → 各自本地存档可用 → 房间内互见 → 开战加载彼此战舰 =====
  console.log('--- 4. 跨来源联机：保留各自本地存档 ---');
  await openLanWithServer(H, addr);
  const hLan = await H.evaluate(() => ({
    apiOk: window.__app.lan.apiOk, base: window.__app.lanApi.base, saved: localStorage.getItem('boat-lan-server'),
    opts: [...document.getElementById('lan-ship-select').options].map(o => o.textContent),
    hint: document.getElementById('lan-server-hint').textContent,
    warnVis: !document.getElementById('lan-api-warn').classList.contains('hidden'),
    status: document.getElementById('lan-status').textContent,
  }));
  ok('本地来源页面填入房主地址后连上信令服务器（并记住地址）', hLan.apiOk && hLan.base === SIGNAL && hLan.saved === SIGNAL, JSON.stringify({ base: hLan.base, saved: hLan.saved, warnVis: hLan.warnVis }));
  ok('联机首页仍列出房主本地来源的船坞存档', hLan.opts.some(t => t.indexOf('房主本地船') >= 0), hLan.opts.join(' || '));
  ok('联机首页提示当前服务器与页面来源', hLan.hint.indexOf(SIGNAL) >= 0 && hLan.hint.indexOf(oH) >= 0, hLan.hint);

  const pickedH = await selectSave(H, '#lan-ship-select', '房主本地船');
  const hPickChk = await H.evaluate((n) => { const l = window.__app.lan; return !!(l && l.sd && l.sd.meta && l.sd.meta.name === '房主本地船' && l.sd.blocks.length === n); }, hs.blocks);
  ok('房主在联机首页选中本地存档出战，数据完整', pickedH && hPickChk, `blocks=${hs.blocks}`);

  await openLanWithServer(G, addr);
  const gLan = await G.evaluate(() => ({
    apiOk: window.__app.lan.apiOk, base: window.__app.lanApi.base,
    opts: [...document.getElementById('lan-ship-select').options].map(o => o.textContent),
    status: document.getElementById('lan-status').textContent,
    hostDisabled: document.getElementById('lan-btn-host').disabled,
  }));
  ok('客机在自己的本地来源页面填同一个房主地址也能连上（新地址无需打开房主页面）', gLan.apiOk && gLan.base === SIGNAL && !gLan.hostDisabled, JSON.stringify({ base: gLan.base, ok: gLan.apiOk }));
  ok('客机联机首页仍列出自己本地来源的船坞存档', gLan.opts.some(t => t.indexOf('客机本地船') >= 0), gLan.opts.join(' || '));

  // 客机用 LAN 弹窗内「导入存档」按钮导入房主导出的单船文件（模拟跨设备导入）
  const lanFile = path.join(os.tmpdir(), 'boat-lan-import-' + Date.now() + '.json');
  fs.writeFileSync(lanFile, JSON.stringify(dlOne.json), 'utf-8');
  await G.evaluate(() => { const inp = document.getElementById('lan-import-file'); inp.style.display = 'block'; });
  const gImportInp = await G.$('#lan-import-file');
  const beforeGOpts = gLan.opts.length;
  await gImportInp.uploadFile(lanFile);
  await sleep(800);
  const gAfterImp = await G.evaluate(() => ({
    opts: [...document.getElementById('lan-ship-select').options].map(o => o.textContent),
    val: document.getElementById('lan-ship-select').value,
    selText: (() => { const s = document.getElementById('lan-ship-select'); return s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent : ''; })(),
    nameTxt: document.getElementById('lan-ship-name').textContent,
    status: document.getElementById('lan-status').textContent,
    sdName: window.__app.lan && window.__app.lan.sd ? window.__app.lan.sd.meta.name : '',
    sdBlocks: window.__app.lan && window.__app.lan.sd ? window.__app.lan.sd.blocks.length : 0,
  }));
  ok('联机弹窗内导入存档：下拉新增并自动切换为出战战舰', gAfterImp.opts.length === beforeGOpts + 1 && gAfterImp.selText.indexOf('房主本地船') >= 0 && gAfterImp.sdName === '房主本地船' && gAfterImp.sdBlocks === hs.blocks && gAfterImp.status.indexOf('已切换为出战战舰') >= 0, JSON.stringify({ beforeGOpts, ...gAfterImp }));
  // 再切回客机自己的本地船
  const pickedG = await selectSave(G, '#lan-ship-select', '客机本地船');
  const gPickChk = await G.evaluate((n) => { const l = window.__app.lan; return !!(l && l.sd && l.sd.meta.name === '客机本地船' && l.sd.blocks.length === n); }, gs.blocks);
  ok('客机切回自己本地存档出战，数据完整', pickedG && gPickChk, `blocks=${gs.blocks}`);

  // 房主创建房间
  await H.evaluate(() => { document.getElementById('lan-nick').value = '房主甲'; });
  await H.click('#lan-btn-host');
  const hRoom0 = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 10000, 'H create');
  const code = hRoom0 ? hRoom0.code : '';
  ok('房主创建房间成功', !!hRoom0 && /^[A-Z0-9]{4}$/.test(code), 'code=' + code);
  // 客机输入房间码加入
  await G.evaluate(() => { document.getElementById('lan-nick').value = '客机甲'; });
  await G.evaluate((c) => { document.getElementById('lan-code-in').value = c; }, code);
  await G.click('#lan-btn-join');
  const hRoom1 = await waitRoom(H, s => s.players.length === 2 && s.players.some(p => p.name === '客机甲'), 20000, 'H guest join');
  const gRoom1 = await waitRoom(G, s => s.role === 'guest' && s.players.length === 2, 20000, 'G room');
  ok('跨来源客机通过 4 位房间码加入房间（WebRTC 直连成功）', !!hRoom1 && !!gRoom1, JSON.stringify({ h: hRoom1 && hRoom1.players, g: gRoom1 && gRoom1.players }));
  const hSeesG = hRoom1 && hRoom1.players.find(p => p.name === '客机甲');
  const gSeesH = gRoom1 && gRoom1.players.find(p => p.name === '房主甲');
  ok('房主房间里看到客机来自其本地来源的存档战舰', !!hSeesG && hSeesG.ship === `客机本地船|${gs.blocks}|ok`, hSeesG ? hSeesG.ship : 'null');
  ok('客机房间里看到房主来自其本地来源的存档战舰', !!gSeesH && gSeesH.ship === `房主本地船|${hs.blocks}|ok`, gSeesH ? gSeesH.ship : 'null');

  // 确保两队（默认自动分队后房主队0 客机队1），客机准备，房主开始
  const needTeams = await H.evaluate(() => { const r = window.__app.room; return new Set(r.players.map(p => p.team)).size; });
  ok('大厅默认已分到至少 2 支队伍', needTeams >= 2, 'teams=' + needTeams);
  await G.click('#room-ready');
  const hReady = await waitRoom(H, s => s.players.some(p => !p.host && p.ready), 8000, 'H sees guest ready');
  ok('客机准备后房主端看到已准备且可开始', !!hReady && await H.evaluate(() => !document.getElementById('room-start').disabled), '');
  await H.click('#room-start');
  const started = await waitFor(H, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 20000);
  const gStarted = await waitFor(G, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 20000);
  ok('跨来源开战：双方都进入 2 舰战斗', started && gStarted, '');
  const hBattle = await H.evaluate(() => { const b = window.__app.battle; return { role: b.netMode, blocks: b.ships.map(s => s.blocks.length), teams: b.ships.map(s => s.team), selfIdx: b.selfIndex }; });
  const gBattle = await G.evaluate(() => { const b = window.__app.battle; return { role: b.netMode, blocks: b.ships.map(s => s.blocks.length), teams: b.ships.map(s => s.team), selfIdx: b.selfIndex }; });
  ok('房主战斗中加载了双方各自的本地存档战舰（方块数一致）', hBattle.role === 'host' && hBattle.blocks[0] === hs.blocks && hBattle.blocks[1] === gs.blocks, JSON.stringify(hBattle));
  ok('客机战斗中加载了双方各自的本地存档战舰（方块数一致）', gBattle.role === 'guest' && gBattle.blocks[0] === hs.blocks && gBattle.blocks[1] === gs.blocks && gBattle.selfIdx === 1, JSON.stringify(gBattle));
  await sleep(1200);
  const alive = await waitFor(H, () => { const b = window.__app.battle; return !!(b && b.time > 0.3 && b.ships.every(s => typeof s.x === 'number')); }, 15000);
  ok('跨来源对局正常运行（物理推进，无脚本错误）', alive && errs.length === 0, 'errs=' + errs.length);

  // 清理：离开房间 / 关闭页面
  await H.evaluate(() => window.__app.leaveRoom());
  await sleep(300);
  const closedOnG = await waitFor(G, () => !window.__app.room || window.__app.room.closed === true || window.__app.state === 'result', 10000);
  ok('房主离开后客机端收到房间结束处理', closedOnG, '');

  // ===== 5. 旧地址存档跨到服务器来源：导入后可作为联机出战船（等价于直接用服务器地址打开的新玩家） =====
  console.log('--- 5. 从房主主菜单导出全部再导入新来源 ---');
  tmpFile = path.join(os.tmpdir(), 'boat-saves-all-' + Date.now() + '.json');
  fs.writeFileSync(tmpFile, JSON.stringify(dlAll.json), 'utf-8');
  const cInput = await C.$('#saves-import-file');
  await C.evaluate(() => { document.getElementById('saves-import-file').value = ''; });
  await cInput.uploadFile(tmpFile);
  await sleep(500);
  const cAll = await C.evaluate(() => ({ saves: [...document.querySelectorAll('#menu-saves .save-name')].map(x => x.textContent), msg: document.getElementById('saves-msg').textContent }));
  ok('导出全部文件包含的存档也能在另一来源导入（重名相同内容跳过）', cAll.saves.includes('房主本地船') && cAll.saves.includes('房主本地船(2)') && cAll.msg.length > 0, JSON.stringify(cAll));

  ok('全程无页面脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
} catch (e) {
  fail++; console.log('FAIL 测试异常:', e && e.stack || e);
} finally {
  for (const b of browsers) { try { await b.close(); } catch (e) { } }
  for (const s of servers) { try { s.close(); } catch (e) { } }
  for (const f of [tmpFile, path.join(os.tmpdir(), 'boat-bad-' + Date.now() + '.json')]) { try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { } }
  // 清理测试产生的临时文件
  try {
    for (const f of fs.readdirSync(os.tmpdir())) {
      if (/^boat-(saves|saves2|lan-import|bad)-\d+\.json$/.test(f)) {
        try { const st = fs.statSync(path.join(os.tmpdir(), f)); if (Date.now() - st.mtimeMs < 600000) fs.unlinkSync(path.join(os.tmpdir(), f)); } catch (e) { }
      }
    }
  } catch (e) { }
  console.log(`\n== 跨来源存档 / 联机服务器 / 导入导出: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
  process.exit(fail ? 1 : 0);
}
