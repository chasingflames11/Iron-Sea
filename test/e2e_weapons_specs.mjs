// 回归：
//  A. 导弹（vls/sam）与防空武器（aa/ciws）多规格（轻型/标准/重型）：弹药重量、伤害、射程、射速、突防/拦截成功率
//  B. 防空拦截改为概率判定：同一艘船的同类型防御对同一枚来袭弹只掷一次骰（共享判定），失败 = 突防
//  C. 实战拦截率统计：近防炮单层 ~80%、混合多层 ~95%、轻重来袭弹差异、齐射逐发判定
//  D. 反应堆：为推进系统提供功率（计入动力上限），并保留并细化导弹加成（每座 +3%×输出%）
//  E. 建造器 UI：规格按钮、拦截成功率/突防率/单发弹药重、方块编辑器切换规格、反应堆功率行、统计行
//  F. 模板 / AI 船兼容（航速不变）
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

let browser, H;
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

  // ============ 第一部分：数据 / 规格 / 反应堆静态 / 建造器 UI ============
  const resA = await H.evaluate(async () => {
    const checks = [];
    const okc = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const D = await import('./js/data.js?v=0.1.4');
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.4');
    const { makeTemplate, makeShip } = await import('./js/designs.js?v=0.1.4');
    const app = window.__app;
    const out = {};
    const SPECS = ['light', 'std', 'heavy'];

    // ---- A. 规格系统 ----
    out.specMeta = { keys: D.SPEC_KEYS, labels: D.SPEC_LABELS, has: { vls: D.hasSpec('vls'), sam: D.hasSpec('sam'), aa: D.hasSpec('aa'), ciws: D.hasSpec('ciws'), gun: D.hasSpec('gun'), reactor: D.hasSpec('reactor') } };
    okc('A1 规格系统：vls/sam/aa/ciws 均有轻型/标准/重型三档，舰炮与反应堆无规格；缺省/非法规格回退标准',
      Array.isArray(D.SPEC_KEYS) && D.SPEC_KEYS.join(',') === 'light,std,heavy' && D.SPEC_LABELS.heavy === '重型' &&
      D.hasSpec('vls') && D.hasSpec('sam') && D.hasSpec('aa') && D.hasSpec('ciws') && !D.hasSpec('gun') && !D.hasSpec('reactor') &&
      D.specOf('ciws', null) === D.specOf('ciws', { spec: 'std' }) && D.specOf('ciws', { spec: 'bogus' }) === D.specOf('ciws', { spec: 'std' }) &&
      D.specLabel('vls', { spec: 'light' }) === '轻型' && D.specLabel('vls', { spec: 'zzz' }) === '标准', out.specMeta);

    const ammo = {
      vls: SPECS.map(k => +D.ammoWeight('vls', { spec: k }).toFixed(3)),
      sam: SPECS.map(k => +D.ammoWeight('sam', { spec: k }).toFixed(3)),
      aa: SPECS.map(k => +D.ammoWeight('aa', { spec: k }).toFixed(4)),
      ciws: SPECS.map(k => +D.ammoWeight('ciws', { spec: k }).toFixed(4)),
      noSpecSameAsStd: D.ammoWeight('vls') === D.ammoWeight('vls', { spec: 'std' }),
    };
    out.ammo = ammo;
    okc('A2 单发弹药重量随规格递增：VLS 0.930/1.500/2.325t，SAM 0.372/0.600/0.930t，防空炮 0.0084/0.0120/0.0180t，近防炮 0.0028/0.0040/0.0060t；未填规格=标准',
      ammo.vls.join(',') === '0.93,1.5,2.325' && ammo.sam.join(',') === '0.372,0.6,0.93' &&
      ammo.aa.join(',') === '0.0084,0.012,0.018' && ammo.ciws.join(',') === '0.0028,0.004,0.006' && ammo.noSpecSameAsStd, ammo);

    const mis = {
      vlsDmg: SPECS.map(k => Math.round(D.damageOf('vls', { spec: k }))),
      vlsBlast: SPECS.map(k => +D.blastOf('vls', { spec: k }).toFixed(2)),
      vlsRange: SPECS.map(k => Math.round(D.rangeOf('vls', { spec: k }))),
      samDmg: SPECS.map(k => Math.round(D.damageOf('sam', { spec: k }))),
      samRange: SPECS.map(k => Math.round(D.rangeOf('sam', { spec: k }))),
      samBlast: SPECS.map(k => +D.blastOf('sam', { spec: k }).toFixed(2)),
      vlsVuln: SPECS.map(k => D.specOf('vls', { spec: k }).vuln),
      samVuln: SPECS.map(k => D.specOf('sam', { spec: k }).vuln),
      vlsSpeedMul: SPECS.map(k => D.specOf('vls', { spec: k }).speedMul),
      samSpeedMul: SPECS.map(k => D.specOf('sam', { spec: k }).speedMul),
    };
    out.mis = mis;
    okc('A3 导弹规格：VLS 伤害 897/1150/1610、爆炸 2.21/2.70/3.24m、射程 1840/2000/2100m；轻弹更快更灵活但更易被拦(×0.88)，重弹更慢更笨重但更难拦(×1.12)',
      mis.vlsDmg.join(',') === '897,1150,1610' && mis.vlsBlast.join(',') === '2.21,2.7,3.24' && mis.vlsRange.join(',') === '1840,2000,2100' &&
      mis.vlsVuln.join(',') === '0.88,1,1.12' && mis.samVuln.join(',') === '0.88,1,1.12' &&
      mis.vlsSpeedMul[0] > mis.vlsSpeedMul[1] && mis.vlsSpeedMul[1] > mis.vlsSpeedMul[2] &&
      mis.samRange[0] < mis.samRange[1] && mis.samRange[1] < mis.samRange[2] &&
      mis.samDmg[0] < mis.samDmg[1] && mis.samDmg[1] < mis.samDmg[2], mis);

    const aa = {
      rate: SPECS.map(k => D.fireRate('aa', { spec: k })),
      range: SPECS.map(k => Math.round(D.rangeOf('aa', { spec: k }))),
      dmg: SPECS.map(k => Math.round(D.damageOf('aa', { spec: k }))),
      ciwsRate: SPECS.map(k => D.fireRate('ciws', { spec: k })),
      ciwsDmg: SPECS.map(k => Math.round(D.damageOf('ciws', { spec: k }))),
    };
    out.aa = aa;
    okc('A4 防空规格：防空炮射速 358/320/288、射程 714/760/806m（轻快重远）；近防炮射速 1650/1500/1380',
      aa.rate.join(',') === '358,320,288' && aa.range.join(',') === '714,760,806' && aa.dmg[0] < aa.dmg[1] && aa.dmg[1] < aa.dmg[2] &&
      aa.ciwsRate[0] > aa.ciwsRate[1] && aa.ciwsRate[1] > aa.ciwsRate[2] && aa.ciwsDmg[0] < aa.ciwsDmg[1] && aa.ciwsDmg[1] < aa.ciwsDmg[2], aa);

    const pk = {
      ciws: SPECS.map(k => D.interceptChance('ciws', { spec: k }, 1)),
      aa: SPECS.map(k => D.interceptChance('aa', { spec: k }, 1)),
      sam: SPECS.map(k => D.interceptChance('sam', { spec: k }, 1)),
      ciwsStdVsLight: D.interceptChance('ciws', { spec: 'std' }, 0.88),
      ciwsStdVsHeavy: D.interceptChance('ciws', { spec: 'std' }, 1.12),
      clampHi: D.interceptChance('ciws', { spec: 'heavy' }, 1.12),
      clampLo: D.interceptChance('ciws', { spec: 'light' }, 0.01),
      stack2: D.combinedInterceptChance('ciws', [{ spec: 'std' }, { spec: 'std' }], 1),
      stack3: D.combinedInterceptChance('ciws', [{ spec: 'std' }, { spec: 'std' }, { spec: 'std' }], 1),
      stackAA2: D.combinedInterceptChance('aa', [{ spec: 'std' }, { spec: 'std' }], 1),
      stackSAM2: D.combinedInterceptChance('sam', [{ spec: 'std' }, { spec: 'std' }], 1),
      stackHi: D.combinedInterceptChance('ciws', [{ spec: 'std' }, { spec: 'std' }, { spec: 'std' }, { spec: 'std' }, { spec: 'std' }, { spec: 'std' }], 1),
      stackSingle: D.combinedInterceptChance('ciws', [{ spec: 'std' }], 1),
    };
    out.pk = pk;
    okc('A5 单座拦截成功率（对标准来袭弹）：近防炮 34%/45%/56%（已下调），防空炮 60%/74%/84%，防空导弹 62%/76%/86%；轻弹被拦 ×0.88、重弹 ×1.12，限制在 2%~97%',
      Math.abs(pk.ciws[0] - 0.34) < 1e-9 && Math.abs(pk.ciws[1] - 0.45) < 1e-9 && Math.abs(pk.ciws[2] - 0.56) < 1e-9 &&
      Math.abs(pk.aa[0] - 0.60) < 1e-9 && Math.abs(pk.aa[1] - 0.74) < 1e-9 && Math.abs(pk.aa[2] - 0.84) < 1e-9 &&
      Math.abs(pk.sam[0] - 0.62) < 1e-9 && Math.abs(pk.sam[1] - 0.76) < 1e-9 && Math.abs(pk.sam[2] - 0.86) < 1e-9 &&
      Math.abs(pk.ciwsStdVsLight - 0.396) < 1e-9 && Math.abs(pk.ciwsStdVsHeavy - 0.504) < 1e-9 &&
      Math.abs(pk.clampHi - 0.6272) < 1e-9 && Math.abs(pk.clampLo - 0.02) < 1e-9, pk);
    okc('A5b 多座同型防空联合拦截率 = 1-∏(1-单座率)：近防炮标准 1座45% / 2座69.75% / 3座83.36% / 6座封顶97%；防空炮2座93.24%、防空导弹2座94.24%',
      Math.abs(pk.stackSingle - 0.45) < 1e-9 && Math.abs(pk.stack2 - 0.6975) < 1e-9 && Math.abs(pk.stack3 - 0.833625) < 1e-9 &&
      Math.abs(pk.stackAA2 - 0.9324) < 1e-9 && Math.abs(pk.stackSAM2 - 0.9424) < 1e-9 && Math.abs(pk.stackHi - 0.97) < 1e-9,
      { s1: pk.stackSingle, s2: pk.stack2, s3: pk.stack3, aa2: pk.stackAA2, sam2: pk.stackSAM2, hi: pk.stackHi });

    // 整舰重量随弹药规格变化
    function shipWithAmmo(spec) {
      const sd = new ShipData();
      const L = 16, W = 6, H = 5;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { sd.add('wood', x, 0, z); sd.add('deck', x, H, z); }
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        const e = x === 0 || x === L - 1 || z === 0 || z === W - 1;
        for (let y = 1; y < H; y++) if (e) sd.add('hull', x, y, z); else sd.add('light', x, y, z);
      }
      sd.add('vls', 6, 6, 2, { cells: 4, spec }, { vls: 12 });
      sd.add('ciws', 10, 6, 2, { spec }, { ciws: 1000 });
      return fullStats(sd);
    }
    const wl = shipWithAmmo('light'), ws = shipWithAmmo('std'), wh = shipWithAmmo('heavy');
    out.ammoStat = { light: +wl.ammoWeight.toFixed(3), std: +ws.ammoWeight.toFixed(3), heavy: +wh.ammoWeight.toFixed(3), wl: +wl.weight.toFixed(2), ws: +ws.weight.toFixed(2), wh: +wh.weight.toFixed(2) };
    okc('A6 整舰弹药重量随规格变化：12 发 VLS + 1000 发近防炮弹 = 13.96 / 22.00 / 33.90 t，满载吨位同步上升',
      Math.abs(wl.ammoWeight - (12 * 0.93 + 1000 * 0.0028)) < 0.01 && Math.abs(ws.ammoWeight - (12 * 1.5 + 1000 * 0.004)) < 0.01 &&
      Math.abs(wh.ammoWeight - (12 * 2.325 + 1000 * 0.006)) < 0.01 && wh.weight > ws.weight && ws.weight > wl.weight, out.ammoStat);

    // ---- B. tryIntercept 概率判定与共享骰子 ----
    app.ais = [];
    app.showScreen('battle');
    const { Battle } = await import('./js/game.js?v=0.1.4');
    app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }] });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const wpn = bt.weapons;
    const orig = Math.random;
    {
      let calls = 0;
      Math.random = () => { calls++; return 0.01; };
      const tgt = { vuln: 1 };
      const A1 = { id: 1, owner: { id: 'S1' }, srcId: 11, srcParams: { spec: 'std' } };
      const A2 = { id: 2, owner: { id: 'S1' }, srcId: 12, srcParams: { spec: 'std' } };
      const B1 = { id: 3, owner: { id: 'S2' }, srcId: 21, srcParams: { spec: 'std' } };
      const e0 = bt.stats.evaded || 0;
      const r1 = wpn.tryIntercept(A1, tgt, 'ciws'), r2 = wpn.tryIntercept(A2, tgt, 'ciws');
      const r3 = wpn.tryIntercept(A1, tgt, 'aa');
      const r4 = wpn.tryIntercept(B1, tgt, 'ciws');
      const c1 = calls;
      out.share = { r1, r2, r3, r4, calls: c1, rows: [...tgt._interceptRolls.entries()], evaded: (bt.stats.evaded || 0) - e0 };
      okc('B1 共享判定：同船两门近防炮对同一来袭弹共用 1 次掷骰（r1=r2=true 且只调用 1 次随机）；同船防空炮、另一艘船近防炮各自独立掷骰（共 3 次）',
        r1 === true && r2 === true && r3 === true && r4 === true && c1 === 3 && tgt._interceptRolls.size === 3 &&
        tgt._interceptRolls.has('ciws:sS1') && tgt._interceptRolls.has('aa:sS1') && tgt._interceptRolls.has('ciws:sS2'), out.share);
    }
    {
      let calls = 0;
      Math.random = () => { calls++; return 0.99; };
      const tgt = { vuln: 1 };
      const A1 = { id: 1, owner: { id: 'S3' }, srcId: 31, srcParams: { spec: 'std' } };
      const A2 = { id: 2, owner: { id: 'S3' }, srcId: 32, srcParams: { spec: 'std' } };
      const e0 = bt.stats.evaded || 0;
      const r1 = wpn.tryIntercept(A1, tgt, 'ciws');
      const r2 = wpn.tryIntercept(A2, tgt, 'ciws');
      const r3 = wpn.tryIntercept(A1, tgt, 'ciws');
      out.shareFail = { r1, r2, r3, calls, evaded: (bt.stats.evaded || 0) - e0 };
      okc('B2 突防：掷骰失败后同船同类型武器不再重掷（r1=r2=r3=false，只掷 1 次，突防统计 +1）；同船再飞来的另一枚导弹仍是新的判定',
        r1 === false && r2 === false && r3 === false && calls === 1 && (bt.stats.evaded - e0) === 1, out.shareFail);
    }
    {
      // 同一枚来袭弹再次进入（不同对象）仍共享缓存；新一枚导弹重新判定
      Math.random = () => 0.1;
      const tgt = { vuln: 1 };
      const A1 = { id: 1, owner: { id: 'S4' }, srcId: 41, srcParams: { spec: 'std' } };
      const A2 = { id: 2, owner: { id: 'S4' }, srcId: 42, srcParams: { spec: 'std' } };
      const p1 = wpn.tryIntercept(A1, tgt, 'ciws'), p2 = wpn.tryIntercept(A2, tgt, 'ciws');
      const tgt2 = { vuln: 1 };
      const p3 = wpn.tryIntercept(A1, tgt2, 'ciws');
      out.shareNew = { p1, p2, p3, maps: tgt._interceptRolls.size };
      okc('B3 同一枚来袭弹共享结果，新一枚来袭弹独立判定（返回 true 且各有 1 条记录）',
        p1 === true && p2 === true && p3 === true && tgt._interceptRolls.size === 1 && tgt2._interceptRolls.size === 1, out.shareNew);
    }
    // 多座同型防空系统联合拦截：存活/有弹/未关自动/在射程内的同型炮位一起参与，综合成功率 = 1-∏(1-pk_i)
    function sampleShipRate(defType, mounts, n, seed, targetPos) {
      const o = Math.random; Math.random = mulberry32(seed);
      let hit = 0;
      for (let i = 0; i < n; i++) {
        const blocks = mounts.map((m, k) => ({ id: 100 + k, type: defType, alive: m.alive !== false, ammo: m.ammo ?? 100, autoOn: m.autoOn !== false, params: { spec: m.spec || 'std', radar: m.radar ?? 44 } }));
        const ship = { id: 'MS' + i, x: 0, z: 0, L: 60, blocks };
        const w = { id: i, owner: ship, srcId: 100, srcParams: blocks[0].params };
        const tgt = { vuln: 1, pos: targetPos || { x: 10, y: 5, z: 0 } };
        if (wpn.tryIntercept(w, tgt, defType)) hit++;
      }
      Math.random = o;
      return +(hit / n).toFixed(3);
    }
    const nearR = (v, e, tol = 0.06) => Math.abs(v - e) <= tol;
    const N6 = 800;
    const sy = {
      ciws1: sampleShipRate('ciws', [{ spec: 'std' }], N6, 5101),
      ciws2: sampleShipRate('ciws', [{ spec: 'std' }, { spec: 'std' }], N6, 5102),
      ciws3: sampleShipRate('ciws', [{ spec: 'std' }, { spec: 'std' }, { spec: 'std' }], N6, 5103),
      ciwsMix: sampleShipRate('ciws', [{ spec: 'light' }, { spec: 'heavy' }], N6, 5104),
      oneDead: sampleShipRate('ciws', [{ spec: 'std' }, { spec: 'std', alive: false }], N6, 5105),
      oneNoAmmo: sampleShipRate('ciws', [{ spec: 'std' }, { spec: 'std', ammo: 0 }], N6, 5106),
      oneAutoOff: sampleShipRate('ciws', [{ spec: 'std' }, { spec: 'std', autoOn: false }], N6, 5107),
      outOfRange: sampleShipRate('ciws', [{ spec: 'std' }, { spec: 'std' }], N6, 5108, { x: 500, y: 5, z: 0 }),
      aa2: sampleShipRate('aa', [{ spec: 'std' }, { spec: 'std' }], N6, 5109),
      sam2: sampleShipRate('sam', [{ spec: 'std' }, { spec: 'std' }], N6, 5110),
    };
    out.stacking = { ...sy, expect: { ciws1: 0.45, ciws2: 0.6975, ciws3: 0.833625, ciwsMix: 0.7096, sole: 0.45, aa2: 0.9324, sam2: 0.9424 } };
    okc('B6 多座同型防空联合拦截：1座近防炮≈45%，2座≈70%，3座≈83%，轻+重混装≈71%；多座一起工作拦截率显著高于单座',
      nearR(sy.ciws1, 0.45) && nearR(sy.ciws2, 0.6975) && nearR(sy.ciws3, 0.833625) && nearR(sy.ciwsMix, 0.7096) &&
      sy.ciws2 > sy.ciws1 + 0.15 && sy.ciws3 > sy.ciws2 + 0.08, sy);
    okc('B7 不参与拦截的炮位不计入联合拦截：被毁 / 无弹 / 关闭自动 / 超出射程的同型炮位不提升概率（退回单座≈45%）；2座防空炮≈93%、2座防空导弹≈94%',
      nearR(sy.oneDead, 0.45) && nearR(sy.oneNoAmmo, 0.45) && nearR(sy.oneAutoOff, 0.45) && nearR(sy.outOfRange, 0.45) &&
      nearR(sy.aa2, 0.9324) && nearR(sy.sam2, 0.9424), sy);

    // 概率分布（固定种子，样本 600）
    function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
    function sampleRate(defType, spec, vuln, n, seed) {
      const o = Math.random; Math.random = mulberry32(seed);
      let hit = 0;
      for (let i = 0; i < n; i++) {
        const tgt = { vuln };
        const w = { id: i, owner: { id: 'R' + i }, srcId: i, srcParams: { spec } };
        if (wpn.tryIntercept(w, tgt, defType)) hit++;
      }
      Math.random = o;
      return hit / n;
    }
    Math.random = orig;
    const N = 600;
    out.rates = {
      ciws: SPECS.map((k, i) => +sampleRate('ciws', k, 1, N, 1001 + i).toFixed(3)),
      aa: SPECS.map((k, i) => +sampleRate('aa', k, 1, N, 2001 + i).toFixed(3)),
      sam: SPECS.map((k, i) => +sampleRate('sam', k, 1, N, 3001 + i).toFixed(3)),
      ciwsVsLight: +sampleRate('ciws', 'std', 0.88, N, 4001).toFixed(3),
      ciwsVsHeavy: +sampleRate('ciws', 'std', 1.12, N, 4002).toFixed(3),
      expect: { ciws: [0.34, 0.45, 0.56], aa: [0.60, 0.74, 0.84], sam: [0.62, 0.76, 0.86], vsLight: 0.396, vsHeavy: 0.504 },
    };
    const near = (v, e, tol = 0.06) => Math.abs(v - e) <= tol;
    const R = out.rates;
    okc('B4 实际掷骰频率与设计成功率一致（600 次样本，误差 ≤6%）：近防炮 34/45/56%、防空炮 60/74/84%、防空导弹 62/76/86%；对轻弹 39.6%、对重弹 50.4%',
      R.ciws.every((v, i) => near(v, R.expect.ciws[i])) && R.aa.every((v, i) => near(v, R.expect.aa[i])) && R.sam.every((v, i) => near(v, R.expect.sam[i])) &&
      near(R.ciwsVsLight, R.expect.vsLight) && near(R.ciwsVsHeavy, R.expect.vsHeavy), R);
    okc('B5 轻弹更容易突防、重弹更难被拦（近防炮对轻弹 ≈40% vs 对重弹 ≈50%，差距 ≥6 个百分点）',
      R.ciwsVsHeavy - R.ciwsVsLight > 0.06, { light: R.ciwsVsLight, heavy: R.ciwsVsHeavy });
    bt.dispose(); app.showScreen('menu'); app.ais = [];
    Math.random = orig;

    // ---- D. 反应堆 ----
    const rp = { p100: D.reactorPowerMW({ output: 100 }), p60: D.reactorPowerMW({ output: 60 }), p160: D.reactorPowerMW({ output: 160 }), p0: D.reactorPowerMW({ output: 0 }), p500: D.reactorPowerMW({ output: 500 }), def: D.reactorPowerMW(), f160: D.reactorOutputFactor({ output: 160 }), f60: D.reactorOutputFactor({ output: 60 }) };
    out.reactorData = rp;
    okc('D1 反应堆功率：100% 输出 = 160MW，60% → 96MW，160% → 256MW；输出系数限制在 20%~200%（0% 仍保底 32MW，500% 封顶 320MW）',
      rp.p100 === 160 && rp.p60 === 96 && rp.p160 === 256 && rp.p0 === 32 && rp.p500 === 320 && rp.def === 160 && rp.f160 === 1.6 && rp.f60 === 0.6, rp);

    function reactorShip(output, withReactor = true, turbinePower = null) {
      const sd = new ShipData();
      const L = 16, W = 6, H = 5;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { sd.add('wood', x, 0, z); sd.add('deck', x, H, z); }
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        const e = x === 0 || x === L - 1 || z === 0 || z === W - 1;
        for (let y = 1; y < H; y++) if (e) sd.add('hull', x, y, z); else if (!(x >= 6 && x <= 7 && y >= 1 && y <= 2 && z >= 2 && z <= 3)) sd.add('light', x, y, z);
      }
      if (withReactor) sd.add('reactor', 6, 1, 2, { output });
      if (turbinePower != null) sd.add('turbine', 9, 1, 3, { power: turbinePower }, undefined, 2);
      for (let i = 0; i < 4; i++) sd.add('propeller', -1 - Math.floor(i / 4) * 2, 1, 1 + i, { blades: 1.2 }, undefined, 2);
      return sd;
    }
    const stNo = fullStats(reactorShip(100, false));
    const st100 = fullStats(reactorShip(100, true));
    const st160 = fullStats(reactorShip(160, true));
    const mk = st => ({ enginePower: +st.enginePower.toFixed(1), turbinePower: +st.turbinePower.toFixed(1), reactorPower: +st.reactorPower.toFixed(1), reactorCount: st.reactorCount, cap: +st.powerCap.toFixed(0), raw: +st.rawThrust.toFixed(0), thrust: +st.thrust.toFixed(0), speed: +st.speed.toFixed(2), sat: !!st.powerSaturated, sunk: !!st.sunk });
    out.reactorShip = { none: mk(stNo), r100: mk(st100), r160: mk(st160) };
    okc('D2 反应堆为推进系统提供功率并计入动力上限：无反应堆（仅辅助）上限 100；100% 反应堆 160MW → 上限 100+160×7=1220；160% 反应堆 256MW → 上限 1892（此时 4 桨原始推力 2193 仍封顶，已饱和）；航速 6.79 → 22.02 → 27.32',
      stNo.enginePower === 0 && stNo.reactorPower === 0 && Math.round(stNo.powerCap) === 100 && stNo.speed < 7.5 &&
      st100.reactorCount === 1 && st100.reactorPower === 160 && st100.enginePower === 160 && Math.round(st100.powerCap) === 1220 && st100.powerSaturated === true && Math.abs(st100.speed - 22.02) < 0.15 &&
      st160.reactorPower === 256 && st160.enginePower === 256 && Math.round(st160.powerCap) === 1892 && st160.powerSaturated === true && Math.abs(st160.speed - 27.32) < 0.2 &&
      st160.speed > st100.speed && st100.speed > stNo.speed * 2, out.reactorShip);

    const stMix = fullStats(reactorShip(100, true, 200));
    out.reactorMix = { enginePower: stMix.enginePower, turbinePower: stMix.turbinePower, reactorPower: stMix.reactorPower, cap: Math.round(stMix.powerCap), exhaust: Math.round(stMix.rawThrust), speed: +stMix.speed.toFixed(2), sat: stMix.powerSaturated };
    okc('D3 涡轮 + 反应堆叠加：200MW 涡轮 + 160MW 反应堆 → 动力上限 360MW×7+100 = 2620（不再出现反应堆有功率却顶不上推进上限的情况）',
      stMix.turbinePower === 200 && stMix.reactorPower === 160 && stMix.enginePower === 360 && Math.round(stMix.powerCap) === 2620 && !stMix.powerSaturated, out.reactorMix);

    // ---- F. 模板 / AI 船兼容 ----
    const tpl = [1, 2, 3, 4, 5].map(t => { const st = fullStats(makeTemplate(t)); return { t, speed: +st.speed.toFixed(1), ep: +st.enginePower.toFixed(0), tp: +st.turbinePower.toFixed(0), rp: +st.reactorPower.toFixed(0), sunk: st.sunk }; });
    const ai = [1, 2, 3, 4, 5].map(t => { const st = fullStats(makeShip(t, 7, 'X')); return { t, speed: +st.speed.toFixed(1), ep: +st.enginePower.toFixed(0), tp: +st.turbinePower.toFixed(0), rp: +st.reactorPower.toFixed(0), sunk: st.sunk }; });
    out.tpl = tpl; out.ai = ai;
    okc('F1 模板 1~5 航速与之前一致（15.3/13.5/15.7/11.9/10.1）且 enginePower = 涡轮 + 反应堆',
      tpl.map(r => r.speed).join(',') === '15.3,13.5,15.7,11.9,10.1' && tpl.every(r => !r.sunk && r.ep === r.tp + r.rp), tpl);
    okc('F2 AI 1~5 级船航速与之前一致（15.3/13.5/15.7/11.9/10.1）且 enginePower = 涡轮 + 反应堆',
      ai.map(r => r.speed).join(',') === '15.3,13.5,15.7,11.9,10.1' && ai.every(r => !r.sunk && r.ep === r.tp + r.rp), ai);

    // ---- E. 建造器 UI ----
    app.gotoBuilder();
    const B = app.builder;
    const q = s => document.querySelector(s);
    const txt = id => (document.getElementById(id)?.textContent || '').trim();
    // 1) 弹药类参数：从默认（标准）切换
    const ui = {};
    for (const type of ['vls', 'sam', 'ciws', 'aa']) {
      B.selectType(type);
      const btns = [...document.querySelectorAll('#palette-detail [data-spec-pick]')];
      const first = { type, n: btns.length, labels: btns.map(b => b.textContent), active: btns.filter(b => b.classList.contains('active')).map(b => b.dataset.specPick), cur: B.pending.params.spec, specVal: txt('pd-spec-val'), pk: txt('pd-pk'), pen: txt('pd-pen'), unit: txt('pd-unit') };
      btns.find(b => b.dataset.specPick === 'heavy')?.click();
      const heavy = { cur: B.pending.params.spec, active: [...document.querySelectorAll('#palette-detail [data-spec-pick].active')].map(b => b.dataset.specPick), specVal: txt('pd-spec-val'), pk: txt('pd-pk'), pen: txt('pd-pen'), unit: txt('pd-unit') };
      btns[0]?.click(); // 回到轻型（注意原 btns 仍引用同一批 DOM？若面板被重绘需重新查询）
      const btns2 = [...document.querySelectorAll('#palette-detail [data-spec-pick]')];
      btns2.find(b => b.dataset.specPick === 'light')?.click();
      const light = { cur: B.pending.params.spec, specVal: txt('pd-spec-val'), pk: txt('pd-pk'), pen: txt('pd-pen'), unit: txt('pd-unit') };
      ui[type] = { first, heavy, light };
    }
    out.ui = ui;
    const u = out.ui;
    okc('E1 建造器详情：VLS 规格三按钮（轻型/标准/重型），默认标准，单发弹药重 1.500t；切重型 → 重型(2.325t)、突防率 50%；切轻型 → 轻型(0.930t)、突防率 60%',
      u.vls.first.n === 3 && u.vls.first.labels.join(',') === '轻型,标准,重型' && u.vls.first.active.join(',') === 'std' && u.vls.first.cur === 'std' && u.vls.first.specVal === '标准' &&
      u.vls.first.unit === '1.500 t' && u.vls.first.pen === '55%' &&
      u.vls.heavy.cur === 'heavy' && u.vls.heavy.active.join(',') === 'heavy' && u.vls.heavy.specVal === '重型' && u.vls.heavy.unit === '2.325 t' && u.vls.heavy.pen === '50%' &&
      u.vls.light.cur === 'light' && u.vls.light.specVal === '轻型' && u.vls.light.unit === '0.930 t' && u.vls.light.pen === '60%', u.vls);
    okc('E2 防空武器同样三规格且显示单座拦截成功率：近防炮 标准45%/重型56%/轻型34%（单发 0.004/0.006/0.0028t）；防空炮 74%/84%/60%；防空导弹 76%/86%/62%、突防率 55%/50%/60%',
      u.ciws.first.n === 3 && u.ciws.first.pk === '45%' && u.ciws.heavy.pk === '56%' && u.ciws.light.pk === '34%' &&
      u.ciws.first.unit === '0.004 t' && u.ciws.heavy.unit === '0.006 t' && u.ciws.light.unit === '0.003 t' &&
      u.aa.first.pk === '74%' && u.aa.heavy.pk === '84%' && u.aa.light.pk === '60%' &&
      u.sam.first.pk === '76%' && u.sam.heavy.pk === '86%' && u.sam.light.pk === '62%' &&
      u.sam.first.pen === '55%' && u.sam.heavy.pen === '50%' && u.sam.light.pen === '60%' &&
      u.sam.first.unit === '0.600 t' && u.sam.heavy.unit === '0.930 t' && u.sam.light.unit === '0.372 t', { ciws: u.ciws.first, aa: u.aa, sam: u.sam });

    // 2) 反应堆行
    B.selectType('reactor');
    const rDef = { rpow: txt('pd-rpow'), rbonus: txt('pd-rbonus') };
    B.pending.params.output = 160; B._refreshDetailValues();
    const r160 = { rpow: txt('pd-rpow'), rbonus: txt('pd-rbonus') };
    B.pending.params.output = 60; B._refreshDetailValues();
    const r60 = { rpow: txt('pd-rpow'), rbonus: txt('pd-rbonus') };
    out.uiReactor = { rDef, r160, r60 };
    okc('E3 建造器反应堆详情：推进功率 160MW / 导弹加成 +3.0%；输出调到 160% → 256MW / +4.8%；60% → 96MW / +1.8%',
      rDef.rpow === '160 MW' && rDef.rbonus === '+3.0% 速度 / 垂发射程' && r160.rpow === '256 MW' && r160.rbonus === '+4.8% 速度 / 垂发射程' &&
      r60.rpow === '96 MW' && r60.rbonus === '+1.8% 速度 / 垂发射程', out.uiReactor);

    // 3) 方块编辑器切换规格
    const bV = B.sd.add('vls', 30, 18, 10, { cells: 4, spec: 'std' }, { vls: 8 });
    const bC = B.sd.add('ciws', 32, 18, 10, { spec: 'std' }, { ciws: 500 });
    B.openBlockEditor(bV.id);
    const edV0 = { btns: document.querySelectorAll('#palette-detail [data-spec-pick]').length, active: [...document.querySelectorAll('#palette-detail [data-spec-pick].active')].map(b => b.dataset.specPick), specVal: txt('ed-spec-val'), pen: txt('ed-pen'), vul: txt('ed-vuln'), unit: txt('ed-unit'), ammo: txt('ed-aw') };
    q('#palette-detail [data-spec-pick="heavy"]').click();
    const edV1 = { spec: bV.params.spec, active: [...document.querySelectorAll('#palette-detail [data-spec-pick].active')].map(b => b.dataset.specPick), specVal: txt('ed-spec-val'), pen: txt('ed-pen'), vul: txt('ed-vuln'), unit: txt('ed-unit'), ammo: txt('ed-aw'), rng: txt('ed-range'), dmg: txt('ed-dmg') };
    B.openBlockEditor(bC.id);
    const edC0 = { pk: txt('ed-pk'), unit: txt('ed-unit'), range: txt('ed-range'), rate: txt('ed-rate') };
    q('#palette-detail [data-spec-pick="light"]').click();
    const edC1 = { spec: bC.params.spec, pk: txt('ed-pk'), unit: txt('ed-unit'), range: txt('ed-range'), rate: txt('ed-rate') };
    B.closeBlockEditor();
    out.uiEdit = { v0: edV0, v1: edV1, c0: edC0, c1: edC1 };
    okc('E4 方块编辑器切换规格即时生效：VLS 标准突防55%×1.00 单发1.500t 弹药重12.00t → 切重型后突防50%×1.12 单发2.325t 弹药重18.60t、射程/伤害变大',
      edV0.btns === 3 && edV0.active.join(',') === 'std' && edV0.specVal === '标准' && edV0.pen === '55%' && edV0.vul === '×1.00' && edV0.unit === '1.500 t' && edV0.ammo === '12.00 t' &&
      edV1.spec === 'heavy' && edV1.active.join(',') === 'heavy' && edV1.specVal === '重型' && edV1.pen === '50%' && edV1.vul === '×1.12' && edV1.unit === '2.325 t' && edV1.ammo === '18.60 t' &&
      edV1.rng === '2100 m' && edV1.dmg === '1610', { v0: edV0, v1: edV1 });
    okc('E5 方块编辑器：近防炮 标准 45% → 切轻型 34%，射速/射程/单发弹药重同步变化（1500→1650 发/分, 0.004→0.0028t）',
      edC0.pk === '45%' && edC0.unit === '0.004 t' && edC1.spec === 'light' && edC1.pk === '34%' && edC1.unit === '0.003 t' && edC1.rate !== edC0.rate, { c0: edC0, c1: edC1 });

    // 4) 统计面板动力上限行
    B.sd = reactorShip(100, true);
    B.updateStatsUI(fullStats(B.sd));
    const bodyR = document.getElementById('stats-body').textContent.replace(/\s+/g, ' ');
    out.statsLineR = (bodyR.match(/动力上限[^稳]*/) || [''])[0];
    B.sd = reactorShip(100, false, 300);
    B.updateStatsUI(fullStats(B.sd));
    const bodyT = document.getElementById('stats-body').textContent.replace(/\s+/g, ' ');
    out.statsLineT = (bodyT.match(/动力上限[^稳]*/) || [''])[0];
    out.statsWarn = document.getElementById('stats-warn')?.textContent || '';
    okc('E6 统计面板：含反应堆时动力上限显示「涡轮 0 + 反应堆 160 MW」且已饱和；纯涡轮船显示「涡轮 300 MW」',
      out.statsLineR.includes('涡轮 0 + 反应堆 160 MW') && out.statsLineR.includes('1220') && out.statsLineR.includes('已饱和') &&
      out.statsLineT.includes('涡轮 300 MW') && !out.statsLineT.includes('反应堆'), { r: out.statsLineR, t: out.statsLineT });

    app.showScreen('menu');
    return { checks, out };
  });
  for (const c of resA.checks) ok(c.name, c.ok, c.detail);

  // ============ 第二部分：实战拦截率（固定随机种子）/ 运行时反应堆 ============
  const resB = await H.evaluate(async () => {
    const checks = [];
    const okc = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : (typeof detail === 'string' ? detail : JSON.stringify(detail)) });
    const THREE = await import('./lib/three.module.js?v=0.1.4');
    const { Battle } = await import('./js/game.js?v=0.1.4');
    const { makeShip } = await import('./js/designs.js?v=0.1.4');
    const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.4');
    const { launchMissile } = await import('./js/weaponsys.js?v=0.1.4');
    const app = window.__app;
    const out = {};
    const origRandom = Math.random;
    function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

    async function trial(keep, nMissiles, launchGap, dist, mSpec) {
      app.ais = [];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: makeShip(3, 7, 'P'), ais: [{ tier: 3, ally: false, name: 'E', sd: makeShip(3, 8, 'E') }] });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0], E = bt.ships[1];
      P.ai = null; E.ai = null;
      E.x = 0; E.z = 0; E.heading = 0; E.syncWorld(0); E.speed = 0; E.throttle = 0;
      P.x = -dist; P.z = 0; P.heading = 0; P.syncWorld(0); P.speed = 0; P.throttle = 0;
      for (const b of P.blocks) {
        if (!b.alive) continue;
        if (['gun', 'vls', 'rocket', 'torpedo', 'depth'].includes(b.type)) { b.autoOn = false; b.ammo = 0; }
        if (keep !== '*' && ['ciws', 'aa', 'sam'].includes(b.type) && b.type !== keep) b.ammo = 0;
        if (b.type === 'ciws' || b.type === 'sam' || b.type === 'aa') b.autoOn = true;
      }
      for (const b of E.blocks) if (b.alive && ['gun', 'rocket', 'torpedo', 'depth', 'ciws', 'aa', 'sam'].includes(b.type)) b.autoOn = false;
      const vls = E.blocks.find(x => x.alive && x.type === 'vls' && x.ammo > 0);
      vls.params.spec = mSpec || 'std';
      let li = 0;
      for (let i = 0; i < 60 * 60; i++) {
        if (li < nMissiles && i === 20 + li * launchGap) { launchMissile(bt, E, vls, P, { cruiseAlt: 45 }); li++; }
        bt.fixedUpdate(1 / 60);
        if (P.status !== 'ok' || P.lostCells > 0) break;
        // 全部发射完毕且来袭导弹已解决（被拦截/命中/落水）后提前结束，无需空转到 60s
        if (li >= nMissiles && i > 20 + (li - 1) * launchGap + 10 && !bt.weapons.list.some(o => o.kind === 'missile' && o.team !== P.team)) break;
      }
      const r = { inter: bt.stats.intercepted || 0, evaded: bt.stats.evaded || 0, lost: P.lostCells, fired: li };
      bt.dispose(); app.showScreen('menu'); app.ais = [];
      return r;
    }
    async function batch(keep, nMissiles, launchGap, dist, trials, seed0, mSpec) {
      // 每批只播一次种，整批共用同一条随机流（避免“种子等差”导致掷骰结果相关性）
      Math.random = mulberry32(seed0);
      let inter = 0, fired = 0, evaded = 0, lost = 0; const per = [];
      for (let i = 0; i < trials; i++) {
        const r = await trial(keep, nMissiles, launchGap, dist, mSpec);
        per.push(r.inter); inter += r.inter; fired += r.fired; evaded += r.evaded; lost += r.lost;
      }
      return { inter, fired, evaded, rate: +(inter / fired).toFixed(3), lost, per };
    }
    const T = 80;
    out.ciws = await batch('ciws', 1, 20, 260, T, 910001, 'std');
    out.aa = await batch('aa', 1, 20, 260, T, 920001, 'std');
    out.mixed = await batch('*', 1, 20, 260, T, 930001, 'std');
    out.ciwsVsLight = await batch('ciws', 1, 20, 260, T, 940001, 'light');
    out.ciwsVsHeavy = await batch('ciws', 1, 20, 260, T, 950001, 'heavy');
    out.salvo = await batch('ciws', 4, 40, 260, 12, 960001, 'std');

    const c = out.ciws, a = out.aa, m = out.mixed, cl = out.ciwsVsLight, ch = out.ciwsVsHeavy, sv = out.salvo;
    out.summary = { ciws: `${c.inter}/${c.fired} (${c.rate})`, aa: `${a.inter}/${a.fired} (${a.rate})`, mixed: `${m.inter}/${m.fired} (${m.rate})`, light: `${cl.inter}/${cl.fired} (${cl.rate})`, heavy: `${ch.inter}/${ch.fired} (${ch.rate})`, salvo: `${sv.inter}/${sv.fired} (${sv.rate})` };
    okc('C1 实战（单发标准导弹 260m，3 级舰 2 座近防炮联合）：单层近防炮拦截率约 55%~88%（单座标准 45%，2 座联合约 70%），明显低于 100% 且存在成功突防的样本',
      c.fired === T && c.rate >= 0.55 && c.rate <= 0.88 && c.inter < c.fired && c.lost > 0, out.summary);
    okc('C2 单层防空炮拦截率低于 100% 且在合理区间（约 55%~90%）',
      a.fired === T && a.rate >= 0.55 && a.rate <= 0.92 && a.inter < a.fired, { aa: out.summary.aa, lost: a.lost });
    okc('C3 多层叠加（2 近防炮+防空炮+防空导弹）拦截率高于单层近防炮（每层独立判定，各层内多座同型叠加）',
      m.fired === T && m.rate >= c.rate && m.rate >= 0.80 && m.rate <= 1.0 && m.inter >= c.inter, { mixed: out.summary.mixed, ciws: out.summary.ciws });
    okc('C4 轻弹更容易突防、重弹更难被拦：近防炮对轻型 VLS 拦截率 < 标准 < 重型（差距明显）',
      cl.fired === T && ch.fired === T && cl.rate < c.rate && c.rate < ch.rate && ch.rate - cl.rate >= 0.08, { light: out.summary.light, std: out.summary.ciws, heavy: out.summary.heavy });
    okc('C5 4 发齐射：每发导弹独立判定（共 48 发），每次齐射的拦截数在 0~4 之间各不相同（逐发判定而非整批同生共死），且存在突防（近防炮弹药有限，齐射下拦截率不会到 100%）',
      sv.fired === 48 && sv.rate >= 0.30 && sv.rate <= 0.85 && sv.inter < sv.fired && sv.per.some(n => n > 0 && n < 4) && new Set(sv.per).size >= 3, { salvo: out.summary.salvo, perRun: sv.per });

    // ---- D. 运行时反应堆：enginePowerAlive / missileBoost / launchMissile speedMul ----
    function reactorBattleShip(output = 100, turbinePower = null, withVls = true) {
      const sd = new ShipData();
      const L = 16, W = 6, H = 5;
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) { sd.add('wood', x, 0, z); sd.add('deck', x, H, z); }
      for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
        const e = x === 0 || x === L - 1 || z === 0 || z === W - 1;
        for (let y = 1; y < H; y++) if (e) sd.add('hull', x, y, z); else if (!(x >= 6 && x <= 7 && y >= 1 && y <= 2 && z >= 2 && z <= 3)) sd.add('light', x, y, z);
      }
      sd.add('reactor', 6, 1, 2, { output });
      if (turbinePower != null) sd.add('turbine', 9, 1, 3, { power: turbinePower }, undefined, 2);
      for (let i = 0; i < 4; i++) sd.add('propeller', -1 - Math.floor(i / 4) * 2, 1, 1 + i, { blades: 1.2 }, undefined, 2);
      if (withVls) sd.add('vls', 11, 6, 2, { cells: 2, spec: 'std' }, { vls: 6 });
      return sd;
    }
    {
      Math.random = mulberry32(1234);
      app.ais = [];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: reactorBattleShip(100, 200, true), ais: [{ tier: 1, ally: false, name: 'E', sd: makeShip(1, 8, 'E') }] });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0], E = bt.ships[1];
      P.ai = null; E.ai = null;
      const reactor = P.blocks.find(b => b.type === 'reactor' && b.alive);
      const turbine = P.blocks.find(b => b.type === 'turbine' && b.alive);
      const vls = P.blocks.find(b => b.type === 'vls' && b.alive);
      const r0 = { exp: P.engineTotalPower, alive: P.enginePowerAlive(), boost: +P.missileBoost().toFixed(4), boost16: null };
      // 发射一枚 VLS 导弹：spawnQueue 里 speedMul 应包含反应堆加成
      P.x = -300; P.z = 0; P.heading = 0; P.syncWorld(0);
      E.x = 0; E.z = 0; E.syncWorld(0);
      const okL = launchMissile(bt, P, vls, E, { cruiseAlt: 40 });
      const q = bt.spawnQueue ? [...bt.spawnQueue] : [];
      const last = q[q.length - 1] || {};
      // 反应堆 160% 的加成
      reactor.params.output = 160;
      const boost160 = +P.missileBoost().toFixed(4);
      reactor.params.output = 100;
      // 摧毁涡轮：只剩反应堆 160MW，仍可推进
      const wpT = new THREE.Vector3(turbine.lx, turbine.ly, turbine.lz).applyMatrix4(P.body.matrixWorld);
      P.takeHit(wpT, 9999, { block: turbine, silent: true, killer: P, blast: false });
      const aliveAfterTurbine = P.enginePowerAlive();
      const thrustRatioAfterTurbine = +P.thrustRatio().toFixed(3);
      const speedAfterTurbine = +P.maxSpeedNow().toFixed(2);
      // 摧毁反应堆：动力归零、导弹加成回到 1
      const wpR = new THREE.Vector3(reactor.lx, reactor.ly, reactor.lz).applyMatrix4(P.body.matrixWorld);
      P.takeHit(wpR, 99999, { block: reactor, silent: true, killer: P, blast: false });
      const afterAll = { alive: P.enginePowerAlive(), boost: +P.missileBoost().toFixed(4), thrustRatio: +P.thrustRatio().toFixed(3), speed: +P.maxSpeedNow().toFixed(2), reactorAlive: reactor.alive, turbineAlive: turbine.alive };
      out.runtime = { r0, okL, speedMul: last.speedMul, kind: last.kind, paramsSpec: last.params?.spec, boost160, aliveAfterTurbine, thrustRatioAfterTurbine, speedAfterTurbine, afterAll };
      okc('D4 运行时导弹加成：反应堆 100% → missileBoost=1.03；160% → 1.048；launchMissile 的 speedMul 随之为 1.03 且携带规格参数',
        Math.abs(r0.boost - 1.03) < 1e-6 && Math.abs(boost160 - 1.048) < 1e-6 && okL === true && last.kind === 'vls' && last.params && last.params.spec === 'std' && Math.abs(last.speedMul - 1.03) < 1e-6, { r0, boost160, speedMul: last.speedMul, kind: last.kind });
      okc('D5 涡轮 + 反应堆共同推进：总功率 360MW；涡轮被毁后仍有 160MW 可推进（航速>0），说明反应堆确实计入动力；反应堆也被毁后动力归零、导弹加成回 1',
        r0.exp === 360 && r0.alive === 360 && aliveAfterTurbine === 160 && thrustRatioAfterTurbine > 0.05 && speedAfterTurbine > 0 &&
        afterAll.alive === 0 && afterAll.boost === 1 && afterAll.thrustRatio === 0 && afterAll.speed === 0 && !afterAll.reactorAlive && !afterAll.turbineAlive, out.runtime);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    {
      // 无反应堆（无涡轮）船：missileBoost = 1，engineTotalPower = 0
      Math.random = mulberry32(4321);
      app.ais = [];
      app.showScreen('battle');
      app.battle = new Battle(app, { playerSd: makeShip(2, 3, 'N'), ais: [{ tier: 1, ally: false, name: 'E', sd: makeShip(1, 8, 'E') }] });
      const bt = app.battle; bt.paused = true; bt.active = false;
      const P = bt.ships[0]; P.ai = null;
      out.noReactor = { hasReactor: P.blocks.some(b => b.alive && b.type === 'reactor'), boost: P.missileBoost(), exp: P.engineTotalPower, alive: P.enginePowerAlive() };
      okc('D6 无反应堆的普通船：missileBoost=1、无反应堆时导弹不受额外加成（回归）',
        out.noReactor.hasReactor === false && out.noReactor.boost === 1 && out.noReactor.exp === out.noReactor.alive, out.noReactor);
      bt.dispose(); app.showScreen('menu'); app.ais = [];
    }
    Math.random = origRandom;
    return { checks, out };
  });
  for (const c of resB.checks) ok(c.name, c.ok, c.detail);

  ok('运行过程中无未捕获页面错误', errs.length === 0, errs.join(' | ').slice(0, 300));
} finally {
  try { if (H) { await H.goto('about:blank').catch(() => { }); await H.close().catch(() => { }); } } catch (e) { }
  try { if (browser) await browser.close(); } catch (e) { }
}
console.log(`\n== 新功能: ${pass} 通过, ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
