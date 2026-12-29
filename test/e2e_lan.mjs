// 多人多队联机端到端测试（boat v0.1.0）
// 3 个独立浏览器（房主 + 2 名客机）经 server.py 的房间列表 / 4 位房间码加入 → 显式房间大厅（选边 / 换船 / 准备 / 自动分队）
// → 3 队混战（N 舰生成、阵位、快照同步、禁自动攻击、多客机输入互不干扰、手动开火广播、损管、观战、多队结算）
// → 同一房间再来一局（沿用连接与战舰）→ 返回房间大厅 → 离开房间；
// 另测：大厅中房主关房、2 队对抗中客机掉线（战舰退出战斗）、对局中房主离开（客机判胜且房间结束）。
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
const browsers = [];
async function launchBrowser() {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
    args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox',
      '--autoplay-policy=no-user-gesture-required'],
  });
  browsers.push(b);
  return b;
}
async function newPage(browser, tag) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on('pageerror', e => { errs.push(tag + ': ' + e.message); console.log('[pageerror ' + tag + ']', e.message); });
  page.on('console', m => { if (m.type() === 'error') console.log('[cerr ' + tag + ']', m.text().slice(0, 300)); });
  await page.goto(PAGE_URL, { waitUntil: 'load' });
  await sleep(1000);
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
}
// 轻量测试舰（10×5：2 门 127mm 舰炮 + 1 座近防炮）；给出 saveName 时另存一艘多 1 门舰炮的船坞存档战舰
async function setTestShip(page, saveName) {
  return page.evaluate(async (saveName) => {
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.0');
    const store = await import('./js/store.js?v=0.1.0');
    const gunAmmo = s => s.blocks.filter(x => x.type === 'gun').reduce((n, x) => n + (x.ammo.gun || 0), 0);
    const build = () => {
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
    const base = build();
    base.meta = { name: '联机测试舰' };
    window.__app.shipData = base;
    const st = fullStats(base);
    const out = { base: { blocks: base.blocks.length, guns: gunAmmo(base), sunk: !!st.sunk, weight: Math.round(st.weight) } };
    if (saveName) {
      const saved = base.clone();
      saved.add('gun', 0, 6, 2, { caliber: 127 }, { gun: 40 });
      saved.meta = { name: saveName };
      store.saveShip(saveName, saved);
      const st2 = fullStats(saved);
      out.saved = { name: saveName, blocks: saved.blocks.length, guns: gunAmmo(saved), sunk: !!st2.sunk, weight: Math.round(st2.weight) };
    }
    return out;
  }, saveName || null);
}
async function waitFor(page, fn, timeout = 20000, step = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn)) return true; } catch (e) { }
    await sleep(step);
  }
  return false;
}
async function waitEval(page, fn, arg = null, timeout = 20000, step = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true; } catch (e) { }
    await sleep(step);
  }
  return false;
}
const txt = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? el.textContent : ''; }, sel);
const visible = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s); if (!el) return false;
  const st = getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden' && !el.classList.contains('hidden');
}, sel);
const near = (v, t, e = 0.01) => Math.abs(v - t) <= e;

async function openLan(page) {
  await page.click('#btn-lan-battle');
  await waitFor(page, () => { const m = document.getElementById('lan-modal'); return !!m && !m.classList.contains('hidden') && document.getElementById('lan-ship-select').options.length > 0; }, 9000);
  await waitFor(page, () => !!(window.__app.lan && window.__app.lan.apiOk === true), 8000);
}
const snap = (page) => page.evaluate(() => {
  const r = window.__app.room;
  if (!r) return null;
  return {
    code: r.code, role: r.role, phase: r.phase, teamCount: r.teamCount, round: r.round, closed: !!r.closed,
    players: r.players.map(p => ({ name: p.name, team: p.team, ready: !!p.ready, host: !!p.host, ship: p.ship ? (p.ship.name + '|' + p.ship.count + '|' + (p.ship.ok ? 'ok' : 'bad')) : '' })),
  };
});
async function waitRoom(page, pred, timeout = 20000, label = '') {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await snap(page); if (last && pred(last)) return last; } catch (e) { }
    await sleep(150);
  }
  console.log('waitRoom timeout:', label, JSON.stringify(last));
  return null;
}
async function clickChip(page, rowIndex, team) {
  const done = await page.evaluate((ri, t) => {
    const rows = document.querySelectorAll('#room-players .room-player');
    const row = rows[ri]; if (!row) return false;
    const btn = row.querySelector('.tchip[data-t="' + t + '"]');
    if (!btn || btn.disabled) return false;
    btn.click(); return true;
  }, rowIndex, team);
  await sleep(350);
  return done;
}
async function clickOwnChip(page, team) {
  const done = await page.evaluate((t) => {
    const row = document.querySelector('#room-players .room-player.me');
    if (!row) return false;
    const btn = row.querySelector('.tchip[data-t="' + t + '"]');
    if (!btn || btn.disabled) return false;
    btn.click(); return true;
  }, team);
  await sleep(350);
  return done;
}
async function clickTeamCount(page, k) {
  const done = await page.evaluate((k) => {
    const btns = [...document.querySelectorAll('#room-teamcount .tcount-btn')];
    const b = btns[k - 2]; if (!b) return false; b.click(); return true;
  }, k);
  await sleep(350);
  return done;
}
async function pickShip(page, sel, saveName) {
  const val = await page.evaluate((sel, name) => {
    const s = document.querySelector(sel); if (!s) return '';
    const o = [...s.options].find(x => x.value.indexOf('save:') === 0 && decodeURIComponent(x.value.slice(5)) === name);
    return o ? o.value : '';
  }, sel, saveName);
  if (!val) return false;
  await page.select(sel, val);
  await sleep(450);
  return true;
}

const SAVE_H = '船坞重装舰', SAVE_G = '客机护卫舰';
const NAMES = ['房主甲', '客机甲', '客机乙']; // 联机战舰以玩家昵称命名
let BLK = [], BLK_AMMO = [];
const bH = await launchBrowser(), bG1 = await launchBrowser(), bG2 = await launchBrowser();
let H = null, G1 = null, G2 = null;
try {
  H = await newPage(bH, 'H'); G1 = await newPage(bG1, 'G1'); G2 = await newPage(bG2, 'G2');
  const tsH = await setTestShip(H, SAVE_H), tsG1 = await setTestShip(G1, SAVE_G), tsG2 = await setTestShip(G2, null);
  BLK = [tsH.saved.blocks, tsG1.saved.blocks, tsG2.base.blocks];
  BLK_AMMO = [tsH.saved.guns, tsG1.saved.guns, tsG2.base.guns];
  ok('轻量测试舰（含船坞存档）浮力正常', !tsH.base.sunk && !!tsH.saved && !tsH.saved.sunk && !!tsG1.saved && !tsG1.saved.sunk && !tsG2.base.sunk, JSON.stringify({ H: tsH.saved, G1: tsG1.saved, G2: tsG2.base }));

  // ===== 场景 1：创建房间 / 房间列表一键加入 / 输入房间码加入 =====
  console.log('--- 场景 1：建房与加入 ---');
  await openLan(H);
  const hHome = { status: await txt(H, '#lan-status'), warn: await visible(H, '#lan-api-warn'), hostVis: await visible(H, '#lan-btn-host'), hostDisabled: await H.evaluate(() => document.getElementById('lan-btn-host').disabled) };
  ok('联机首页：已连接信令服务器、可创建房间', hHome.status.indexOf('已连接联机服务器') >= 0 && !hHome.warn && hHome.hostVis && !hHome.hostDisabled, JSON.stringify(hHome));
  await H.evaluate(() => { document.getElementById('lan-nick').value = '房主甲'; });
  await H.click('#lan-btn-host');
  const roomH0 = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 8000, 'H create');
  const code = roomH0 ? roomH0.code : '';
  ok('创建房间：生成 4 位房间码并进入房间大厅', !!roomH0 && /^[A-Z0-9]{4}$/.test(code) && (await visible(H, '#lan-room')) && !(await visible(H, '#lan-home')), 'code=' + code);
  const tcBtns = await H.evaluate(() => [...document.querySelectorAll('#room-teamcount .tcount-btn')].map(b => b.textContent.trim()));
  const startH0 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent, vis: !document.getElementById('room-start').classList.contains('hidden') }));
  const codeEl = (await txt(H, '#room-code')).trim();
  ok('房主大厅初始状态：2~6 队按钮、房间码、开始按钮禁用并提示等待玩家', tcBtns.join(',') === '2 队,3 队,4 队,5 队,6 队' && startH0.disabled && startH0.text.indexOf('等待其他玩家') >= 0 && startH0.vis && codeEl === code, JSON.stringify({ tcBtns, startH0, codeEl }));

  // 客机 1：房间列表一键加入
  await openLan(G1);
  await G1.evaluate(() => { document.getElementById('lan-nick').value = '客机甲'; });
  let rowHit = null;
  for (let i = 0; i < 40 && !rowHit; i++) {
    rowHit = await G1.evaluate((c) => {
      const rows = [...document.querySelectorAll('#lan-room-list .lan-room-row')];
      const row = rows.find(x => { const ce = x.querySelector('.lrr-code'); return ce && ce.textContent.trim() === c; });
      return row ? { text: row.textContent.split(/\s+/).join(' ').trim() } : null;
    }, code);
    if (!rowHit) await sleep(200);
  }
  ok('客机首页房间列表显示新房（房间码 / 房主 / 人数）', !!rowHit && rowHit.text.indexOf(code) >= 0 && rowHit.text.indexOf('房主甲') >= 0 && rowHit.text.indexOf('1/8') >= 0, JSON.stringify(rowHit));
  await G1.evaluate((c) => {
    const rows = [...document.querySelectorAll('#lan-room-list .lan-room-row')];
    const row = rows.find(x => { const ce = x.querySelector('.lrr-code'); return ce && ce.textContent.trim() === c; });
    if (row) row.querySelector('button').click();
  }, code);
  const j1H = await waitRoom(H, s => s.players.length === 2 && s.players.some(p => p.name === '客机甲'), 20000, 'H sees G1');
  const j1G = await waitRoom(G1, s => s.players.length === 2 && s.players.some(p => p.name === '房主甲'), 20000, 'G1 sees room');
  ok('客机通过房间列表一键加入：双端玩家列表一致、自动分到不同队伍',
    !!j1H && !!j1G && j1H.players.map(p => p.name + ':' + p.team).join(',') === '房主甲:0,客机甲:1' && j1G.players.map(p => p.name + ':' + p.team).join(',') === '房主甲:0,客机甲:1',
    JSON.stringify({ H: j1H && j1H.players, G1: j1G && j1G.players }));
  const g1Ui = await G1.evaluate(() => ({
    code: document.getElementById('room-code').textContent, role: window.__app.room.role,
    readyVis: !document.getElementById('room-ready').classList.contains('hidden'), readyDisabled: document.getElementById('room-ready').disabled, readyText: document.getElementById('room-ready').textContent.trim(),
    startHidden: document.getElementById('room-start').classList.contains('hidden'),
    tcRo: document.getElementById('room-teamcount-ro').textContent, tcRoHidden: document.getElementById('room-teamcount-ro').classList.contains('hidden'), tcHidden: document.getElementById('room-teamcount').classList.contains('hidden'),
    rows: document.querySelectorAll('#room-players .room-player').length,
  }));
  ok('客机房间大厅：显示房间码 / 准备按钮 / 只读队伍数 / 2 名玩家',
    g1Ui.role === 'guest' && g1Ui.code === code && g1Ui.readyVis && !g1Ui.readyDisabled && g1Ui.readyText === '准备' && g1Ui.startHidden && g1Ui.tcRo === '2 队' && !g1Ui.tcRoHidden && g1Ui.tcHidden && g1Ui.rows === 2,
    JSON.stringify(g1Ui));
  const hSt1 = { status: await txt(H, '#room-status'), hint: await txt(H, '#room-start') };
  ok('房主大厅：提示玩家加入并等待其准备', hSt1.status.indexOf('客机甲 加入了房间') >= 0 && hSt1.hint.indexOf('等待 客机甲 准备') >= 0, JSON.stringify(hSt1));

  // 客机 2：输入 4 位房间码（小写自动转大写 + 回车）加入
  await openLan(G2);
  await G2.evaluate(() => { document.getElementById('lan-nick').value = '客机乙'; });
  await G2.click('#lan-code-in');
  await G2.type('#lan-code-in', code.toLowerCase());
  const typedVal = await G2.evaluate(() => document.getElementById('lan-code-in').value);
  await G2.keyboard.press('Enter');
  const j2H = await waitRoom(H, s => s.players.length === 3 && s.players.some(p => p.name === '客机乙'), 20000, 'H sees G2');
  const j2G1 = await waitRoom(G1, s => s.players.length === 3 && s.players.some(p => p.name === '客机乙'), 15000, 'G1 sees G2');
  const j2G2 = await waitRoom(G2, s => s.players.length === 3, 20000, 'G2 sees room');
  ok('房间码输入自动转大写，回车加入房间', typedVal === code, 'typed=' + typedVal + ' code=' + code);
  ok('第 3 名玩家加入：三端列表一致，自动分到人数较少的队伍（红 2 / 蓝 1）',
    !!j2H && !!j2G1 && !!j2G2 && j2H.players.map(p => p.name + ':' + p.team).join(',') === '房主甲:0,客机甲:1,客机乙:0' && j2G1.players.map(p => p.name + ':' + p.team).join(',') === '房主甲:0,客机甲:1,客机乙:0' && j2G2.players.map(p => p.name + ':' + p.team).join(',') === '房主甲:0,客机甲:1,客机乙:0',
    JSON.stringify({ H: j2H && j2H.players, G1: j2G1 && j2G1.players, G2: j2G2 && j2G2.players }));
  const g2Ui = await G2.evaluate(() => ({
    rows: document.querySelectorAll('#room-players .room-player').length,
    chips: [...document.querySelectorAll('#room-players .room-player')].map(r => r.querySelectorAll('.tchip').length),
    myChipsEnabled: [...document.querySelectorAll('#room-players .room-player.me .tchip')].every(b => !b.disabled),
    otherChipsDisabled: [...document.querySelectorAll('#room-players .room-player:not(.me) .tchip')].every(b => b.disabled),
    meRow: !!document.querySelector('#room-players .room-player.me'),
  }));
  ok('客机大厅：仅自己的选边按钮可点，每行显示 2 个队伍按钮', g2Ui.rows === 3 && g2Ui.chips.join(',') === '2,2,2' && g2Ui.myChipsEnabled && g2Ui.otherChipsDisabled && g2Ui.meRow, JSON.stringify(g2Ui));

  // ===== 场景 1b：选边（2→3 队、客机自选、房主调整他人队伍）=====
  console.log('--- 场景 1b：选边 ---');
  await clickTeamCount(H, 3);
  const r3H = await waitRoom(H, s => s.teamCount === 3, 8000, 'H 3 teams');
  const r3G1 = await waitRoom(G1, s => s.teamCount === 3, 8000, 'G1 3 teams');
  const r3G2 = await waitRoom(G2, s => s.teamCount === 3, 8000, 'G2 3 teams');
  const chips3 = await G2.evaluate(() => ({
    chips: [...document.querySelectorAll('#room-players .room-player')].map(r => r.querySelectorAll('.tchip').length),
    ro: document.getElementById('room-teamcount-ro').textContent,
    roHidden: document.getElementById('room-teamcount-ro').classList.contains('hidden'),
    tcsHidden: document.getElementById('room-teamcount').classList.contains('hidden'),
    abHidden: document.getElementById('room-autobalance').classList.contains('hidden'),
  }));
  ok('房主切换为 3 队：三端同步，客机显示只读「3 队」、每人 3 个选边按钮，原有队伍保持不变',
    !!r3H && !!r3G1 && !!r3G2 && chips3.chips.join(',') === '3,3,3' && chips3.ro === '3 队' && !chips3.roHidden && chips3.tcsHidden && chips3.abHidden && r3H.players.map(p => p.team).join(',') === '0,1,0',
    JSON.stringify({ chips3, teams: r3H && r3H.players.map(p => p.name + ':' + p.team) }));
  const ownPick = await clickOwnChip(G2, 2);
  const p1H = await waitRoom(H, s => s.players[2].team === 2, 8000, 'H G2->2');
  const p1G1 = await waitRoom(G1, s => s.players[2].team === 2, 8000, 'G1 G2->2');
  const p1G2 = await waitRoom(G2, s => s.players[2].team === 2, 8000, 'G2 G2->2');
  ok('客机点击自己的队伍按钮选边（黄方）：三端同步', ownPick && !!p1H && !!p1G1 && !!p1G2 && p1H.players.map(p => p.team).join(',') === '0,1,2', JSON.stringify(p1H && p1H.players.map(p => p.name + ':' + p.team)));
  const hostMove = await clickChip(H, 2, 1);
  const p2 = await waitRoom(G2, s => s.players[2].team === 1, 8000, 'G2->1 by host');
  const p2G1 = await waitRoom(G1, s => s.players[2].team === 1, 8000, 'G1 sees G2->1');
  ok('房主可调整其他玩家的队伍（把客机乙移到蓝方）：客机端同步', hostMove && !!p2 && !!p2G1 && p2.players.map(p => p.team).join(',') === '0,1,1', JSON.stringify(p2 && p2.players.map(p => p.name + ':' + p.team)));
  await clickOwnChip(G2, 2);
  const p3 = await waitRoom(H, s => s.players[2].team === 2, 8000, 'G2 back to 2');
  ok('客机再次自选黄方：恢复 3 队各 1 人', !!p3 && p3.players.map(p => p.team).join(',') === '0,1,2', JSON.stringify(p3 && p3.players.map(p => p.team)));

  // ===== 场景 1c：大厅内更换船坞存档战舰 =====
  console.log('--- 场景 1c：大厅换船 ---');
  const hPick = await pickShip(H, '#room-ship-select', SAVE_H);
  const sh1 = await waitRoom(H, s => s.players[0].ship === SAVE_H + '|' + tsH.saved.blocks + '|ok', 8000, 'H own ship');
  const sh1G1 = await waitRoom(G1, s => s.players[0].ship === SAVE_H + '|' + tsH.saved.blocks + '|ok', 8000, 'G1 sees H ship');
  const sh1G2 = await waitRoom(G2, s => s.players[0].ship === SAVE_H + '|' + tsH.saved.blocks + '|ok', 8000, 'G2 sees H ship');
  const hSum = await txt(H, '#room-ship-name');
  const hSelOpt = await H.evaluate(() => { const s = document.getElementById('room-ship-select'); return s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent : ''; });
  ok('房主在大厅更换为船坞存档战舰：房间广播舰名/方块数，摘要显示可出战',
    hPick && !!sh1 && !!sh1G1 && !!sh1G2 && hSum.indexOf(SAVE_H) >= 0 && hSum.indexOf(tsH.saved.blocks + ' 方块') >= 0 && hSum.indexOf('可出战') >= 0 && hSelOpt.indexOf(SAVE_H) >= 0,
    JSON.stringify({ ship: sh1 && sh1.players[0].ship, hSum, hSelOpt }));
  const g1Pick = await pickShip(G1, '#room-ship-select', SAVE_G);
  const sh2H = await waitRoom(H, s => s.players[1].ship === SAVE_G + '|' + tsG1.saved.blocks + '|ok', 8000, 'H sees G1 ship');
  const sh2G2 = await waitRoom(G2, s => s.players[1].ship === SAVE_G + '|' + tsG1.saved.blocks + '|ok', 8000, 'G2 sees G1 ship');
  const g1Own = await G1.evaluate(() => ({
    mySdName: window.__app.room.mySd && window.__app.room.mySd.meta && window.__app.room.mySd.meta.name,
    mySdBlocks: window.__app.room.mySd ? window.__app.room.mySd.blocks.length : 0,
    sel: (() => { const s = document.getElementById('room-ship-select'); return s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent : ''; })(),
    sum: document.getElementById('room-ship-name').textContent,
  }));
  ok('客机在大厅更换为船坞存档战舰：主机校验并广播，客机本地 mySd 同步',
    g1Pick && !!sh2H && !!sh2G2 && g1Own.mySdName === SAVE_G && g1Own.mySdBlocks === tsG1.saved.blocks && g1Own.sel.indexOf(SAVE_G) >= 0 && g1Own.sum.indexOf(SAVE_G) >= 0,
    JSON.stringify({ H: sh2H && sh2H.players[1].ship, g1Own }));

  // ===== 场景 1d：准备 / 改队伍重置准备 / 开始条件 =====
  console.log('--- 场景 1d：准备 ---');
  await G2.click('#room-ready');
  const rdy1 = await waitRoom(H, s => s.players[2].ready === true, 8000, 'G2 ready');
  const hStart1 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent }));
  const g2RdyTxt = await G2.evaluate(() => document.getElementById('room-ready').textContent.trim());
  ok('客机点「准备」：房主看到已准备、开始按钮仍禁用并提示等待客机甲；客机按钮变为「取消准备」',
    !!rdy1 && hStart1.disabled && hStart1.text.indexOf('等待 客机甲 准备') >= 0 && g2RdyTxt === '取消准备', JSON.stringify({ hStart1, g2RdyTxt }));
  await clickChip(H, 2, 0);
  const moved = await waitRoom(G2, s => s.players[2].team === 0 && s.players[2].ready === false, 8000, 'G2 moved reset ready');
  const g2AfterMove = await G2.evaluate(() => ({ readyTxt: document.getElementById('room-ready').textContent.trim(), readyDisabled: document.getElementById('room-ready').disabled }));
  ok('房主改队伍会取消该玩家准备状态（客机端同步显示「准备」）', !!moved && g2AfterMove.readyTxt === '准备' && !g2AfterMove.readyDisabled, JSON.stringify({ players: moved && moved.players, g2AfterMove }));
  await clickOwnChip(G2, 2);
  const back2 = await waitRoom(H, s => s.players[2].team === 2, 8000, 'G2 back 2');
  await G2.click('#room-ready');
  await waitRoom(H, s => s.players[2].ready === true, 8000, 'G2 ready again');
  await G1.click('#room-ready');
  const allRdy = await waitRoom(H, s => s.players[1].ready && s.players[2].ready, 8000, 'all ready');
  const g1RdyTxt = await G1.evaluate(() => document.getElementById('room-ready').textContent.trim());
  const hStart2 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('全员准备且至少 2 支队伍有人：房主开始按钮可用（⚔ 开始战斗）', !!back2 && !!allRdy && g1RdyTxt === '取消准备' && !hStart2.disabled && hStart2.text.indexOf('开始战斗') >= 0, JSON.stringify({ hStart2, g1RdyTxt }));

  // ===== 场景 1e：开始 3 人 3 队混战 =====
  console.log('--- 场景 1e：开始 3 队战斗 ---');
  await H.click('#room-start');
  const battleReady = page => waitFor(page, () => { const a = window.__app, b = a.battle; return a.state === 'battle' && !!(b && b.netMode && b.active && b.ships.length === 3 && a.room && a.room.phase === 'battle'); }, 30000);
  const stH = await battleReady(H), stG1 = await battleReady(G1), stG2 = await battleReady(G2);
  ok('房主点击开始：三端进入 3 人 3 队联机战斗', stH && stG1 && stG2, JSON.stringify({ stH, stG1, stG2 }));
  const binfo = page => page.evaluate(() => {
    const a = window.__app, b = a.battle;
    return {
      role: b.netMode, n: b.ships.length, selfIdx: b.selfIndex, playerIsSelf: b.player === b.ships[b.selfIndex],
      teams: b.ships.map(s => s.team), names: b.ships.map(s => s.name), blocks: b.ships.map(s => s.blocks.length),
      pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1), +s.heading.toFixed(3)]),
      hv: document.getElementById('hud-version').textContent,
      modalHidden: document.getElementById('lan-modal').classList.contains('hidden'),
      round: a.room.round, phase: a.room.phase, guestShips: b.netHost ? b.netHost.peers.map(p => p.idx) : null,
    };
  });
  const biH = await binfo(H), biG1 = await binfo(G1), biG2 = await binfo(G2);
  ok('三端按同一 roster 顺序生成 3 艘战舰（队伍 / 舰名 / 方块数一致，主机 2 个客机输入源）',
    biH.n === 3 && biG1.n === 3 && biG2.n === 3 && [biH, biG1, biG2].every(b => b.teams.join(',') === '0,1,2' && b.names.join('|') === NAMES.join('|') && b.blocks.join(',') === BLK.join(',')) && biH.guestShips.join(',') === '1,2',
    JSON.stringify([biH, biG1, biG2].map(b => ({ teams: b.teams, names: b.names, blocks: b.blocks, guestShips: b.guestShips }))));
  ok('三端各自绑定自己的战舰（selfIndex 0/1/2），HUD 显示联机主机 / 客机，房间弹窗已隐藏',
    biH.role === 'host' && biH.selfIdx === 0 && biH.playerIsSelf && biH.hv.indexOf('联机主机') >= 0 &&
    biG1.role === 'guest' && biG1.selfIdx === 1 && biG1.playerIsSelf && biG1.hv.indexOf('联机客机') >= 0 &&
    biG2.role === 'guest' && biG2.selfIdx === 2 && biG2.playerIsSelf && biG2.hv.indexOf('联机客机') >= 0 && biH.modalHidden && biG1.modalHidden && biG2.modalHidden && biH.round === 1 && biH.phase === 'battle',
    JSON.stringify([biH, biG1, biG2].map(b => ({ role: b.role, selfIdx: b.selfIdx, hv: b.hv, modalHidden: b.modalHidden }))));
  const pos3Ok = arr => near(arr[0][0], -430, 0.5) && near(arr[0][1], 0, 0.5) && near(arr[0][2], 0, 0.01)
    && near(arr[1][0], 215, 0.5) && near(arr[1][1], -372.4, 0.5) && near(arr[1][2], -2.0944, 0.01)
    && near(arr[2][0], 215, 0.5) && near(arr[2][1], 372.4, 0.5) && near(arr[2][2], 2.0944, 0.01);
  ok('3 队出生阵位：各队沿圆周均匀分布（红 -X、蓝 5π/3、黄 π/3），船头朝向圆心', pos3Ok(biH.pos) && pos3Ok(biG1.pos) && pos3Ok(biG2.pos), JSON.stringify({ H: biH.pos, G2: biG2.pos }));

  const syncG1 = await waitFor(G1, () => { const k = window.__app.battle.netGuest.kf; return !!(k[0] && k[0].cur && k[1] && k[1].cur && k[2] && k[2].cur); }, 12000);
  const syncG2 = await waitFor(G2, () => { const k = window.__app.battle.netGuest.kf; return !!(k[0] && k[0].cur && k[1] && k[1].cur && k[2] && k[2].cur); }, 12000);
  await sleep(1600);
  const syncA = await G2.evaluate(() => { const b = window.__app.battle; return { pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1)]), t: b.time, rtt: b.netGuest.rtt, kfT: b.netGuest.kf[2].cur.t }; });
  await sleep(700);
  const syncB = await G2.evaluate(() => { const b = window.__app.battle; return { t: b.time, kfT: b.netGuest.kf[2].cur.t }; });
  const syncH = await H.evaluate(() => { const b = window.__app.battle; return { pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1)]), t: b.time }; });
  const posClose = syncA.pos.every((p, i) => Math.abs(p[0] - syncH.pos[i][0]) < 5 && Math.abs(p[1] - syncH.pos[i][1]) < 5);
  ok('客机收到主机快照：3 艘战舰阵位一致、时间持续推进且与主机基本一致', syncG1 && syncG2 && posClose && syncA.t > 0.1 && syncB.t > syncA.t + 0.05 && syncB.kfT > 0 && Math.abs(syncA.t - syncH.t) < 2.5, JSON.stringify({ syncA, syncB, syncH }));
  const obj = { H: await txt(H, '#hud-objective'), G1: await txt(G1, '#hud-objective'), G2: await txt(G2, '#hud-objective') };
  const objOk = s => s.indexOf('联机') >= 0 && s.indexOf('3 队混战') >= 0 && s.indexOf('红方 1/1') >= 0 && s.indexOf('蓝方 1/1') >= 0 && s.indexOf('黄方 1/1') >= 0;
  ok('HUD 目标栏显示多队混战与各队存活数', objOk(obj.H) && objOk(obj.G1) && objOk(obj.G2), JSON.stringify(obj));

  const autoH = await H.evaluate(() => {
    const b = window.__app.battle;
    for (let i = 0; i < 180; i++) b.fixedUpdate(1 / 60);
    const gunAmmo = s => s.blocks.filter(x => x.type === 'gun').reduce((n, x) => n + x.ammo, 0);
    const slots = [...document.querySelectorAll('#weapon-bar .wslot')].map(el => { const a = el.querySelector('.wauto'); return { txt: a ? a.textContent : '', cls: a ? a.className : '', btn: !!el.querySelector('button.wauto') }; });
    const firing = b.ships.some(s => [...s.gunControl.values()].some(g => g.firing));
    return { ammo: b.ships.map(gunAmmo), shots: b.stats.shots, firing, slots, netMode: b.netMode, shells: b.weapons.list.filter(w => w.kind === 'shell').length };
  });
  const slotsG2 = await G2.evaluate(() => [...document.querySelectorAll('#weapon-bar .wslot')].map(el => { const a = el.querySelector('.wauto'); return { txt: a ? a.textContent : '', cls: a ? a.className : '', btn: !!el.querySelector('button.wauto') }; }));
  ok('联机对局禁用自动攻击：3s 内 3 艘战舰舰炮均未自动开火（弹药不变、无炮弹、无开火状态）',
    autoH.ammo.join(',') === BLK_AMMO.join(',') && autoH.shots === 0 && !autoH.firing && autoH.shells === 0 && autoH.netMode === 'host',
    JSON.stringify({ ammo: autoH.ammo, expect: BLK_AMMO, shots: autoH.shots, firing: autoH.firing, shells: autoH.shells }));
  const isStaticTag = (sl, t, c) => sl.txt === t && sl.cls.indexOf('static') >= 0 && sl.cls.indexOf(c) >= 0 && !sl.btn;
  ok('武器栏静态标签：进攻武器显示「手动」、近防炮显示「自动」（无自动开关按钮）',
    autoH.slots.length === 4 && autoH.slots.filter(s => isStaticTag(s, '手动', 'off')).length === 3 && autoH.slots.filter(s => isStaticTag(s, '自动', 'on')).length === 1 &&
    slotsG2.length === 3 && slotsG2.filter(s => isStaticTag(s, '手动', 'off')).length === 2 && slotsG2.filter(s => isStaticTag(s, '自动', 'on')).length === 1,
    JSON.stringify({ H: autoH.slots, G2: slotsG2 }));

  // ---- 多客机输入互不干扰 ----
  await G1.keyboard.down('KeyW');
  let d1 = null;
  for (let i = 0; i < 50; i++) {
    await sleep(300);
    d1 = await H.evaluate(() => { const b = window.__app.battle; return { th: b.ships[1].throttle, sp: b.ships[1].speed, th2: b.ships[2].throttle, th0: b.ships[0].throttle, t: +b.time.toFixed(2) }; });
    if (d1.th > 0.3 && d1.sp > 0.3) break;
  }
  await G1.keyboard.up('KeyW');
  ok('客机甲按 W → 房主主机驱动其战舰（油门 / 航速），不影响客机乙与房主战舰', d1.th > 0.3 && d1.sp > 0.3 && Math.abs(d1.th2) < 0.08 && Math.abs(d1.th0) < 0.08, JSON.stringify(d1));
  await G2.keyboard.down('KeyW');
  let d2 = null;
  for (let i = 0; i < 50; i++) {
    await sleep(300);
    d2 = await H.evaluate(() => { const b = window.__app.battle; return { th: b.ships[2].throttle, sp: b.ships[2].speed }; });
    if (d2.th > 0.3 && d2.sp > 0.3) break;
  }
  await G2.keyboard.up('KeyW');
  ok('客机乙按 W → 主机独立驱动其战舰（多客机输入互不干扰）', d2.th > 0.3 && d2.sp > 0.3, JSON.stringify(d2));
  const loc1 = await G1.evaluate(() => { const p = window.__app.battle.player; return { th: p.throttle, sp: p.speed }; });
  const loc2 = await G2.evaluate(() => { const p = window.__app.battle.player; return { th: p.throttle, sp: p.speed }; });
  ok('两位客机本地快照均回显各自运动', loc1.th > 0.2 && loc1.sp > 0.2 && loc2.th > 0.2 && loc2.sp > 0.2, JSON.stringify({ loc1, loc2 }));
  const hd0 = await H.evaluate(() => window.__app.battle.ships[1].heading);
  // 无头软件渲染下主机模拟时间推进较慢：按住 A 轮询等待舵效建立
  await G1.keyboard.down('KeyA');
  let turn1 = null;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    turn1 = await H.evaluate(() => { const s = window.__app.battle.ships[1]; return { h: s.heading, tr: s.turnRate }; });
    if (Math.abs(turn1.h - hd0) > 0.03 || Math.abs(turn1.tr) > 0.02) break;
  }
  await G1.keyboard.up('KeyA');
  ok('客机甲转向输入生效', !!turn1 && (Math.abs(turn1.h - hd0) > 0.03 || Math.abs(turn1.tr) > 0.02), JSON.stringify({ hd0, turn1 }));

  // ---- 客机手动开火 → 主机权威生成炮弹 → 广播给所有客机 ----
  await G1.evaluate(() => { window.__app.battle.player.throttle = 0; });
  const wInfo = await G1.evaluate(() => {
    const b = window.__app.battle; const list = b.controllableWeapons();
    if (!list.length) return { n: 0 };
    const w = list.find(x => x.type === 'gun') || list[0];
    b.enterFP(w); b.setFiring(true);
    return { n: list.length, type: w.type, id: w.id };
  });
  if (wInfo.n > 0 && wInfo.type === 'gun') {
    let hostFired = false, g1Saw = 0, g2Saw = 0;
    for (let i = 0; i < 50; i++) {
      await sleep(150);
      const fh = await H.evaluate(() => { const b = window.__app.battle; const s = b.ships[1]; const ammo = s.blocks.filter(x => x.type === 'gun').reduce((n, x) => n + x.ammo, 0); return { ammo, shells: b.weapons.list.filter(w => w.kind === 'shell' && w.owner === s).length }; });
      if (fh.ammo < tsG1.saved.guns || fh.shells > 0) hostFired = true;
      const s1 = await G1.evaluate(() => window.__app.battle.weapons.list.filter(w => w.net).length);
      const s2 = await G2.evaluate(() => window.__app.battle.weapons.list.filter(w => w.net).length);
      if (s1 > g1Saw) g1Saw = s1;
      if (s2 > g2Saw) g2Saw = s2;
      if (hostFired && g1Saw > 0 && g2Saw > 0) break;
    }
    ok('客机甲手动开火 → 主机权威生成炮弹', hostFired);
    ok('武器快照广播给所有客机并渲染（另一名客机同样看到炮弹）', g1Saw > 0 && g2Saw > 0, 'G1=' + g1Saw + ' G2=' + g2Saw);
    await G1.evaluate(() => { const b = window.__app.battle; b.setFiring(false); b.exitFP(true); });
  } else {
    ok('客机甲手动开火 → 主机权威生成炮弹', false, '没有可控舰炮');
    ok('武器快照广播给所有客机并渲染（另一名客机同样看到炮弹）', false, 'skip');
  }

  // ---- 客机损管回执 ----
  await H.evaluate(() => { const s = window.__app.battle.ships[1]; const b = s.blocks.find(x => x.alive && x.type === 'wood') || s.blocks.find(x => x.alive); b.alive = false; b.hp = 0; s.lostCells++; });
  await sleep(500);
  await G1.evaluate(() => { const b = window.__app.battle; b.player._repairCd = 0; b.playerRepair(); });
  const repOk = await waitEval(G1, () => window.__app.battle && window.__app.battle.stats.repairs > 0, null, 6000);
  const repInfo = await G1.evaluate(() => ({ repairs: window.__app.battle ? window.__app.battle.stats.repairs : -1 }));
  ok('客机甲损管指令到达主机并收到回执', repOk && repInfo.repairs > 0, JSON.stringify(repInfo));

  // ---- 观战：客机乙战舰被击沉，本舰沉没但战斗继续 → 进入观战 ----
  await H.evaluate(() => { const s = window.__app.battle.ships[2]; s.status = 'dead'; s.alive = false; s.sinking = false; });
  const specOk = await waitEval(G2, () => { const b = window.__app.battle; return !!(b && b.spectate && b.spectate !== b.player && b.spectate.status === 'ok'); }, null, 8000);
  await sleep(700);
  const specInfo = await G2.evaluate(() => { const a = window.__app, b = a.battle; return { state: a.state, spec: b.spectate ? b.spectate.name : '', specTeam: b.spectate ? b.spectate.team : -1, playerSt: b.player.status, obj: document.getElementById('hud-objective').textContent, fp: !!b.fp }; });
  const noSpec = { H: await H.evaluate(() => ({ state: window.__app.state, spec: !!(window.__app.battle && window.__app.battle.spectate) })), G1: await G1.evaluate(() => ({ state: window.__app.state, spec: !!(window.__app.battle && window.__app.battle.spectate) })) };
  ok('客机乙战舰被击沉：进入观战（跟随存活战舰，不立即结算），HUD 显示「观战：舰名」',
    specOk && specInfo.state === 'battle' && specInfo.playerSt === 'dead' && specInfo.spec === '房主甲' && specInfo.specTeam === 0 && specInfo.obj.indexOf('观战：房主甲') >= 0 && specInfo.obj.indexOf('黄方 0/1') >= 0 && specInfo.fp === false,
    JSON.stringify(specInfo));
  ok('其他玩家（房主与客机甲）不受影响、未进入观战', noSpec.H.state === 'battle' && !noSpec.H.spec && noSpec.G1.state === 'battle' && !noSpec.G1.spec, JSON.stringify(noSpec));

  // ---- 3 队混战结算：蓝方也被击沉 → 红方获胜；同队玩家共享胜利 ----
  console.log('--- 场景 1f：3 队结算 ---');
  for (const pg of [H, G1, G2]) await pg.evaluate(() => { window.__b1 = window.__app.battle; });
  await H.evaluate(() => {
    window.__sess = {}; for (const [k, v] of window.__app.room.peers) window.__sess[k] = v.session;
    const s = window.__app.battle.ships[1]; s.status = 'dead'; s.alive = false; s.sinking = false;
  });
  const resH = await waitFor(H, () => window.__app.state === 'result', 45000, 200);
  const resG1 = await waitFor(G1, () => window.__app.state === 'result', 45000, 200);
  const resG2 = await waitFor(G2, () => window.__app.state === 'result', 45000, 200);
  ok('3 队混战分出胜负：三端进入结算屏', resH && resG1 && resG2, JSON.stringify({ resH, resG1, resG2 }));
  const rInfo = page => page.evaluate(() => {
    const again = document.getElementById('btn-result-again'), roomBtn = document.getElementById('btn-result-room'), net = document.getElementById('result-net');
    return {
      state: window.__app.state, title: document.getElementById('result-title').textContent, cls: document.querySelector('.result-card').className,
      sub: document.getElementById('result-sub').textContent, netShown: getComputedStyle(net).display !== 'none', netText: net.textContent,
      againShown: getComputedStyle(again).display !== 'none', againDisabled: again.disabled, againText: again.textContent.trim(),
      roomShown: getComputedStyle(roomBtn).display !== 'none', roomText: roomBtn.textContent.trim(),
      modalHidden: document.getElementById('lan-modal').classList.contains('hidden'),
    };
  });
  const riH = await rInfo(H), riG1 = await rInfo(G1), riG2 = await rInfo(G2);
  const netCommon = t => t.indexOf(code) >= 0 && t.indexOf('3 队') >= 0 && t.indexOf('第 1 局') >= 0 && t.indexOf('房主甲') >= 0 && t.indexOf('客机甲') >= 0 && t.indexOf('客机乙') >= 0 && t.indexOf('红方') >= 0 && t.indexOf('蓝方') >= 0 && t.indexOf('黄方') >= 0;
  ok('房主结算屏：红方（队伍）获胜，显示房间码 / 队伍 / 各玩家准备状态 / 再来一局 / 返回房间大厅提示',
    riH.cls.indexOf('win') >= 0 && riH.title === '胜利' && riH.sub.indexOf('你的队伍（红方）获胜') >= 0 && riH.netShown && netCommon(riH.netText) && riH.netText.indexOf('未准备') >= 0 && riH.netText.indexOf('再来一局') >= 0 && riH.roomShown && riH.roomText === '返回房间大厅' && riH.againShown && !riH.againDisabled && riH.againText === '再来一局' && riH.modalHidden,
    JSON.stringify(riH));
  ok('客机甲结算屏：蓝方战败，显示被红方击败原因与房间玩家列表',
    riG1.cls.indexOf('lose') >= 0 && riG1.title === '战败' && riG1.sub.indexOf('红方获胜') >= 0 && riG1.sub.indexOf('你的队伍已被击沉') >= 0 && riG1.netShown && netCommon(riG1.netText) && riG1.netText.indexOf('客机甲（你）') >= 0 && riG1.roomShown && riG1.roomText === '返回房间大厅' && riG1.againShown && !riG1.againDisabled && riG1.againText === '再来一局',
    JSON.stringify(riG1));
  ok('客机乙结算屏：黄方战败，显示被红方击败原因与房间玩家列表',
    riG2.cls.indexOf('lose') >= 0 && riG2.title === '战败' && riG2.sub.indexOf('红方获胜') >= 0 && riG2.sub.indexOf('你的队伍已被击沉') >= 0 && riG2.netShown && netCommon(riG2.netText) && riG2.netText.indexOf('客机乙（你）') >= 0 && riG2.roomShown && riG2.againShown && !riG2.againDisabled && riG2.againText === '再来一局',
    JSON.stringify(riG2));
  const rs = { H: await snap(H), G1: await snap(G1), G2: await snap(G2) };
  ok('结算阶段房间状态：phase=result、第 1 局、三端全员准备已重置',
    !!rs.H && rs.H.phase === 'result' && rs.H.round === 1 && rs.H.players.every(p => !p.ready) && !!rs.G1 && rs.G1.phase === 'result' && rs.G1.players.length === 3 && !!rs.G2 && rs.G2.phase === 'result',
    JSON.stringify({ H: rs.H, G1: rs.G1 && rs.G1.phase, G2: rs.G2 && rs.G2.phase }));

  // ===== 场景 1g：同一房间「再来一局」（沿用连接与战舰）=====
  console.log('--- 场景 1g：再来一局 ---');
  await G1.click('#btn-result-again');
  const g1ReadyBtn = await waitEval(G1, () => { const b = document.getElementById('btn-result-again'); return b.disabled && b.textContent.indexOf('已准备') >= 0; }, null, 5000);
  const hSeeG1 = await waitRoom(H, s => s.players[1].ready === true && s.players[2].ready === false, 8000, 'H sees G1 ready');
  const hAfterG1 = await H.evaluate(() => { const b = document.getElementById('btn-result-again'); return { disabled: b.disabled, text: b.textContent.trim() }; });
  ok('结算屏「再来一局」：客机甲先准备 → 按钮禁用并提示已准备，房主端看到其已准备，房主仍可点',
    g1ReadyBtn && !!hSeeG1 && !hAfterG1.disabled && hAfterG1.text === '再来一局', JSON.stringify({ g1ReadyBtn, hAfterG1, players: hSeeG1 && hSeeG1.players }));
  await G2.click('#btn-result-again');
  const hSeeBoth = await waitRoom(H, s => s.players[1].ready && s.players[2].ready, 8000, 'both guests ready');
  await H.click('#btn-result-again');
  const condR2 = () => { const a = window.__app, b = a.battle; return a.state === 'battle' && a.room.round === 2 && !!b && b !== window.__b1 && b.active && b.ships.length === 3; };
  const r2H = await waitEval(H, condR2, null, 45000);
  const r2G1 = await waitEval(G1, condR2, null, 45000);
  const r2G2 = await waitEval(G2, condR2, null, 45000);
  ok('全员点「再来一局」后房主自动开始第 2 局（同一房间、三端同时进入新对局）', !!hSeeBoth && r2H && r2G1 && r2G2, JSON.stringify({ hSeeBoth: !!hSeeBoth, r2H, r2G1, r2G2 }));
  if (r2H && r2G1 && r2G2) {
    const sync2a = await waitFor(G1, () => { const k = window.__app.battle.netGuest.kf; return !!(k[0] && k[0].cur && k[1] && k[1].cur && k[2] && k[2].cur); }, 12000);
    const sync2b = await waitFor(G2, () => { const k = window.__app.battle.netGuest.kf; return !!(k[0] && k[0].cur && k[1] && k[1].cur && k[2] && k[2].cur); }, 12000);
    await sleep(1300);
    const i2H = await H.evaluate(() => {
      const a = window.__app, b = a.battle; const gun = s => s.blocks.filter(x => x.type === 'gun').reduce((n, x) => n + x.ammo, 0);
      const peers = [...a.room.peers.values()];
      return {
        round: a.room.round, phase: a.room.phase, peers: b.netHost.peers.length,
        sameSessions: peers.length === 2 && peers.every(p => p.session === window.__sess[p.cid] && p.session.open),
        ammo: b.ships.map(gun), names: b.ships.map(s => s.name), blocks: b.ships.map(s => s.blocks.length),
        alive: b.ships.map(s => s.status), fresh: b.ships.every(s => s.blocks.every(x => x.alive)),
        pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1)]),
      };
    });
    const i2G1 = await G1.evaluate(() => { const a = window.__app, b = a.battle; return { round: a.room.round, names: b.ships.map(s => s.name), blocks: b.ships.map(s => s.blocks.length), selfIdx: b.selfIndex, playerIsSelf: b.player === b.ships[b.selfIndex], pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1)]), t: b.time, modalHidden: document.getElementById('lan-modal').classList.contains('hidden') }; });
    const i2G2 = await G2.evaluate(() => { const a = window.__app, b = a.battle; const gun = s => s.blocks.filter(x => x.type === 'gun').reduce((n, x) => n + x.ammo, 0); return { round: a.room.round, names: b.ships.map(s => s.name), blocks: b.ships.map(s => s.blocks.length), selfIdx: b.selfIndex, ammo: b.ships.map(gun), pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1)]), modalHidden: document.getElementById('lan-modal').classList.contains('hidden') }; });
    ok('第 2 局沿用同一批 WebRTC 连接（未重连）、房间处于 battle 且为第 2 局',
      i2H.peers === 2 && i2H.sameSessions && i2H.round === 2 && i2H.phase === 'battle' && i2G1.round === 2 && i2G2.round === 2 && i2G1.modalHidden && i2G2.modalHidden,
      JSON.stringify({ peers: i2H.peers, sameSessions: i2H.sameSessions, round: i2H.round, phase: i2H.phase }));
    ok('第 2 局沿用房间内所选战舰（含船坞存档战舰），战舰满状态、弹药复位',
      i2H.names.join('|') === NAMES.join('|') && i2H.blocks.join(',') === BLK.join(',') && i2H.ammo.join(',') === BLK_AMMO.join(',') && i2H.alive.join(',') === 'ok,ok,ok' && i2H.fresh &&
      i2G1.names.join('|') === NAMES.join('|') && i2G1.blocks.join(',') === BLK.join(',') && i2G2.names.join('|') === NAMES.join('|') && i2G2.blocks.join(',') === BLK.join(',') && i2G2.ammo.join(',') === BLK_AMMO.join(','),
      JSON.stringify({ H: { names: i2H.names, blocks: i2H.blocks, ammo: i2H.ammo, alive: i2H.alive, fresh: i2H.fresh }, G2ammo: i2G2.ammo }));
    ok('第 2 局阵位重置、客机按键截图（快照）同步恢复',
      sync2a && sync2b && near(i2H.pos[0][0], -430, 1) && near(i2H.pos[0][1], 0, 1) && i2G1.selfIdx === 1 && i2G2.selfIdx === 2 && i2G1.playerIsSelf &&
      i2G1.pos.every((p, i) => Math.abs(p[0] - i2H.pos[i][0]) < 6 && Math.abs(p[1] - i2H.pos[i][1]) < 6) &&
      i2G2.pos.every((p, i) => Math.abs(p[0] - i2H.pos[i][0]) < 6 && Math.abs(p[1] - i2H.pos[i][1]) < 6) && i2G1.t > 0.1,
      JSON.stringify({ H: i2H.pos, G1: i2G1.pos, G2: i2G2.pos, t: i2G1.t }));

    // ===== 场景 1h：结算 → 返回房间大厅 → 自动分队 / 离开 =====
    console.log('--- 场景 1h：返回房间大厅 ---');
    await H.evaluate(() => { window.__app.battle.finish(true, '测试结算', 0); });
    const res2H = await waitFor(H, () => window.__app.state === 'result', 9000);
    const res2G1 = await waitFor(G1, () => window.__app.state === 'result', 9000);
    const res2G2 = await waitFor(G2, () => window.__app.state === 'result', 9000);
    ok('第 2 局同样正常结算', res2H && res2G1 && res2G2);
    await waitEval(H, () => { const b = document.getElementById('btn-result-room'); return getComputedStyle(b).display !== 'none' && !b.disabled; }, null, 5000);
    await H.click('#btn-result-room');
    const lobH = await waitFor(H, () => { const a = window.__app; return !!(a.room && a.room.phase === 'lobby' && !document.getElementById('lan-modal').classList.contains('hidden') && !document.getElementById('lan-room').classList.contains('hidden')); }, 6000);
    const lobG1 = await waitFor(G1, () => { const a = window.__app; return !!(a.room && a.room.phase === 'lobby' && !document.getElementById('lan-modal').classList.contains('hidden') && !document.getElementById('lan-room').classList.contains('hidden')); }, 8000);
    const lobG2 = await waitFor(G2, () => { const a = window.__app; return !!(a.room && a.room.phase === 'lobby' && !document.getElementById('lan-modal').classList.contains('hidden') && !document.getElementById('lan-room').classList.contains('hidden')); }, 8000);
    const lobSnap = { H: await snap(H), G1: await snap(G1), G2: await snap(G2) };
    const lobUi = await H.evaluate(() => ({ startDisabled: document.getElementById('room-start').disabled, startText: document.getElementById('room-start').textContent.trim(), tcVisible: !document.getElementById('room-teamcount').classList.contains('hidden'), tcBtns: [...document.querySelectorAll('#room-teamcount .tcount-btn')].map(b => b.textContent.trim() + (b.classList.contains('active') ? '*' : '')), abVisible: !document.getElementById('room-autobalance').classList.contains('hidden'), rows: document.querySelectorAll('#room-players .room-player').length }));
    const g1LobUi = await G1.evaluate(() => ({ readyTxt: document.getElementById('room-ready').textContent.trim(), readyDisabled: document.getElementById('room-ready').disabled, tcRo: document.getElementById('room-teamcount-ro').textContent, rows: document.querySelectorAll('#room-players .room-player').length, startHidden: document.getElementById('room-start').classList.contains('hidden') }));
    ok('结算屏「返回房间大厅」：房主打开大厅、客机自动跟随回到大厅，准备状态重置、保留第 2 局与 3 队设置',
      lobH && lobG1 && lobG2 && !!lobSnap.H && lobSnap.H.phase === 'lobby' && lobSnap.H.round === 2 && lobSnap.H.teamCount === 3 && lobSnap.H.players.every(p => !p.ready) && !!lobSnap.G1 && lobSnap.G1.players.length === 3 && lobSnap.G1.phase === 'lobby' && !!lobSnap.G2 && lobSnap.G2.phase === 'lobby' &&
      lobUi.startDisabled && lobUi.startText.indexOf('等待') >= 0 && lobUi.tcVisible && lobUi.tcBtns.join(',') === '2 队,3 队*,4 队,5 队,6 队' && lobUi.abVisible && lobUi.rows === 3 && g1LobUi.readyTxt === '准备' && !g1LobUi.readyDisabled && g1LobUi.tcRo === '3 队' && g1LobUi.startHidden && g1LobUi.rows === 3,
      JSON.stringify({ lobUi, g1LobUi, H: lobSnap.H && lobSnap.H.players }));
    await clickTeamCount(H, 2);
    const t2H = await waitRoom(H, s => s.teamCount === 2 && s.players.map(p => p.team).join(',') === '0,1,0', 8000, '2 teams remap H');
    const t2G1 = await waitRoom(G1, s => s.teamCount === 2 && s.players.map(p => p.team).join(',') === '0,1,0', 8000, '2 teams remap G1');
    const t2G2 = await waitRoom(G2, s => s.teamCount === 2 && s.players.map(p => p.team).join(',') === '0,1,0', 8000, '2 teams remap G2');
    ok('大厅缩小为 2 队：越界玩家自动重新分队（3 人 → 红/蓝/红），三端同步', !!t2H && !!t2G1 && !!t2G2, JSON.stringify(t2H && t2H.players.map(p => p.name + ':' + p.team)));
    await clickTeamCount(H, 3);
    await waitRoom(H, s => s.teamCount === 3, 6000, 'back to 3');
    // 等客机端也收到 3 队状态（客机选边按钮才会出现 3 个队伍选项），避免抢在广播到达前点击
    await waitRoom(G1, s => s.teamCount === 3, 6000, 'G1 back to 3');
    await waitRoom(G2, s => s.teamCount === 3, 6000, 'G2 back to 3');
    await clickOwnChip(G1, 2);
    const g1t2 = await waitRoom(H, s => s.players[1].team === 2 && s.players.map(p => p.team).join(',') === '0,2,0', 8000, 'G1 picks team 2');
    await H.click('#room-autobalance');
    const balH = await waitRoom(H, s => s.players.map(p => p.team).join(',') === '0,1,2', 8000, 'autobalance H');
    const balG1 = await waitRoom(G1, s => s.players.map(p => p.team).join(',') === '0,1,2', 8000, 'autobalance G1');
    const balG2 = await waitRoom(G2, s => s.players.map(p => p.team).join(',') === '0,1,2', 8000, 'autobalance G2');
    ok('房主用「自动分队」把 3 名玩家平均分到 3 队（红/蓝/黄），三端同步', !!g1t2 && !!balH && !!balG1 && !!balG2, JSON.stringify({ before: g1t2 && g1t2.players.map(p => p.team), after: balH && balH.players.map(p => p.team) }));
    await G1.click('#room-leave');
    const g1Home = await waitEval(G1, () => { const a = window.__app; return !a.room && !document.getElementById('lan-home').classList.contains('hidden') && document.getElementById('lan-room').classList.contains('hidden'); }, null, 6000);
    const hSeeLeft = await waitRoom(H, s => s.players.length === 2 && !s.players.some(p => p.name === '客机甲'), 8000, 'H sees G1 left');
    const hLeftSt = await txt(H, '#room-status');
    await G2.click('#room-leave');
    const g2Home = await waitEval(G2, () => { const a = window.__app; return !a.room && !document.getElementById('lan-home').classList.contains('hidden') && document.getElementById('lan-room').classList.contains('hidden'); }, null, 6000);
    const hSeeLeft2 = await waitRoom(H, s => s.players.length === 1, 8000, 'H sees G2 left');
    ok('大厅中客机离开房间：客机回到首页并刷新房间列表，房主端移除该玩家并提示',
      g1Home && g2Home && !!hSeeLeft && !!hSeeLeft2 && hLeftSt.indexOf('客机甲 已离开房间') >= 0, JSON.stringify({ g1Home, g2Home, hLeftSt }));
    await H.click('#room-leave');
    const hHome = await waitEval(H, () => !window.__app.room && !document.getElementById('lan-home').classList.contains('hidden'), null, 6000);
    await H.click('#lan-close');
    const hClosed = await waitFor(H, () => document.getElementById('lan-modal').classList.contains('hidden') && window.__app.state === 'menu', 6000);
    ok('房主离开房间并关闭联机弹窗回到主菜单', hHome && hClosed, JSON.stringify({ hHome, hClosed }));
  }
  await G1.close(); await G2.close(); await H.close();

  // ===== 场景 2：大厅中房主关闭房间 → 客机回到首页并提示 =====
  console.log('--- 场景 2：房主关房 ---');
  let H3 = await newPage(bH, 'H3'), G3 = await newPage(bG1, 'G3');
  await setTestShip(H3, null); await setTestShip(G3, null);
  await openLan(H3);
  await H3.evaluate(() => { document.getElementById('lan-nick').value = '房主乙'; });
  await H3.click('#lan-btn-host');
  const r3c = await waitRoom(H3, s => s.role === 'host' && s.players.length === 1 && !!s.code, 8000, 'H3 create');
  const code3 = r3c ? r3c.code : '';
  await openLan(G3);
  await G3.evaluate(() => { document.getElementById('lan-nick').value = '客机丙'; });
  await G3.click('#lan-code-in');
  await G3.type('#lan-code-in', code3);
  await G3.keyboard.press('Enter');
  const j3H = await waitRoom(H3, s => s.players.length === 2, 20000, 'H3 sees G3');
  const j3G = await waitRoom(G3, s => s.players.length === 2, 20000, 'G3 sees room');
  ok('第二个房间：房主创建 + 客机输入房间码加入', !!r3c && !!j3H && !!j3G, 'code=' + code3);
  await H3.click('#lan-close');
  const h3Closed = await waitEval(H3, () => !window.__app.room && document.getElementById('lan-modal').classList.contains('hidden'), null, 6000);
  const g3Back = await waitEval(G3, () => { const a = window.__app, m = document.getElementById('lan-modal'); return !a.room && !m.classList.contains('hidden') && !document.getElementById('lan-home').classList.contains('hidden') && document.getElementById('lan-room').classList.contains('hidden'); }, null, 12000);
  const g3St = await txt(G3, '#lan-status');
  ok('大厅中房主关闭房间：房主回主菜单；客机自动退出房间回到首页并提示房主关闭 / 连接断开', h3Closed && g3Back && (g3St.indexOf('房主已关闭') >= 0 || g3St.indexOf('断开') >= 0), 'status=' + g3St);
  await H3.close(); await G3.close();

  // ===== 场景 3：2 队对抗 + 对局中客机掉线 → 其战舰退出战斗、房主按存活队伍获胜 =====
  console.log('--- 场景 3：2 队对抗 + 客机对局中掉线 ---');
  let H4 = await newPage(bH, 'H4'), G4 = await newPage(bG1, 'G4');
  await setTestShip(H4, null); await setTestShip(G4, null);
  await openLan(H4);
  await H4.evaluate(() => { document.getElementById('lan-nick').value = '房主丁'; });
  await H4.click('#lan-btn-host');
  const r4 = await waitRoom(H4, s => s.role === 'host' && s.players.length === 1 && !!s.code, 8000, 'H4 create');
  const code4 = r4 ? r4.code : '';
  await openLan(G4);
  await G4.evaluate(() => { document.getElementById('lan-nick').value = '客机戊'; });
  await G4.click('#lan-code-in');
  await G4.type('#lan-code-in', code4);
  await G4.keyboard.press('Enter');
  await waitRoom(H4, s => s.players.length === 2 && s.players[1].name === '客机戊', 20000, 'H4 sees G4');
  await waitRoom(G4, s => s.players.length === 2, 20000, 'G4 sees room');
  await G4.click('#room-ready');
  const r4all = await waitRoom(H4, s => s.players[1].ready === true, 8000, 'G4 ready');
  const s4 = await H4.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('默认 2 队：两名玩家自动分到红 / 蓝两队，客机准备后房主可开始', !!r4all && r4all.teamCount === 2 && r4all.players.map(p => p.team).join(',') === '0,1' && !s4.disabled && s4.text.indexOf('开始战斗') >= 0, JSON.stringify({ s4, teams: r4all && r4all.players.map(p => p.team) }));
  await H4.click('#room-start');
  const b4h = await waitFor(H4, () => { const a = window.__app, b = a.battle; return a.state === 'battle' && !!b && b.netMode === 'host' && b.ships.length === 2 && b.active; }, 25000);
  const b4g = await waitFor(G4, () => { const a = window.__app, b = a.battle; return a.state === 'battle' && !!b && b.netMode === 'guest' && b.ships.length === 2 && b.active; }, 25000);
  const p4 = await H4.evaluate(() => { const b = window.__app.battle; return { teams: b.ships.map(s => s.team), pos: b.ships.map(s => [+s.x.toFixed(1), +s.z.toFixed(1), +s.heading.toFixed(2)]), selfIdx: b.selfIndex }; });
  ok('2 队对抗：两舰出生于 (-430,0) 与 (430,0)、船头相对（与旧 1v1 一致）',
    b4h && b4g && p4.teams.join(',') === '0,1' && near(p4.pos[0][0], -430, 0.5) && near(p4.pos[0][1], 0, 0.5) && near(p4.pos[0][2], 0, 0.01) && near(p4.pos[1][0], 430, 0.5) && near(p4.pos[1][1], 0, 0.5) && Math.abs(p4.pos[1][2]) > 3.1,
    JSON.stringify(p4));
  await waitFor(G4, () => { const b = window.__app.battle; return !!(b && b.netGuest && b.netGuest.kf[1] && b.netGuest.kf[1].cur && b.netGuest.kf[0] && b.netGuest.kf[0].cur); }, 10000);
  await sleep(600);
  await G4.goto('about:blank'); // 客机关闭页面：beforeunload 上报离开（sendBeacon）
  const leftFlag = await waitFor(H4, () => { const b = window.__app.battle; return !!(b && b.ships[1] && b.ships[1]._netLeft === true && b.ships[1].status === 'dead' && b.ships[1].group && b.ships[1].group.visible === false); }, 15000);
  const leftRoom4 = await waitRoom(H4, s => s.players.length === 1 && !s.players.some(p => p.name === '客机戊'), 15000, 'H4 sees G4 gone');
  const res4 = await waitFor(H4, () => window.__app.state === 'result', 45000, 200);
  const ri4 = await H4.evaluate(() => ({ title: document.getElementById('result-title').textContent, cls: document.querySelector('.result-card').className, sub: document.getElementById('result-sub').textContent, netText: document.getElementById('result-net').textContent, roomShown: getComputedStyle(document.getElementById('btn-result-room')).display !== 'none', modalHidden: document.getElementById('lan-modal').classList.contains('hidden') }));
  ok('对局中客机掉线：其战舰退出战斗并隐藏、房间移除该玩家，房主按剩余存活队伍获胜结算',
    leftFlag && !!leftRoom4 && res4 && ri4.cls.indexOf('win') >= 0 && ri4.title === '胜利' && ri4.sub.indexOf('红方') >= 0 && ri4.sub.indexOf('获胜') >= 0 && ri4.roomShown && ri4.netText.indexOf('客机戊') < 0 && ri4.modalHidden,
    JSON.stringify({ leftFlag, players: leftRoom4 && leftRoom4.players.map(p => p.name), ri4 }));
  await H4.click('#btn-result-room');
  const lob4 = await waitFor(H4, () => { const a = window.__app; return !!(a.room && a.room.phase === 'lobby' && !document.getElementById('lan-room').classList.contains('hidden')); }, 6000);
  const s4b = await H4.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('仅剩 1 人时返回大厅：开始按钮禁用并提示等待其他玩家', lob4 && s4b.disabled && s4b.text.indexOf('等待其他玩家') >= 0, JSON.stringify(s4b));
  await H4.click('#room-leave');
  await waitEval(H4, () => !window.__app.room, null, 4000);
  await H4.click('#lan-close');
  await sleep(300);
  await H4.close();

  // ===== 场景 4：对局中房主离开 → 客机判定获胜、房间结束 =====
  console.log('--- 场景 4：对局中房主离开 ---');
  let H5 = await newPage(bH, 'H5'), G5 = await newPage(bG1, 'G5');
  await setTestShip(H5, null); await setTestShip(G5, null);
  await openLan(H5);
  await H5.evaluate(() => { document.getElementById('lan-nick').value = '房主己'; });
  await H5.click('#lan-btn-host');
  const r5 = await waitRoom(H5, s => s.role === 'host' && s.players.length === 1 && !!s.code, 8000, 'H5 create');
  const code5 = r5 ? r5.code : '';
  await openLan(G5);
  await G5.evaluate(() => { document.getElementById('lan-nick').value = '客机庚'; });
  await G5.click('#lan-code-in');
  await G5.type('#lan-code-in', code5);
  await G5.keyboard.press('Enter');
  await waitRoom(H5, s => s.players.length === 2, 20000, 'H5 sees G5');
  await waitRoom(G5, s => s.players.length === 2, 20000, 'G5 sees room');
  await G5.click('#room-ready');
  await waitRoom(H5, s => s.players[1].ready === true, 8000, 'G5 ready');
  await H5.click('#room-start');
  const b5h = await waitFor(H5, () => { const a = window.__app, b = a.battle; return a.state === 'battle' && !!b && b.ships.length === 2 && b.active; }, 25000);
  const b5g = await waitFor(G5, () => { const a = window.__app, b = a.battle; return a.state === 'battle' && !!b && b.netMode === 'guest' && b.ships.length === 2 && b.active; }, 25000);
  await waitFor(G5, () => { const b = window.__app.battle; return !!(b && b.netGuest && b.netGuest.kf[0] && b.netGuest.kf[0].cur); }, 10000);
  await H5.goto('about:blank'); // 房主关闭页面：beforeunload 上报离开 → 服务器关闭房间 → 客机判定获胜
  const res5 = await waitFor(G5, () => window.__app.state === 'result', 45000, 200);
  const ri5 = await G5.evaluate(() => ({ title: document.getElementById('result-title').textContent, cls: document.querySelector('.result-card').className, sub: document.getElementById('result-sub').textContent, againDisabled: document.getElementById('btn-result-again').disabled, againText: document.getElementById('btn-result-again').textContent.trim(), roomShown: getComputedStyle(document.getElementById('btn-result-room')).display !== 'none', netText: document.getElementById('result-net').textContent, room: !!window.__app.room }));
  ok('对局中房主离开：客机判定获胜进入结算，房间已结束、不可再来一局',
    b5h && b5g && res5 && ri5.cls.indexOf('win') >= 0 && ri5.title === '胜利' && ri5.sub.indexOf('房主已断开') >= 0 && ri5.againDisabled && ri5.againText === '房间已结束' && !ri5.roomShown && !ri5.room && (ri5.netText.indexOf('房间已结束') >= 0 || ri5.netText.indexOf('房主已') >= 0 || ri5.netText.indexOf('断开') >= 0),
    JSON.stringify(ri5));
  await G5.click('#btn-result-menu');
  const g5menu = await waitFor(G5, () => window.__app.state === 'menu' && !window.__app.room, 6000);
  ok('客机结算后返回主菜单', g5menu, '');
  await G5.close();
} catch (e) {
  fail++;
  console.log('EXCEPTION', (e && e.stack) || String(e));
}
ok('全程无页面运行时错误', errs.length === 0, errs.slice(0, 4).join(' | '));
console.log(`\n==== 联机测试结果：${pass} 通过 / ${fail} 失败 ====`);
for (const b of browsers) { try { await b.close(); } catch (e) { } }
process.exit(fail ? 1 : 0);
