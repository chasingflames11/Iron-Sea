import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = 'http://127.0.0.1:8765/index.html';
const out = 'test/shots';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1600,900', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
const errs = [];
page.on('pageerror', e => { errs.push(e.message); console.log('[pageerror]', e.message); });
await page.goto(URL, { waitUntil: 'load' }); await sleep(900);
await page.screenshot({ path: out + '/L01_menu.png' });
await page.click('#btn-goto-builder'); await sleep(1200);
// 选中鱼雷，展示弹药设定面板
await page.evaluate(() => document.querySelector('.ptab[data-cat="weapon"]').click()); await sleep(200);
await page.evaluate(() => document.querySelector('.pal-item[data-type="torpedo"]').click()); await sleep(500);
await page.screenshot({ path: out + '/L02_builder.png' });
await page.click('#btn-b-menu'); await sleep(400);
await page.click('#btn-goto-setup'); await sleep(300);
await page.select('#ai-tier', '3'); await page.click('#btn-add-ai'); await sleep(150);
await page.select('#ai-tier', '2'); await page.click('#btn-add-ai'); await sleep(150);
await page.screenshot({ path: out + '/L03_setup.png' });
await page.click('#btn-start-battle'); await sleep(1600);
await page.keyboard.down('KeyW'); await sleep(3500);
await page.screenshot({ path: out + '/L04_battle.png' });
await page.keyboard.up('KeyW');
// 打开 VLS 战术界面截图
await page.evaluate(() => { const b = __app.battle; const w = b.controllableWeapons().find(x => x.type === 'vls' || x.type === 'sam'); if (w) b.enterFP(w); });
await sleep(900);
await page.screenshot({ path: out + '/L05_tactical.png' });
await page.keyboard.press('Escape'); await sleep(300);
// 舰炮瞄准镜
await page.evaluate(() => { const b = __app.battle; const w = b.controllableWeapons().find(x => x.type === 'gun'); if (w) b.enterFP(w); });
await sleep(700);
await page.screenshot({ path: out + '/L06_gun_fp.png' });
console.log('ERRS', errs.length);
await browser.close();
