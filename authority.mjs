#!/usr/bin/env node
// Iron Sea（钢铁怒海）· 权威战斗网关
//
// 运行在部署 server.py 的机器上：每个房间的对局在这里以固定 60 Hz 跑完整的
// 权威战斗模拟（物理 / 武器 / 毁伤 / 进水 / 舰载机 / 胜负），玩家浏览器只负责
// 输入采集、快照插值渲染和 HUD —— 房主浏览器不再参与战斗计算，房主退出也不影响对局。
//
// 用法： node authority.mjs [--port 8766] [--host 0.0.0.0]
// 依赖： ws（见 package.json；先在项目根目录 npm install）
import http from 'node:http';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { WebSocketServer } from 'ws';
import { Battle } from './js/game.js';
import { NetHost } from './js/net.js';
import { ShipData } from './js/shipdata.js';
import { TT } from './js/data.js';

const argv = process.argv.slice(2);
const argOf = (name, def) => { const i = argv.indexOf('--' + name); return (i >= 0 && argv[i + 1]) ? argv[i + 1] : def; };
const PORT = Number(argOf('port', process.env.AUTHORITY_PORT || 8766));
const HOST = argOf('host', process.env.AUTHORITY_HOST || '0.0.0.0');
const STEP = 1 / 60;
const MAX_PLAYERS = 8;
const MAX_BODY = 64 * 1024 * 1024;
const battles = new Map();

// ---------- 小工具 ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new Error('无效的 JSON')); } });
    req.on('error', reject);
  });
}

// 方块数据与浏览器端 main.js 的 hydrateSd 保持完全一致（保留原有 id / 顺序，快照下标才对得上）
function hydrateSd(o, name) {
  const src = (o && Array.isArray(o.blocks)) ? o.blocks : [];
  const blocks = [];
  for (let i = 0; i < src.length; i++) {
    const b = src[i];
    if (!b || !TT[b.type]) continue;
    blocks.push({
      id: Number.isFinite(Number(b.id)) ? Number(b.id) : (i + 1),
      type: b.type, x: Number(b.x) || 0, y: Number(b.y) || 0, z: Number(b.z) || 0,
      dir: b.dir | 0, params: { ...(b.params || {}) }, ammo: { ...(b.ammo || {}) },
    });
  }
  if (!blocks.length) throw new Error('战舰没有有效方块');
  const d = new ShipData();
  d.blocks = blocks;
  d.nextId = (o && o.nextId) || (blocks.reduce((m, b) => Math.max(m, b.id), 0) + 1);
  d.meta = { ...((o && o.meta) || {}), name: (o && o.meta && o.meta.name) || name || '战舰' };
  d._occ = null;
  return d;
}

// ---------- 服务器侧的「客机会话」：对 NetHost 暴露与 WebRTC NetChannel 相同的接口 ----------
class ServerPeer {
  constructor(cid, name) {
    this.cid = cid; this.name = name;
    this.open = false; this.closed = false;
    this.onmessage = null; this.onclose = null;
    this.ws = null; this._firedClose = false;
  }
  attach(ws) {
    this.ws = ws; this.open = true; this.closed = false; this._firedClose = false;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(data.toString('utf8')); } catch (e) { return; }
      try { if (this.onmessage) this.onmessage(m); } catch (e) { console.error('[authority] onmessage:', e); }
    });
    ws.on('close', () => this._gone());
    ws.on('error', () => { try { ws.terminate(); } catch (e) { } });
  }
  _gone() {
    if (this._firedClose) return;
    this._firedClose = true;
    this.open = false; this.closed = true; this.ws = null;
    try { if (this.onclose) this.onclose(); } catch (e) { console.error('[authority] onclose:', e); }
  }
  // NetHost 发小消息（ping/ev/end/bye 等）
  send(obj) {
    let text; try { text = JSON.stringify(obj); } catch (e) { return false; }
    return this.sendText(text);
  }
  // NetHost 发快照：同一份已序列化文本直接发（WebSocket 没有 DataChannel 256KB 上限，无需分片）
  sendText(text) {
    const ws = this.ws;
    if (!this.open || !ws || ws.readyState !== 1) return false;
    try { ws.send(text); return true; } catch (e) { return false; }
  }
  close(delay = 0) {
    const ws = this.ws;
    if (!ws) { this.open = false; this.closed = true; return; }
    const fin = () => { try { ws.close(); } catch (e) { } };
    if (delay > 0) setTimeout(fin, delay); else fin();
  }
}

// ---------- 创建一场服务器权威战斗 ----------
function createBattle(body) {
  if (!body || !Array.isArray(body.players)) throw new Error('缺少 players');
  if (body.players.length < 2 || body.players.length > MAX_PLAYERS) throw new Error('玩家人数必须为 2~8');
  const seen = new Set();
  const players = [];
  let totalBlocks = 0;
  for (let i = 0; i < body.players.length; i++) {
    const p = body.players[i] || {};
    const id = String(p.id || '');
    if (!id || seen.has(id)) throw new Error('玩家 id 无效或重复');
    seen.add(id);
    const name = String(p.name || '玩家').slice(0, 16);
    const sd = hydrateSd(p.sd, name);
    totalBlocks += sd.blocks.length;
    players.push({ id, name, team: (p.team | 0), sd });
  }
  if (new Set(players.map(p => p.team)).size < 2) throw new Error('至少需要 2 支队伍');
  if (totalBlocks > 120000) throw new Error('战舰方块总数过大');

  const id = crypto.randomBytes(6).toString('hex');
  const cfg = {
    headless: true, playerSd: players[0].sd, ais: [],
    net: { role: 'server', myId: null, players },
  };
  const game = new Battle({}, cfg);
  if (!game.headless || game.ships.length !== players.length) throw new Error('权威战斗初始化失败');

  const sessions = new Map();
  const peerDefs = [];
  for (let i = 0; i < players.length; i++) {
    const s = new ServerPeer(players[i].id, players[i].name);
    sessions.set(players[i].id, s);
    peerDefs.push({ cid: players[i].id, name: players[i].name, idx: i, session: s });
  }
  const host = new NetHost(game, peerDefs);
  game.netHost = host;

  const record = {
    id, game, host, sessions, createdAt: Date.now(),
    playerCount: players.length, round: body.round || 0,
    ended: false, timer: null, closeTimer: null,
  };
  // 有玩家掉线/退出时，除了让权威模拟把其战舰离场外，还要通知其余客户端（尤其让客机知道房主已离开大厅）
  const origHandleGuestLeft = game.handleGuestLeft.bind(game);
  game.handleGuestLeft = (peer, explicit) => {
    origHandleGuestLeft(peer, explicit);
    for (const [pid, s] of record.sessions) {
      if (pid !== peer.cid && s.open) { try { s.send({ t: 'ev', k: 'left', id: peer.cid }); } catch (e) { } }
    }
  };
  record.onHeadlessFinish = (winTeam, st) => {
    if (record.ended && record.finished) return;
    record.finished = true;
    record.ended = true;
    try { record.host.sendEnd(winTeam, st.time); } catch (e) { console.error('[authority] sendEnd:', e); }
    if (record.timer) { clearInterval(record.timer); record.timer = null; }
    console.log(`[authority] 战斗 ${id} 结束：winTeam=${winTeam} time=${Number(st.time || 0).toFixed(1)}s`);
    record.closeTimer = setTimeout(() => closeRecord(record), 1200);
  };
  game.onHeadlessFinish = record.onHeadlessFinish;

  let last = performance.now(), acc = 0;
  record.timer = setInterval(() => {
    if (record.ended) return;
    const now = performance.now();
    const dt = Math.min(0.06, (now - last) / 1000); last = now; acc += dt;
    let n = 0;
    while (acc >= STEP && n < 5) {
      game.fixedUpdate(STEP); acc -= STEP; n++;
      if (game.ended) break;
    }
    if (n === 5) acc = 0;
    if (record.ended) return;
    host.tick(dt, now); // 20 Hz 快照 + 0.8s ping（与旧房主浏览器 NetHost 完全同一套实现）
  }, 1000 / 60);

  battles.set(id, record);
  console.log(`[authority] 战斗 ${id} 已创建：${players.length} 艘舰（方块 ${players.map(p => p.sd.blocks.length).join('/')}），合计 ${totalBlocks} 块；模拟运行在权威服务器`);
  return record;
}

function closeRecord(record) {
  if (!battles.has(record.id)) return;
  battles.delete(record.id);
  if (record.timer) { clearInterval(record.timer); record.timer = null; }
  if (record.closeTimer) { clearTimeout(record.closeTimer); record.closeTimer = null; }
  for (const s of record.sessions.values()) { try { s.close(); } catch (e) { } }
  record.sessions.clear();
  record.game = null; record.host = null;
}

// ---------- HTTP：创建战斗 / 健康检查 ----------
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  let u; try { u = new URL(req.url, 'http://localhost'); } catch (e) { return json(res, 400, { ok: false, error: 'bad url' }); }
  if (req.method === 'GET' && u.pathname === '/api/health') {
    return json(res, 200, { ok: true, service: 'iron-sea-authority', version: 1, battles: battles.size });
  }
  if (req.method === 'POST' && u.pathname === '/api/battles') {
    try {
      const body = await readJson(req);
      const record = createBattle(body);
      return json(res, 200, { ok: true, battleId: record.id });
    } catch (e) {
      console.error('[authority] 创建战斗失败：', e && e.message || e);
      return json(res, 400, { ok: false, error: String(e && e.message || e) });
    }
  }
  return json(res, 404, { ok: false, error: 'not found' });
});

// ---------- WebSocket：玩家加入权威战斗 ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
function rejectUpgrade(socket, code, reason) {
  try { socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`); } catch (e) { }
  try { socket.destroy(); } catch (e) { }
}
server.on('upgrade', (req, socket, head) => {
  let u; try { u = new URL(req.url, 'http://localhost'); } catch (e) { return rejectUpgrade(socket, 400, 'Bad Request'); }
  if (u.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
  const record = battles.get(u.searchParams.get('battle') || '');
  const pid = u.searchParams.get('player') || '';
  if (!record || record.ended) return rejectUpgrade(socket, 404, 'Not Found');
  const session = record.sessions.get(pid);
  if (!session) return rejectUpgrade(socket, 403, 'Forbidden');
  if (session.open) return rejectUpgrade(socket, 409, 'Conflict');
  wss.handleUpgrade(req, socket, head, (ws) => {
    session.attach(ws);
    // 新人刚接入：让下一份快照对所有人全量发送一次（存活/弹药/血量/冷却数组），保证新连接状态完整
    record.host._last = [];
    console.log(`[authority] 战斗 ${record.id}：玩家 ${pid} 已连接`);
  });
});

// 清理：无人连接超过 2 分钟、或运行超过 4 小时的战斗
setInterval(() => {
  const now = Date.now();
  for (const record of battles.values()) {
    let open = 0;
    for (const s of record.sessions.values()) if (s.open) open++;
    if (open === 0 && now - record.createdAt > 120000) {
      console.log(`[authority] 战斗 ${record.id} 无人连接，清理`);
      closeRecord(record);
    } else if (now - record.createdAt > 4 * 3600 * 1000) {
      console.log(`[authority] 战斗 ${record.id} 超时，清理`);
      closeRecord(record);
    }
  }
}, 15000).unref();

server.listen(PORT, HOST, () => {
  console.log(`[authority] Iron Sea 权威战斗网关已启动：http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}（WebSocket: /ws）`);
});

// 父进程（server.py）被强杀时（Windows 上可能不走 finally），5 秒内自行退出，避免遗留僵尸端口
const parentPid = process.ppid;
if (parentPid && parentPid > 1) {
  setInterval(() => {
    try { process.kill(parentPid, 0); }
    catch (e) { if (e && e.code === 'ESRCH') shutdown(); }
  }, 5000).unref();
}

function shutdown() {
  for (const record of [...battles.values()]) closeRecord(record);
  try { wss.close(); } catch (e) { }
  try { server.close(); } catch (e) { }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
