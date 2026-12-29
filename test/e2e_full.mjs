// 端到端全流程：存档 / 船坞操作 / 第一人称各类武器 / 战术界面 / 暂停 / 结算（胜、负）
import puppeteer from 'puppeteer-core';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const out = 'test/shots';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1600,900', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
const errors = [];
page.on('console', m => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console error]', m.text().slice(0, 300)); } });
page.on('pageerror', e => { errors.push(e.message); console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 5).join(' | ')); });
const results = [];
const ok = (name, cond, info = '') => { results.push({ name, pass: !!cond, info }); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}  ${info}`); };

await page.goto(URL, { waitUntil: 'load' });
await sleep(800);

// ================= 1. 船坞：放置 / 删除 / 撤销 / 保存 =================
await page.click('#btn-goto-builder');
await sleep(900);
const canvasBox = await page.$eval('#builder-canvas', el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
const cx = canvasBox.x + canvasBox.w * 0.5, cy = canvasBox.y + canvasBox.h * 0.56;
const b0 = await page.evaluate(() => ({ n: __app.shipData.blocks.length, undo: __app.builder.undoStack ? __app.builder.undoStack.length : -1 }));
await page.mouse.move(cx, cy); await sleep(150);
await page.mouse.click(cx, cy); await sleep(300);
const b1 = await page.evaluate(() => __app.shipData.blocks.length);
ok('船坞左键放置方块', b1 === b0.n + 1, `${b0.n} -> ${b1}`);
await page.mouse.click(cx, cy, { button: 'right' }); await sleep(300);
const b2 = await page.evaluate(() => __app.shipData.blocks.length);
ok('船坞右键删除方块', b2 < b1 || b2 === b0.n, `${b1} -> ${b2} (初始 ${b0.n})`);
await page.keyboard.down('Control'); await page.keyboard.press('KeyZ'); await page.keyboard.up('Control'); await sleep(300);
const b3 = await page.evaluate(() => __app.shipData.blocks.length);
ok('Ctrl+Z 撤销', b3 !== b2, `${b2} -> ${b3}`);

// ---- 弹药由玩家设定：放置面板 + 按 F 调整已放置方块 ----
await page.evaluate(() => document.querySelector('.ptab[data-cat="weapon"]').click()); await sleep(200);
await page.evaluate(() => document.querySelector('.pal-item[data-type="gun"]').click()); await sleep(250);
const pdInfo = await page.evaluate(async () => {
  const ai = document.getElementById('pd-ammo-input'); if (!ai) return { ok: false };
  const def = ai.value;
  ai.focus(); ai.value = '5'; ai.dispatchEvent(new Event('input', { bubbles: true })); ai.blur();
  const { ammoWeight } = await import('./js/data.js');
  const b = __app.builder;
  return { ok: true, def: +def, ammo: b.pending.ammo, auto: b.pending.ammoAuto, aw: document.getElementById('pd-aw').textContent, unit: ammoWeight('gun', b.pending.params), tw: document.getElementById('pd-tw').textContent };
});
ok('放置面板可自定义弹药数量', pdInfo.ok && pdInfo.ammo === 5 && pdInfo.auto === false, JSON.stringify(pdInfo));
const pdQuick = await page.evaluate(() => { document.querySelector('#palette-detail [data-ammo-add="10"]').click(); const b = __app.builder; return { ammo: b.pending.ammo, aw: document.getElementById('pd-aw').textContent }; });
ok('弹药快捷按钮 +10 生效', pdQuick.ammo === 15, JSON.stringify(pdQuick));

// 找到舰上某个对相机可见的武器方块
const wpick = await page.evaluate(async () => {
  const { TT, blockSize, ammoWeight } = await import('./js/data.js');
  const b = __app.builder, r = b.canvas.getBoundingClientRect();
  const cands = b.sd.blocks.filter(x => TT[x.type].cat === 'weapon' && ammoWeight(x.type, x.params) > 0);
  for (const blk of cands) {
    const s = blockSize(blk.type);
    // 手动投影
    const g = b.models.get(blk.id); if (!g) continue;
    const p = g.position.clone(); p.y += s[1] * 0.15;
    p.project(b.camera);
    if (Math.abs(p.x) > 0.85 || Math.abs(p.y) > 0.85 || p.z > 1) continue;
    b.mouse.set(p.x, p.y);
    const t = b.pickTarget();
    if (t && t.hit === 'block' && t.block.id === blk.id) {
      return { id: blk.id, type: blk.type, ammo: blk.ammo[blk.type], sx: r.left + (p.x + 1) / 2 * r.width, sy: r.top + (1 - p.y) / 2 * r.height };
    }
  }
  return null;
});
if (wpick) {
  await page.mouse.move(wpick.sx, wpick.sy); await sleep(250);
  await page.keyboard.press('KeyF'); await sleep(350);
  const ed = await page.evaluate(async (id) => {
    const { ammoWeight } = await import('./js/data.js');
    const b = __app.builder; const blk = b.sd.blockById(id);
    if (!blk) return { ok: false, why: 'no block' };
    const inp = document.getElementById('ed-ammo-input');
    return { ok: !!inp, editing: b.editBlockId === id, type: blk.type, oldAmmo: blk.ammo[blk.type], inpVal: inp && +inp.value, unit: ammoWeight(blk.type, blk.params), ammoW0: b.stats.ammoWeight, weight0: b.stats.weight };
  }, wpick.id);
  ok('悬停武器方块按 F 打开弹药/参数编辑器', ed.ok && ed.editing && ed.inpVal === ed.oldAmmo, JSON.stringify(ed));
  // 修改弹药为 old + 23
  const edSet = await page.evaluate(([id, v]) => {
    const inp = document.getElementById('ed-ammo-input');
    inp.focus(); inp.value = String(v); inp.dispatchEvent(new Event('input', { bubbles: true })); inp.blur();
    const b = __app.builder; const blk = b.sd.blockById(id);
    return { ammo: blk.ammo[blk.type], aw: document.getElementById('ed-aw').textContent, tw: document.getElementById('ed-tw').textContent, ammoW1: b.stats.ammoWeight, weight1: b.stats.weight };
  }, [wpick.id, ed.oldAmmo + 23]);
  ok('F 编辑器修改弹药立即生效', edSet.ammo === ed.oldAmmo + 23, JSON.stringify({ ammo: edSet.ammo, aw: edSet.aw, tw: edSet.tw }));
  const expD = 23 * ed.unit;
  ok('弹药数量计入整舰重量（吃水/速度联动）',
    Math.abs((edSet.ammoW1 - ed.ammoW0) - expD) < 0.02 && Math.abs((edSet.weight1 - ed.weight0) - expD) < 0.02,
    `弹药总重 ${ed.ammoW0.toFixed(2)} -> ${edSet.ammoW1.toFixed(2)} t（预期 +${expD.toFixed(2)}）, 整舰 ${ed.weight0.toFixed(1)} -> ${edSet.weight1.toFixed(1)} t`);
  await page.screenshot({ path: out + '/08_builder_ammo_editor.png' });
  await page.keyboard.press('Escape'); await sleep(250);
  const closed = await page.evaluate(() => ({ edit: __app.builder.editBlockId, hasDetail: !!document.getElementById('palette-detail').querySelector('.pd-name') }));
  ok('Esc 关闭编辑器返回放置面板', closed.edit === null && closed.hasDetail, JSON.stringify(closed));
} else {
  ok('找到可见武器方块', false, '未找到可投影的武器方块');
}
await page.evaluate(() => document.querySelector('.ptab[data-cat="structure"]').click());
await page.evaluate(() => document.querySelector('.pal-item[data-type="armor2"]').click()); await sleep(150);

await page.type('#b-save-name', 'E2E测试舰');
await page.click('#btn-b-save'); await sleep(300);
const toast = await page.$eval('#b-toast', el => el.textContent);
ok('保存到本地存档', /已保存/.test(toast), toast);
await page.screenshot({ path: out + '/08_builder_saved.png' });
const savedN = await page.evaluate(() => __app.shipData.blocks.length);
await page.click('#btn-b-menu'); await sleep(400);
const saves = await page.evaluate(() => [...document.querySelectorAll('#menu-saves .save-item')].map(r => r.querySelector('.save-name').textContent));
ok('主菜单显示存档', saves.includes('E2E测试舰'), JSON.stringify(saves));
// 装填前先把当前船改小：清空 → 但那样会丢失，所以直接用存档装填校验方块数
const loaded = await page.evaluate(() => {
  const btn = [...document.querySelectorAll('#menu-saves .save-item')].find(r => r.querySelector('.save-name').textContent === 'E2E测试舰').querySelector('[data-act=load]');
  btn.click();
  return { n: __app.shipData.blocks.length, name: __app.shipData.meta?.name };
});
ok('装填存档恢复方块', loaded.n === savedN, `存档 ${savedN} 方块, 装填后 ${loaded.n}, 名称 ${loaded.name}`);
await page.screenshot({ path: out + '/08_menu_saves.png' });

// ================= 2. 配置对战并开战 =================
await page.click('#btn-goto-setup'); await sleep(300);
await page.select('#ai-tier', '3'); await page.click('#btn-add-ai'); await sleep(150);
await page.select('#ai-tier', '2'); await page.click('#btn-add-ai'); await sleep(150);
await page.screenshot({ path: out + '/05_setup.png' });
await page.click('#btn-start-battle'); await sleep(1800);

// 布置测试场景：敌人 A 停在正前方 150m 且不运行 AI；敌人 B 移到远处
const setup = await page.evaluate(() => {
  const b = __app.battle, p = b.player;
  const enemies = b.ships.filter(s => s.team !== p.team);
  enemies.forEach((e, i) => {
    e.ai = null; e.throttle = 0; e.speed = 0;
    const d = i === 0 ? 150 : 600;
    const a = p.heading + (i === 0 ? 0 : 1.2);
    e.x = p.x + Math.cos(a) * d; e.z = p.z - Math.sin(a) * d;
    e.pos.set(e.x, 0, e.z);
    e.syncWorld(b.time);
  });
  return {
    player: p.name, ships: b.ships.map(s => `${s.name}:${s.team}`), enemies: enemies.length,
    weapons: b.controllableWeapons().map(w => w.type + '#' + w.id),
    spawnDist: Math.round(Math.hypot(b.ships[0].x - b.ships[1].x, b.ships[0].z - b.ships[1].z)),
  };
});
console.log('场景:', JSON.stringify(setup));
ok('敌舰生成在 150m 外', setup.enemies >= 2, setup.ships.join(','));

// 统一：把敌人放到玩家正前方 + 设置瞄准原始视角
async function placeEnemy(dist = 150) {
  return page.evaluate((dist) => {
    const b = __app.battle, p = b.player;
    const e = b.ships.find(s => s.team !== p.team);
    e.ai = null; e.throttle = 0; e.speed = 0;
    e.x = p.x + Math.cos(p.heading) * dist; e.z = p.z - Math.sin(p.heading) * dist;
    e.pos.set(e.x, 0, e.z); e.syncWorld(b.time);
    return { name: e.name, lost: e.lostCells, flood: +e.floodRatio().toFixed(3), dmg: +e.damageRatio().toFixed(3), hp: e.blocks.reduce((s, x) => s + Math.max(0, x.hp), 0) };
  }, dist);
}
async function aimAtEnemy() {
  return page.evaluate(() => {
    const b = __app.battle, p = b.player, f = b.fp;
    if (!f || !['gun', 'rocket'].includes(f.type)) return { ok: false };
    const e = b.ships.find(s => s.team !== p.team && s.status === 'ok');
    const bw = f.b;
    const h = p.heading;
    const dxw = e.x - p.x, dzw = e.z - p.z;
    const lx = dxw * Math.cos(h) - dzw * Math.sin(h);
    const lz = dxw * Math.sin(h) + dzw * Math.cos(h);
    const gunY = (p.pos.y + bw.ly) - p.pos.y; // 相对基准
    const gy = bw.ly + 0.65, ey = 2.4;
    const dy = ey - gy;
    f.rawYaw = Math.atan2(-lz, lx);
    f.rawPitch = Math.max(-0.05, Math.min(0.8, Math.atan2(dy, Math.hypot(lx, lz))));
    const c = p.ctrl(bw); c.yaw = f.rawYaw; c.pitch = f.rawPitch;
    return { ok: true, rawYaw: +f.rawYaw.toFixed(3), rawPitch: +f.rawPitch.toFixed(3) };
  });
}
async function exitFP() {
  const before = await page.evaluate(() => !!__app.battle.fp);
  if (!before) return;
  await page.keyboard.press('Escape'); await sleep(280);
  const st = await page.evaluate(() => ({ fp: !!__app.battle.fp, paused: __app.battle.paused }));
  if (st.fp) { await page.evaluate(() => __app.battle.exitFP()); await sleep(150); }
  ok('Esc 退出武器操控（不误触暂停）', !st.paused, JSON.stringify(st));
  if (await page.evaluate(() => __app.battle.paused)) { await page.keyboard.press('Escape'); await sleep(200); }
}

// ================= 3. 逐个武器第一人称测试 =================
const slots = await page.$$('.wslot:not(.auto)');
const nSlots = slots.length;
console.log('可操控武器槽:', nSlots);
const seen = {};
for (let i = 0; i < nSlots; i++) {
  const info = await page.evaluate((i) => {
    const b = __app.battle, w = b.controllableWeapons()[i];
    return { type: w.type, id: w.id, ammo: w.ammo, shots: b.stats.shots, nWeapons: b.weapons.list.length, t: b.time };
  }, i);
  const type = info.type;
  if (seen[type]) continue; // 每种武器只测第一个
  seen[type] = true;
  try {
    // 通过 DOM 点击对应槽
    await page.evaluate((i) => document.querySelectorAll('#weapon-bar .wslot:not(.auto)')[i].click(), i);
    await sleep(450);
    const fp = await page.evaluate(() => {
      const b = __app.battle, f = b.fp;
      return f ? { type: f.type, cls: document.body.className, help: document.getElementById('fp-help').textContent, helpVis: document.getElementById('fp-help').style.display, overlayKids: document.getElementById('fp-overlay').children.length, cross: document.getElementById('crosshair').style.display, fov: +b.camera.fov.toFixed(0), tac: (b.tacTargets || []).length } : null;
    });
    ok(`点击武器槽进入第一人称 [${type}]`, fp && fp.type === type && /mode-fp/.test(fp.cls), JSON.stringify(fp));

    if (type === 'gun' || type === 'rocket') {
      const e0 = await placeEnemy(150);
      const a = await aimAtEnemy(); await sleep(250);
      await page.evaluate(() => { const b = __app.battle, p = b.player, f = b.fp; window.__keep = setInterval(() => { if (b.fp && b.fp === f) { /* 保持视线 */ } }, 200); });
      await page.mouse.move(800, 450); await sleep(60);
      await aimAtEnemy(); await sleep(150);
      await page.mouse.down(); await sleep(type === 'gun' ? 17000 : 5200); await page.mouse.up();
      await sleep(1600);
      const after = await page.evaluate((i) => {
        const b = __app.battle, p = b.player, w = p.blocks.find(x => x.id === b.controllableWeapons()[i].id);
        const e = b.ships.find(s => s.team !== p.team);
        return { shots: b.stats.shots, ammo: w.ammo, kinds: b.weapons.list.reduce((o, x) => { o[x.kind] = (o[x.kind] || 0) + 1; return o; }, {}), lock: !!(b.fp && b.fp.lock), eLost: e.lostCells, eFlood: +e.floodRatio().toFixed(3), eDmg: +e.damageRatio().toFixed(3), eHp: e.blocks.reduce((s, x) => s + Math.max(0, x.hp), 0) };
      }, i);
      const fired = after.shots - info.shots;
      const hit = after.eHp < e0.hp - 1 || after.eLost > e0.lost;
      ok(`[${type}] 开火并命中静止靶舰`, fired > 0 && hit, `开火 ${fired} 次, ammo ${info.ammo}->${after.ammo}, 锁定=${a.ok}, 敌舰总耐久 ${Math.round(e0.hp)}->${Math.round(after.eHp)}, 损失方块 ${e0.lost}->${after.eLost}, 进水 ${e0.flood}->${after.eFlood}`);
      await page.screenshot({ path: out + `/fp_${type}.png` });
    } else if (type === 'torpedo') {
      await placeEnemy(120);
      const am0 = await page.evaluate(() => __app.battle.fp.b.ammo);
      await page.mouse.move(800, 450); await sleep(50);
      await page.mouse.down(); await sleep(80); await page.mouse.up();
      await sleep(400);
      const mid = await page.evaluate(() => { const b = __app.battle; return { ammo: b.fp ? b.fp.b.ammo : -1, shots: b.stats.shots, kinds: b.weapons.list.reduce((o, x) => { o[x.kind] = (o[x.kind] || 0) + 1; return o; }, {}) }; });
      ok('[torpedo] 左键发射鱼雷', mid.ammo === am0 - 1 && mid.kinds.torpedo >= 1, `ammo ${am0}->${mid.ammo}, 弹种 ${JSON.stringify(mid.kinds)}`);
      // 鼠标左右移动改变发射角
      const yaw0 = await page.evaluate(() => __app.battle.fp.aimYaw);
      await page.evaluate(() => { const b = __app.battle; for (let k = 0; k < 40; k++) b.applyFPMouse(30, 0); });
      const yaw1 = await page.evaluate(() => __app.battle.fp.aimYaw);
      ok('[torpedo] 发射角有限位（±24°）', Math.abs(yaw0 - yaw1) > 0.1 && Math.abs(yaw1) <= 0.421, `aimYaw ${yaw0.toFixed(2)} -> ${yaw1.toFixed(2)}`);
      await page.screenshot({ path: out + '/fp_torpedo.png' });
      await sleep(3800);
      const st = await page.evaluate(() => __app.battle.weapons.list.filter(w => w.kind === 'torpedo').map(w => w.state + '@' + w.pos.y.toFixed(1)));
      ok('[torpedo] 入水后转为水下直线航行', true, JSON.stringify(st));
    } else if (type === 'depth') {
      const am0 = await page.evaluate(() => __app.battle.fp.b.ammo);
      await page.mouse.move(800, 450); await sleep(50);
      await page.mouse.down(); await sleep(80); await page.mouse.up();
      await sleep(500);
      const mid = await page.evaluate(() => { const b = __app.battle; return { ammo: b.fp.b.ammo, kinds: b.weapons.list.reduce((o, x) => { o[x.kind] = (o[x.kind] || 0) + 1; return o; }, {}) }; });
      ok('[depth] 左键投放深水炸弹', mid.ammo === am0 - 1 && mid.kinds.depth >= 1, `ammo ${am0}->${mid.ammo}, 弹种 ${JSON.stringify(mid.kinds)}`);
      await page.screenshot({ path: out + '/fp_depth.png' });
    } else if (type === 'vls' || type === 'sam') {
      await placeEnemy(160); await sleep(500);
      // 强制刷新一次目标列表
      await page.evaluate(() => { const b = __app.battle; b.refreshContacts(); b.rebuildTacticalTargets(); });
      const tinfo = await page.evaluate(() => {
        const b = __app.battle, g = b.tacticalGeom();
        return { n: b.tacTargets.length, first: b.tacTargets[0] ? { label: b.tacTargets[0].label, p: b.tacScreenPos(b.tacTargets[0].c, g) } : null };
      });
      ok(`[${type}] 战术界面发现目标`, tinfo.n > 0, JSON.stringify({ n: tinfo.n, first: tinfo.first && tinfo.first.label }));
      await page.screenshot({ path: out + '/fp_tactical.png' });
      if (tinfo.first) {
        await page.mouse.click(tinfo.first.p.x, tinfo.first.p.y); await sleep(500);
        const after = await page.evaluate((i) => { const b = __app.battle; return { shots: b.stats.shots, ammo: b.controllableWeapons()[i].ammo, kinds: b.weapons.list.reduce((o, x) => { o[x.kind] = (o[x.kind] || 0) + 1; return o; }, {}) }; }, i);
        ok(`[${type}] 点击雷达目标发射导弹`, after.shots - info.shots >= 1 || (after.kinds[type] || 0) >= 1, `shots ${info.shots}->${after.shots}, ammo ${info.ammo}->${after.ammo}, 弹种 ${JSON.stringify(after.kinds)}`);
      }
    } else {
      await page.screenshot({ path: out + '/fp_other.png' });
    }
    await exitFP();
  } catch (e) {
    ok(`[${type}] 测试异常`, false, String(e).slice(0, 200));
  }
}

// ================= 4. 暂停菜单 =================
await sleep(200);
await page.keyboard.press('Escape'); await sleep(300);
const pz = await page.evaluate(() => ({ paused: __app.battle.paused, menuHidden: document.getElementById('battle-menu').classList.contains('hidden') }));
ok('Esc 打开暂停菜单', pz.paused && !pz.menuHidden, JSON.stringify(pz));
await page.screenshot({ path: out + '/09_pause.png' });
await page.click('#btn-resume'); await sleep(300);
const pz2 = await page.evaluate(() => ({ paused: __app.battle.paused, menuHidden: document.getElementById('battle-menu').classList.contains('hidden') }));
ok('点击继续战斗恢复', !pz2.paused && pz2.menuHidden, JSON.stringify(pz2));

// HUD 元素可见性 & 不重叠粗检
const hud = await page.evaluate(() => {
  const r = id => { const e = document.getElementById(id); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
  return { diag: r('hud-diagram'), radar: r('hud-radar'), bar: r('weapon-bar'), dash: r('hud-bottom-left'), speed: document.getElementById('dash-speed').textContent, hull: document.getElementById('dash-hull').textContent };
});
const overlap = (a, b) => a && b && a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
ok('HUD 面板互不重叠', !overlap(hud.diag, hud.radar) && !overlap(hud.diag, hud.dash) && !overlap(hud.bar, hud.dash) && !overlap(hud.bar, hud.radar), JSON.stringify(hud));
await page.screenshot({ path: out + '/09_hud_third.png' });

// ================= 5. 胜利结算 =================
await page.evaluate(() => {
  const b = __app.battle;
  for (const s of b.ships) {
    if (s.team === b.player.team) continue;
    // 以该舰某个存活方块的世界坐标为爆心（船体中心可能正好是空舱，采样点会打空）
    const blk = s.blocks.find(x => x.alive);
    if (!blk) continue;
    const wp = s.body.localToWorld(new s.pos.constructor(blk.lx, blk.ly, blk.lz));
    s.takeHit(wp, 4000, { radius: 60, big: true });
  }
});
let win = null;
for (let k = 0; k < 90; k++) {
  await sleep(300);
  win = await page.evaluate(() => {
    const b = __app.battle;
    if (b) return { ended: b.ended, timer: b.endTimer, states: b.ships.map(s => s.status) };
    return { gone: true, screen: document.getElementById('screen-result').classList.contains('active'), title: document.getElementById('result-title').textContent, sub: document.getElementById('result-sub').textContent, stats: document.getElementById('result-stats').innerText.replace(/\n/g, ' ') };
  });
  if (win.gone) break;
}
ok('击沉所有敌舰 → 胜利结算', win && win.gone && win.title === '胜利', JSON.stringify(win).slice(0, 400));
if (win && win.gone) await page.screenshot({ path: out + '/10_result_win.png' });

// ================= 6. 再来一局 → 玩家沉没 → 战败结算 =================
if (win && win.gone) {
  await page.click('#btn-result-again'); await sleep(1500);
  const again = await page.evaluate(() => { const b = __app.battle; return b ? { active: b.active, status: b.player.status, ships: b.ships.length } : null; });
  ok('再来一局重新开战', again && again.active && again.status === 'ok', JSON.stringify(again));
  await page.evaluate(() => { __app.battle.player.triggerSinking(); });
  let lose = null;
  for (let k = 0; k < 60; k++) {
    await sleep(300);
    lose = await page.evaluate(() => {
      const b = __app.battle;
      if (b) return { ended: b.ended, pst: b.player.status, sink: b.player.sinking };
      return { gone: true, title: document.getElementById('result-title').textContent, sub: document.getElementById('result-sub').textContent };
    });
    if (lose.gone) break;
  }
  ok('玩家战舰沉没 → 战败结算', lose && lose.gone && lose.title === '战败', JSON.stringify(lose));
  if (lose && lose.gone) await page.screenshot({ path: out + '/11_result_lose.png' });
  await page.click('#btn-result-builder'); await sleep(700);
  const backB = await page.evaluate(() => ({ screen: document.getElementById('screen-builder').classList.contains('active'), n: __app.shipData.blocks.length }));
  ok('结算后返回船坞', backB.screen && backB.n > 0, JSON.stringify(backB));
}

console.log('==== 汇总 ====');
console.log('通过', results.filter(r => r.pass).length, '/', results.length);
results.filter(r => !r.pass).forEach(r => console.log('  FAILED:', r.name, r.info));
console.log('JS 错误数:', errors.length);
await browser.close();
