// 联机对局规则测试（单页 + 假数据通道，无需真实 WebRTC）：
//  1) 联机对局禁用所有自动攻击（舰炮/火箭/垂发/鱼雷/深弹/SAM 对海/防空炮对海）——双方舰船在射程内也不会自动开火
//  2) 防御系统保持自动：近防炮（即使 autoOn=false 也强制拦截）、SAM 自动拦截来袭导弹、防空炮自动对空
//  3) 禁用自动攻击后，手动操控武器（客机输入）仍可正常瞄准开火（主机权威模拟）
//  4) 舰载战斗机：联机中禁止自动放飞/自动进攻，只可玩家手动登机驾驶
import puppeteer from 'puppeteer-core';
const CHROME = process.env.CHROME_PATH || 'C:/Users/王钿/AppData/Local/Google/Chrome/Application/chrome.exe';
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
page.on('console', m => { if (m.type() === 'error') console.log('[cerr]', m.text().slice(0, 300)); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(1000);

const res = await page.evaluate(async () => {
  window.alert = () => { };
  const app = window.__app;
  const { ShipData, fullStats } = await import('./js/shipdata.js?v=0.1.2');
  const { Battle } = await import('./js/game.js?v=0.1.2');
  const { launchMissile } = await import('./js/weaponsys.js?v=0.1.2');
  const { updateAutoFire, isAutoActive } = await import('./js/autofire.js?v=0.1.2');

  const makeShip = (name, extras) => {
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
    for (const e of extras || []) sd.add(e[0], e[1], e[2], e[3], e[4], e[5]);
    sd.meta = { name };
    return sd;
  };
  const fakeSession = () => ({
    open: true, closed: false, sent: [],
    send(m) { this.sent.push(m); return true; },
    close() { this.closed = true; this.open = false; },
    onmessage: null, onclose: null,
  });
  const gunAmmo = s => s.blocks.filter(x => x.type === 'gun').reduce((n, x) => n + x.ammo, 0);
  const ammoOf = (s, type) => s.blocks.filter(x => x.type === type).reduce((n, x) => n + x.ammo, 0);
  // 通用多人主机对局：defs[0] 为房主（id 'h'），其余为客机（各自一个假数据通道，idx 与 roster 下标一致）
  const mkNetBattle = (defs, teamCount = 3) => {
    if (app.battle) { app.battle.dispose(); app.battle = null; }
    const sessions = {};
    const peers = [];
    defs.forEach((d, i) => {
      if (i === 0) return;
      const s = fakeSession(); sessions[d.id] = s;
      peers.push({ cid: d.id, name: d.name, idx: i, session: s });
    });
    const room = { code: 'TEST', role: 'host', myId: 'h', phase: 'battle', teamCount, players: [], peers: new Map() };
    const cfg = {
      playerSd: defs[0].sd, ais: [],
      net: { role: 'host', room, myId: 'h', players: defs.map(d => ({ id: d.id, name: d.name, team: d.team, sd: d.sd })), peers },
      islands: false,
    };
    app.showScreen('battle');
    const bt = new Battle(app, cfg); // 不调用 start()：不跑 rAF，循环用 fixedUpdate 手动推进
    app.battle = bt;
    return { bt, sessions };
  };
  const mkBattle = (hostSd, guestSd) => {
    const { bt, sessions } = mkNetBattle([{ id: 'h', name: '主机', team: 0, sd: hostSd }, { id: 'g', name: '客机', team: 1, sd: guestSd }], 2);
    bt.ships[0].x = -150; bt.ships[0].z = 0; bt.ships[0].heading = 0; bt.ships[0].syncWorld(0);
    bt.ships[1].x = 150; bt.ships[1].z = 0; bt.ships[1].heading = Math.PI; bt.ships[1].syncWorld(0);
    return { bt, session: sessions.g };
  };

  const out = {};

  // ================= A. 禁用自动攻击 + 近防炮自动防御 + 手动操控仍有效 =================
  // 主机：舰炮 + 近防炮 + 火箭炮；客机：舰炮 + 垂发 + 鱼雷 + 深弹 + 火箭炮
  const hostA = makeShip('主机舰A', [
    ['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }],
    ['ciws', 5, 6, 1, { radar: 46 }],
    ['rocket', 0, 6, 2, { tubes: 4 }, { rocket: 24 }],
  ]);
  const guestA = makeShip('客机舰A', [
    ['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }],
    ['vls', 4, 6, 1, { cells: 2 }, { vls: 12 }],
    ['torpedo', 0, 6, 0, { tubes: 2 }, { torpedo: 8 }, 1],
    ['depth', 9, 6, 0, { count: 2 }, { depth: 12 }],
    ['rocket', 6, 6, 2, { tubes: 4 }, { rocket: 24 }],
  ]);
  out.sunkA = [!!fullStats(hostA).sunk, !!fullStats(guestA).sunk];
  {
    const { bt } = mkBattle(hostA, guestA);
    for (let i = 0; i < 240; i++) bt.fixedUpdate(1 / 60);
    const firing = [...bt.ships[0].gunControl.values()].some(g => g.firing) || [...bt.ships[1].gunControl.values()].some(g => g.firing);
    const ciws = bt.ships[0].blocks.find(x => x.type === 'ciws');
    const wrecks = bt.weapons.list.filter(w => w.kind === 'rocket' || w.kind === 'torpedo' || w.kind === 'depth' || w.kind === 'missile').length;
    out.auto = {
      netMode: bt.netMode,
      hGun: gunAmmo(bt.ships[0]), gGun: gunAmmo(bt.ships[1]),
      gVls: ammoOf(bt.ships[1], 'vls'), gTorp: ammoOf(bt.ships[1], 'torpedo'), gDepth: ammoOf(bt.ships[1], 'depth'),
      gRocket: ammoOf(bt.ships[1], 'rocket'), hRocket: ammoOf(bt.ships[0], 'rocket'),
      shells: bt.weapons.list.filter(w => w.kind === 'shell').length,
      wrecks, shots: bt.stats.shots, firing,
      isAuto: isAutoActive(bt, bt.ships[0].blocks.find(x => x.type === 'gun')),
      ciwsAmmo: ciws.ammo,
      slots: [...document.querySelectorAll('#weapon-bar .wslot')].map(el => {
        const a = el.querySelector('.wauto'); return { txt: a ? a.textContent : '', cls: a ? a.className : '', btn: !!el.querySelector('button.wauto') };
      }),
    };

    // 近防炮自动防御：即使把 autoOn 设为 false（联机对局里防御系统仍应自动），来袭导弹也应被拦截
    ciws.autoOn = false;
    bt.ships[1].x = 90; bt.ships[1].syncWorld(0);
    const vls = bt.ships[1].blocks.find(x => x.type === 'vls');
    const launched = launchMissile(bt, bt.ships[1], vls, bt.ships[0], { cruiseAlt: 45 });
    // v0.1.2 起拦截按规格成功率判定（非必中）：本项只验证“联机中近防炮自动防御规则仍生效”，固定随机数保证判定必成功
    const MR_CIWS = Math.random; Math.random = () => 0.5;
    let steps = 0;
    for (; steps < 60 * 28; steps++) {
      bt.fixedUpdate(1 / 60);
      if (bt.stats.intercepted > 0 || bt.ships[0].lostCells > 0) break;
    }
    Math.random = MR_CIWS;
    out.ciws = {
      launched, steps, intercepted: bt.stats.intercepted,
      lost: bt.ships[0].lostCells, status: bt.ships[0].status,
      ciwsAmmo: ciws.ammo, autoOn: ciws.autoOn,
    };

    // 手动操控（客机输入）仍可开火：重置阵位，给客机舰炮发「操控+开火」输入
    bt.ships[0].x = -150; bt.ships[0].z = 0; bt.ships[0].heading = 0; bt.ships[0].syncWorld(0);
    bt.ships[1].x = 150; bt.ships[1].z = 0; bt.ships[1].heading = Math.PI; bt.ships[1].syncWorld(0);
    bt.ships[0].speed = 0; bt.ships[1].speed = 0; bt.ships[0].throttle = 0; bt.ships[1].throttle = 0;
    const gg = bt.ships[1].blocks.find(x => x.type === 'gun');
    gg.ammo = 40;
    const ammo0 = gg.ammo;
    const feed = () => bt.netHost.onMsg(bt.netHost.peers[0], { t: 'in', k: [], f: gg.id, u: 0, v: 0, fire: 1 });
    feed();
    for (let i = 0; i < 240; i++) { if (i % 20 === 0) feed(); bt.fixedUpdate(1 / 60); }
    out.manual = {
      ammo0, ammo1: gg.ammo, firing: !!bt.ships[1].gunControl.get(gg.id)?.firing,
      hostLost: bt.ships[0].lostCells,
    };
    bt.dispose();
    app.battle = null;
  }

  // ================= B. SAM：不自动对海攻击，但自动拦截来袭导弹 =================
  const hostB = makeShip('主机舰B', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }], ['radar', 6, 6, 0, { range: 900 }], ['sam', 4, 6, 1, { tubes: 2 }]]);
  const guestB = makeShip('客机舰B', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }], ['vls', 4, 6, 1, { cells: 2 }]]);
  out.sunkB = [!!fullStats(hostB).sunk, !!fullStats(guestB).sunk];
  {
    const { bt } = mkBattle(hostB, guestB);
    const sam = bt.ships[0].blocks.find(x => x.type === 'sam');
    const sam0 = sam.ammo, hg0 = gunAmmo(bt.ships[0]), gg0 = gunAmmo(bt.ships[1]);
    for (let i = 0; i < 240; i++) bt.fixedUpdate(1 / 60);
    out.samNoSurface = {
      sam0, sam1: sam.ammo, hGun1: gunAmmo(bt.ships[0]), gGun1: gunAmmo(bt.ships[1]),
      hasRadar: bt.ships[0].hasRadar,
    };
    // 来袭导弹：SAM 自动拦截（拉远到 700m，给防空弹留出爬升/迎击时间）
    bt.ships[0].x = -350; bt.ships[0].z = 0; bt.ships[0].syncWorld(0);
    bt.ships[1].x = 350; bt.ships[1].z = 0; bt.ships[1].heading = Math.PI; bt.ships[1].syncWorld(0);
    const vls = bt.ships[1].blocks.find(x => x.type === 'vls');
    const launched = launchMissile(bt, bt.ships[1], vls, bt.ships[0], { cruiseAlt: 45 });
    const MR_SAM = Math.random; Math.random = () => 0.5; // 同上：固定随机数验证自动拦截规则本身
    let steps = 0;
    for (; steps < 60 * 40; steps++) {
      bt.fixedUpdate(1 / 60);
      if (bt.stats.intercepted > 0 || bt.ships[0].lostCells > 0) break;
    }
    Math.random = MR_SAM;
    out.samDef = {
      launched, steps, intercepted: bt.stats.intercepted, samAmmo: sam.ammo,
      lost: bt.ships[0].lostCells, status: bt.ships[0].status,
    };
    bt.dispose();
    app.battle = null;
  }

  // ================= C. 防空炮：不对海自动开火，但对空自动开火（防御保持自动） =================
  const hostC = makeShip('主机舰C', [['aa', 4, 6, 1, { caliber: 40 }, { aa: 120 }]]);
  const guestC = makeShip('客机舰C', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]);
  out.sunkC = [!!fullStats(hostC).sunk, !!fullStats(guestC).sunk];
  {
    const { bt } = mkBattle(hostC, guestC);
    bt.ships[1].x = 80; bt.ships[1].syncWorld(0); // 进入防空炮对海自卫距离（< 300m）
    const aa = bt.ships[0].blocks.find(x => x.type === 'aa');
    const aa0 = aa.ammo;
    for (let i = 0; i < 240; i++) bt.fixedUpdate(1 / 60);
    const noSurface = { aa0, aa1: aa.ammo, firing: !!bt.ships[0].gunControl.get(aa.id)?.firing };
    // 加入一架敌方空中目标（仅用于规则验证的假目标：state=ready 不被 air.update 推进，但 airborne=true）
    bt.ships[1].x = 150; bt.ships[1].syncWorld(0);
    const THREE = await import('../lib/three.module.js');
    const fake = {
      dead: false, team: 1, state: 'ready', hp: 90, maxHp: 90, mesh: { visible: false },
      b: { alive: true }, ship: bt.ships[1],
      pos: new THREE.Vector3(bt.ships[0].x + 70, 45, bt.ships[0].z + 20),
      vel: new THREE.Vector3(0, 0, 0),
      get airborne() { return true; },
    };
    bt.air.list.push(fake);
    let steps = 0;
    for (; steps < 60 * 8; steps++) {
      bt.fixedUpdate(1 / 60);
      if (aa.ammo < aa0) break;
    }
    out.aaAir = { aa0, aa1: aa.ammo, steps, fired: aa.ammo < aa0 };
    out.aaNoSurface = noSurface;
    bt.dispose();
    app.battle = null;
  }

  // ================= D. 舰载战斗机：禁止自动放飞/自动进攻，可手动登机 =================
  const hostD = makeShip('航母主机', [['fighter', 4, 6, 1, {}, { fighter: 400 }], ['elevator', 0, 6, 1], ['arrestor', 6, 6, 2]]);
  const guestD = makeShip('客机舰D', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]);
  out.sunkD = [!!fullStats(hostD).sunk, !!fullStats(guestD).sunk];
  {
    const { bt } = mkBattle(hostD, guestD);
    bt.air.sync();
    const f = bt.air.list.find(x => x.ship === bt.ships[0]);
    out.air = { exists: !!f, state0: f && f.state };
    if (f) {
      const rAuto = bt.air.launch(f, bt.ships[1]); // 无 manual：自动放飞应被拒绝
      out.air.rejAuto = rAuto;
      out.air.stateAfterRej = f.state;
      const rMan = bt.air.launch(f, bt.ships[1], { manual: true });
      out.air.manual = { ok: rMan.ok, reason: rMan.reason || '', state: f.state, auto: f.auto };
      // 即使处在自动任务状态，飞控也只允许返航（不投弹/不扫射/不寻敌）
      if (rMan.ok) {
        f.state = 'fly'; f.auto = true; f.sub = 'toBase'; f.fuel = 100;
        const dist0 = Math.hypot(f.pos.x - bt.ships[1].x, f.pos.z - bt.ships[1].z);
        bt.air._autoFly(f, 1 / 60);
        out.air.autoFly = { state: f.state, sub: f.sub, bombs: f.bombs, firingMG: f.firingMG, dist0: +dist0.toFixed(1) };
      }
      // 玩家手动登机准备（prepareForPlayer）在储备状态可用
      const f2 = f;
      f2.state = 'ready'; f2.auto = true;
      const prep = bt.air.prepareForPlayer(f2);
      out.air.prep = { ok: prep.ok, reason: prep.reason || '', state: f2.state, auto: f2.auto };
    }
    bt.dispose();
    app.battle = null;
  }
  // ================= E. 多人多队：3 队各 1 舰（1 房主 + 2 客机）阵位 / 客机输入独立 / 多队结算按队伍发结果 =================
  const hostE = makeShip('主机舰E', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]);
  const guestE1 = makeShip('客机舰E1', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]);
  const guestE2 = makeShip('客机舰E2', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]);
  out.sunkE = [!!fullStats(hostE).sunk, !!fullStats(guestE1).sunk, !!fullStats(guestE2).sunk];
  {
    const { bt, sessions } = mkNetBattle([
      { id: 'h', name: '房主', team: 0, sd: hostE },
      { id: 'g1', name: '客机甲', team: 1, sd: guestE1 },
      { id: 'g2', name: '客机乙', team: 2, sd: guestE2 },
    ], 3);
    const s = bt.ships;
    out.multi = {
      n: s.length, teams: s.map(x => x.team), names: s.map(x => x.name), selfIdx: bt.selfIndex, playerIsSelf: bt.player === s[0],
      pos: s.map(x => [+x.x.toFixed(1), +x.z.toFixed(1), +x.heading.toFixed(3)]),
      netPeers: bt.netHost.peers.length, peerIdx: bt.netHost.peers.map(p => p.idx),
    };
    const g1gun = s[1].blocks.find(x => x.type === 'gun');
    const feed1 = () => bt.netHost.onMsg(bt.netHost.peers[0], { t: 'in', k: [], f: g1gun.id, u: 0, v: 0, fire: 1 });
    const feed2 = () => bt.netHost.onMsg(bt.netHost.peers[1], { t: 'in', k: ['KeyW'], f: 0, u: 0, v: 0, fire: 0 });
    feed1(); feed2();
    for (let i = 0; i < 120; i++) { if (i % 20 === 0) { feed1(); feed2(); } bt.fixedUpdate(1 / 60); }
    out.multi.ammo = s.map(gunAmmo);
    out.multi.thr = s.map(x => +x.throttle.toFixed(2));
    out.multi.speed = +s[2].speed.toFixed(2);
    // 只击沉黄方：仍有 2 队存活，不应结束
    s[2].status = 'dead'; s[2].alive = false;
    for (let i = 0; i < 30; i++) bt.fixedUpdate(1 / 60);
    out.multi.endWithTwoTeams = bt.ended || bt.endTimer >= 0;
    // 再击沉蓝方 → 红方获胜，按各客机所在队伍发送结算
    s[1].status = 'dead'; s[1].alive = false;
    for (let i = 0; i < 40; i++) bt.fixedUpdate(1 / 60);
    out.multi.ending = bt.ended || bt.endTimer >= 0;
    for (let i = 0; i < 130; i++) bt.fixedUpdate(1 / 60);
    out.multi.ended = bt.ended;
    const ends = id => ((sessions[id] && sessions[id].sent) || []).filter(m => m.t === 'end');
    out.multi.g1End = ends('g1')[0] ? { win: ends('g1')[0].win, reason: ends('g1')[0].reason } : null;
    out.multi.g2End = ends('g2')[0] ? { win: ends('g2')[0].win, reason: ends('g2')[0].reason } : null;
    bt.dispose();
    app.battle = null;
  }

  // ================= F. 同队队友共享胜利：房主 + 客机甲同属红方，击沉蓝方后两者均获胜 =================
  {
    const { bt, sessions } = mkNetBattle([
      { id: 'h', name: '房主', team: 0, sd: makeShip('主机舰F', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]) },
      { id: 'g1', name: '客机甲', team: 0, sd: makeShip('客机舰F1', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]) },
      { id: 'g2', name: '客机乙', team: 1, sd: makeShip('客机舰F2', [['gun', 2, 6, 1, { caliber: 127 }, { gun: 40 }]]) },
    ], 2);
    bt.ships[2].status = 'dead'; bt.ships[2].alive = false;
    for (let i = 0; i < 150; i++) bt.fixedUpdate(1 / 60);
    const ends = ((sessions.g1 && sessions.g1.sent) || []).filter(m => m.t === 'end');
    const ends2 = ((sessions.g2 && sessions.g2.sent) || []).filter(m => m.t === 'end');
    out.sameTeam = {
      ended: bt.ended,
      g1: ends[0] ? { win: ends[0].win, reason: ends[0].reason } : null,
      g2: ends2[0] ? { win: ends2[0].win, reason: ends2[0].reason } : null,
    };
    bt.dispose();
    app.battle = null;
  }

  return out;
});

console.log('RESULT', JSON.stringify(res));
const A = res.auto;
ok('联机测试舰浮力正常', res.sunkA.every(v => !v) && res.sunkB.every(v => !v) && res.sunkC.every(v => !v),
  JSON.stringify([res.sunkA, res.sunkB, res.sunkC]));
ok('联机对局：4s 内双方所有进攻武器均未自动开火（舰炮/火箭/垂发/鱼雷/深弹/SAM 弹药不变、无弹药生成）',
  A.netMode === 'host' && A.hGun === 40 && A.gGun === 40 && A.gVls === 12 && A.gTorp === 8 && A.gDepth === 12 && A.gRocket === 24 && A.hRocket === 24 && A.shells === 0 && A.wrecks === 0 && A.shots === 0 && !A.firing,
  JSON.stringify(A));
ok('联机对局：isAutoActive 返回 false', A.isAuto === false);
ok('联机对局武器栏：进攻武器显示「手动」、近防炮显示「自动」，均无自动切换按钮',
  A.slots.length === 3 &&
  A.slots.filter(s => s.txt === '手动' && /static/.test(s.cls) && /off/.test(s.cls) && !s.btn).length === 2 &&
  A.slots.filter(s => s.txt === '自动' && /static/.test(s.cls) && /on/.test(s.cls) && !s.btn).length === 1,
  JSON.stringify(A.slots));
ok('联机对局：近防炮自动防御保持工作（autoOn=false 也强制拦截）',
  res.ciws.launched && res.ciws.intercepted >= 1 && res.ciws.lost === 0 && res.ciws.status === 'ok' && res.ciws.ciwsAmmo < A.ciwsAmmo,
  JSON.stringify(res.ciws));
ok('联机对局：客机手动操控舰炮仍可瞄准开火（主机权威扣除弹药）',
  res.manual.ammo1 < res.manual.ammo0 && res.manual.firing,
  JSON.stringify(res.manual));
ok('联机对局：SAM 不会自动对海攻击（4s 内弹药/双方舰炮弹药不变）',
  res.samNoSurface.sam1 === res.samNoSurface.sam0 && res.samNoSurface.hGun1 === 40 && res.samNoSurface.gGun1 === 40 && res.samNoSurface.hasRadar,
  JSON.stringify(res.samNoSurface));
ok('联机对局：SAM 自动拦截来袭导弹（防御保持自动）',
  res.samDef.launched && res.samDef.intercepted >= 1 && res.samDef.lost === 0 && res.samDef.status === 'ok' && res.samDef.samAmmo < res.samNoSurface.sam0,
  JSON.stringify({ sam0: res.samNoSurface.sam0, ...res.samDef }));
ok('联机对局：防空炮不会自动对海开火（80m 内敌舰）', res.aaNoSurface.aa1 === res.aaNoSurface.aa0 && !res.aaNoSurface.firing, JSON.stringify(res.aaNoSurface));
ok('联机对局：防空炮自动对空开火（防御保持自动）', res.aaAir.fired && res.aaAir.aa1 < res.aaAir.aa0, JSON.stringify(res.aaAir));
ok('联机对局：舰载机自动放飞被拒绝（未生成）', res.air.exists && res.air.rejAuto && res.air.rejAuto.ok === false && res.air.stateAfterRej === 'ready', JSON.stringify(res.air.rejAuto));
ok('联机对局：舰载机可手动登机生成（auto=false）', res.air.manual && res.air.manual.ok && res.air.manual.state === 'takeoff' && res.air.manual.auto === false, JSON.stringify(res.air.manual));
ok('联机对局：舰载机自动飞控只返航不进攻', res.air.autoFly && res.air.autoFly.state === 'rtb' && res.air.autoFly.sub === 'toBase', JSON.stringify(res.air.autoFly));
ok('联机对局：玩家手动准备舰载机（prepareForPlayer）可在升降平台生成', res.air.prep && res.air.prep.ok && res.air.prep.state === 'takeoff' && res.air.prep.auto === false, JSON.stringify(res.air.prep));
const M = res.multi;
ok('多队联机测试舰浮力正常', res.sunkE.every(v => !v), JSON.stringify(res.sunkE));
ok('多人多队：1 房主 + 2 客机生成 3 舰，按 roster 顺序绑定队伍 / 舰名（主机 2 个客机输入源）',
  M.n === 3 && M.teams.join(',') === '0,1,2' && M.names.join('|') === '房主|客机甲|客机乙' && M.selfIdx === 0 && M.playerIsSelf && M.netPeers === 2 && M.peerIdx.join(',') === '1,2',
  JSON.stringify(M));
ok('多人多队：3 队出生阵位沿圆周均匀分布（红 -X、蓝 5π/3、黄 π/3）、船头朝向圆心',
  Math.abs(M.pos[0][0] + 430) < 0.5 && Math.abs(M.pos[0][1]) < 0.5 && Math.abs(M.pos[0][2]) < 0.01 &&
  Math.abs(M.pos[1][0] - 215) < 0.5 && Math.abs(M.pos[1][1] + 372.4) < 0.5 && Math.abs(M.pos[1][2] + 2.0944) < 0.01 &&
  Math.abs(M.pos[2][0] - 215) < 0.5 && Math.abs(M.pos[2][1] - 372.4) < 0.5 && Math.abs(M.pos[2][2] - 2.0944) < 0.01,
  JSON.stringify(M.pos));
ok('多人多队：两位客机输入互不干扰（客机甲开火扣自身弹药，客机乙按 W 前进不影响他人）',
  M.ammo[1] < 40 && M.ammo[2] === 40 && M.ammo[0] === 40 && M.thr[2] > 0.3 && M.speed > 0.3 && Math.abs(M.thr[1]) < 0.05 && Math.abs(M.thr[0]) < 0.05,
  JSON.stringify(M));
ok('多人多队：只击沉一支队伍不结束；只剩一支存活队伍后约 2.2s 结算并判定该队获胜',
  M.endWithTwoTeams === false && M.ending === true && M.ended === true, JSON.stringify({ endWithTwoTeams: M.endWithTwoTeams, ending: M.ending, ended: M.ended }));
ok('多人多队：结算按各客机所在队伍分别告知胜负（蓝/黄两队均战败，提示红方获胜）',
  M.g1End && M.g1End.win === false && M.g1End.reason.indexOf('红方获胜') >= 0 && M.g1End.reason.indexOf('你的队伍已被击沉') >= 0 &&
  M.g2End && M.g2End.win === false && M.g2End.reason.indexOf('红方获胜') >= 0 && M.g2End.reason.indexOf('你的队伍已被击沉') >= 0,
  JSON.stringify({ g1: M.g1End, g2: M.g2End }));
const F = res.sameTeam;
ok('多人多队：同队队友共享胜利（红方房主与客机甲均获胜，蓝方客机乙战败）',
  F.ended && F.g1 && F.g1.win === true && F.g1.reason.indexOf('你的队伍（红方）获胜') >= 0 && F.g2 && F.g2.win === false && F.g2.reason.indexOf('红方获胜') >= 0,
  JSON.stringify(F));
ok('全程无页面运行时错误', errs.length === 0, errs.slice(0, 3).join(' | '));

console.log(`\n==== 联机规则测试结果：${pass} 通过 / ${fail} 失败 ====`);
await browser.close();
process.exit(fail ? 1 : 0);
