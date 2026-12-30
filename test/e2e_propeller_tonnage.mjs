// v0.1.2 回归：
//  A. 螺旋桨必须完全浸没在水下才有动力（静态判定 / 边界 / 模板船正常 / 运行时随横倾·下沉刷新 / 出水停转 / HUD 提示）；
//  B. 联机房间「吨位档次要求」：房主设置（预设 + 自定义上下限 + 非法范围校验），只允许总吨位在范围内的战舰加入；
//     加入时不符合直接拒绝并告知实际吨位；房间内不符合者标记「吨位不符」、不能准备/开始；合法后正常开局。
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
async function newPage(browser, tag) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  page.on('pageerror', e => { errs.push(tag + ': ' + e.message); console.log('[pageerror ' + tag + ']', e.message); });
  page.on('console', m => { if (m.type() === 'error') console.log('[cerr ' + tag + ']', m.text().slice(0, 300)); });
  page.on('dialog', d => d.dismiss().catch(() => { }));
  await page.goto(PAGE_URL, { waitUntil: 'load', timeout: 120000 });
  await sleep(1000);
  await page.evaluate(() => { window.alert = () => { }; });
  return page;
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
async function openLan(page) {
  await page.click('#btn-lan-battle');
  await waitFor(page, () => {
    const m = document.getElementById('lan-modal');
    return !!m && !m.classList.contains('hidden') && document.getElementById('lan-ship-select').options.length > 0;
  }, 9000);
  await waitFor(page, () => !!(window.__app.lan && window.__app.lan.apiOk === true), 10000);
}
async function pickTemplateTier(page, tier) {
  return page.evaluate(async (t) => {
    const { makeTemplate } = await import('./js/designs.js?v=0.1.2');
    const { fullStats } = await import('./js/shipdata.js?v=0.1.2');
    const store = await import('./js/store.js?v=0.1.2');
    const sd = makeTemplate(t);
    window.__app.shipData = sd;
    try { store.setCurrent(sd); } catch (e) { }
    window.__app.updateMenu();
    if (window.__app.lan) { window.__app.lan.shipKey = 'current'; window.__app.lanPopulateShips(); }
    const app = window.__app;
    if (app.room && app.room.phase === 'lobby') app.lanPickShip('current');
    const st = fullStats(sd);
    return { name: sd.meta.name, weight: Math.round(st.weight), blocks: sd.blocks.length };
  }, tier);
}
async function snapRoom(page) {
  return page.evaluate(() => {
    const r = window.__app.room; if (!r) return null;
    return {
      code: r.code, role: r.role, phase: r.phase,
      tonnage: r.tonnage ? { min: r.tonnage.min, max: r.tonnage.max } : null,
      status: (document.getElementById('room-status') || {}).textContent || '',
      players: r.players.map(p => ({ id: p.id, name: p.name, team: p.team, ready: !!p.ready, host: !!p.host, ship: p.ship ? { name: p.ship.name, weight: p.ship.weight, ok: p.ship.ok } : null })),
    };
  });
}
async function waitRoom(page, pred, timeout = 20000, label = '') {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await snapRoom(page); if (last && pred(last)) return last; } catch (e) { }
    await sleep(150);
  }
  console.log('waitRoom timeout:', label, JSON.stringify(last));
  return null;
}

let browser, H, G, ctxG;
try {
  let ping = null;
  try { ping = await (await fetch(BASE + '/api/ping')).json(); } catch (e) { }
  ok('联机服务器在线', !!(ping && ping.ok && ping.app === 'iron-sea-signal'), BASE);
  if (!ping || !ping.ok) throw new Error('请先运行 python server.py --port 8765');

  browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
    args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox',
      '--autoplay-policy=no-user-gesture-required'],
  });
  H = await newPage(browser, 'H');
  ctxG = await browser.createBrowserContext();
  G = await ctxG.newPage();
  await G.setViewport({ width: 1280, height: 760 });
  G.on('pageerror', e => { errs.push('G: ' + e.message); console.log('[pageerror G]', e.message); });
  G.on('dialog', d => d.dismiss().catch(() => { }));
  await G.goto(PAGE_URL, { waitUntil: 'load', timeout: 120000 });
  await sleep(1000);
  await G.evaluate(() => { window.alert = () => { }; });

  // ===== A. 螺旋桨在水下才有动力 =====
  console.log('--- A. 螺旋桨必须完全浸没在水下 ---');
  const partA = await H.evaluate(async () => {
    const checks = [];
    const ok = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const { ShipData, fullStats, computeStats, propWeights, propUnderwater } = await import('./js/shipdata.js?v=0.1.2');
    const { makeTemplate, makeShip } = await import('./js/designs.js?v=0.1.2');
    const { Battle } = await import('./js/game.js?v=0.1.2');
    const app = window.__app;
    const out = {};

    // A1. 纯函数：桨叶最高点 = cy + dia/2；在水面及以下（含 0.05m 容差）算在水下，露出即不算
    const pb = { type: 'propeller', x: 2, y: 3, z: 1, dir: 2, params: { blades: 2 } }; // cy=3.5, dia=2 → top=4.5
    out.boundary = {
      wl45: propUnderwater(pb, 4.5), wl455: propUnderwater(pb, 4.55), wl444: propUnderwater(pb, 4.44),
      pb1: propUnderwater({ type: 'propeller', x: 2, y: 3, z: 1, dir: 2, params: { blades: 1 } }, 4.01),
    };
    ok('A1 判定边界：桨叶最高点不高于水面才算在水下（含 0.05m 容差，露出一截即出水）',
      out.boundary.wl45 === true && out.boundary.wl455 === true && out.boundary.wl444 === false && out.boundary.pb1 === true, out.boundary);

    // A2. 甲板顶部（水线以上）装螺旋桨 → 无推力无转向；水线以下 → 有推力
    const box = (props) => {
      const sd = new ShipData();
      for (let x = 0; x < 10; x++) for (let y = 0; y < 5; y++) for (let z = 0; z < 5; z++) sd.add('hull', x, y, z);
      for (const p of props) sd.add('propeller', p[0], p[1], p[2], { blades: p[3] }, undefined, 2);
      return sd;
    };
    const drySd = box([[2, 5, 1, 2]]); // 贴在甲板顶面（y=5..6）
    const wetSd = box([[-1, 1, 0, 2]]); // 船尾水下
    const drySt = fullStats(drySd), wetSt = fullStats(wetSd);
    const dryP = drySd.blocks.find(b => b.type === 'propeller'), wetP = wetSd.blocks.find(b => b.type === 'propeller');
    const wDry = propWeights(dryP, drySt), wWet = propWeights(wetP, wetSt);
    out.static = {
      dry: { wl: +drySt.waterlineY.toFixed(2), thrust: +wDry.thrust.toFixed(0), turn: +wDry.turn.toFixed(0), speed: +drySt.speed.toFixed(2), thrustAll: +drySt.thrust.toFixed(0) },
      wet: { wl: +wetSt.waterlineY.toFixed(2), thrust: +wWet.thrust.toFixed(0), turn: +wWet.turn.toFixed(0), speed: +wetSt.speed.toFixed(2), thrustAll: +wetSt.thrust.toFixed(0) },
    };
    ok('A2 甲板顶（水线以上）外露螺旋桨：推力/转向为 0，整船无推进力',
      wDry.thrust === 0 && wDry.turn === 0 && drySt.thrust === 0 && drySt.speed === 0, out.static.dry);
    ok('A3 船尾水下螺旋桨：正常产生推力与转向', wWet.thrust > 0 && wWet.turn > 0 && wetSt.thrust > 0 && wetSt.speed > 1, out.static.wet);

    // A4. 模板 1~5 级与 AI 船的螺旋桨都在水下、推力正常（严格判定不误伤正常船）
    const tpl = [];
    for (const t of [1, 2, 3, 4, 5]) {
      const sd = makeTemplate(t), st = fullStats(sd);
      const props = sd.blocks.filter(b => b.type === 'propeller');
      tpl.push({ t, wl: +st.waterlineY.toFixed(2), n: props.length, wet: props.every(b => propUnderwater(b, st.waterlineY)), thrust: +st.thrust.toFixed(0), speed: +st.speed.toFixed(1) });
    }
    const aiSd = makeShip(3, 4242, 'AI测试');
    const aiSt = fullStats(aiSd);
    const aiWet = aiSd.blocks.filter(b => b.type === 'propeller').every(b => propUnderwater(b, aiSt.waterlineY));
    out.tpl = { tpl, aiWet, aiSpeed: +aiSt.speed.toFixed(1) };
    ok('A4 模板 1~5 级与 AI 船的螺旋桨均完全在水下、航速正常', tpl.every(x => x.wet && x.n > 0 && x.thrust > 0 && x.speed > 5) && aiWet && aiSt.speed > 5, out.tpl);

    // A5. 运行时：按实际横倾/下沉刷新浸没状态，出水后推力归零、桨叶停转；HUD 提示「螺旋桨出水」
    const mkBattle = (sd) => {
      app.ais = [{ tier: 1, ally: false, name: '靶船', sd: makeShip(1, 11, 'T') }];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0];
      P.ai = null; P.speed = 0; P.throttle = 0;
      return { bt, P };
    };
    {
      const { bt, P } = mkBattle(wetSd);
      const wp = P.blocks.find(b => b.type === 'propeller');
      const wet0 = wp.wet === true, trWet = P.thrustRatio();
      // 横倾 2rad 把位于一舷的螺旋桨抬出水面
      P.roll = 2.0; P.pitch = 0; P.extraCells = 0;
      P.updatePropWet();
      const wetAfterRoll = wp.wet, trDry = P.thrustRatio();
      // 回正
      P.roll = 0; P.updatePropWet();
      const wetAgain = wp.wet, trAgain = P.thrustRatio();
      out.runtime = { wet0, trWet: +trWet.toFixed(3), wetAfterRoll, trDry: +trDry.toFixed(3), wetAgain, trAgain: +trAgain.toFixed(3) };
      ok('A5 运行时判定：正浮时螺旋桨在水下有效，横倾抬出水面后浸没标记为 false 且推力比例归零，回正恢复',
        wet0 && trWet > 0 && wetAfterRoll === false && trDry === 0 && wetAgain === true && trAgain > 0, out.runtime);
      // 桨叶：在水下才转；出水停转
      const rot0 = wp.meta.prop.rotation.x;
      P.roll = 0; wp.wet = true; P.update(0.1, 1);
      const rot1 = wp.meta.prop.rotation.x;
      wp.wet = false; P.update(0.1, 1);
      const rot2 = wp.meta.prop.rotation.x;
      out.spin = { rot0: +rot0.toFixed(3), rot1: +rot1.toFixed(3), rot2: +rot2.toFixed(3) };
      ok('A6 桨叶转动：在水下时转动，出水（wet=false）后停转', rot1 > rot0 && Math.abs(rot2 - rot1) < 1e-6, out.spin);
      bt.dispose();
    }
    {
      // 出水状态下的 HUD 状态标签
      const { bt, P } = mkBattle(drySd);
      P.roll = 0; P.updatePropWet();
      bt.updateHUD(0.016);
      const html = (document.getElementById('dash-status') || {}).innerHTML || '';
      out.hud = { hasChip: html.indexOf('螺旋桨出水') >= 0, text: html.replace(/<[^>]+>/g, ' ').slice(0, 120), tr: +P.thrustRatio().toFixed(2) };
      ok('A7 HUD 提示「螺旋桨出水 · 无动力」', P.thrustRatio() === 0 && out.hud.hasChip, out.hud);
      bt.dispose();
      app.showScreen('menu');
      app.ais = [];
    }
    return { checks, out };
  });
  for (const c of partA.checks) ok(c.name, c.ok, c.detail);

  // ===== B. 房间吨位档次要求 =====
  console.log('--- B. 联机房间吨位要求 ---');
  await openLan(H);
  await H.evaluate(() => { document.getElementById('lan-nick').value = '吨位房主'; window.__app.lanGetNick(); });
  const shipH = await pickTemplateTier(H, 1); // 训练艇 197t
  await H.click('#lan-btn-host');
  const hostReady = await waitFor(H, () => { const r = window.__app.room; return !!(r && r.role === 'host' && r.players.length === 1 && r.players[0].ship && r.players[0].ship.weight > 0); }, 15000);
  const code = await H.evaluate(() => window.__app.room && window.__app.room.code);
  const r0 = await snapRoom(H);
  ok('B1 房主建房：默认吨位要求为「不限」，房间大厅显示吨位设置控件',
    hostReady && r0 && r0.tonnage && r0.tonnage.min === 0 && r0.tonnage.max === 0 && (await H.evaluate(() => {
      const edit = document.getElementById('room-tonnage-edit'), ro = document.getElementById('room-tonnage-ro');
      return !!edit && !edit.classList.contains('hidden') && !!ro && ro.classList.contains('hidden') && document.getElementById('room-tonnage-preset').value === 'any';
    })), JSON.stringify({ shipH, code, tonnage: r0 && r0.tonnage }));

  // 房主设为轻型（≤500t）
  await H.select('#room-tonnage-preset', 'light');
  const setLight = await waitFor(H, () => { const r = window.__app.room; return !!(r && r.tonnage && r.tonnage.min === 0 && r.tonnage.max === 500); }, 5000);
  const sLight = { status: await txt(H, '#room-status'), label: await txt(H, '#room-tonnage-ro'), note: await txt(H, '#room-tonnage-note'), sel: await H.evaluate(() => document.getElementById('room-tonnage-preset').value) };
  ok('B2 房主选择「轻型 ≤ 500 t」：房间吨位要求生效并提示，自己的 197t 训练艇符合',
    setLight && sLight.status.indexOf('≤ 500 t') >= 0 && sLight.note.indexOf('符合') >= 0 && sLight.sel === 'light', JSON.stringify({ shipH, sLight }));

  // 客机（先开联机首页）
  await openLan(G);
  await G.evaluate(() => { document.getElementById('lan-nick').value = '吨位客机'; window.__app.lanGetNick(); });
  const joinAs = async (tier) => {
    const s = await pickTemplateTier(G, tier);
    await G.evaluate((c) => { document.getElementById('lan-code-in').value = c; }, code);
    await G.click('#lan-btn-join');
    return s;
  };

  // 1) 重型 5 级战列舰（2830t > 500t）加入 → 被拒绝并告知实际吨位
  const gHeavy = await joinAs(5);
  const rej1 = await waitFor(G, () => {
    const st = document.getElementById('lan-status');
    return !!st && st.textContent.indexOf('吨位') >= 0 && st.textContent.indexOf('无法加入') >= 0 && window.__app.room === null;
  }, 30000);
  const gSt1 = await txt(G, '#lan-status');
  const hMsg1 = await waitFor(H, () => (document.getElementById('room-status').textContent || '').indexOf('拒绝加入') >= 0, 12000);
  const hR1 = await snapRoom(H);
  ok('B3 客机用超限重型战舰（2830t）加入 ≤500t 房间：被拒绝并提示实际吨位，无法进入房间',
    rej1 && gSt1.indexOf('≤ 500 t') >= 0 && gSt1.indexOf(String(gHeavy.weight)) >= 0 && gSt1.indexOf('不符合') >= 0 && hR1 && hR1.players.length === 1 && hMsg1,
    JSON.stringify({ gHeavy, gSt1: gSt1.slice(0, 120), players: hR1 && hR1.players.length }));

  // 2) 中型 3 级驱逐舰（696t）仍超限 → 再次拒绝
  const gMid = await joinAs(3);
  const rej2 = await waitFor(G, () => {
    const st = document.getElementById('lan-status');
    return !!st && st.textContent.indexOf(String(696)) >= 0 && st.textContent.indexOf('无法加入') >= 0 && window.__app.room === null;
  }, 30000);
  const gSt2 = await txt(G, '#lan-status');
  ok('B4 换成 696t 仍超过 ≤500t：同样被拒绝并提示 696 t', rej2 && gSt2.indexOf('696') >= 0 && gSt2.indexOf('≤ 500 t') >= 0, gSt2.slice(0, 120));

  // 3) 换成轻型 1 级训练艇（197t ≤500t）→ 加入成功，客机看到只读吨位要求与符合提示
  const gLight = await joinAs(1);
  const joined = await waitFor(G, () => { const r = window.__app.room; return !!(r && r.role === 'guest' && r._gotRoom && r.players.length === 2); }, 20000);
  const gRoom = await snapRoom(G);
  const hJoined = await waitRoom(H, s => s.players.length === 2, 15000, 'H sees light guest');
  const gUi = await G.evaluate(() => ({
    note: document.getElementById('room-tonnage-note').textContent,
    ro: document.getElementById('room-tonnage-ro').textContent, roHidden: document.getElementById('room-tonnage-ro').classList.contains('hidden'),
    editHidden: document.getElementById('room-tonnage-edit').classList.contains('hidden'),
    readyDisabled: document.getElementById('room-ready').disabled, readyText: document.getElementById('room-ready').textContent.trim(),
  }));
  ok('B5 换成 197t 轻型训练艇后加入成功：客机看到只读要求「≤ 500 t」、符合提示、可准备',
    !!gRoom && !!hJoined && gRoom.tonnage && gRoom.tonnage.max === 500 && gUi.ro.indexOf('≤ 500 t') >= 0 && gUi.roHidden === false && gUi.editHidden === true && gUi.note.indexOf('符合') >= 0 && gUi.readyDisabled === false && gUi.readyText === '准备',
    JSON.stringify({ gLight, gUi, tonnage: gRoom && gRoom.tonnage }));

  // 4) 房主把要求改为「中型 500~1500t」→ 客机 197t 不符合：客机行标记吨位不符、不能准备、房主无法开始
  await H.select('#room-tonnage-preset', 'medium');
  const setMed = await waitFor(H, () => { const r = window.__app.room; return !!(r && r.tonnage && r.tonnage.min === 500 && r.tonnage.max === 1500); }, 5000);
  const gSeeMed = await waitFor(G, () => { const r = window.__app.room; return !!(r && r.tonnage && r.tonnage.min === 500 && r.tonnage.max === 1500 && r.players.every(p => !p.ready)); }, 8000);
  await sleep(400);
  const gOut = await G.evaluate(() => ({
    note: document.getElementById('room-tonnage-note').textContent,
    readyDisabled: document.getElementById('room-ready').disabled, readyText: document.getElementById('room-ready').textContent.trim(),
    myRowClass: (document.querySelector('#room-players .room-player.me') || {}).className || '',
    myRowText: (document.querySelector('#room-players .room-player.me .rp-ship') || {}).textContent || '',
    status: document.getElementById('room-status').textContent,
  }));
  // 尝试点击准备：必须无效且给出原因
  await G.evaluate(() => { const b = document.getElementById('room-ready'); if (b) b.click(); });
  await sleep(300);
  const gAfterClick = await snapRoom(G);
  const hStartMed = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim(), note: document.getElementById('room-tonnage-note').textContent }));
  ok('B6 房主改为中型 500~1500t：197t 客机被标记「吨位不符」、准备按钮禁用并显示「吨位不符」',
    setMed && gSeeMed && gOut.note.indexOf('不符合') >= 0 && gOut.note.indexOf('197') >= 0 && gOut.note.indexOf('500 ~ 1500 t') >= 0 && gOut.readyDisabled === true && gOut.readyText === '吨位不符' && gOut.myRowClass.indexOf('out-tonnage') >= 0 && gOut.myRowText.indexOf('吨位不符') >= 0,
    JSON.stringify({ gOut, gLight }));
  ok('B7 吨位不符时点击准备无效（不会被设为已准备）', gAfterClick && gAfterClick.players.every(p => !p.ready), JSON.stringify(gAfterClick && gAfterClick.players));
  ok('B8 房主端：开始按钮禁用并提示吨位不符（含客机名与要求范围）',
    hStartMed.disabled === true && hStartMed.text.indexOf('吨位不符') >= 0 && hStartMed.text.indexOf('500 ~ 1500 t') >= 0 && hStartMed.text.indexOf('吨位客机') >= 0, JSON.stringify(hStartMed));

  // 5) 房主自己换成 696t 驱逐舰（符合 500~1500）→ 房主提示符合；客机仍不符
  const hMid = await pickTemplateTier(H, 3);
  const hOwnOk = await waitFor(H, () => { const n = document.getElementById('room-tonnage-note').textContent; const r = window.__app.room; return n.indexOf('符合') >= 0 && r.players.find(p => p.host).ship.weight === 696; }, 8000);
  // 客机换成 696t 驱逐舰 → 双方均符合
  const gMid2 = await pickTemplateTier(G, 3);
  const gOk2 = await waitFor(G, () => { const n = document.getElementById('room-tonnage-note').textContent; const r = window.__app.room; const me = r.players.find(p => p.id === r.myId); return n.indexOf('符合') >= 0 && !document.getElementById('room-ready').disabled && me && me.ship.weight === 696; }, 10000);
  const hSeeG = await waitRoom(H, s => s.players.length === 2 && s.players.every(p => p.ship && p.ship.weight === 696), 10000, 'both 696');
  const hBtn1 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('B9 房主与客机都换成 696t 驱逐舰（符合 500~1500t）：双方显示符合，客机准备按钮恢复可用',
    hOwnOk && gOk2 && !!hSeeG && hBtn1.disabled === true && hBtn1.text.indexOf('准备') >= 0 && hBtn1.text.indexOf('吨位不符') < 0,
    JSON.stringify({ hMid, gMid2, hBtn1, gOk2 }));
  // 客机点准备 → 房主可开始
  await G.click('#room-ready');
  const hBothReady = await waitRoom(H, s => s.players.every(p => p.host || p.ready), 8000, 'guest ready');
  const hBtn2 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('B10 客机准备后房主开始按钮可用（显示「⚔ 开始战斗」）', !!hBothReady && hBtn2.disabled === false && hBtn2.text.indexOf('开始战斗') >= 0, JSON.stringify(hBtn2));

  // 6) 客机在大厅里换成超限的重型战列舰 → 立即被标记吨位不符并取消准备
  const gHeavy2 = await pickTemplateTier(G, 5);
  const gOut2 = await waitFor(G, () => {
    const r = window.__app.room; const me = r && r.players.find(p => p.id === r.myId);
    return !!(r && me && me.ship.weight === 2830 && me.ready === false && document.getElementById('room-ready').disabled && document.getElementById('room-ready').textContent.trim() === '吨位不符');
  }, 10000);
  const hOut2 = await waitRoom(H, s => s.players.some(p => !p.host && p.ship && p.ship.weight === 2830) && s.players.every(p => p.host || !p.ready), 10000, 'H sees guest heavy');
  const hBtn3 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('B11 客机在大厅换成 2830t 超限战舰：自动取消准备、被标记吨位不符，房主端开始按钮被禁用并提示',
    gOut2 && !!hOut2 && hBtn3.disabled === true && hBtn3.text.indexOf('吨位不符') >= 0, JSON.stringify({ gHeavy2, hBtn3 }));

  // 7) 客机换回 696t 并准备
  const gBack = await pickTemplateTier(G, 3);
  await waitFor(G, () => { const me = window.__app.room && window.__app.room.players.find(p => p.id === window.__app.room.myId); return !!(me && me.ship.weight === 696 && !document.getElementById('room-ready').disabled && document.getElementById('room-ready').textContent.trim() === '准备'); }, 10000);
  await G.click('#room-ready');
  await waitRoom(H, s => s.players.every(p => p.host || p.ready), 8000, 'guest ready again');

  // 8) 自定义吨位范围：非法下限>上限被拒绝且不改变原要求
  await H.select('#room-tonnage-preset', 'custom');
  await sleep(200);
  const customShown = await H.evaluate(() => !document.getElementById('room-tonnage-custom').classList.contains('hidden'));
  await H.evaluate(() => { document.getElementById('room-tonnage-min').value = '1000'; document.getElementById('room-tonnage-max').value = '600'; });
  await H.click('#room-tonnage-apply');
  await sleep(400);
  const badRange = await snapRoom(H);
  const badRangeUi = await H.evaluate(() => ({ status: document.getElementById('room-status').textContent, sel: document.getElementById('room-tonnage-preset').value, min: document.getElementById('room-tonnage-min').value, max: document.getElementById('room-tonnage-max').value }));
  ok('B12 自定义范围：选「自定义范围…」展开输入框；下限 1000 > 上限 600 被拒绝并提示，原要求保持 500~1500t',
    customShown && badRange && badRange.tonnage.min === 500 && badRange.tonnage.max === 1500 && badRangeUi.status.indexOf('无效') >= 0 && badRangeUi.status.indexOf('下限') >= 0, JSON.stringify(badRangeUi));

  // 9) 自定义 600~1000t：696t 双方符合；要求变更后客机准备被重置
  await H.select('#room-tonnage-preset', 'custom');
  await sleep(200);
  await H.evaluate(() => { document.getElementById('room-tonnage-min').value = '600'; document.getElementById('room-tonnage-max').value = '1000'; });
  await H.click('#room-tonnage-apply');
  const setCustom = await waitFor(H, () => { const r = window.__app.room; return !!(r && r.tonnage && r.tonnage.min === 600 && r.tonnage.max === 1000); }, 5000);
  const gSeeCustom = await waitFor(G, () => { const r = window.__app.room; const ro = document.getElementById('room-tonnage-ro'); return !!(r && r.tonnage && r.tonnage.min === 600 && r.tonnage.max === 1000 && ro && ro.textContent.indexOf('600 ~ 1000 t') >= 0 && r.players.every(p => !p.ready)); }, 8000);
  const hCustomUi = await H.evaluate(() => ({
    sel: document.getElementById('room-tonnage-preset').value, min: document.getElementById('room-tonnage-min').value, max: document.getElementById('room-tonnage-max').value,
    status: document.getElementById('room-status').textContent, note: document.getElementById('room-tonnage-note').textContent,
    startDisabled: document.getElementById('room-start').disabled,
  }));
  ok('B13 自定义 600~1000t 生效：房主界面回显自定义值、双方 696t 均符合；要求变更后客机准备被重置，需重新准备',
    setCustom && gSeeCustom && hCustomUi.sel === 'custom' && hCustomUi.min === '600' && hCustomUi.max === '1000' && hCustomUi.status.indexOf('600 ~ 1000 t') >= 0 && hCustomUi.note.indexOf('符合') >= 0 && hCustomUi.startDisabled === true,
    JSON.stringify({ hCustomUi }));

  // 10) 房主自己换成 197t（不符合 600~1000）→ 客机准备也无法开始，房主提示需换船
  const hLight3 = await pickTemplateTier(H, 1);
  const hOwnOut = await waitFor(H, () => { const r = window.__app.room; const me = r && r.players.find(p => p.id === r.myId); return !!(me && me.ship.weight === 197 && document.getElementById('room-start').disabled && document.getElementById('room-start').textContent.indexOf('吨位不符') >= 0 && document.getElementById('room-tonnage-note').textContent.indexOf('不符合') >= 0); }, 8000);
  // 客机重新准备
  const gCanReady = await waitFor(G, () => !document.getElementById('room-ready').disabled && document.getElementById('room-ready').textContent.trim() === '准备', 8000);
  await G.evaluate(() => document.getElementById('room-ready').click());
  await waitRoom(H, s => s.players.every(p => p.host || p.ready), 8000, 'guest ready for host-out test');
  const hBtn4 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('B14 房主自己的 197t 不在自定义 600~1000t 内：即使客机已准备，房主也无法开始并提示吨位不符',
    hOwnOut && gCanReady && hBtn4.disabled === true && hBtn4.text.indexOf('吨位不符') >= 0, JSON.stringify({ hLight3, hBtn4 }));

  // 11) 房主换回 696t → 可开始并实际开局
  const hBack = await pickTemplateTier(H, 3);
  const hCanStart = await waitFor(H, () => { const b = document.getElementById('room-start'); const r = window.__app.room; const me = r && r.players.find(p => p.id === r.myId); return !!(me && me.ship.weight === 696 && b && !b.disabled && b.textContent.indexOf('开始战斗') >= 0); }, 8000);
  const hBtn5 = await H.evaluate(() => ({ disabled: document.getElementById('room-start').disabled, text: document.getElementById('room-start').textContent.trim() }));
  ok('B15 房主换回 696t 后满足 600~1000t：开始按钮恢复可用', hCanStart && hBtn5.disabled === false && hBtn5.text.indexOf('开始战斗') >= 0, JSON.stringify({ hBack, hBtn5 }));
  if (hCanStart) {
    await H.click('#room-start');
    const started = await waitFor(H, () => !!(window.__app.battle && window.__app.battle.netMode), 20000)
      && await waitFor(G, () => !!(window.__app.battle && window.__app.battle.netMode && window.__app.state === 'battle'), 25000);
    const netInfo = await H.evaluate(() => ({ ships: window.__app.battle ? window.__app.battle.ships.length : 0, modalHidden: document.getElementById('lan-modal').classList.contains('hidden') }));
    ok('B16 吨位符合后正常开局：双方进入联机战斗（2 艘船、房间弹窗关闭）', started && netInfo.ships === 2 && netInfo.modalHidden, JSON.stringify(netInfo));
  } else {
    ok('B16 吨位符合后正常开局：双方进入联机战斗', false, 'start btn not enabled');
  }

  ok('全程无页面脚本错误', errs.length === 0, errs.slice(0, 3).join(' | '));
} catch (e) {
  fail++; console.log('FAIL 测试异常:', e && e.stack || e);
} finally {
  try { if (H) await H.evaluate(() => { try { window.__app.leaveRoom(); if (window.__app.battle) window.__app.battle.dispose(); } catch (e) { } }); } catch (e) { }
  try { if (G) await G.evaluate(() => { try { window.__app.leaveRoom(); if (window.__app.battle) window.__app.battle.dispose(); } catch (e) { } }); } catch (e) { }
  try { await browser?.close(); } catch (e) { }
  console.log(`\n== v0.1.2 螺旋桨水下判定与房间吨位要求: ${pass} 通过, ${fail} 失败 ==`);
  process.exit(fail ? 1 : 0);
}
