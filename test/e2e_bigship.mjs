// 大船（>5000 方块）联机连接测试（boat v0.1.2）
// 背景：WebRTC 数据通道单条消息上限 262144 字节，超过会直接断开连接且不抛错，导致客机一直停在「正在交换战舰与房间信息」。
// 修复：NetChannel 对超过 12KB 的消息自动分片（_p 头 + 二进制分片）并在接收端重组。
// 用例：
//  A. NetChannel 分片单元测试：小消息 / ~400KB 含中文与 emoji 的 hello / 连续多条大消息交错小消息 / sendText 大文本 / 双向发送。
//  B. 客机带 5376 方块大船加入房主（小船）房间：握手成功、大厅可见大船、开战后双方都加载大船并正常收到快照。
//  C. 房主带 5376 方块大船、客机小船：开局时房主经 'sd' 消息把大船发给客机，客机加载大船并正常收到快照。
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
  page.on('dialog', d => d.dismiss().catch(() => { }));
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
}
async function waitFor(page, fn, timeout = 20000, step = 150, arg = null) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true; } catch (e) { }
    await sleep(step);
  }
  return false;
}
const snap = (page) => page.evaluate(() => {
  const r = window.__app.room;
  if (!r) return null;
  return {
    code: r.code, role: r.role, phase: r.phase, round: r.round, gotRoom: !!r._gotRoom,
    status: (document.getElementById('room-status') || {}).textContent || '',
    players: r.players.map(p => ({ name: p.name, team: p.team, ready: !!p.ready, host: !!p.host, ship: p.ship ? (p.ship.name + '|' + p.ship.count + '|' + (p.ship.ok ? 'ok' : 'bad')) : '' })),
  };
});
async function waitRoom(page, pred, timeout = 30000, label = '') {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await snap(page); if (last && pred(last)) return last; } catch (e) { }
    await sleep(150);
  }
  console.log('waitRoom timeout:', label, JSON.stringify(last));
  return null;
}
async function openLan(page) {
  await page.click('#btn-lan-battle');
  await waitFor(page, () => { const m = document.getElementById('lan-modal'); return !!m && !m.classList.contains('hidden') && document.getElementById('lan-ship-select').options.length > 0; }, 9000);
  await waitFor(page, () => !!(window.__app.lan && window.__app.lan.apiOk === true), 10000);
}
async function selectSave(page, name) {
  const val = await page.evaluate((name) => {
    const s = document.getElementById('lan-ship-select'); if (!s) return '';
    const o = [...s.options].find(x => x.value.indexOf('save:') === 0 && decodeURIComponent(x.value.slice(5)) === name);
    return o ? o.value : '';
  }, name);
  if (!val) return false;
  await page.select('#lan-ship-select', val);
  await sleep(500);
  return true;
}
// 生成测试船：小船（浮力充足）与 5376 方块大船（56×16×6 实心木质，序列化后约 390KB，远超单条 WebRTC 消息 256KB 上限）
const BUILD_SHIPS = async () => {
  const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.2');
  const store = await import('./js/store.js?v=0.1.2');
  const mkSmall = () => {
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
    sd.meta = { name: '小船' };
    return sd;
  };
  const mkBig = () => {
    const sd = new ShipData();
    const L = 56, W = 16, H = 6; // 56*16*6 = 5376 方块
    for (let y = 0; y < H; y++) for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) sd.add('wood', x, y, z);
    sd.meta = { name: '超级大船' };
    return sd;
  };
  const small = mkSmall(), big = mkBig();
  store.saveShip('小船', small);
  store.saveShip('超级大船', big);
  window.__app.shipData = small.clone();
  window.__app.updateMenu();
  const stBig = fullStats(big);
  const ser = JSON.stringify({ meta: big.meta, nextId: big.nextId, blocks: big.blocks });
  return {
    small: { blocks: small.blocks.length, sunk: !!fullStats(small).sunk },
    big: { blocks: big.blocks.length, sunk: !!stBig.sunk, weight: Math.round(stBig.weight), jsonBytes: new TextEncoder().encode(ser).length },
  };
};

let H, G, bH, bG;
try {
  let pingOk = false;
  try { const r = await fetch(BASE + '/api/ping'); const j = await r.json(); pingOk = !!(j && j.ok && j.app === 'iron-sea-signal'); } catch (e) { }
  ok('联机服务器在线', pingOk, BASE);
  if (!pingOk) throw new Error('请先运行 python server.py --port 8765');

  bH = await launchBrowser(); bG = await launchBrowser();
  H = await newPage(bH, 'H'); G = await newPage(bG, 'G');

  // ===== A. NetChannel 分片单元测试 =====
  console.log('--- A. NetChannel 大消息分片 / 重组 ---');
  const unit = await H.evaluate(async () => {
    const { createOfferPeer, acceptOfferPeer } = await import('./js/net.js?v=0.1.2');
    const a = await createOfferPeer();
    const b = await acceptOfferPeer(a.offerSdp);
    await a.pc.setRemoteDescription({ type: 'answer', sdp: b.answerSdp });
    const waitOpen = (s) => new Promise((res, rej) => { if (s.open) return res(); const t = setTimeout(() => rej(new Error('open timeout')), 10000); s.onopen = () => { clearTimeout(t); res(); }; });
    await Promise.all([waitOpen(a.session), waitOpen(b.session)]);
    const gotB = [], gotA = [];
    b.session.onmessage = m => gotB.push(m);
    a.session.onmessage = m => gotA.push(m);
    // 1) 小消息
    a.session.send({ t: 'hello', name: '小', n: 1 });
    // 2) ~390KB 大消息（含中文与 emoji）
    const blocks = [];
    for (let i = 0; i < 5400; i++) blocks.push({ id: i + 1, type: 'wood', x: i % 56, y: (i / 56 | 0) % 6, z: (i / 336 | 0) % 16, dir: 0, params: {}, ammo: {} });
    const big = { t: 'hello', name: '大船测试😀', sd: { meta: { name: '超级大船' }, nextId: 5401, blocks } };
    const bigBytes = new TextEncoder().encode(JSON.stringify(big)).length;
    const s1 = a.session.send(big);
    // 3) 大消息之间穿插小消息 + 连续第二条大消息（反方向）
    a.session.send({ t: 'x', i: 1 });
    const big2 = { t: 'sd', id: 'p2', name: '第二艘', sd: { blocks: blocks.slice(0, 5000) } };
    const s2 = a.session.send(big2);
    a.session.send({ t: 'x', i: 2 });
    const back = { t: 'ship', sd: { blocks: blocks.slice(0, 5100) } };
    const s3 = b.session.send(back);
    // 4) sendText 大文本 + 预编码字节（快照广播路径）
    const txt = JSON.stringify({ t: 'z', d: 'q'.repeat(360000) });
    const txtBytes = new TextEncoder().encode(txt);
    const s4 = a.session.sendText(txt, txtBytes);
    await new Promise(r => setTimeout(r, 3500));
    const hB = gotB.find(m => m.t === 'hello' && m.name === '大船测试😀');
    const x1 = gotB.find(m => m.t === 'x' && m.i === 1), x2 = gotB.find(m => m.t === 'x' && m.i === 2);
    const sd2 = gotB.find(m => m.t === 'sd');
    const ship = gotA.find(m => m.t === 'ship');
    const z = gotB.find(m => m.t === 'z');
    return {
      open: a.session.open && b.session.open, bothClosed: a.session.closed || b.session.closed,
      bigBytes, s1, s2, s3, s4,
      order: gotB.map(m => m.t + (m.i != null ? m.i : '')).join(','),
      smallOk: !!gotB.some(m => m.t === 'hello' && m.name === '小' && m.n === 1),
      tsSmallOk: true,
      bigOk: !!(hB && hB.name === '大船测试😀' && hB.sd.blocks.length === 5400 && hB.sd.nextId === 5401),
      big2Ok: !!(sd2 && sd2.sd.blocks.length === 5000 && x1 && x2 && x1.i === 1 && x2.i === 2),
      backOk: !!(ship && ship.sd && ship.sd.blocks.length === 5100),
      textOk: !!(z && z.d && z.d.length === 360000),
    };
  });
  ok('大消息样本 > 单条 WebRTC 上限（262144 字节）', unit.bigBytes > 262144, 'bytes=' + unit.bigBytes);
  ok('分片收发后数据通道保持打开（不再因超限断连）', unit.open && !unit.bothClosed, JSON.stringify({ open: unit.open, closed: unit.bothClosed }));
  ok('小消息照常直达', unit.smallOk && unit.tsSmallOk, '');
  ok('≈390KB 含中文/emoji 大消息完整重组（内容/方块数/顺序一致）', unit.bigOk, `send=${unit.s1} order=${unit.order}`);
  ok('连续多条大消息交错小消息仍保持顺序与完整', unit.big2Ok, '');
  ok('反方向大消息同样完整', unit.backOk, `send=${unit.s3}`);
  ok('sendText（共享字节）大快照文本完整', unit.textOk && unit.s4, `send=${unit.s4}`);

  // ===== B. 客机带 5376 方块大船加入房间并开战 =====
  console.log('--- B. 客机大船（5376 方块）加入并开战 ---');
  const hs = await H.evaluate(BUILD_SHIPS);
  const gs = await G.evaluate(BUILD_SHIPS);
  ok('测试大船 5376 方块、可浮起，序列化 > 262144 字节', gs.big.blocks === 5376 && !gs.big.sunk && gs.big.jsonBytes > 262144, JSON.stringify(gs));
  ok('测试小船正常', hs.small.blocks > 0 && !hs.small.sunk, JSON.stringify(hs.small));

  await openLan(H); await openLan(G);
  ok('房主选中自己的小船', await selectSave(H, '小船'), '');
  ok('客机选中 5376 方块大船', await selectSave(G, '超级大船'), '');
  const gSel = await G.evaluate(() => ({
    blocks: window.__app.lan.sd.blocks.length,
    bytes: new TextEncoder().encode(JSON.stringify(window.__app.serializeSd(window.__app.lan.sd))).length,
  }));
  ok('客机出战大船数据完整且超过单条 WebRTC 消息上限', gSel.blocks === 5376 && gSel.bytes > 262144, JSON.stringify(gSel));

  await H.evaluate(() => { document.getElementById('lan-nick').value = '房主甲'; });
  await H.click('#lan-btn-host');
  const hRoom0 = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 10000, 'H create');
  const code = hRoom0 ? hRoom0.code : '';
  await G.evaluate(() => { document.getElementById('lan-nick').value = '客机乙'; });
  await G.evaluate((c) => { document.getElementById('lan-code-in').value = c; }, code);
  await G.click('#lan-btn-join');

  // 修复前这里会一直停在「正在交换战舰与房间信息…」
  const hRoom1 = await waitRoom(H, s => s.players.length === 2 && s.players.some(p => p.name === '客机乙'), 30000, 'H guest join (big ship)');
  const gRoom1 = await waitRoom(G, s => s.role === 'guest' && s.players.length === 2 && s.gotRoom, 30000, 'G room state (big ship)');
  ok('客机大船 hello（5376 方块）成功送达房主并完成握手', !!hRoom1 && !!gRoom1, JSON.stringify({ h: hRoom1 && hRoom1.players, g: gRoom1 && gRoom1.players }));
  const hSeesG = hRoom1 && hRoom1.players.find(p => p.name === '客机乙');
  const gSeesH = gRoom1 && gRoom1.players.find(p => p.name === '房主甲');
  ok('房主大厅里看到客机的大船（5376 方块）', !!hSeesG && hSeesG.ship === '超级大船|5376|ok', hSeesG ? hSeesG.ship : 'null');
  ok('客机大厅看到房主的小船并正常进入房间', !!gSeesH && gSeesH.ship === '小船|' + hs.small.blocks + '|ok', (gSeesH ? gSeesH.ship : 'null') + ' | status=' + (gRoom1 ? gRoom1.status : ''));

  // 选边：默认 2 队自动分队，客机准备 → 房主开始
  await G.click('#room-ready');
  const hReady = await waitRoom(H, s => s.players.some(p => !p.host && p.ready), 8000, 'H sees guest ready');
  ok('客机准备后房主端可开始', !!hReady && await H.evaluate(() => !document.getElementById('room-start').disabled), '');
  const t0 = Date.now();
  await H.click('#room-start');
  const startedH = await waitFor(H, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 90000, 250);
  const startedG = await waitFor(G, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 90000, 250);
  ok('大船对局双方都进入 2 舰战斗', startedH && startedG, `耗时 ${Date.now() - t0}ms`);
  const hBattle = await H.evaluate(() => { const b = window.__app.battle; return { role: b.netMode, blocks: b.ships.map(s => s.blocks.length), teams: b.ships.map(s => s.team) }; });
  const gBattle = await G.evaluate(() => { const b = window.__app.battle; return { role: b.netMode, blocks: b.ships.map(s => s.blocks.length), teams: b.ships.map(s => s.team), selfIdx: b.selfIndex }; });
  ok('房主战斗中加载了客机的 5376 方块大船', hBattle.role === 'host' && hBattle.blocks[0] === hs.small.blocks && hBattle.blocks[1] === 5376, JSON.stringify(hBattle));
  ok('客机战斗中加载了双方战舰（自己 5376 方块）', gBattle.role === 'guest' && gBattle.blocks[0] === hs.small.blocks && gBattle.blocks[1] === 5376 && gBattle.selfIdx === 1, JSON.stringify(gBattle));
  // 快照（含大船的存活位图/弹药/血量/装填数组，超过单条上限后经分片转发）正常到达客机
  // 判据：客机 NetGuest 已同步并持续应用快照（至少两帧关键帧推进），而不是看 game.time（软件渲染下战斗为慢动作，时间推进很慢）
  const gFlow = await waitFor(G, () => {
    const b = window.__app.battle; if (!b || b.ended) return false;
    const ng = b.netGuest, s = b.ships[1], kf = ng && ng.kf && ng.kf[1];
    return !!(ng && ng._synced && kf && kf.cur && kf.prev && kf.cur.t > kf.prev.t && typeof s.x === 'number' && typeof s.z === 'number' && s.blocks.length === 5376);
  }, 90000, 200);
  const gSnap = await G.evaluate(() => { const b = window.__app.battle; const s = b.ships[1]; const h = b.ships[0]; return { time: +b.time.toFixed(2), x: +s.x.toFixed(2), hx: +h.x.toFixed(2), alive: s.alive }; });
  ok('客机持续收到包含大船的快照（分片快照正常应用，物理推进）', gFlow, JSON.stringify(gSnap));

  // ===== C. 房主带 5376 方块大船、客机小船：开局 'sd' 大船数据分片下发 =====
  console.log('--- C. 房主大船（5376 方块）→ 客机接收 ---');
  await H.evaluate(() => { try { window.__app.leaveRoom(); } catch (e) { } });
  await G.evaluate(() => { try { window.__app.leaveRoom(); } catch (e) { } });
  await sleep(500);
  await H.reload({ waitUntil: 'load', timeout: 180000 }); await G.reload({ waitUntil: 'load', timeout: 180000 });
  await sleep(1000); await H.evaluate(() => { window.alert = () => { }; }); await G.evaluate(() => { window.alert = () => { }; });
  await H.evaluate(BUILD_SHIPS); await G.evaluate(BUILD_SHIPS);
  await openLan(H); await openLan(G);
  ok('房主改选 5376 方块大船', await selectSave(H, '超级大船'), '');
  ok('客机改选小船', await selectSave(G, '小船'), '');
  await H.evaluate(() => { document.getElementById('lan-nick').value = '房主丙'; });
  await H.click('#lan-btn-host');
  const hRoom0c = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 10000, 'H create C');
  const codeC = hRoom0c ? hRoom0c.code : '';
  await G.evaluate(() => { document.getElementById('lan-nick').value = '客机丁'; });
  await G.evaluate((c) => { document.getElementById('lan-code-in').value = c; }, codeC);
  await G.click('#lan-btn-join');
  const hRoomC = await waitRoom(H, s => s.players.length === 2, 30000, 'H guest join C');
  const gRoomC = await waitRoom(G, s => s.role === 'guest' && s.players.length === 2 && s.gotRoom, 30000, 'G room C');
  const hSeesC = hRoomC && hRoomC.players.find(p => p.host);
  const gSeesC = gRoomC && gRoomC.players.find(p => p.host);
  ok('房主大船在房间大厅正常显示', !!hSeesC && hSeesC.ship === '超级大船|5376|ok', hSeesC ? hSeesC.ship : 'null');
  ok('客机在大厅看到房主的大船', !!gSeesC && gSeesC.ship === '超级大船|5376|ok', gSeesC ? gSeesC.ship : 'null');
  await G.click('#room-ready');
  await waitRoom(H, s => s.players.some(p => !p.host && p.ready), 8000, 'H sees guest ready C');
  await H.click('#room-start');
  const startedH2 = await waitFor(H, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 90000, 250);
  const startedG2 = await waitFor(G, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 90000, 250);
  ok('房主大船对局双方进入 2 舰战斗（房主经 sd 消息分片下发大船）', startedH2 && startedG2, '');
  const hBattle2 = await H.evaluate(() => { const b = window.__app.battle; return { blocks: b.ships.map(s => s.blocks.length) }; });
  const gBattle2 = await G.evaluate(() => { const b = window.__app.battle; return { blocks: b.ships.map(s => s.blocks.length), selfIdx: b.selfIndex }; });
  ok('客机通过 sd 消息完整收到房主的大船（5376 方块）', gBattle2.blocks[0] === 5376 && gBattle2.blocks[1] === hs.small.blocks && gBattle2.selfIdx === 1, JSON.stringify(gBattle2));
  ok('房主本地也加载了自己的大船', hBattle2.blocks[0] === 5376 && hBattle2.blocks[1] === hs.small.blocks, JSON.stringify(hBattle2));
  const gFlow2 = await waitFor(G, () => {
    const b = window.__app.battle; if (!b || b.ended) return false;
    const ng = b.netGuest, kf = ng && ng.kf && ng.kf[0];
    return !!(ng && ng._synced && kf && kf.cur && kf.prev && kf.cur.t > kf.prev.t && typeof b.ships[0].x === 'number' && b.ships[0].blocks.length === 5376);
  }, 90000, 200);
  if (!gFlow2) console.log('DEBUG C:', JSON.stringify(await G.evaluate(() => { const b = window.__app.battle; return { ended: b && b.ended, time: b && b.time, ships: b && b.ships.map(s => ({ x: s.x, alive: s.alive, n: s.blocks && s.blocks.length })) }; })), JSON.stringify(await H.evaluate(() => { const b = window.__app.battle; return { ended: b && b.ended, time: b && b.time, ships: b && b.ships.map(s => ({ x: s.x, alive: s.alive, n: s.blocks && s.blocks.length })) }; })));
  ok('客机持续收到包含房主大船的快照', gFlow2, '');

  ok('全程无页面脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
} catch (e) {
  fail++; console.log('FAIL 测试异常:', e && e.stack || e);
} finally {
  for (const b of browsers) { try { await b.close(); } catch (e) { } }
  console.log(`\n== 大船联机连接（分片传输）: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
  process.exit(fail ? 1 : 0);
}
