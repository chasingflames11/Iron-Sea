// 联机服务器地址诊断测试（boat v0.1.2）
// 1) 「联机服务器」只填 IP（不写端口）时自动按 8765 处理并连上；
// 2) 填成普通静态服务器（python -m http.server / 编辑器预览）占用端口时，明确提示 HTTP 404 且不是 server.py，并禁用建房/加入。
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const CHROME = process.env.CHROME_PATH || 'C:/Users/王钿/AppData/Local/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BOAT_BASE || 'http://127.0.0.1:8765';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name, extra ? '| ' + extra : ''); } else { fail++; console.log('FAIL', name, extra ? '| ' + extra : ''); } };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };
// 模拟「普通静态文件服务器」：只有文件，没有任何 /api 接口
const staticSrv = await new Promise((resolve, reject) => {
  const srv = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      let p = decodeURIComponent(u.pathname); if (p === '/') p = '/index.html';
      const fp = path.join(ROOT, p);
      if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(fp).pipe(res);
    } catch (e) { res.writeHead(500); res.end('err'); }
  });
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => resolve(srv));
});
const staticPort = staticSrv.address().port;

let browser;
try {
  let pingOk = false;
  try { const r = await fetch(BASE + '/api/ping'); const j = await r.json(); pingOk = !!(j && j.ok && j.app === 'iron-sea-signal'); } catch (e) { }
  ok('房主信令服务器（8765）在线', pingOk, BASE);
  if (!pingOk) throw new Error('请先运行 python server.py --port 8765');

  browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', protocolTimeout: 300000,
    args: ['--window-size=1280,760', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 760 });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto(BASE + '/index.html', { waitUntil: 'load' });
  await sleep(900);
  await page.evaluate(() => { window.alert = () => { }; });
  await page.click('#btn-lan-battle');
  await page.waitForFunction(() => { const m = document.getElementById('lan-modal'); return !!m && !m.classList.contains('hidden') && document.getElementById('lan-ship-select').options.length > 0; }, { timeout: 9000 });
  await page.evaluate(() => { const el = document.getElementById('lan-server-in'); el.value = ''; });
  await page.waitForFunction(() => !!(window.__app.lan && window.__app.lan.apiOk === true), { timeout: 10000 });

  // 1) 只填 IP（无端口）→ 自动补 :8765 并连上
  const norm = await page.evaluate(() => ({
    ip: window.__app.lanNormServer('192.168.31.155'),
    ipHttp: window.__app.lanNormServer('http://192.168.31.155'),
    ipPort: window.__app.lanNormServer('192.168.31.155:9000'),
    empty: window.__app.lanNormServer(''),
    bad: window.__app.lanNormServer('ftp://x'),
  }));
  ok('「联机服务器」只填 IP 自动按默认 8765 端口处理', norm.ip === 'http://192.168.31.155:8765' && norm.ipHttp === 'http://192.168.31.155:8765' && norm.ipPort === 'http://192.168.31.155:9000' && norm.empty === '' && norm.bad === null, JSON.stringify(norm));
  await page.click('#lan-server-in');
  await page.type('#lan-server-in', '127.0.0.1');
  await page.click('#lan-btn-server');
  const ok1 = await page.waitForFunction(() => !!(window.__app.lanApi && window.__app.lanApi.base === 'http://127.0.0.1:8765' && window.__app.lan && window.__app.lan.apiOk === true), { timeout: 10000 }).then(() => true).catch(() => false);
  const s1 = await page.evaluate(() => ({ base: window.__app.lanApi.base, val: document.getElementById('lan-server-in').value, saved: localStorage.getItem('boat-lan-server') }));
  ok('只填 127.0.0.1 时补全为 http://127.0.0.1:8765 并成功连接', ok1 && s1.val === 'http://127.0.0.1:8765' && s1.saved === 'http://127.0.0.1:8765', JSON.stringify(s1));

  // 2) 填成普通静态服务器（404）→ 明确诊断并禁止建房/加入
  await page.evaluate(() => { document.getElementById('lan-server-in').value = ''; });
  await page.click('#lan-server-in');
  await page.type('#lan-server-in', '127.0.0.1:' + staticPort);
  await page.click('#lan-btn-server');
  const got404 = await page.waitForFunction(() => {
    const el = document.getElementById('lan-api-warn');
    return el && !el.classList.contains('hidden') && el.textContent.indexOf('HTTP 404') >= 0;
  }, { timeout: 12000 }).then(() => true).catch(() => false);
  const s2 = await page.evaluate(() => ({
    warn: document.getElementById('lan-api-warn').textContent,
    status: document.getElementById('lan-status').textContent,
    apiOk: window.__app.lan.apiOk,
    hostDisabled: document.getElementById('lan-btn-host').disabled,
    joinDisabled: document.getElementById('lan-btn-join').disabled,
  }));
  ok('填成普通静态服务器：提示 HTTP 404 并说明是静态服务器占用、不是 server.py', got404 && s2.warn.indexOf('静态服务器') >= 0 && s2.warn.indexOf('server.py') >= 0 && s2.warn.indexOf('--port 8766') >= 0, s2.warn.slice(0, 160));
  ok('检测失败时禁用创建房间/加入按钮', s2.apiOk === false && s2.hostDisabled && s2.joinDisabled, JSON.stringify({ apiOk: s2.apiOk, hostDisabled: s2.hostDisabled, joinDisabled: s2.joinDisabled }));

  // 3) 清空恢复同源地址 → 自动重连
  await page.evaluate(() => { document.getElementById('lan-server-in').value = ''; });
  await page.click('#lan-btn-server');
  const ok3 = await page.waitForFunction(() => !!(window.__app.lan && window.__app.lan.apiOk === true && window.__app.lanApi.base === ''), { timeout: 12000 }).then(() => true).catch(() => false);
  const s3 = await page.evaluate(() => ({ warnHidden: document.getElementById('lan-api-warn').classList.contains('hidden'), hostDisabled: document.getElementById('lan-btn-host').disabled }));
  ok('清空服务器地址后恢复同源连接并解锁按钮', ok3 && s3.warnHidden && !s3.hostDisabled, JSON.stringify(s3));

  // 4) 与朋友遇到的情况一致：用静态服务器地址（如 python -m http.server 8765）打开页面 → 同源 /api/ping 返回 404
  const page2 = await browser.newPage();
  await page2.setViewport({ width: 1280, height: 760 });
  page2.on('pageerror', e => errs.push('p2: ' + e.message));
  await page2.goto(`http://127.0.0.1:${staticPort}/index.html`, { waitUntil: 'load' });
  await sleep(900);
  await page2.evaluate(() => { window.alert = () => { }; });
  await page2.click('#btn-lan-battle');
  const gotSame404 = await page2.waitForFunction(() => {
    const el = document.getElementById('lan-api-warn');
    return el && !el.classList.contains('hidden') && el.textContent.indexOf('HTTP 404') >= 0;
  }, { timeout: 12000 }).then(() => true).catch(() => false);
  const s4 = await page2.evaluate(() => ({
    warn: document.getElementById('lan-api-warn').textContent,
    list: document.getElementById('lan-room-list').textContent,
    status: document.getElementById('lan-status').textContent,
    hostDisabled: document.getElementById('lan-btn-host').disabled,
  }));
  ok('用静态服务器打开页面（同源）时明确提示 HTTP 404：该端口没有联机接口、不是 server.py 页面', gotSame404 && s4.warn.indexOf('没有联机接口') >= 0 && s4.warn.indexOf('python server.py --port 8766') >= 0 && s4.list.indexOf('HTTP 404') >= 0, s4.warn.slice(0, 200));
  ok('该情况下列表/按钮状态正确（无法建房，提示先启动 server.py）', s4.hostDisabled && s4.status.indexOf('未连接到联机服务器') >= 0, JSON.stringify({ hostDisabled: s4.hostDisabled, status: s4.status }));

  ok('全程无页面脚本错误', errs.length === 0, errs.slice(0, 2).join(' | '));
} catch (e) {
  fail++; console.log('FAIL 测试异常:', e && e.stack || e);
} finally {
  try { await browser?.close(); } catch (e) { }
  try { staticSrv.close(); } catch (e) { }
  console.log(`\n== 联机服务器地址诊断: ${pass} 通过, ${fail} 失败 ==`);
  process.exit(fail ? 1 : 0);
}
