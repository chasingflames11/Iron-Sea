// 公网联机端到端测试（boat v0.1.2）
// 背景：公网环境两端通常各自在 NAT 后 / 不同网络，WebRTC 直连可能打洞失败。v0.1.2 增加：
//   STUN/TURN 配置下发（/api/ice）、WebSocket 服务器中继（/ws/relay）、直连失败自动回退中继、强制中继模式、邀请链接（?room=CODE）。
// 用例：
//  A. 服务器能力与地址工具：/api/ping features（relay/ice）、Signal.ice() 返回 STUN、relayUrl（http→ws / https→wss / guest 不带 target）、
//     lanNormServer 不对 https 强加端口、interpTargetDelay 抖动自适应、NetHost 拥塞保护阈值（>48KB 跳过本帧快照）。
//  B. RelayChannel 经 /ws/relay 的单元测试：客机先发消息由服务器缓存并在房主连上后补发、~390KB 大消息分片经中继重组、双向、顺序、close。
//  C. 强制经服务器中继的整局：connMode=relay 建房/加入 → 大厅同步 → 开战 → 客机持续收到快照（NetGuest 关键帧推进）、HUD 显示「服务器中继」、插值延迟处于 [0.08,0.25]。
//  D. 自动模式下 WebRTC 不可用/失败自动回退中继：D1 客机侧 RTCPeerConnection 抛错（客机请求中继）；D2 房主侧 RTCPeerConnection 抛错（房主通知中继）。
//  E. 邀请链接：房间状态显示邀请链接（服务器配置了 --public-url 时）、复制按钮、打开 ?room=CODE&srv=... 自动打开联机并加入房间。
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
async function newPage(browser, tag, url) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on('pageerror', e => { errs.push(tag + ': ' + e.message); console.log('[pageerror ' + tag + ']', e.message); });
  page.on('console', m => { if (m.type() === 'error') console.log('[cerr ' + tag + ']', m.text().slice(0, 300)); });
  page.on('dialog', d => d.dismiss().catch(() => { }));
  await page.goto(url || PAGE_URL, { waitUntil: 'load', timeout: 120000 });
  await sleep(1000);
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
}
// 轻量测试舰（10×5：2 门 127mm 舰炮 + 1 座近防炮）
async function setTestShip(page) {
  return page.evaluate(async () => {
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.2');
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
    sd.meta = { name: '公网测试舰' };
    window.__app.shipData = sd;
    const st = fullStats(sd);
    return { blocks: sd.blocks.length, sunk: !!st.sunk };
  });
}
async function waitFor(page, fn, timeout = 20000, step = 120, arg = null) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await page.evaluate(fn, arg)) return true; } catch (e) { }
    await sleep(step);
  }
  return false;
}
const txt = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? el.textContent : ''; }, sel);
const snap = (page) => page.evaluate(() => {
  const r = window.__app.room;
  if (!r) return null;
  return {
    code: r.code, role: r.role, phase: r.phase, round: r.round, gotRoom: !!r._gotRoom, connMode: r.connMode,
    status: (document.getElementById('room-status') || {}).textContent || '',
    players: r.players.map(p => ({ name: p.name, team: p.team, ready: !!p.ready, host: !!p.host })),
  };
});
async function waitRoom(page, pred, timeout = 30000, label = '') {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await snap(page); if (last && pred(last)) return last; } catch (e) { }
    await sleep(150);
  }
  console.log('waitRoom timeout:', label, JSON.stringify(last));
  return null;
}
async function openLan(page) {
  await page.click('#btn-lan-battle');
  await waitFor(page, () => {
    const m = document.getElementById('lan-modal');
    return !!m && !m.classList.contains('hidden') && document.getElementById('lan-ship-select').options.length > 0;
  }, 9000);
  await waitFor(page, () => !!(window.__app.lan && window.__app.lan.apiOk === true), 8000);
}
// 回联机首页（对局中/房间中都可调用：会离房并销毁战斗）
async function resetToLobby(page) {
  await page.evaluate(() => { try { window.__app.openLan(); } catch (e) { } });
  const okHome = await waitFor(page, () => {
    const m = document.getElementById('lan-modal');
    return !!m && !m.classList.contains('hidden') && !!(window.__app.lan && window.__app.lan.apiOk === true) && !window.__app.room;
  }, 20000);
  await sleep(300);
  return okHome;
}

let H, G, bH, bG;
try {
  let ping = null;
  try { ping = await (await fetch(BASE + '/api/ping')).json(); } catch (e) { }
  ok('联机服务器在线（支持 relay / ice）', !!(ping && ping.ok && ping.app === 'iron-sea-signal' && Array.isArray(ping.features) && ping.features.includes('relay') && ping.features.includes('ice')), JSON.stringify(ping && { public: ping.public || '', features: ping.features }));
  if (!ping || !ping.ok) throw new Error('请先运行 python server.py --port 8765');
  const PUB = String(ping.public || '').replace(/\/+$/, '');

  bH = await launchBrowser(); bG = await launchBrowser();
  H = await newPage(bH, 'H'); G = await newPage(bG, 'G');
  const sh = await setTestShip(H), sg = await setTestShip(G);
  ok('轻量测试舰浮力正常', !sh.sunk && !sg.sunk && sh.blocks > 0 && sg.blocks > 0, JSON.stringify({ H: sh, G: sg }));

  // ===== A + B：页面内单元（服务器接口 / 地址工具 / 自适应插值 / 拥塞保护 / RelayChannel 中继通道）=====
  console.log('--- A. 服务器能力 / 地址工具 / 流畅性参数 ---');
  const unit = await H.evaluate(async () => {
    const { RelayChannel, interpTargetDelay, NetHost, DEFAULT_ICE_SERVERS } = await import('./js/net.js?v=0.1.2');
    const { Signal } = await import('./js/signal.js?v=0.1.2');
    const out = {};
    const app = window.__app;
    // lanNormServer：http 无端口补 8765；https 不补端口；无协议头补 http://
    out.norm = {
      https: app.lanNormServer('https://boat.example.com'),
      http: app.lanNormServer('http://boat.example.com'),
      bare: app.lanNormServer('192.168.1.5:8765'),
      httpIp: app.lanNormServer('http://192.168.1.5'),
      ipOnly: app.lanNormServer('192.168.1.5'),
    };
    // relayUrl：http→ws / https→wss；host 带 target，guest 不带
    const s1 = new Signal('http://boat.example.com:8765');
    const s2 = new Signal('https://boat.example.com');
    out.url = {
      http: s1.relayUrl('ABCD', 'c1', 'host', 'c2'),
      https: s2.relayUrl('ABCD', 'c1', 'guest'),
    };
    // 自适应插值目标延迟：抖动越大缓冲越深，且夹在 [0.08, 0.25] 秒
    out.delay = { d0: interpTargetDelay(0), d05: interpTargetDelay(0.05), d10: interpTargetDelay(0.1), d50: interpTargetDelay(0.5), dneg: interpTargetDelay(-1) };
    // 拥塞保护：任一客机发送缓冲 > 48000 时跳过本帧快照
    const f = { peers: [{ gone: false, session: { open: true, bufferedAmount: 50000 } }] };
    out.congHigh = NetHost.prototype._congested.call(f);
    f.peers[0].session.bufferedAmount = 1000;
    out.congLow = NetHost.prototype._congested.call(f);
    f.peers[0].session.bufferedAmount = 999999; f.peers[0].gone = true;
    out.congGone = NetHost.prototype._congested.call(f);
    out.iceDefault = Array.isArray(DEFAULT_ICE_SERVERS) && DEFAULT_ICE_SERVERS.length > 0;

    // 服务器 /api/ice & /api/ping
    const sig = new Signal(location.origin);
    const ice = await sig.ice();
    const pg = await sig.probe();
    out.ice = { ok: ice.ok, n: ice.iceServers.length, hasStun: ice.iceServers.some(s => /^stuns?:/i.test(String(s.urls))), public: ice.public || '' };
    out.probe = { ok: !!pg.ok, public: pg.public || '', lan: Array.isArray(pg.lan) ? pg.lan.length : 0 };

    // B. RelayChannel 经 /ws/relay：缓存补发 / 大消息分片 / 双向顺序 / close
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const until = async (fn, ms = 6000) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { try { if (fn()) return true; } catch (e) { } await sleep(40); } return false; };
    const waitOpen = (ch, ms = 9000) => new Promise((res, rej) => {
      if (ch.open) return res();
      if (ch.closed) return rej(new Error('拒绝连接（closed）'));
      const t = setTimeout(() => rej(new Error('中继打开超时')), ms);
      ch.onopen = () => { clearTimeout(t); res(); };
    });
    const sfx = Math.random().toString(36).slice(2, 6).toUpperCase();
    const hcid = 'uh' + sfx, gcid = 'ug' + sfx;
    let code = '', hch = null, gch = null;
    try {
      const cr = await sig.createRoom(hcid, '中继单测房主');
      code = cr.code;
      const jr = await sig.joinRoom(code, gcid, '中继单测客机');
      if (!cr.ok || !jr.ok) throw new Error('建房/加入失败 ' + JSON.stringify([cr, jr]));
      gch = new RelayChannel(sig.relayUrl(code, gcid, 'guest'), { isHost: false });
      await waitOpen(gch);
      const gotG = []; gch.onmessage = m => gotG.push(m);
      // 客机先发（房主还没连）：服务器缓存
      gch.send({ t: 'hello', tag: '客机先发缓存', n: 1 });
      await sleep(300);
      hch = new RelayChannel(sig.relayUrl(code, hcid, 'host', gcid), { isHost: true });
      await waitOpen(hch);
      const gotH = []; hch.onmessage = m => gotH.push(m);
      const cachedOk = await until(() => gotH.some(m => m.t === 'hello' && m.tag === '客机先发缓存'), 5000);
      hch.send({ t: 'welcome', tag: '房主回应', n: 2 });
      const welcomeOk = await until(() => gotG.some(m => m.t === 'welcome' && m.tag === '房主回应'), 5000);
      // ~390KB 大消息（含中文/emoji）：自动分片经中继重组
      const blocks = [];
      for (let i = 0; i < 5200; i++) blocks.push({ id: i + 1, type: 'wood', x: i % 56, y: (i / 56 | 0) % 6, z: (i / 336 | 0) % 16, dir: 0, params: {}, ammo: {} });
      const big = { t: 'sd', name: '中继大船😀', sd: { meta: { name: '中继大船' }, nextId: 5201, blocks } };
      const bigBytes = new TextEncoder().encode(JSON.stringify(big)).length;
      const sBig = gch.send(big);
      gch.send({ t: 'x', i: 1 });
      const back = { t: 'ship', info: '反向大包🚢', sd: { blocks: blocks.slice(0, 4800) } };
      const sBack = hch.send(back);
      hch.send({ t: 'x', i: 2 });
      const bigOk = await until(() => gotH.some(m => m.t === 'sd' && m.name === '中继大船😀' && m.sd && m.sd.blocks && m.sd.blocks.length === 5200 && m.sd.nextId === 5201), 10000);
      const backOk = await until(() => gotG.some(m => m.t === 'ship' && m.info === '反向大包🚢' && m.sd && m.sd.blocks && m.sd.blocks.length === 4800), 10000);
      // 注意：大消息重组完成后才派发，紧随其后单帧直达的小消息可能先到（与 NetChannel 行为一致），这里只验证小消息未被分片流吞掉/阻塞。
      // 小消息在大消息之后发出，需等待其到达（backOk 只在 'ship' 重组完成时就为真，小消息可能还差一个事件循环）。
      const small1 = await until(() => gotH.some(m => m.t === 'x' && m.i === 1), 5000);
      const small2 = await until(() => gotG.some(m => m.t === 'x' && m.i === 2), 5000);
      const smallOk = small1 && small2;
      gch.close(0);
      out.relay = {
        kinds: hch.kind === 'relay' && gch.kind === 'relay',
        bufType: typeof hch.bufferedAmount === 'number' && typeof gch.bufferedAmount === 'number',
        cachedOk, welcomeOk, bigBytes, bigOk, backOk, sBig, sBack,
        smallOk,
        closedOk: gch.closed === true && gch.open === false,
      };
    } catch (e) { out.relay = { err: String(e && e.stack || e) }; }
    finally {
      try { hch && hch.close(0); } catch (e) { }
      try { gch && gch.close(0); } catch (e) { }
      if (code) {
        try { await sig._req('/api/rooms/' + code + '/leave', { method: 'POST', body: JSON.stringify({ cid: gcid }) }); } catch (e) { }
        try { await sig._req('/api/rooms/' + code + '/leave', { method: 'POST', body: JSON.stringify({ cid: hcid }) }); } catch (e) { }
      }
    }
    return out;
  });
  if (unit.err) console.log('unit err:', unit.err);
  ok('lanNormServer：http 补 8765 / https 不加强端口', unit.norm.https === 'https://boat.example.com' && unit.norm.http === 'http://boat.example.com:8765' && unit.norm.bare === 'http://192.168.1.5:8765' && unit.norm.httpIp === 'http://192.168.1.5:8765' && unit.norm.ipOnly === 'http://192.168.1.5:8765', JSON.stringify(unit.norm));
  ok('relayUrl：http→ws（host 带 target）/ https→wss（guest 不带 target）', unit.url.http === 'ws://boat.example.com:8765/ws/relay?code=ABCD&cid=c1&role=host&target=c2' && unit.url.https === 'wss://boat.example.com/ws/relay?code=ABCD&cid=c1&role=guest', JSON.stringify(unit.url));
  ok('interpTargetDelay：抖动自适应且夹在 [0.08, 0.25]', Math.abs(unit.delay.d0 - 0.08) < 1e-9 && Math.abs(unit.delay.d05 - 0.155) < 1e-9 && Math.abs(unit.delay.d10 - 0.25) < 1e-9 && Math.abs(unit.delay.d50 - 0.25) < 1e-9 && Math.abs(unit.delay.dneg - 0.08) < 1e-9 && unit.delay.d0 <= unit.delay.d05 && unit.delay.d05 <= unit.delay.d10, JSON.stringify(unit.delay));
  ok('NetHost 拥塞保护：缓冲 >48KB 跳过该帧（已离线客机不计）', unit.congHigh === true && unit.congLow === false && unit.congGone === false, JSON.stringify({ high: unit.congHigh, low: unit.congLow, gone: unit.congGone }));
  ok('默认内置 STUN 服务器列表非空', unit.iceDefault === true, '');
  ok('Signal.ice() 返回含 STUN 的 ICE 配置', unit.ice.ok && unit.ice.n > 0 && unit.ice.hasStun, JSON.stringify({ n: unit.ice.n, hasStun: unit.ice.hasStun }));
  ok('probe() 返回服务器公网地址与局域网地址', unit.probe.ok && (!!unit.probe.public || unit.probe.lan > 0), JSON.stringify(unit.probe));

  console.log('--- B. RelayChannel 经 /ws/relay 通道（缓存补发 / 分片大消息 / 双向 / close）---');
  {
    const r = unit.relay || {};
    ok('RelayChannel：kind=relay、bufferedAmount 数值、双端均打开', r.kinds && r.bufType, JSON.stringify({ kinds: r.kinds, bufType: r.bufType, err: r.err || '' }));
    ok('客机先发的消息经服务器缓存，房主连上后补发收到', r.cachedOk === true && r.welcomeOk === true, JSON.stringify({ cached: r.cachedOk, welcome: r.welcomeOk }));
    ok('~390KB 大消息经中继自动分片重组（>262144 字节）', r.bigBytes > 262144 && r.bigOk === true, 'bytes=' + r.bigBytes + ' send=' + r.sBig);
    ok('反向大消息经中继同样完整', r.backOk === true, 'send=' + r.sBack);
    ok('大消息之间穿插的小消息正常送达（不被分片流吞掉或阻塞）', r.smallOk === true, '');
    ok('RelayChannel.close() 立即关闭并标记 closed', r.closedOk === true, '');
  }

  // ===== C. 强制经服务器中继的整局 =====
  console.log('--- C. 强制服务器中继（connMode=relay）整局 ---');
  await openLan(H); await openLan(G);
  ok('联机弹窗就绪：两端均已拉取服务器 ICE 配置', await H.evaluate(() => Array.isArray(window.__app.lanIce) && window.__app.lanIce.length > 0) && await G.evaluate(() => Array.isArray(window.__app.lanIce) && window.__app.lanIce.length > 0), '');
  await H.select('#lan-conn-mode', 'relay'); await G.select('#lan-conn-mode', 'relay');
  ok('连接方式选为「始终经服务器中继」并写入本地存档', await H.evaluate(() => localStorage.getItem('boat-lan-conn') === 'relay' && window.__app.lanConnMode() === 'relay') && await G.evaluate(() => localStorage.getItem('boat-lan-conn') === 'relay'), '');
  await H.evaluate(() => { document.getElementById('lan-nick').value = '公网房主'; });
  await H.click('#lan-btn-host');
  const hC0 = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 12000, 'H create C');
  const codeC = hC0 ? hC0.code : '';
  await G.evaluate((c) => { document.getElementById('lan-nick').value = '公网客机'; document.getElementById('lan-code-in').value = c; }, codeC);
  await G.click('#lan-btn-join');
  const gC = await waitRoom(G, s => s.role === 'guest' && s.players.length === 2 && s.gotRoom, 30000, 'G join relay C');
  const hC = await waitRoom(H, s => s.players.length === 2 && s.players.some(p => p.name === '公网客机'), 20000, 'H sees guest C');
  const gCInfo = await G.evaluate(() => { const r = window.__app.room || {}; return { connMode: r.connMode, relayStarted: !!r.relayStarted, kind: r.session && r.session.kind, gotRoom: !!r._gotRoom, names: (r.players || []).map(p => p.name) }; });
  const hCInfo = await H.evaluate(() => { const r = window.__app.room || {}; return { connMode: r.connMode, peers: [...(r.peers ? r.peers.values() : [])].map(p => ({ mode: p.mode, kind: p.session && p.session.kind, connected: !!p.connected })) }; });
  ok('强制中继：客机不经 WebRTC，直接经服务器中继连上房主并完成握手', !!gC && !!hC && gCInfo.connMode === 'relay' && gCInfo.relayStarted && gCInfo.kind === 'relay' && gCInfo.gotRoom === true, JSON.stringify(gCInfo));
  ok('强制中继：房主端该客机会话为 relay 且已连接', hCInfo.connMode === 'relay' && hCInfo.peers.length === 1 && hCInfo.peers[0].mode === 'relay' && hCInfo.peers[0].kind === 'relay' && hCInfo.peers[0].connected, JSON.stringify(hCInfo));
  ok('强制中继：双端大厅玩家列表一致', JSON.stringify(gCInfo.names) === JSON.stringify(['公网房主', '公网客机']) && !!hC && hC.players.map(p => p.name).join(',') === '公网房主,公网客机', JSON.stringify(gCInfo.names));

  await G.click('#room-ready');
  await waitRoom(H, s => s.players.some(p => !p.host && p.ready), 8000, 'H sees guest ready C');
  await H.click('#room-start');
  const sH = await waitFor(H, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 90000, 200);
  const sG = await waitFor(G, () => { const b = window.__app.battle; return !!(b && b.ships && b.ships.length === 2); }, 90000, 200);
  ok('强制中继对局：双方进入 2 舰战斗', sH && sG, JSON.stringify({ host: sH, guest: sG }));
  // 客机持续收到快照：NetGuest 已同步，且关键帧至少推进两帧（软件渲染下游戏时间走得慢，不能按 game.time 判断）
  const flowC = await waitFor(G, () => {
    const b = window.__app.battle; if (!b || b.ended) return false;
    const ng = b.netGuest, kf = ng && ng.kf && ng.kf[0];
    return !!(ng && ng._synced && kf && kf.cur && kf.prev && kf.cur.t > kf.prev.t);
  }, 90000, 200);
  const bGui = await G.evaluate(() => {
    const b = window.__app.battle, ng = b.netGuest;
    return {
      role: b.netMode, ships: b.ships.length, kind: ng && ng.session && ng.session.kind,
      delay: ng ? +ng.delay.toFixed(3) : -1, jitter: ng ? +ng._jitter.toFixed(4) : -1,
      hud: (document.getElementById('hud-team-status') || {}).textContent || '',
    };
  });
  const bHui = await H.evaluate(() => {
    const b = window.__app.battle, nh = b.netHost;
    return { role: b.netMode, ships: b.ships.length, peers: nh ? nh.peers.map(p => ({ kind: p.session && p.session.kind, open: !!(p.session && p.session.open) })) : [] };
  });
  ok('强制中继对局：客机经中继持续收到快照（物理/插值推进）', flowC === true && bGui.kind === 'relay', JSON.stringify({ flow: flowC, kind: bGui.kind, delay: bGui.delay, jitter: bGui.jitter }));
  ok('强制中继对局：房主侧战斗数据通道为 relay 且打开', bHui.role === 'host' && bHui.peers.length === 1 && bHui.peers[0].kind === 'relay' && bHui.peers[0].open === true, JSON.stringify(bHui));
  ok('客机 HUD 显示「服务器中继」', bGui.hud.indexOf('服务器中继') >= 0, bGui.hud);
  ok('客机自适应插值延迟在 [0.08, 0.25] 秒内', bGui.delay >= 0.08 - 1e-6 && bGui.delay <= 0.25 + 1e-6, 'delay=' + bGui.delay + ' jitter=' + bGui.jitter);

  // ===== D1. 自动模式：客机侧 WebRTC 不可用 → 自动回退中继 =====
  console.log('--- D1. 自动模式 · 客机 WebRTC 不可用 → 回退中继 ---');
  ok('回到联机首页（房主）', await resetToLobby(H), '');
  await sleep(400);
  ok('回到联机首页（客机）', await resetToLobby(G), '');
  await H.select('#lan-conn-mode', 'auto'); await G.select('#lan-conn-mode', 'auto');
  ok('连接方式选回「自动」并写入本地存档', await H.evaluate(() => localStorage.getItem('boat-lan-conn') === 'auto' && window.__app.lanConnMode() === 'auto') && await G.evaluate(() => window.__app.lanConnMode() === 'auto'), '');
  await G.evaluate(() => { window.__RTC_ORIG = window.RTCPeerConnection; window.RTCPeerConnection = function () { throw new Error('模拟：WebRTC 不可用'); }; });
  await H.evaluate(() => { document.getElementById('lan-nick').value = '自动房主1'; });
  await H.click('#lan-btn-host');
  const hD1 = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 12000, 'H create D1');
  const codeD1 = hD1 ? hD1.code : '';
  await G.evaluate((c) => { document.getElementById('lan-nick').value = '自动客机1'; document.getElementById('lan-code-in').value = c; }, codeD1);
  await G.click('#lan-btn-join');
  const gD1 = await waitRoom(G, s => s.role === 'guest' && s.players.length === 2 && s.gotRoom, 30000, 'G fallback relay D1');
  const gD1i = await G.evaluate(() => { const r = window.__app.room || {}; return { connMode: r.connMode, kind: r.session && r.session.kind, relayStarted: !!r.relayStarted, gotRoom: !!r._gotRoom }; });
  const hD1i = await H.evaluate(() => { const r = window.__app.room || {}; return { peers: [...(r.peers ? r.peers.values() : [])].map(p => ({ mode: p.mode, kind: p.session && p.session.kind, connected: !!p.connected })) }; });
  ok('D1 客机 WebRTC 建连失败 → 自动回退服务器中继并完成握手', !!gD1 && gD1i.connMode === 'auto' && gD1i.relayStarted === true && gD1i.kind === 'relay' && gD1i.gotRoom === true && hD1i.peers.length === 1 && hD1i.peers[0].mode === 'relay' && hD1i.peers[0].kind === 'relay' && hD1i.peers[0].connected, JSON.stringify({ g: gD1i, h: hD1i }));

  // ===== D2. 自动模式：房主侧 WebRTC 不可用 → 自动回退中继 =====
  console.log('--- D2. 自动模式 · 房主 WebRTC 不可用 → 回退中继 ---');
  await G.evaluate(() => { if (window.__RTC_ORIG) window.RTCPeerConnection = window.__RTC_ORIG; });
  ok('回到联机首页（房主 D2）', await resetToLobby(H), '');
  await sleep(400);
  ok('回到联机首页（客机 D2）', await resetToLobby(G), '');
  await H.evaluate(() => { window.__RTC_ORIG = window.RTCPeerConnection; window.RTCPeerConnection = function () { throw new Error('模拟：WebRTC 不可用'); }; });
  await H.evaluate(() => { document.getElementById('lan-nick').value = '自动房主2'; });
  await H.click('#lan-btn-host');
  const hD2 = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 12000, 'H create D2');
  const codeD2 = hD2 ? hD2.code : '';
  await G.evaluate((c) => { document.getElementById('lan-nick').value = '自动客机2'; document.getElementById('lan-code-in').value = c; }, codeD2);
  await G.click('#lan-btn-join');
  const gD2 = await waitRoom(G, s => s.role === 'guest' && s.players.length === 2 && s.gotRoom, 30000, 'G fallback relay D2');
  const gD2i = await G.evaluate(() => { const r = window.__app.room || {}; return { connMode: r.connMode, kind: r.session && r.session.kind, relayStarted: !!r.relayStarted, gotRoom: !!r._gotRoom }; });
  const hD2i = await H.evaluate(() => { const r = window.__app.room || {}; return { peers: [...(r.peers ? r.peers.values() : [])].map(p => ({ mode: p.mode, kind: p.session && p.session.kind, connected: !!p.connected })) }; });
  ok('D2 房主 WebRTC 建连失败 → 通知客机切中继并完成握手', !!gD2 && gD2i.connMode === 'auto' && gD2i.relayStarted === true && gD2i.kind === 'relay' && gD2i.gotRoom === true && hD2i.peers.length === 1 && hD2i.peers[0].mode === 'relay' && hD2i.peers[0].kind === 'relay' && hD2i.peers[0].connected, JSON.stringify({ g: gD2i, h: hD2i }));
  await H.evaluate(() => { if (window.__RTC_ORIG) window.RTCPeerConnection = window.__RTC_ORIG; });

  // ===== E. 邀请链接（?room=CODE 自动加入） =====
  console.log('--- E. 邀请链接与 ?room=CODE 自动加入 ---');
  ok('回到联机首页（房主 E）', await resetToLobby(H), '');
  await sleep(400);
  ok('回到联机首页（客机 E）', await resetToLobby(G), '');
  await H.select('#lan-conn-mode', 'relay'); await G.select('#lan-conn-mode', 'relay');
  await H.evaluate(() => { document.getElementById('lan-nick').value = '链接房主'; });
  await H.click('#lan-btn-host');
  const hE = await waitRoom(H, s => s.role === 'host' && s.players.length === 1 && !!s.code, 12000, 'H create E');
  const codeE = hE ? hE.code : '';
  const inv = await H.evaluate(() => { const r = window.__app.room || {}; return { code: r.code, ib: window.__app.inviteBase(), pub: window.__app.lanPublic || '', status: (document.getElementById('room-status') || {}).textContent || '' }; });
  ok('房间状态提示包含邀请链接（/index.html?room=CODE）', inv.status.indexOf('/index.html?room=' + inv.code) >= 0, inv.status);
  if (PUB) ok('inviteBase() 优先使用服务器 --public-url 配置的公网地址', inv.ib === PUB, JSON.stringify({ ib: inv.ib, pub: PUB }));
  else ok('未配置公网地址时 inviteBase() 不返回 localhost', inv.ib === '' || !/localhost|127\.0\.0\.1/.test(inv.ib), 'ib=' + inv.ib);
  await H.click('#room-copy-link');
  const copyOk = await waitFor(H, () => { const s = (document.getElementById('room-status') || {}).textContent || ''; return s.indexOf('邀请链接已复制') >= 0 || s.indexOf('无法生成好友可用的邀请链接') >= 0; }, 5000);
  const copyTxt = await txt(H, '#room-status');
  if (inv.ib) ok('点击「复制邀请链接」：状态提示已复制的链接（含 ?room=CODE）', copyOk && copyTxt.indexOf('邀请链接已复制：' + inv.ib + '/index.html?room=' + codeE) >= 0, copyTxt);
  else ok('点击「复制邀请链接」：无可用公网/局域网地址时给出降级提示', copyOk && copyTxt.indexOf('无法生成好友可用的邀请链接') >= 0, copyTxt);

  // 新开页面（新“好友”）打开邀请链接：自动打开联机并加入房间
  let G2 = null, ctx2 = null;
  try {
    // 独立浏览器上下文模拟「另一台设备上的好友」：localStorage 完全隔离（不共享本机的昵称/服务器设置）
    ctx2 = await bG.createBrowserContext();
    G2 = await ctx2.newPage();
    await G2.setViewport({ width: 1280, height: 760 });
    G2.on('pageerror', e => { errs.push('G2: ' + e.message); console.log('[pageerror G2]', e.message); });
    G2.on('console', m => { if (m.type() === 'error') console.log('[cerr G2]', m.text().slice(0, 300)); });
    G2.on('dialog', d => d.dismiss().catch(() => { }));
    await G2.goto(PAGE_URL + '?room=' + codeE + '&srv=127.0.0.1:8765', { waitUntil: 'load', timeout: 120000 });
    await sleep(1000);
    await G2.evaluate(() => { window.alert = () => { }; });
    const g2 = await waitFor(G2, () => { const a = window.__app, r = a.room; return !!(r && r.role === 'guest' && r._gotRoom && r.players && r.players.length === 2); }, 40000, 200);
    const g2i = await G2.evaluate(() => {
      const a = window.__app, r = a.room || {};
      const m = document.getElementById('lan-modal');
      return {
        code: r.code, role: r.role, gotRoom: !!r._gotRoom, names: (r.players || []).map(p => p.name),
        modalOpen: !!m && !m.classList.contains('hidden'),
        srvSaved: localStorage.getItem('boat-lan-server') || '',
        autoRoomCleared: !a._autoRoom,
      };
    });
    const hE1 = await waitRoom(H, s => s.players.length === 2, 20000, 'H sees link guest E');
    // 好友是全新设备（独立 localStorage）：昵称为首次随机昵称，只要求双端玩家列表为「房主 + 1 名客机」且一致
    const hNames = hE1 ? hE1.players.map(p => p.name) : [];
    const sameNames = hNames.length === 2 && g2i.names.length === 2 && hNames.join(',') === g2i.names.join(',') && g2i.names[0] === '链接房主' && g2i.names[1] && g2i.names[1] !== '链接房主';
    ok('打开邀请链接 ?room=CODE：自动打开联机弹窗并加入房间（双端玩家一致）', g2 === true && g2i.role === 'guest' && g2i.gotRoom === true && g2i.code === codeE && g2i.modalOpen === true && g2i.autoRoomCleared === true && sameNames, JSON.stringify(g2i));
    ok('邀请链接携带 &srv=：已把联机服务器写入本地（http://127.0.0.1:8765）', g2i.srvSaved === 'http://127.0.0.1:8765', g2i.srvSaved);
  } finally {
    if (ctx2) { try { await ctx2.close(); } catch (e) { } }
    else if (G2) { try { await G2.close(); } catch (e) { } }
  }

  ok('全程无页面脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
} catch (e) {
  fail++; console.log('FAIL 测试异常:', e && e.stack || e);
} finally {
  for (const p of [H, G]) { try { if (p) await p.evaluate(() => { try { window.__app.leaveRoom(); } catch (e) { } }); } catch (e) { } }
  for (const b of browsers) { try { await b.close(); } catch (e) { } }
  console.log(`\n== 公网联机（中继 / 回退 / 邀请链接 / 流畅性）: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
  process.exit(fail ? 1 : 0);
}
