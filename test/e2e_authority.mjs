// 服务器权威战斗端到端测试（v0.1.1）：
// 网关机器上的 authority.mjs 负责战斗模拟，房主浏览器不参与计算；房主中途离开对局照常继续并正常结算。
// 运行前先 `python server.py`（默认会自动启动 authority）。在 test/ 目录执行：node e2e_authority.mjs
import puppeteer from 'puppeteer-core';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BOAT_BASE || 'http://127.0.0.1:8765';
const PAGE_URL = BASE + '/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); } else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); } };
const waitFor = async (page, fn, timeout = 20000, label = '', ...args) => {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await page.evaluate(fn, ...args); if (last) return last; } catch (e) { }
    await sleep(150);
  }
  console.log('waitFor timeout:', label, JSON.stringify(last));
  return null;
};
const launch = () => puppeteer.launch({
  executablePath: CHROME, headless: 'new', protocolTimeout: 180000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
const errors = [];
async function newPage(browser, tag) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on('pageerror', e => { errors.push(tag + ': ' + e.message); console.log('[pageerror ' + tag + ']', e.message); });
  page.on('console', m => { if (m.type() === 'error') console.log('[cerr ' + tag + ']', m.text().slice(0, 260)); });
  await page.goto(PAGE_URL, { waitUntil: 'load' });
  await sleep(900);
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
}
async function openLan(page) {
  await page.evaluate(() => document.getElementById('btn-lan-battle').click());
  await waitFor(page, () => { const a = window.__app; return !!(a.lan && a.lan.apiOk) && !document.getElementById('lan-modal').classList.contains('hidden'); }, 10000, 'open lan');
}
const snap = page => page.evaluate(() => { const a = window.__app, r = a.room, b = a.battle; return { state: a.state, room: r ? { role: r.role, phase: r.phase, players: r.players.length, ready: r.players.map(p => !!p.ready), closed: !!r.closed, code: r.code } : null, battle: b ? { netMode: b.netMode, serverAuth: !!b.config.net?.serverAuth, hasAuthority: !!b.config.net?.authority, hasNetHost: !!b.netHost, hasNetGuest: !!b.netGuest, ended: b.ended, selfIndex: b.selfIndex, ships: b.ships.map(s => ({ name: s.name, blocks: s.blocks.length, x: +s.x.toFixed(1), z: +s.z.toFixed(1), speed: +s.speed.toFixed(1), status: s.status, isPlayer: s.isPlayer, isGuest: s.isGuest })) } : null }; });

const bH = await launch(), bG = await launch();
let H = null, G = null;
try {
  // 先确认网关提供了权威战斗服务
  const ping = await (await fetch(BASE + '/api/ping')).json();
  ok('网关 /api/ping 提供权威战斗服务地址', ping.ok && ping.authority && ping.authority.ok && !!ping.authority.port, JSON.stringify(ping.authority));
  H = await newPage(bH, 'H'); G = await newPage(bG, 'G');
  await openLan(H);
  await H.evaluate(() => { document.getElementById('lan-nick').value = '房主甲'; });
  await H.click('#lan-btn-host');
  const r0 = await waitFor(H, () => { const r = window.__app.room; return r && r.role === 'host' && r.players.length === 1 ? { code: r.code } : null; }, 10000, 'host creates room');
  ok('房主创建房间获得 4 位房间码', !!r0 && /^[A-Z0-9]{4}$/.test(r0.code), r0 && r0.code);
  await openLan(G);
  await G.evaluate(() => { document.getElementById('lan-nick').value = '客机甲'; });
  const joinHit = await waitFor(G, (code) => {
    const rows = [...document.querySelectorAll('#lan-room-list .lan-room-row')];
    const row = rows.find(x => (x.querySelector('.lrr-code') || {}).textContent?.trim() === code);
    if (!row) return null; row.querySelector('button').click(); return true;
  }, 12000, 'guest sees room row', r0.code);
  const jH = await waitFor(H, () => { const r = window.__app.room; return r.players.length === 2 && r.players.some(p => p.name === '客机甲') ? r.players.map(p => p.name + ':' + p.team) : null; }, 20000, 'host sees guest');
  const jG = await waitFor(G, () => { const r = window.__app.room; return r && r.players.length === 2 && r.players.some(p => p.name === '房主甲') ? r.players.map(p => p.name + ':' + p.team) : null; }, 20000, 'guest sees room');
  ok('房间列表加入成功，双端大厅名单一致', joinHit && !!jH && !!jG && jH.join(',') === jG.join(','), jH && jH.join(','));
  await G.evaluate(() => document.getElementById('room-ready').click());
  const ready = await waitFor(H, () => { const r = window.__app.room; return r.players.length === 2 && r.players.every(p => p.host || p.ready) ? true : null; }, 10000, 'guest ready');
  ok('客机准备后房主可开局', !!ready);
  await H.evaluate(() => document.getElementById('room-start').click());

  const hb = await waitFor(H, () => { const a = window.__app, b = a.battle; if (a.state !== 'battle' || !b || b.netMode !== 'guest' || !b.netGuest) return null; return !!(b.config.net.serverAuth && b.config.net.authority && b.netGuest.kf && b.netGuest.kf[0] && b.netGuest.kf[0].cur) ? snapPage() : null; function snapPage() { return { ok: 1 }; } }, 30000, 'host client battle');
  const gb = await waitFor(G, () => { const a = window.__app, b = a.battle; if (a.state !== 'battle' || !b || b.netMode !== 'guest' || !b.netGuest) return null; return !!(b.config.net.serverAuth && b.config.net.authority && b.netGuest.kf && b.netGuest.kf[0] && b.netGuest.kf[0].cur) ? { ok: 1 } : null; }, 30000, 'guest client battle');
  const sH0 = await snap(H), sG0 = await snap(G);
  ok('双方进入服务器权威模式：Battle 为 guest 渲染端，没有本地 NetHost', !!hb && !!gb && sH0.battle.netMode === 'guest' && sG0.battle.netMode === 'guest' && sH0.battle.serverAuth && sG0.battle.serverAuth && sH0.battle.hasAuthority && sG0.battle.hasAuthority && !sH0.battle.hasNetHost && !sG0.battle.hasNetHost && sH0.battle.hasNetGuest && sG0.battle.hasNetGuest, JSON.stringify({ H: sH0.battle && { netMode: sH0.battle.netMode, serverAuth: sH0.battle.serverAuth, hasNetHost: sH0.battle.hasNetHost }, G: sG0.battle && { netMode: sG0.battle.netMode, hasNetHost: sG0.battle.hasNetHost } }));
  ok('双端按 roster 生成同样的 2 艘舰，房主/客机下标正确', sH0.battle.ships.length === 2 && sG0.battle.ships.length === 2 && sH0.battle.selfIndex === 0 && sG0.battle.selfIndex === 1 && sH0.battle.ships[0].x === sG0.battle.ships[0].x && sH0.battle.ships[1].x === sG0.battle.ships[1].x, JSON.stringify({ H: sH0.battle.ships, G: sG0.battle.ships }));

  // 房主按 W 前进：客机也必须看到房主的船在动，说明输入经权威服务 → 快照 → 两端渲染
  const hx0 = sG0.battle.ships[0].x;
  await H.keyboard.down('KeyW');
  const movedG = await waitFor(G, (x0) => { const b = window.__app.battle; return (b && b.ships[0].x - x0 > 3 && b.ships[0].speed > 1) ? { x: b.ships[0].x, speed: b.ships[0].speed } : null; }, 15000, 'host ship moves on guest', hx0);
  await H.keyboard.up('KeyW');
  await sleep(250);
  const sH1 = await snap(H), sG1 = await snap(G);
  ok('房主输入经权威服务器生效：房主自己的渲染与客机看到的 0 号舰都在前进', !!movedG && Math.abs(sH1.battle.ships[0].x - hx0) > 3 && Math.abs(sG1.battle.ships[0].x - hx0) > 3 && sH1.battle.ships[0].speed > 1 && sG1.battle.ships[0].speed > 1, JSON.stringify({ x0: hx0, movedG, H: sH1.battle.ships[0], G: sG1.battle.ships[0] }));
  // 客机按 W 前进：两端都能看到 1 号舰在动
  const gx0 = sG1.battle.ships[1].x;
  await G.keyboard.down('KeyW');
  const movedH = await waitFor(H, (x0) => { const b = window.__app.battle; return (b && Math.abs(b.ships[1].x - x0) > 3 && b.ships[1].speed > 1) ? { x: b.ships[1].x, speed: b.ships[1].speed } : null; }, 15000, 'guest ship moves on host', gx0);
  await G.keyboard.up('KeyW');
  await sleep(250);
  const sH2 = await snap(H), sG2 = await snap(G);
  ok('客机输入经权威服务器生效：两端的 1 号舰都在前进', !!movedH && Math.abs(sG2.battle.ships[1].x - gx0) > 3 && Math.abs(sH2.battle.ships[1].x - gx0) > 3 && sH2.battle.ships[1].speed > 1 && sG2.battle.ships[1].speed > 1, JSON.stringify({ gx0, movedH, G: sG2.battle.ships[1], H: sH2.battle.ships[1] }));
  ok('对局进行中、尚未结束', !sH2.battle.ended && !sG2.battle.ended && sG2.state === 'battle');

  // 房主直接退出（关页面）——权威服务器上的对局应继续，并最终正常结算给剩下的客机
  await H.close(); H = null;
  const after = await waitFor(G, () => { const a = window.__app; return a.state === 'result' ? { state: a.state, title: document.getElementById('result-title').textContent, sub: document.getElementById('result-sub').textContent, hasRoom: !!a.room, roomClosed: !!(a.room && a.room.closed), resultNet: (document.getElementById('result-net') || {}).textContent || '' } : null; }, 15000, 'guest gets result after host left');
  ok('房主中途退出后对局由权威服务器继续并正常结算（客机收到结算判胜）', !!after && after.state === 'result' && after.title.indexOf('胜利') >= 0, JSON.stringify(after));
  ok('房主退出后结算屏提示房间已结束、仍展示结果', !!after && after.hasRoom && after.roomClosed && after.resultNet.indexOf('房间') >= 0, JSON.stringify(after));
  ok('全程无页面运行时错误', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  fail++; console.log('TEST ERROR', e && e.stack || e);
} finally {
  try { if (H) await H.close(); } catch (e) { }
  try { if (G) await G.close(); } catch (e) { }
  try { await bH.close(); } catch (e) { }
  try { await bG.close(); } catch (e) { }
}
console.log(`\n== 服务器权威联机测试: ${pass} 通过, ${fail} 失败, JS 错误 ${errors.length} ==`);
process.exit(fail ? 1 : 0);
