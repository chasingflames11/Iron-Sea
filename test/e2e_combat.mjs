import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const out = 'test/shots';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1600,900', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
const errors = [];
page.on('console', m => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console error]', m.text().slice(0, 300)); } });
page.on('pageerror', e => { errors.push(e.message); console.log('[pageerror]', e.message, (e.stack || '').split('\n').slice(0, 5).join(' | ')); });
await page.goto(URL, { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 700));
// 通过 setup 生成 2 个敌人 + 1 个盟友
await page.click('#btn-goto-setup');
await new Promise(r => setTimeout(r, 300));
await page.select('#ai-tier', '3');
await page.click('#btn-add-ai');
await page.select('#ai-tier', '2');
await page.click('#btn-add-ai');
await page.evaluate(() => { document.getElementById('ai-ally').checked = true; });
await page.select('#ai-tier', '3');
await page.click('#btn-add-ai');
await page.screenshot({ path: out + '/05_setup.png' });
await page.click('#btn-start-battle');
await new Promise(r => setTimeout(r, 1500));
// 把玩家放到战斗中心附近加快接触，然后开火
await page.evaluate(() => {
  const b = window.__app.battle;
  const p = b.player;
  // 玩家高速冲向最近的敌人
  p.throttle = 1;
  b.cam.dist = 30;
});
await page.keyboard.down('KeyW');
const t0 = Date.now();
let shots = [];
for (let i = 0; i < 16; i++) {
  await new Promise(r => setTimeout(r, 2500));
  const s = await page.evaluate(() => {
    const b = window.__app.battle; if (!b) return { over: true };
    const p = b.player;
    return { t: +b.time.toFixed(1), php: Math.round((1 - p.damageRatio()) * 100), pfl: Math.round(p.floodRatio() * 100), pst: p.status, spd: +p.speed.toFixed(1),
      ships: b.ships.map(s => ({ n: s.name, team: s.team, st: s.status, hp: Math.round((1 - s.damageRatio()) * 100), pos: [Math.round(s.x), Math.round(s.z)], ai: !!s.ai })),
      w: b.weapons.list.length, kinds: b.weapons.list.reduce((o, w) => { o[w.kind] = (o[w.kind] || 0) + 1; return o; }, {}), stats: b.stats, ended: b.ended, toast: document.getElementById('hud-toast').innerText.replace(/\n/g, ' | ').slice(0, 120) };
  });
  console.log(JSON.stringify(s));
  if (i === 3) await page.screenshot({ path: out + '/06_combat_mid.png' });
  if (s.over || s.ended) break;
}
await page.screenshot({ path: out + '/07_combat_end.png' });
await browser.close();
console.log('ERRORS:', errors.length, errors.slice(0, 5));
