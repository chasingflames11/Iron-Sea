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
  const { computeDeck } = await import('./js/air.js');
  const out = {};
  let captured = null;
  function carrier(opts = {}) {
    const L = 36, W = 9, D = 4; // deck at y=4 (top 5)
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
    if (opts.arrestor !== false) sd.add('arrestor', 1, D + 1, 3);
    const fb = sd.add('fighter', 28, D + 1, 0, { bombs: 2, belt: 90 });
    sd.add('aa', 16, D + 1, 7, { caliber: 40 });
    sd.add('radar', 32, D + 1, 4, { range: 500 });
    sd.add('ciws', 30, D + 1, 7, { radar: 42 });
    return { sd, fb };
  }
  async function run(arrestor, targetDz, manualTest) {
    const o = {};
    const { sd, fb } = carrier({ arrestor });
    const deck0 = computeDeck({ blocks: sd.blocks.map(b => ({ ...b, alive: true, size: [1, 1, 1] })), cellMap: null });
    o.deck0 = { freeLen: deck0.freeLen, canTakeoff: deck0.canTakeoff, reason: deck0.reason };
    app.ais = [{ tier: 1, ally: false, name: '靶船', sd: makeShip(1, 11, 'T') }];
    app.showScreen('battle');
    app.battle = new Battle(app, { playerSd: sd, ais: app.ais.map(x => ({ tier: x.tier, ally: false, name: x.name, sd: x.sd })) });
    const bt = app.battle; bt.paused = true; bt.active = false;
    const P = bt.ships[0], E = bt.ships[1];
    P.ai = null; E.ai = null;
    P.x = 0; P.z = 0; P.heading = 0; P.syncWorld(0); P.speed = 0; P.throttle = 0;
    E.x = 430; E.z = targetDz; E.heading = Math.PI; E.syncWorld(0); E.speed = 0; E.throttle = 0;
    for (const b of P.blocks) if (b.alive && ['aa', 'ciws'].includes(b.type)) b.autoOn = false;
    for (const b of E.blocks) if (b.alive && ['aa', 'ciws'].includes(b.type)) b.autoOn = false;
    const deck = bt.air.shipDeck(P);
    o.deck = { freeLen: deck.freeLen, canTakeoff: deck.canTakeoff, cantLand: deck.landReason, arr: !!deck.arrestor, el: !!deck.elevator, reason: deck.reason };
    bt.air.sync();
    const f = bt.air.fighterForBlock(P.blocks.find(b => b.type === 'fighter'));
    o.f0 = { state: f && f.state, bombs: f && f.bombs, mg: f && f.mg, pos: f && f.pos.toArray().map(v => +v.toFixed(1)) };
    // 测试：玩家在平台进入第一人称 → 手动起飞
    const res = bt.air.launch(f, E, { manual: manualTest });
    o.launch = { ok: res.ok, reason: res.reason || '', auto: f.auto, state: f.state, pos: f.pos.toArray().map(v => +v.toFixed(1)) };
    const seen = new Set(); const log = [];
    let firstBomb = null, shipHp0 = E.blocks.reduce((a, b) => a + (b.alive ? b.hp : 0), 0);
    let landed = false, landedT = 0, bombHitT = 0, crashedT = 0, respawnT = 0;
    let minDist = 1e9;
    const samples = [];
    const T = 60 * 170;
    for (let i = 0; i < T; i++) {
      bt.fixedUpdate(1 / 60);
      if (i % 240 === 0 && samples.length < 26) samples.push([+bt.time.toFixed(0), f.state, +f.pos.x.toFixed(0), +f.pos.y.toFixed(0), +f.pos.z.toFixed(0), +(f.heading).toFixed(2), +f.speed.toFixed(0), f.bombs, f.mg, f.fuel.toFixed(0), f.phase || '']);
      const d = Math.hypot(f.pos.x - E.x, f.pos.z - E.z); if (d < minDist) minDist = d;
      if (!seen.has(f.state)) { seen.add(f.state); log.push([f.state, +bt.time.toFixed(1), +f.pos.x.toFixed(0), +f.pos.y.toFixed(0), +f.pos.z.toFixed(0)]); }
      if (!firstBomb && bt.weapons.list.some(w => w.kind === 'bomb')) firstBomb = +bt.time.toFixed(2);
      if (!bombHitT && E.lostCells > 0) bombHitT = +bt.time.toFixed(2);
      if (!crashedT && f.state === 'crashed') crashedT = +bt.time.toFixed(2);
      if (f.state === 'deck' && bt.time > 2) { landed = true; landedT = +bt.time.toFixed(2); break; }
      if (f.state === 'deck' && crashedT && !respawnT) { respawnT = +bt.time.toFixed(2); break; }
      if (seen.has('crashed') && bt.time > 165) break;
    }
    o.samples = samples;
    o.states = log; o.firstBomb = firstBomb; o.bombHitT = bombHitT; o.landed = landed; o.landedT = landedT; o.crashedT = crashedT; o.respawnT = respawnT; o.minDist = +minDist.toFixed(1);
    o.final = { state: f.state, bombs: f.bombs, mg: f.mg, fuel: Math.round(f.fuel), pos: f.pos.toArray().map(v => +v.toFixed(1)), phase: f.phase, target: f.target && f.target.name };
    o.enemyLost = E.lostCells; o.enemySinking = E.sinking; o.time = +bt.time.toFixed(1);
    const before = bt.air.list.length;
    bt.dispose();
    return o;
  }
  try {
    out.auto = await run(true, 0, false);
    out.noArrestor = await run(false, 0, false);
  } catch (e) { out.error = e.stack || String(e); }
  return out;
});
console.log(JSON.stringify(r, null, 1));
await browser.close();
