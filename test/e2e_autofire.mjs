// 回归测试：玩家武器自动射击（默认开启 / 手动接管暂停并恢复 / 可单独关闭 / 近防炮可关 / 真实点击 & F 键）
import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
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
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);

// 每个场景重建对局：p / e = { kind:'ai'|'tpl', tier, seed, name }；P 在 (-230,0,0) 船首朝 +x，E 在原点
async function scenario(fn, arg) {
  return page.evaluate(async (src, arg) => {
    window.alert = () => {};
    const app = window.__app;
    const { autoDesignShip, makeShip } = await import('./js/designs.js');
    const { Battle } = await import('./js/game.js');
    const { launchMissile } = await import('./js/weaponsys.js');
    const { initAI } = await import('./js/ai.js');
    const THREE = await import('../lib/three.module.js');
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    const mk = (d) => d.kind === 'ai' ? autoDesignShip(d.tier, d.seed, d.name) : makeShip(d.tier, d.seed, d.name);
    const pSd = mk(arg.p), eSd = mk(arg.e);
    app.ais = [{ tier: arg.e.tier, ally: false, name: 'E', sd: eSd }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: pSd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    bt.finish = () => {}; // 测试里不让结算切屏
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    const px = arg.px ?? -230;
    E.x = arg.ex ?? 0; E.z = 0; E.heading = arg.eHeading ?? 0; E.pos.set(E.x, 0, 0); E.syncWorld(0); E.speed = 0; E.throttle = 0; E.steer = 0; E.velSX = 0; E.velSZ = 0;
    P.x = px; P.z = 0; P.heading = 0; P.pos.set(px, 0, 0); P.syncWorld(0); P.speed = 0; P.throttle = 0; P.steer = 0; P.velSX = 0; P.velSZ = 0;
    if (arg.eAI) initAI(E, { skill: arg.eAI.skill ?? 3 });
    const ctx = { bt, P, E, THREE, launchMissile, initAI };
    const body = new Function('ctx', 'arg', `return (${src})(ctx, arg);`);
    return await body(ctx, arg);
  }, fn.toString(), arg);
}

// ---------- A. 默认全自动：武器栏角标 + 舰炮/垂发/防空/鱼雷自动开火 ----------
const A = await scenario(({ bt, P, E }) => {
  bt.updateHUD(0.016);
  const badges = bt.weaponSlots.map(w => ({ type: w.b.type, has: !!w.autoEl, text: w.autoEl ? w.autoEl.textContent : null, wk: w.el.querySelector('.wk').textContent }));
  const allOn = P.blocks.filter(b => b.alive && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth', 'ciws'].includes(b.type)).every(b => b.autoOn === true);
  const wb = P.blocks.filter(b => b.alive && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth', 'ciws'].includes(b.type));
  const init = wb.map(b => b.ammo);
  const fired = {};
  let gunFiringSeen = false;
  const eLost0 = E.lostCells;
  for (let i = 0; i < 60 * 20; i++) {
    bt.fixedUpdate(1 / 60);
    for (let k = 0; k < wb.length; k++) {
      const b = wb[k];
      if (fired[b.type] === undefined && b.ammo < init[k]) fired[b.type] = +bt.time.toFixed(2);
    }
    const gg = P.blocks.find(b => b.alive && b.type === 'gun');
    if (gg) { const gc = P.gunControl.get(gg.id); if (gc && gc.firing) gunFiringSeen = true; }
  }
  return { badges, allOn, fired, shots: bt.stats.shots, eLost: E.lostCells - eLost0, gunFiringSeen, fpNull: bt.fp === null, nSlots: bt.weaponSlots.length };
}, { p: { kind: 'ai', tier: 1, seed: 85, name: 'P' }, e: { kind: 'tpl', tier: 1, seed: 159, name: 'E' } });

const nonRadar = A.badges.filter(b => b.type !== 'radar');
ok('A 武器栏：每件武器（含近防炮）都有自动开关角标，雷达没有', nonRadar.length > 0 && nonRadar.every(b => b.has && b.text === '自动') && A.badges.filter(b => b.type === 'radar').every(b => !b.has), JSON.stringify(A.badges));
ok('A 近防炮角标显示「近防」而不是「自动」', A.badges.some(b => b.type === 'ciws' && b.wk === '近防'), JSON.stringify(A.badges.filter(b => b.type === 'ciws')));
ok('A 所有武器默认 autoOn=true', A.allOn);
ok('A 未做任何操作，舰炮自动开火', A.fired.gun !== undefined, `首次开火 t=${A.fired.gun}s`);
ok('A 未做任何操作，垂发导弹自动发射', A.fired.vls !== undefined, `首次发射 t=${A.fired.vls}s`);
ok('A 未做任何操作，防空导弹自动对海发射', A.fired.sam !== undefined, `首次发射 t=${A.fired.sam}s`);
ok('A 未做任何操作，鱼雷自动发射', A.fired.torpedo !== undefined, `首次发射 t=${A.fired.torpedo}s`);
ok('A 自动射击统计入 shots 并命中敌舰', A.shots > 0 && A.eLost > 0 && A.fpNull, `shots=${A.shots} 敌损毁 ${A.eLost} 块`);

// ---------- B. 玩家接管某武器：该武器自动暂停，其他武器继续；退出后恢复 ----------
const B = await scenario(({ bt, P, E }) => {
  const gun = P.blocks.find(b => b.alive && b.type === 'gun');
  const rocket = P.blocks.find(b => b.alive && b.type === 'rocket');
  for (let i = 0; i < 60 * 4; i++) bt.fixedUpdate(1 / 60);
  const gunBefore = gun.ammo, rocketBefore = rocket.ammo;
  const autoGunOk = gun.ammo < 60;
  // 接管舰炮（enterFP 要求对局处于激活未暂停状态；这里不启动主循环，仍手动步进模拟）
  bt.active = true; bt.paused = false;
  bt.enterFP(gun);
  bt.paused = true;
  bt.updateHUD(0.016);
  const slotGun = bt.weaponSlots.find(w => w.b === gun);
  const badgeManual = { text: slotGun.autoEl.textContent, manual: slotGun.autoEl.classList.contains('manual'), help: document.getElementById('fp-help').textContent };
  let gunFiredWhileManual = 0, gunAlwaysOff = true, rocketFiredWhileManual = 0, fpKept = true;
  const r0 = rocket.ammo;
  for (let i = 0; i < 60 * 6; i++) {
    bt.fixedUpdate(1 / 60);
    const gc = P.gunControl.get(gun.id);
    if (gc && gc.firing) { gunAlwaysOff = false; }
    if (gun.ammo < gunBefore) gunFiredWhileManual++;
    if (!bt.fp || bt.fp.b !== gun) fpKept = false;
  }
  const rocketDuring = r0 - rocket.ammo;
  const gunDuring = gunBefore - gun.ammo;
  // 退出操控 → 恢复自动
  bt.exitFP();
  bt.updateHUD(0.016);
  const badgeAfter = { text: slotGun.autoEl.textContent, on: slotGun.autoEl.classList.contains('on') };
  const gunAfterExit = gun.ammo, fpAfterExit = bt.fp;
  let gunResumedAt = null, gunFiringAgain = false;
  for (let i = 0; i < 60 * 8; i++) {
    bt.fixedUpdate(1 / 60);
    const gc = P.gunControl.get(gun.id);
    if (gc && gc.firing) gunFiringAgain = true;
    if (gunResumedAt === null && gun.ammo < gunAfterExit) gunResumedAt = +bt.time.toFixed(2);
  }
  return { autoGunOk, badgeManual, gunAlwaysOff, gunFiredWhileManual, gunDuring, fpKept, rocketFiredWhileManual: rocketDuring, badgeAfter, fpAfterExit, gunFiringAgain, gunResumedAt, eStatus: E.status };
}, { p: { kind: 'ai', tier: 1, seed: 122, name: 'P' }, e: { kind: 'tpl', tier: 3, seed: 8, name: 'E' } });

ok('B 接管前舰炮自动开火', B.autoGunOk);
ok('B 接管舰炮后角标变为「操控中」+ 提示自动暂停', B.badgeManual.text === '操控中' && B.badgeManual.manual && /自动射击暂停/.test(B.badgeManual.help), JSON.stringify(B.badgeManual));
ok('B 接管舰炮的 6 秒内该舰炮自动射击暂停（未开火/未耗弹）', B.gunAlwaysOff && B.gunFiredWhileManual === 0 && B.fpKept, `gc.firing 始终 false=${B.gunAlwaysOff}, 耗弹=${B.gunDuring}, 操控保持=${B.fpKept}`);
ok('B 接管舰炮期间其他武器（火箭炮）仍自动射击', B.rocketFiredWhileManual > 0, `火箭弹消耗 ${B.rocketFiredWhileManual}`);
ok('B 退出操控后该舰炮自动恢复（角标回到「自动」并重新开火）', B.fpAfterExit === null && B.badgeAfter.text === '自动' && B.badgeAfter.on && B.gunFiringAgain && B.gunResumedAt !== null, `恢复开火 t=${B.gunResumedAt}s`);

// ---------- C. 点击角标关闭/重开某武器的自动射击（不进入操控） ----------
const C = await scenario(({ bt, P, E }) => {
  const gun = P.blocks.find(b => b.alive && b.type === 'gun');
  const rocket = P.blocks.find(b => b.alive && b.type === 'rocket');
  const slot = bt.weaponSlots.find(w => w.b === rocket);
  const ab = slot.autoEl;
  ab.click();
  const s1 = { autoOn: rocket.autoOn, fp: bt.fp, text: ab.textContent, off: ab.classList.contains('off'), badgeTitle: ab.title };
  const r1 = rocket.ammo, g1 = gun.ammo;
  for (let i = 0; i < 60 * 6; i++) bt.fixedUpdate(1 / 60);
  const rocketUsedOff = r1 - rocket.ammo, gunUsedOff = g1 - gun.ammo;
  // 再点一次重新开启
  ab.click();
  const s2 = { autoOn: rocket.autoOn, text: ab.textContent, on: ab.classList.contains('on') };
  const r2 = rocket.ammo;
  for (let i = 0; i < 60 * 6; i++) bt.fixedUpdate(1 / 60);
  const rocketUsedOn = r2 - rocket.ammo;
  return { s1, rocketUsedOff, gunUsedOff, s2, rocketUsedOn };
}, { p: { kind: 'ai', tier: 1, seed: 122, name: 'P' }, e: { kind: 'tpl', tier: 3, seed: 8, name: 'E' } });

ok('C 点击「自动」角标关闭：autoOn=false、角标变「手动」且不会进入武器操控', C.s1.autoOn === false && C.s1.fp === null && C.s1.text === '手动' && C.s1.off, JSON.stringify(C.s1));
ok('C 关闭后该武器 6 秒内不再自动开火', C.rocketUsedOff === 0, `火箭弹消耗 ${C.rocketUsedOff}`);
ok('C 关闭某武器不影响其他武器自动射击', C.gunUsedOff > 0, `舰炮消耗 ${C.gunUsedOff}`);
ok('C 再次点击重新开启自动射击并恢复开火', C.s2.autoOn === true && C.s2.text === '自动' && C.s2.on && C.rocketUsedOn > 0, `重开后火箭弹消耗 ${C.rocketUsedOn}`);

// ---------- D. 近防炮自动拦截可单独关闭 ----------
const dArg = { p: { kind: 'ai', tier: 1, seed: 85, name: 'P' }, e: { kind: 'ai', tier: 1, seed: 85, name: 'E' }, ciwsOn: false };
const D = await scenario(({ bt, P, E, launchMissile }, arg) => {
  // 只保留近防炮，其余武器全部静默（不干扰拦截判定）
  for (const b of P.blocks) if (b.alive && b.type !== 'ciws' && typeof b.ammo === 'number' && b.type !== 'radar' && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth'].includes(b.type)) { b.autoOn = false; b.ammo = 0; }
  const ciws = P.blocks.filter(b => b.alive && b.type === 'ciws');
  for (const c of ciws) c.autoOn = !!arg.ciwsOn;
  const ciwsAmmo0 = ciws.reduce((s, c) => s + c.ammo, 0);
  const vb = E.blocks.find(b => b.alive && b.type === 'vls' && b.ammo > 0);
  const shot = { t: null, ok: false };
  for (let i = 0; i < 60 * 26; i++) {
    if (i === 30) shot.ok = launchMissile(bt, E, vb, P, { cruiseAlt: 45 });
    bt.fixedUpdate(1 / 60);
    if (shot.t === null && bt.weapons.list.some(w => w.kind === 'missile')) shot.t = +bt.time.toFixed(1);
  }
  const ciwsAmmo1 = ciws.reduce((s, c) => s + c.ammo, 0);
  return { ciwsOn: !!arg.ciwsOn, shot, lost: P.lostCells, status: P.status, intercepted: bt.stats.intercepted, ciwsUsed: ciwsAmmo0 - ciwsAmmo1, burst: ciws.map(c => c.ciwsBurst) };
}, dArg);
const dOnArg = { ...dArg, ciwsOn: true };
const D2 = await scenario(({ bt, P, E, launchMissile }, arg) => {
  for (const b of P.blocks) if (b.alive && b.type !== 'ciws' && b.type !== 'radar' && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'depth'].includes(b.type)) { b.autoOn = false; b.ammo = 0; }
  const ciws = P.blocks.filter(b => b.alive && b.type === 'ciws');
  for (const c of ciws) c.autoOn = !!arg.ciwsOn;
  const ciwsAmmo0 = ciws.reduce((s, c) => s + c.ammo, 0);
  const vb = E.blocks.find(b => b.alive && b.type === 'vls' && b.ammo > 0);
  const shot = { t: null, ok: false };
  for (let i = 0; i < 60 * 26; i++) {
    if (i === 30) shot.ok = launchMissile(bt, E, vb, P, { cruiseAlt: 45 });
    bt.fixedUpdate(1 / 60);
    if (shot.t === null && bt.weapons.list.some(w => w.kind === 'missile')) shot.t = +bt.time.toFixed(1);
  }
  const ciwsAmmo1 = ciws.reduce((s, c) => s + c.ammo, 0);
  return { ciwsOn: !!arg.ciwsOn, shot, lost: P.lostCells, status: P.status, intercepted: bt.stats.intercepted, ciwsUsed: ciwsAmmo0 - ciwsAmmo1 };
}, dOnArg);
ok('D 关闭近防炮自动：来袭导弹不被拦截（命中舰体）且近防炮不耗弹', D.shot.ok && D.intercepted === 0 && D.lost > 0 && D.ciwsUsed === 0, JSON.stringify(D));
ok('D 近防炮自动开启：来袭导弹被拦截、舰体零损伤、消耗拦截弹', D2.shot.ok && D2.intercepted >= 1 && D2.lost === 0 && D2.ciwsUsed > 0, JSON.stringify(D2));

// ---------- E. 深水炸弹自动投放（近距离目标） ----------
const E1 = await scenario(({ bt, P, E }) => {
  const depth = P.blocks.filter(b => b.alive && b.type === 'depth');
  for (const b of P.blocks) if (b.alive && b.type !== 'depth' && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'ciws'].includes(b.type)) b.autoOn = false;
  const d0 = depth.reduce((s, b) => s + b.ammo, 0);
  const other = P.blocks.filter(b => b.alive && ['gun', 'vls', 'sam', 'rocket', 'torpedo', 'ciws'].includes(b.type));
  const o0 = other.map(b => b.ammo);
  const shots0 = bt.stats.shots;
  for (let i = 0; i < 60 * 9; i++) bt.fixedUpdate(1 / 60);
  const otherUsed = other.reduce((s, b, i) => s + (o0[i] - b.ammo), 0);
  return { d0, d1: depth.reduce((s, b) => s + b.ammo, 0), otherUsed, shots: bt.stats.shots - shots0, eLost: E.lostCells };
}, { p: { kind: 'ai', tier: 5, seed: 60, name: 'P' }, e: { kind: 'ai', tier: 1, seed: 159, name: 'E' }, px: -60 });
ok('E 深水炸弹对近距离目标自动投放，且其他已关闭的武器不耗弹', E1.d0 > 0 && E1.d1 < E1.d0 && E1.otherUsed === 0 && E1.shots > 0, JSON.stringify(E1));

// ---------- F. 自动火力实战：静止玩家舰（无任何输入）对抗 3 级 AI ----------
const F = await scenario(({ bt, P, E }) => {
  let shots0 = bt.stats.shots;
  let pLost = 0, eLost = 0, t = 0;
  for (let i = 0; i < 60 * 40; i++) {
    bt.fixedUpdate(1 / 60); t = bt.time;
    if (P.status !== 'ok' || E.status !== 'ok') break;
  }
  return { shots: bt.stats.shots - shots0, pLost: P.lostCells, eLost: E.lostCells, pStatus: P.status, eStatus: E.status, t: +t.toFixed(1), pAmmoLeft: P.blocks.filter(b => b.alive && ['gun', 'vls', 'torpedo'].includes(b.type)).map(b => b.type + ':' + b.ammo).join(',') };
}, { p: { kind: 'tpl', tier: 3, seed: 7, name: 'P' }, e: { kind: 'ai', tier: 3, seed: 201, name: 'E' }, px: -420, eHeading: Math.PI, eAI: { skill: 3 } });
ok('F 玩家不做任何操作：自动武器开火并击中 AI 敌舰（双方交战中）', F.shots > 0 && (F.eLost > 0 || F.pLost > 0), JSON.stringify(F));

// ---------- G. 真实界面：鼠标点击角标切换自动、悬停按 F 切换（不进入第一人称） ----------
const G0 = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  if (app.battle) { app.battle.dispose(); app.battle = null; }
  app.ais = [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }];
  app.showScreen('battle');
  app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
  const bt = app.battle;
  bt.start();
  const slot = bt.weaponSlots.find(w => w.autoEl && w.b.type === 'gun');
  const r = slot.autoEl.getBoundingClientRect();
  const rc = id => { const q = document.getElementById(id).getBoundingClientRect(); return { l: q.left, r: q.right, t: q.top, b: q.bottom, w: Math.round(q.width), h: Math.round(q.height) }; };
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, type: slot.b.type, hint: document.getElementById('hud-keys').textContent, ver: document.getElementById('hud-version').textContent, rects: { keys: rc('hud-keys'), top: rc('hud-top'), bar: rc('weapon-bar'), dash: rc('hud-bottom-left'), radar: rc('hud-radar'), diag: rc('hud-diagram') } };
});
const R = G0.rects; const ov = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
ok('G HUD 不重叠：提示栏/顶部目标条、武器栏/仪表盘/雷达/舰体图', !ov(R.keys, R.top) && !ov(R.bar, R.dash) && !ov(R.bar, R.radar) && !ov(R.diag, R.radar) && !ov(R.dash, R.diag), JSON.stringify(R));
ok('G 提示栏与版本号已更新', /自动射击/.test(G0.hint) && /v0\.1\.4/.test(G0.ver), JSON.stringify({ hint: G0.hint, ver: G0.ver }));
await page.mouse.move(G0.x, G0.y); await sleep(120);
await page.mouse.click(G0.x, G0.y); await sleep(260);
const G1 = await page.evaluate(() => {
  const bt = window.__app.battle; const w = bt.weaponSlots.find(w => w.autoEl && w.b.type === 'gun');
  return { autoOn: w.b.autoOn, fp: bt.fp, text: w.autoEl.textContent, off: w.autoEl.classList.contains('off'), paused: bt.paused };
});
ok('G 真实鼠标点击角标：关闭自动、角标变「手动」、未进入武器操控/未暂停', G1.autoOn === false && G1.fp === null && G1.text === '手动' && G1.off && !G1.paused, JSON.stringify(G1));
await page.keyboard.press('KeyF'); await sleep(220);
const G2 = await page.evaluate(() => {
  const bt = window.__app.battle; const w = bt.weaponSlots.find(w => w.autoEl && w.b.type === 'gun');
  return { autoOn: w.b.autoOn, text: w.autoEl.textContent, on: w.autoEl.classList.contains('on'), fp: bt.fp };
});
ok('G 鼠标悬停在武器槽上按 F：重新开启自动、角标回到「自动」', G2.autoOn === true && G2.text === '自动' && G2.on && G2.fp === null, JSON.stringify(G2));
await page.screenshot({ path: 'test/shots/A21_autofire_hud.png' });
await page.evaluate(() => { const bt = window.__app.battle; if (bt) { bt.dispose(); window.__app.battle = null; } });

console.log(`\n== 汇总: ${pass} 通过, ${fail} 失败, JS 错误 ${errs.length} ==`);
if (errs.length) console.log(errs.slice(0, 5).join('\n'));
await browser.close();
process.exit(fail || errs.length ? 1 : 0);
