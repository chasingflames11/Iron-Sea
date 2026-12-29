import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 240000,
  args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 760 });
page.on('pageerror', e => console.log('[pageerror]', e.message));
page.on('console', m => { if (m.type() === 'error') console.log('[console.error]', m.text()); });
await page.goto('http://127.0.0.1:8765/index.html', { waitUntil: 'load' });
await sleep(900);
const r = await page.evaluate(async () => {
  window.alert = () => {};
  const app = window.__app;
  const { ShipData } = await import('./js/shipdata.js');
  const { makeShip } = await import('./js/designs.js');
  const { Battle } = await import('./js/game.js');
  const out = {};
  function carrier(opts = {}) {
    const L = 36, W = 9, D = 4;
    const sd = new ShipData();
    sd.meta = { name: '航母' };
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) {
      sd.add('wood', x, 0, z); sd.add('wood', x, 1, z);
      const edge = x === 0 || x === L - 1 || z === 0 || z === W - 1;
      for (let y = 2; y < D; y++) if (edge) sd.add('hull', x, y, z);
      sd.add('deck', x, D, z);
    }
    sd.add('turbine', 6, 0, 3, { power: 400 }, undefined, 2);
    sd.add('turbine', 10, 0, 5, { power: 400 }, undefined, 2);
    sd.add('propeller', -1, 0, 2, { blades: 1.2 }, undefined, 2);
    sd.add('propeller', -1, 0, 5, { blades: 1.2 }, undefined, 2);
    sd.add('elevator', 2, D + 1, 3);
    sd.add('arrestor', 1, D + 1, 3);
    sd.add('fighter', 28, D + 1, 0, { bombs: opts.bombs ?? 2, belt: opts.belt ?? 90 });
    if (opts.two) sd.add('fighter', 31, D + 1, 0, { bombs: 2, belt: 90 });
    return sd;
  }
  function setup(sd, tierE = 1, seedE = 11, ex = 430) {
    app.ais = [{ tier: tierE, ally: false, name: '靶船', sd: makeShip(tierE, seedE, 'T') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    P.x = 0; P.z = 0; P.heading = 0; P.syncWorld(0); P.speed = 0; P.throttle = 0;
    E.x = ex; E.z = 0; E.heading = Math.PI; E.syncWorld(0); E.speed = 0; E.throttle = 0;
    for (const s of [P, E]) for (const b of s.blocks) if (b.alive && ['aa', 'ciws'].includes(b.type)) b.autoOn = false;
    bt.air.sync();
    return { bt, P, E };
  }
  try {
    // ---- 1) 机枪扫射（炸弹 0） ----
    {
      const { bt, P, E } = setup(carrier({ bombs: 0, belt: 400 }), 3, 11, 360);
      const f = bt.air.fighterForBlock(P.blocks.find(b => b.type === 'fighter'));
      bt.air.launch(f, E);
      let mgShots = 0, firstMG = 0, lastMG = 0, dmgEvents = 0; const seen = new Set(); const log = [];
      let lastLost = 0;
      for (let i = 0; i < 60 * 115; i++) {
        const before = bt.weapons.list.filter(w => w.kind === 'mg' && w.life < 0.001).length;
        bt.fixedUpdate(1 / 60);
        const shots = bt.weapons.list.filter(w => w.kind === 'mg' && w.life < 0.001).length;
        if (shots > 0) { mgShots += shots; if (!firstMG) firstMG = +bt.time.toFixed(2); lastMG = +bt.time.toFixed(2); }
        if (E.lostCells > lastLost) { dmgEvents++; lastLost = E.lostCells; }
        if (!seen.has(f.state + '/' + (f.phase || ''))) { seen.add(f.state + '/' + (f.phase || '')); log.push([f.state, f.phase, +bt.time.toFixed(1), +f.pos.x.toFixed(0), +f.pos.y.toFixed(0), +f.pos.z.toFixed(0), f.bombs, f.mg]); }
        if (f.state === 'deck' && bt.time > 2) break;
        if (f.state === 'crashed') break;
      }
      out.strafe = { mgShots, firstMG, lastMG, dmgEvents, enemyLost: E.lostCells, time: +bt.time.toFixed(1), state: f.state, bombs: f.bombs, mg: f.mg, log, minY: null };
      bt.dispose();
    }
    // ---- 2) 击落后补充：16s 后重新在升降平台刷新 ----
    {
      const { bt, P, E } = setup(carrier({ bombs: 2, belt: 100 }), 1, 11, 430);
      const f = bt.air.fighterForBlock(P.blocks.find(b => b.type === 'fighter'));
      bt.air.launch(f, E);
      for (let i = 0; i < 60 * 8; i++) bt.fixedUpdate(1 / 60);
      const before = { state: f.state, hp: f.hp, bombs: f.bombs };
      bt.air.destroyFighter(f, null, 'shot');
      const crashState = f.state, rt = f.respawnT;
      let reappearT = 0;
      for (let i = 0; i < 60 * 20; i++) {
        bt.fixedUpdate(1 / 60);
        if (f.state === 'deck') { reappearT = +bt.time.toFixed(2); break; }
      }
      const el = bt.air.shipDeck(P).elevator;
      const lx = el.x + el.size[0] * 0.5, lz = el.z + el.size[2] * 0.5;
      const deckPos = f.deckWorld(P, lx, el.y + 1 + 0.62, lz);
      out.respawn = { before, crashState, rt, reappearT, state: f.state, bombs: f.bombs, mg: f.mg, hp: f.hp, fuel: Math.round(f.fuel), distToElevator: +f.pos.distanceTo(deckPos).toFixed(2), visible: f.mesh.visible };
      bt.dispose();
    }
    // ---- 3) 第一人称驾驶 + 相机 + 两架舰载机（机库→平台） ----
    {
      const { bt, P, E } = setup(carrier({ bombs: 2, belt: 100, two: true }), 1, 11, 430);
      const fbs = P.blocks.filter(b => b.type === 'fighter');
      const fA = bt.air.fighterForBlock(fbs[0]), fB = bt.air.fighterForBlock(fbs[1]);
      out.two0 = { A: fA.state, B: fB.state };
      bt.active = true; bt.paused = false;
      bt.enterFP(fbs[0]);
      out.fp0 = { type: bt.fp && bt.fp.type, state: bt.fp && bt.fp.fighter && bt.fp.fighter.state };
      bt.updateCamera(0.016);
      const cam0 = { pos: bt.camera.position.toArray().map(v => +v.toFixed(2)), fov: +bt.camera.fov.toFixed(0) };
      bt.fighterAction(); // 空格：手动放飞
      out.afterLaunch = { ok: fA.state, auto: fA.auto, autoOn: fbs[0].autoOn, fpState: bt.fp.fighter.state };
      // 起飞滑跑
      for (let i = 0; i < 60 * 3; i++) bt.fixedUpdate(1 / 60);
      out.fly0 = { state: fA.state, auto: fA.auto, B: fB.state };
      // 模拟鼠标右移 + 上移（第一人称驾驶）
      const h0 = fA.heading, p0 = fA.pitch;
      bt.applyFPMouse(120, -60);
      for (let i = 0; i < 60; i++) { bt.fixedUpdate(1 / 60); bt.playerControls(1 / 60); }
      const h1 = fA.heading, p1 = fA.pitch, roll1 = fA.roll;
      // 键盘 A/D 与 W/S
      bt.keys['KeyW'] = true; bt.playerControls(0.5); bt.keys['KeyW'] = false;
      // 机枪：左键按住
      bt._onMouseDown({ button: 0 });
      const mgBefore = fA.mg; for (let i = 0; i < 60; i++) bt.fixedUpdate(1 / 60);
      bt._onMouseUp({ button: 0 });
      const mgAfter = fA.mg;
      // 空格投弹
      const bombsBefore = fA.bombs; bt.fighterAction();
      bt.updateCamera(0.016);
      const fps = {
        dHeading: +(h1 - h0).toFixed(3), dPitch: +(p1 - p0).toFixed(3), roll: +roll1.toFixed(2),
        camFov: +bt.camera.fov.toFixed(0),
        camToPlane: +bt.camera.position.distanceTo(fA.pos).toFixed(2),
        camUpY: +bt.camera.up.y.toFixed(2), camUpX: +bt.camera.up.x.toFixed(2),
        mgFired: mgBefore - mgAfter, bombsDropped: bombsBefore - fA.bombs, state: fA.state,
      };
      // 退出驾驶 → 自动接管返航
      bt.exitFP();
      out.exit = { fp: !!bt.fp, auto: fA.auto, sub: fA.sub, camUpY: (bt.updateCamera(0.016), +bt.camera.up.y.toFixed(2)), fov: +bt.camera.fov.toFixed(0) };
      out.manual = { cam0, h0: +h0.toFixed(2), h1: +h1.toFixed(2), p0: +p0.toFixed(2), p1: +p1.toFixed(2), fps };
      bt.active = false;
      bt.dispose();
    }
  } catch (e) { out.error = e.stack || String(e); }
  return out;
});
console.log(JSON.stringify(r, null, 1));
await browser.close();
