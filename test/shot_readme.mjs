// 生成 README 头图：游戏主菜单实机截图（含中文名「钢铁怒海」、英文名与背景）
// 用法：先启动 python server.py，再在 test/ 目录执行 node shot_readme.mjs
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = process.env.TEST_URL || 'http://127.0.0.1:8765/index.html';
const out = process.argv[2] || '../docs/screenshots/hero.png';
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(path.dirname(out), { recursive: true });
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: 'new',
  args: ['--window-size=1600,900', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  page.on('pageerror', e => console.log('[pageerror]', e.message));
  await page.goto(URL, { waitUntil: 'load' });
  await sleep(1800);
  await page.evaluate(() => document.fonts && document.fonts.ready);
  await sleep(300);
  await page.screenshot({ path: out });
  console.log('saved', path.resolve(out));
} finally {
  await browser.close();
}
