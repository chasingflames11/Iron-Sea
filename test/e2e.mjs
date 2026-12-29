import puppeteer from 'puppeteer-core';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const URL = process.env.TEST_URL || 'http://127.0.0.1:8765/index.html';
const out = process.argv[2] || 'test/shots';
import fs from 'fs';
fs.mkdirSync(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1600,900', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
const errors = [];
page.on('console', m => { const t = m.text(); if (m.type() === 'error' || /error|Error/.test(t)) { errors.push(m.type() + ': ' + t); console.log('[console]', m.type(), t.slice(0, 300)); } });
page.on('pageerror', e => { errors.push('pageerror: ' + e.message); console.log('[pageerror]', e.message, e.stack?.split('\n').slice(0, 4).join(' | ')); });
page.on('requestfailed', r => console.log('[reqfail]', r.url(), r.failure()?.errorText));
await page.goto(URL, { waitUntil: 'load' });
await new Promise(r => setTimeout(r, 1500));
await page.screenshot({ path: out + '/01_menu.png' });
const step = process.argv[3] || 'all';
if (step === 'menu') { await browser.close(); process.exit(0); }
// to builder
await page.click('#btn-goto-builder');
await new Promise(r => setTimeout(r, 1800));
await page.screenshot({ path: out + '/02_builder.png' });
console.log('builder stats text:', await page.evaluate(() => document.getElementById('stats-body')?.innerText.slice(0, 300)));
await browser.close();
console.log('ERRORS:', errors.length);
