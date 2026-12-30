// 联机数据通道（WebRTC 点对点直连优先，公网严格 NAT / 防火墙下自动回退 server.py 的 WebSocket 中继）
// 星型拓扑：房主权威模拟 + 多客机；信令由 server.py 的房间接口完成（房间码/房间列表）。
// 主机跑完整物理/武器/毁伤/舰载机模拟（其余玩家的战舰由主机按各自客机发来的输入驱动），
// 客机不发物理，只发输入/指令 + 接收快照并做关键帧插值渲染，保证本端动画流畅。
import * as THREE from '../lib/three.module.js';
import { clamp, angDiff } from './naval.js?v=0.1.3';
import { launchMissile } from './weaponsys.js?v=0.1.3';
import { updateAutoFire } from './autofire.js?v=0.1.3';
import { Fighter } from './air.js?v=0.1.3';
import { teamName } from './teams.js?v=0.1.3';

// 公共 STUN 兜底列表（正常应从服务器 /api/ice 获取，含 --turn 额外下发的 TURN）
export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.chat.bilibili.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.nextcloud.com:443' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

// 等待 ICE 候选收集完成（非 trickle 模式使用）
function waitIce(pc, ms = 2400) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const fin = () => { if (done) return; done = true; pc.removeEventListener('icegatheringstatechange', on); resolve(); };
    const on = () => { if (pc.iceGatheringState === 'complete') fin(); };
    pc.addEventListener('icegatheringstatechange', on);
    setTimeout(fin, ms);
  });
}

// 单条消息超过 CHUNK_BYTES 时自动分片（WebRTC 数据通道单条消息上限约 256KB；取 12KB 兼容各浏览器与中继）
const CHUNK_BYTES = 12000;
const SMALL_CHARS = 4000; // 任何字符最多 3~4 字节 UTF-8，4000 字符以内一定远小于单条上限
const ENC = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const DEC = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

// 客机插值缓冲目标延迟：网络抖动越大缓冲越深（公网抖动大时避免追帧抖动/卡顿）
export function interpTargetDelay(jitter) {
  const j = Math.max(0, Math.min(0.18, jitter || 0));
  return clamp(0.06 + j * 1.9, 0.08, 0.25);
}

// ================= 消息通道基类：分片/重组 + 队列派发 =================
class MessageChannel {
  constructor() {
    this.open = false; this.closed = false;
    this.queued = [];
    this._onmessage = null;
    this._rx = null;
    this._txId = 0;
    this.kind = 'p2p';
  }
  set onmessage(fn) {
    this._onmessage = fn;
    if (fn && this.queued.length) {
      const q = this.queued; this.queued = [];
      for (const m of q) { try { fn(m); } catch (e) { console.error('[net]', e); } }
    }
  }
  get onmessage() { return this._onmessage; }
  _dispatch(msg) {
    if (this._onmessage) { try { this._onmessage(msg); } catch (err) { console.error('[net]', err); } }
    else if (this.queued.length < 3000) this.queued.push(msg);
  }
  _onText(text) {
    if (typeof text !== 'string' || !text) return;
    let msg; try { msg = JSON.parse(text); } catch (err) { return; }
    if (msg && msg.t === '_p') { this._rx = { id: msg.id, n: msg.n | 0, parts: [], got: 0, size: 0 }; return; }
    this._dispatch(msg);
  }
  _onBinary(u8) {
    if (!u8 || !DEC) return;
    const rx = this._rx;
    if (!rx) return;
    rx.parts.push(u8); rx.got++; rx.size += u8.length;
    if (rx.got < rx.n) return;
    this._rx = null;
    const all = new Uint8Array(rx.size);
    let off = 0;
    for (const p of rx.parts) { all.set(p, off); off += p.length; }
    let msg; try { msg = JSON.parse(DEC.decode(all)); } catch (err) { return; }
    this._dispatch(msg);
  }
  _onData(data) {
    if (typeof data === 'string') { this._onText(data); return; }
    let u8 = null;
    if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (u8) this._onBinary(u8);
  }
  send(obj) {
    let text; try { text = JSON.stringify(obj); } catch (e) { return false; }
    return this._sendText(text, null);
  }
  // 发送已序列化好的 JSON 文本（同一份快照发给多个客机时只 stringify/encode 一次）
  // bytes 可选：调用方预先编码好的 UTF-8 字节（多个客机共用同一份）
  sendText(text, bytes) { return this._sendText(text, bytes || null); }
  _sendText(text, bytes) {
    if (!this.open) return false;
    // 小消息直接发字符串（最省开销）
    if (text.length <= SMALL_CHARS) return this._sendRawText(text);
    let u8 = bytes;
    if (!u8) {
      if (!ENC) return this._sendRawText(text);
      u8 = ENC.encode(text);
    }
    if (u8.length <= CHUNK_BYTES) return this._sendRawText(text);
    const id = this._txId = (this._txId || 0) + 1;
    const n = Math.ceil(u8.length / CHUNK_BYTES);
    if (!this._sendRawText(JSON.stringify({ t: '_p', id, n }))) return false;
    for (let i = 0; i < n; i++) {
      const part = u8.slice(i * CHUNK_BYTES, Math.min(u8.length, (i + 1) * CHUNK_BYTES));
      if (!this._sendRawBinary(part)) return false;
    }
    return true;
  }
  get bufferedAmount() { return 0; }
}

// ================= WebRTC 数据通道 =================
export class NetChannel extends MessageChannel {
  constructor(pc, dc) {
    super();
    this.pc = pc; this.dc = null;
    this._localClose = false; this._notified = false;
    this.kind = 'p2p';
    if (pc) {
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this._remoteGone();
      };
    }
    if (dc) this.attach(dc);
  }
  attach(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => { this.open = true; if (this.onopen) this.onopen(); };
    dc.onmessage = (e) => this._onData(e.data);
    dc.onclose = () => { this.open = false; this.closed = true; if (!this._localClose) this._remoteGone(); };
    dc.onerror = () => { };
    if (dc.readyState === 'open') this.open = true;
  }
  get bufferedAmount() { try { return (this.dc && this.dc.bufferedAmount) || 0; } catch (e) { return 0; } }
  _remoteGone() {
    if (this._notified) return;
    this._notified = true;
    this.open = false; this.closed = true;
    if (this.onclose) this.onclose();
  }
  _sendRawText(text) {
    const dc = this.dc;
    if (!dc || dc.readyState !== 'open') return false;
    try { dc.send(text); return true; } catch (e) { return false; }
  }
  _sendRawBinary(u8) {
    const dc = this.dc;
    if (!dc || dc.readyState !== 'open') return false;
    try { dc.send(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)); return true; } catch (e) { return false; }
  }
  close(delay = 0) {
    if (this.closed) return;
    this._localClose = true; this._notified = true;
    this.open = false; this.closed = true;
    const fin = () => { try { this.dc && this.dc.close(); } catch (e) { } try { this.pc && this.pc.close(); } catch (e) { } };
    if (delay > 0) setTimeout(fin, delay); else fin();
  }
}

// ================= 服务器 WebSocket 中继通道 =================
// 帧格式：[type:1 字节 (0=JSON 文本, 1=分片二进制)][payload]；服务端按房间/客机把帧原样转发给对端。
// 与 NetChannel 接口一致（open/onopen/onmessage/onclose/send/sendText/bufferedAmount/close），可直接替换使用。
export class RelayChannel extends MessageChannel {
  constructor(url, opts = {}) {
    super();
    this.kind = 'relay';
    this.isHost = !!opts.isHost;
    this.ws = null;
    this._notified = false;
    this._localClose = false;
    if (!url || typeof WebSocket === 'undefined') { this.closed = true; return; }
    let ws;
    try { ws = new WebSocket(url); } catch (e) { this.closed = true; return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      if (this.closed) return;
      this.open = true;
      if (this.onopen) { try { this.onopen(); } catch (e) { console.error('[net]', e); } }
    };
    ws.onmessage = (e) => {
      if (this.closed) return;
      if (typeof e.data === 'string') { this._onText(e.data); return; }
      let u8;
      try { u8 = new Uint8Array(e.data); } catch (err) { return; }
      if (u8.length < 1) return;
      const type = u8[0];
      const body = u8.length > 1 ? u8.subarray(1) : null;
      if (type === 0) { if (body && DEC) this._onText(DEC.decode(body)); }
      else if (body) this._onBinary(body);
    };
    ws.onclose = () => {
      this.open = false;
      if (this._notified) return;
      this._notified = true;
      this.closed = true;
      if (!this._localClose && this.onclose) { try { this.onclose(); } catch (e) { } }
    };
    ws.onerror = () => { };
  }
  get bufferedAmount() { try { return (this.ws && this.ws.bufferedAmount) || 0; } catch (e) { return 0; } }
  _rawFrame(type, u8) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    const frame = new Uint8Array(1 + u8.length);
    frame[0] = type;
    frame.set(u8, 1);
    try { ws.send(frame.buffer); return true; } catch (e) { return false; }
  }
  _sendRawText(text) {
    if (!ENC) return false;
    return this._rawFrame(0, ENC.encode(text));
  }
  _sendRawBinary(u8) { return this._rawFrame(1, u8); }
  close(delay = 0) {
    if (this.closed) return;
    this._localClose = true; this._notified = true;
    this.open = false; this.closed = true;
    const fin = () => { try { this.ws && this.ws.close(); } catch (e) { } };
    if (delay > 0) setTimeout(fin, delay); else fin();
  }
}

// ================= 服务器权威模式：浏览器 ↔ 权威网关（WebSocket） =================
// 与 NetChannel / RelayChannel 暴露同样的 send / onmessage / onclose 接口，NetGuest 可以原样复用。
// 权威模拟运行在部署 server.py 的机器上（authority.mjs），普通玩家（包括房主）都通过它收发快照。
export class WsSession {
  constructor(url) {
    this.url = url;
    this.open = false; this.closed = false;
    this.onmessage = null; this.onclose = null;
    this.bufferedAmount = 0;
    this.ws = null; this._queue = []; this._notified = false; this._localClose = false;
    try { this.ws = new WebSocket(url); }
    catch (e) { queueMicrotask(() => this._remoteGone()); return; }
    this.ws.onopen = () => {
      if (this.closed) return;
      this.open = true;
      const q = this._queue; this._queue = [];
      for (const text of q) { try { this.ws.send(text); } catch (e) { } }
    };
    this.ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : ''); } catch (e) { return; }
      if (!m) return;
      if (this.onmessage) { try { this.onmessage(m); } catch (e) { console.error('[net]', e); } }
    };
    this.ws.onclose = () => { if (!this._localClose) this._remoteGone(); };
    this.ws.onerror = () => { };
  }
  send(obj) {
    if (this.closed) return false;
    let text; try { text = JSON.stringify(obj); } catch (e) { return false; }
    return this.sendText(text);
  }
  sendText(text) {
    if (this.closed) return false;
    if (this.open && this.ws && this.ws.readyState === 1) {
      try { this.ws.send(text); return true; } catch (e) { return false; }
    }
    if (this._queue.length < 500) this._queue.push(text);
    return true;
  }
  close(delay = 0) {
    if (this.closed) return;
    this.closed = true; this.open = false; this._localClose = true; this._notified = true;
    const fin = () => { try { this.ws && this.ws.close(); } catch (e) { } };
    if (delay > 0) setTimeout(fin, delay); else fin();
  }
  _remoteGone() {
    if (this._notified) return;
    this._notified = true; this.open = false; this.closed = true;
    if (this.onclose) { try { this.onclose(); } catch (e) { console.error('[net]', e); } }
  }
}

// ================= 信令：房主为每位客机生成 Offer / 客机应答 =================
// opts: { iceServers: RTCIceServer[], onCand: (RTCIceCandidate) => void }
//   传入 onCand 时启用 trickle ICE（候选边收集边发送，LAN/公网都能更快连上，STUN 超时不阻塞建连）；
//   不传则保留旧的等待收集完成后一次性写入 SDP 的行为。
export async function createOfferPeer(opts = {}) {
  if (typeof RTCPeerConnection === 'undefined') throw new Error('当前浏览器不支持 WebRTC，无法联机');
  const pc = new RTCPeerConnection({ iceServers: opts.iceServers || [] });
  const trickle = typeof opts.onCand === 'function';
  if (trickle) {
    pc.onicecandidate = (e) => { if (e.candidate) { try { opts.onCand(e.candidate); } catch (err) { } } };
  }
  const dc = pc.createDataChannel('naval', { ordered: true });
  const session = new NetChannel(pc, dc);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  if (!trickle) await waitIce(pc);
  return { pc, session, offerSdp: pc.localDescription.sdp };
}

export async function acceptOfferPeer(offerSdp, opts = {}) {
  if (typeof RTCPeerConnection === 'undefined') throw new Error('当前浏览器不支持 WebRTC，无法联机');
  const pc = new RTCPeerConnection({ iceServers: opts.iceServers || [] });
  const trickle = typeof opts.onCand === 'function';
  if (trickle) {
    pc.onicecandidate = (e) => { if (e.candidate) { try { opts.onCand(e.candidate); } catch (err) { } } };
  }
  const session = new NetChannel(pc, null);
  pc.ondatachannel = (e) => session.attach(e.channel);
  await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  if (!trickle) await waitIce(pc);
  return { pc, session, answerSdp: pc.localDescription.sdp };
}

// ================= 主机端 =================
const SNAP_DT = 0.05;           // 20Hz 快照
const FX_RECORD_E = ['fireball', 'smoke', 'splash', 'shellSplash', 'muzzle', 'explosion', 'waterBoom'];
const FX_RECORD_S = ['gun', 'ciws', 'explosion', 'splash', 'missile', 'torpedo', 'hit'];
const EMPTY_KEYS = {};
const AIR_ST = ['ready', 'takeoff', 'fly', 'rtb', 'rollout', 'crashed'];
const AIR_CODE = { ready: 0, takeoff: 1, fly: 2, rtb: 3, rollout: 4, crashed: 5 };

const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;

export class NetHost {
  // peerDefs: [{ cid, name, idx, session }] —— idx 为该客机战舰在 game.ships 中的下标（与各端 roster 顺序一致）
  constructor(game, peerDefs) {
    this.game = game;
    this.dead = false; this.rtt = 0;
    this.peers = [];
    this.acc = 0; this.pingT = -9;
    this.fxQ = [];
    this._fxBusy = false;
    this._hadAir = false;
    this._last = [];
    this.peerByShip = new Map(); // 战舰对象 -> 客机状态（fixedUpdate 里按舰找到对应输入源）
    this._wrapFx();
    for (const d of (peerDefs || [])) {
      if (!d || !d.session) continue;
      const ship = game.ships[d.idx];
      const p = {
        cid: d.cid, name: d.name || '玩家', idx: d.idx, session: d.session,
        team: ship ? ship.team : 0,
        gone: false,
        input: { k: [], f: 0, u: 0, v: 0, fire: 0 },
        inputKeys: {},
        inputT: -9,
        guestFp: null, guestFpId: 0,
        repairT: -9,
      };
      this.peers.push(p);
      if (ship) this.peerByShip.set(ship, p);
      d.session.onmessage = (m) => { if (!this.dead) this.onMsg(p, m); };
      d.session.onclose = () => this._peerClosed(p);
    }
  }
  _peerClosed(peer) {
    if (peer.gone) return;
    peer.gone = true;
    if (this.dead) return;
    this.game.handleGuestLeft(peer);
  }

  // ---- 声音/特效转发：包装 host 的 effects/sfx，随快照发给客机重放 ----
  _wrapFx() {
    const g = this.game;
    this._fxOrig = { e: {}, s: {} };
    const wrap = (obj, kind, names) => {
      if (!obj) return;
      for (const n of names) {
        const fn = obj[n];
        if (typeof fn !== 'function') continue;
        const bound = fn.bind(obj);
        this._fxOrig[kind][n] = bound;
        obj[n] = (...args) => {
          if (!this.dead && !this._fxBusy) this._recordFx(kind, n, args);
          const prev = this._fxBusy; this._fxBusy = true;
          try { return bound(...args); } finally { this._fxBusy = prev; }
        };
      }
    };
    wrap(g.effects, 'e', FX_RECORD_E);
    wrap(g.sfx, 's', FX_RECORD_S);
  }
  _restoreFx() {
    const g = this.game;
    if (!this._fxOrig) return;
    for (const kind of ['e', 's']) {
      const obj = kind === 'e' ? g.effects : g.sfx;
      if (!obj) continue;
      for (const n in this._fxOrig[kind]) { try { delete obj[n]; } catch (e) { } }
    }
    this._fxOrig = null;
  }
  _recordFx(kind, name, args) {
    const q = this.fxQ;
    if (q.length >= 56) q.shift();
    const enc = args.map(a => {
      if (a && a.isVector3) return [r2(a.x), r2(a.y), r2(a.z)];
      if (typeof a === 'number') return r3(a);
      if (a && typeof a === 'object') {
        const o = {};
        for (const k of ['color', 'core', 'water']) if (a[k] !== undefined) o[k] = a[k];
        return o;
      }
      if (typeof a === 'boolean' || typeof a === 'string') return a;
      return null;
    });
    q.push([kind, name, enc]);
  }

  onMsg(peer, m) {
    if (!peer || !m) return;
    if (m.t === 'in') {
      peer.input = m; peer.inputT = performance.now() / 1000;
      const k = peer.inputKeys;
      for (const key in k) k[key] = false;
      if (m.k && m.k.length) for (const c of m.k) k[c] = true;
    } else if (m.t === 'pong') {
      this.rtt = Math.max(0, performance.now() - m.ts);
    } else if (m.t === 'c') {
      this.onCmd(peer, m);
    } else if (m.t === 'ping') {
      peer.session.send({ t: 'pong', ts: m.ts });
    } else if (m.t === 'bye') {
      if (!peer.gone) { peer.gone = true; this.game.handleGuestLeft(peer, true); }
    } else if (m.t === 'rdy' || m.t === 'back') {
      // 房间消息（结算后再来一局 / 返回房间大厅）：交给 app 处理（多客机时带 peer 标识）
      if (this.game.app && this.game.app.onRoomMessage) this.game.app.onRoomMessage(m, peer);
    }
  }

  onCmd(peer, m) {
    const g = this.game, s = g.ships[peer.idx];
    if (!s) return;
    if (m.c === 'repair') {
      if (!s.alive || s.sinking) return;
      if (g.time - peer.repairT < 2.0) return;
      const ok = g.repairShipCells(s, 1) > 0;
      if (ok) { peer.repairT = g.time; s._repairCd = 2.2; }
      peer.session.send({ t: 'ev', k: 'repair', ok });
      return;
    }
    const b = s.blocks.find(x => x.id === m.b);
    if (!b) return;
    if (m.c === 'air') {
      // 客机请求进入舰载机操控：由主机在升降平台生成（手动驾驶）
      const f = g.air ? g.air.fighterForBlock(b) : null;
      let ok = false, reason = '舰载机不可用';
      if (f && b.alive && !s.sinking) {
        const r = g.air.prepareForPlayer(f);
        ok = !!r.ok; reason = r.reason || '';
      }
      peer.session.send({ t: 'ev', k: 'air', ok, reason, b: b.id });
      return;
    }
    if (!b.alive) return;
    if (m.c === 'airrec') {
      const f = g.air ? g.air.fighterForBlock(b) : null;
      if (f) {
        f.cmd.mg = false;
        if (f.state === 'takeoff' && f.speed < 1.5) g.air.recover(f);
        else if (f.airborne) {
          f.auto = true; f.cmd.thr = Math.max(f.cmd.thr, 0.7); f.sub = 'toBase'; f.phase = 'approach'; f.runT = 0;
          f.cmd.yaw = 0; f.cmd.pitch = 0;
        }
      }
      return;
    }
    if (m.c === 'bomb') {
      const f = g.air ? g.air.fighterForBlock(b) : null;
      if (f && f.state === 'fly') g.air.dropBomb(f);
      return;
    }
    if (m.c === 'ftgt') {
      const f = g.air ? g.air.fighterForBlock(b) : null;
      const t = g.ships.find(x => x.id === m.id && x.team !== s.team) || null;
      if (f && t) g.air.setTarget(f, t);
      return;
    }
    if (m.c === 'auto') {
      // 联机对局已禁用自动攻击开关（仅防御系统自动）；指令通道保留但不再改动进攻武器
      return;
    }
    if (m.c === 'torp') {
      if (b.type !== 'torpedo') return;
      g.spawnTorpedo(s, b, clamp(m.yaw || 0, -0.42, 0.42));
    } else if (m.c === 'depth') {
      if (b.type !== 'depth') return;
      g.spawnDepth(s, b);
    } else if (m.c === 'vls' || m.c === 'sam') {
      let target = null;
      if (m.kind === 'ship') target = g.ships.find(x => x.id === m.id) || null;
      else {
        const wid = m.id >= 1e6 ? m.id - 1e6 : m.id;
        target = g.weapons.list.find(w => !w.dead && w.id === wid && w.kind !== 'shell') || null;
      }
      if (!target) return;
      if (target.isWarship) { if (target.status !== 'ok' || target.sinking || target.team === s.team) return; }
      else if (target.dead || target.team === s.team) return;
      launchMissile(g, s, b, target, { cruiseAlt: b.type === 'vls' ? 16 : 18 });
    }
  }

  // 每个固定模拟步：用各客机最近一次输入驱动各自战舰（与玩家操控走同一套物理/武器逻辑）
  controlGuest(s, dt, peer) {
    const g = this.game;
    if (!s || !s.alive || !peer) return;
    const now = performance.now() / 1000;
    const stale = (now - peer.inputT) > 0.8;
    const inp = peer.input;
    const fpOn = !stale && !!inp.f;
    g.applyPilotInput(s, stale ? EMPTY_KEYS : peer.inputKeys, fpOn, dt);
    // 手动旋转武器（舰炮/火箭/防空炮）：瞄准 + 开火状态；舰载机：把驾驶输入转发给主机侧战机
    let b = null;
    if (!stale && inp.f) b = s.blocks.find(x => x.id === inp.f) || null;
    if (b && b.type === 'fighter') {
      const f = g.air ? g.air.fighterForBlock(b) : null;
      if (f && !f.auto && (f.state === 'takeoff' || f.state === 'fly')) {
        f.cmd.yaw = clamp(inp.fy || 0, -1, 1);
        f.cmd.pitch = clamp(inp.fpi || 0, -0.5, 0.5);
        if (inp.ft != null) f.cmd.thr = clamp(inp.ft, 0, 1);
        f.cmd.mg = !!inp.fmg && f.state === 'fly';
      }
      this._releaseManual(s, peer);
      if (!s.sinking) updateAutoFire(g, s, dt, inp.f);
      return;
    }
    const manual = b && b.alive && (b.type === 'gun' || b.type === 'rocket' || b.type === 'aa');
    if (peer.guestFpId && (!manual || b.id !== peer.guestFpId)) this._releaseManual(s, peer);
    if (manual) {
      const gf = peer.guestFp || (peer.guestFp = { b: null, type: 'gun', rawYaw: 0, rawPitch: 0 });
      gf.b = b; gf.type = b.type;
      gf.rawYaw = inp.u || 0; gf.rawPitch = clamp(inp.v || 0, -0.35, 0.6);
      g.aimShipWeapon(s, gf);
      let gc = s.gunControl.get(b.id);
      if (!gc) { gc = { firing: false }; s.gunControl.set(b.id, gc); }
      gc.firing = !!inp.fire && b.ammo > 0;
      peer.guestFpId = b.id;
    }
    if (!s.sinking) updateAutoFire(g, s, dt, fpOn ? inp.f : null);
  }
  _releaseManual(s, peer) {
    if (!peer.guestFpId) return;
    const prev = s.blocks.find(x => x.id === peer.guestFpId);
    if (prev) { const gc = s.gunControl.get(prev.id); if (gc) gc.firing = false; }
    peer.guestFpId = 0; peer.guestFp = null;
  }

  // ---- 快照 ----
  _shipSnap(s, idx) {
    const blocks = s.blocks, n = blocks.length;
    const left = !!s._netLeft; // 中途离开房间的玩家：快照置为全员阵亡并隐藏
    let last = this._last[idx];
    if (!last || last.n !== n) {
      last = this._last[idx] = { n, am: new Array(n), hp: new Array(n), cd: new Array(n), sig: null };
    }
    const am = last.am, hp = last.hp, cd = last.cd, rot = [];
    // 用两个轻量校验值（滚动哈希 + 求和）判断每个字段是否变化，没变化就不必序列化/发送
    let al0 = 0, al1 = 0, am0 = 0, am1 = 0, hp0 = 0, hp1 = 0, cd0 = 0, cd1 = 0;
    for (let i = 0; i < n; i++) {
      const b = blocks[i];
      const al = (!left && b.alive) ? 1 : 0;
      const a = b.ammo | 0;
      const pv = Math.max(0, Math.min(100, Math.round(b.hp / Math.max(1, b.maxHp) * 100)));
      const cm = Math.round(b.cd * 50) | 0;
      am[i] = a; hp[i] = pv; cd[i] = cm / 50;
      al0 = (Math.imul(al0, 31) + al) | 0; al1 += al;
      am0 = (Math.imul(am0, 31) + a) | 0; am1 += a;
      hp0 = (Math.imul(hp0, 31) + pv) | 0; hp1 += pv;
      cd0 = (Math.imul(cd0, 31) + cm) | 0; cd1 += cm;
      if (al && b.meta && b.meta.rotary) {
        const c = s.ctrl(b);
        rot.push([i, r3(c.yaw), r3(c.pitch)]);
      }
    }
    const prev = last.sig;
    const ch = (j) => !prev || prev[j] !== (j === 0 ? al0 : j === 2 ? am0 : j === 4 ? hp0 : cd0)
      || prev[j + 1] !== (j === 0 ? al1 : j === 2 ? am1 : j === 4 ? hp1 : cd1);
    const code = (left || s.status === 'dead') ? 2 : (s.sinking ? 1 : 0);
    const o = {
      p: [
        r2(s.x), r2(s.z), r3(s.heading), r2(s.speed), r3(s.turnRate), r2(s.throttle), r2(s.steer),
        r3(s.roll), r3(s.pitch), r2(s.extraCells), code,
        r2(s.sunkTimer || 0), r2(s.sunkBase || 0), Math.sign(s.sunkRoll || 0),
        r3(s.sunkPitch || 0), r3(s.floatSubmerged ? s.floatSubmerged() : 0), r3(s.floodRatio()),
        left ? 1 : 0
      ],
      r: rot
    };
    if (ch(0)) {
      // 方块存活位图：只在有方块损毁/修复时发送（完整字符串，客机按位恢复）
      let al = '';
      for (let i = 0; i < n; i++) al += (!left && blocks[i].alive) ? '1' : '0';
      o.al = al;
    }
    if (ch(2)) o.am = am;
    if (ch(4)) o.hp = hp;
    if (ch(6)) o.cd = cd;
    const sig = [al0, al1, am0, am1, hp0, hp1, cd0, cd1];
    return { o, commit: () => { last.sig = sig; } };
  }
  _airSnap() {
    const g = this.game, out = [];
    if (!g.air) return out;
    const ships = g.ships;
    for (const f of g.air.list) {
      if (f.dead) continue;
      const si = ships.indexOf(f.ship);
      if (si < 0 || ships[si]._netLeft) continue;
      out.push([si, f.b.id, AIR_CODE[f.state] ?? 0, r2(f.pos.x), r2(f.pos.y), r2(f.pos.z), r3(f.heading), r3(f.pitch), r3(f.roll), r2(f.speed || 0), f.bombs | 0]);
    }
    return out;
  }

  tick(dt, now) {
    if (this.dead) return;
    const t = now / 1000;
    if (t - this.pingT >= 0.8) {
      this.pingT = t;
      for (const p of this.peers) if (!p.gone && p.session.open) p.session.send({ t: 'ping', ts: now });
    }
    this.acc += dt;
    if (this.acc < SNAP_DT) return;
    let sent = 0;
    while (this.acc >= SNAP_DT && sent < 2) {
      this.acc -= SNAP_DT; sent++;
      this.sendSnapshot();
    }
    if (this.acc > 0.2) this.acc = 0;
  }
  // 发送队列积压保护：公网/中继带宽不足时若继续塞快照，只会在通道里越积越慢（输入延迟飙升）。
  // 只要有一个客机的发送缓冲超过阈值，就整体跳过这一帧（且不提交差值状态，下一帧自动带上累计变化）。
  _congested() {
    for (const p of this.peers) {
      if (p.gone || !p.session || !p.session.open) continue;
      if ((p.session.bufferedAmount || 0) > 48000) return true;
    }
    return false;
  }
  sendSnapshot() {
    const g = this.game;
    if (!g.ships || !g.ships.length) return;
    if (this._congested()) return;
    const snaps = [];
    for (let i = 0; i < g.ships.length; i++) snaps.push(this._shipSnap(g.ships[i], i));
    const base = { t: 's', ts: r3(g.time), s: snaps.map(r => r.o), w: g.weapons.captureNet() };
    const air = this._airSnap();
    if (air.length || this._hadAir) base.air = air;
    const fx = this.fxQ.length ? this.fxQ : null;
    if (fx) base.fx = fx;
    let text = null, bytes = null;
    let anySent = false;
    for (const peer of this.peers) {
      if (peer.gone || !peer.session || !peer.session.open) continue;
      // 每个客机收到的是同一份世界快照：只序列化/编码一次，再复用
      if (peer.session.sendText) {
        if (text === null) {
          text = JSON.stringify(base);
          if (text.length > SMALL_CHARS && ENC) bytes = ENC.encode(text);
        }
        if (peer.session.sendText(text, bytes)) anySent = true;
      } else if (peer.session.send(base)) anySent = true;
    }
    if (anySent) {
      if (air.length || this._hadAir) this._hadAir = air.length > 0;
      if (fx) this.fxQ = [];
      for (const r of snaps) r.commit();
    } else if (this.fxQ.length > 56) {
      this.fxQ = this.fxQ.slice(-56);
    }
  }

  // 拦截/损管等事件与结算
  noteIntercept(byTeam) {
    for (const p of this.peers) {
      if (!p.gone && p.session.open) p.session.send({ t: 'ev', k: 'int', by: byTeam });
    }
  }
  // 结算：按各客机所在队伍分别告知胜负（winTeam = 获胜队伍编号；<0 表示同归于尽）
  sendEnd(winTeam, time) {
    for (const p of this.peers) {
      if (p.gone || !p.session.open) continue;
      const win = winTeam >= 0 && p.team === winTeam;
      const reason = win ? `你的队伍（${teamName(p.team)}）获胜`
        : (winTeam >= 0 ? `${teamName(winTeam)}获胜 · 你的队伍已被击沉` : '所有战舰均已沉没');
      p.session.send({
        t: 'end', win, reason,
        stats: { kills: win ? 0 : 1, lost: win ? 1 : 0, time: time || 0 },
      });
    }
  }
  dispose(keep = false) {
    if (this.dead) return;
    this.dead = true;
    this._restoreFx();
    if (keep) {
      // 房间连续对局：保留连接，解绑旧处理器（由 app 的结算屏接管）
      for (const p of this.peers) {
        if (p.session) { p.session.onmessage = null; p.session.onclose = null; }
      }
      return;
    }
    for (const p of this.peers) {
      if (p.gone) continue;
      try { p.session.send({ t: 'bye' }); } catch (e) { }
      try { p.session.close(160); } catch (e) { }
      p.gone = true;
    }
  }
}

// ================= 客机端 =================
export class NetGuest {
  // selfIdx：本端战舰在 game.ships 中的下标（与 roster 顺序一致）
  constructor(game, session, selfIdx = 0) {
    this.game = game; this.session = session;
    this.selfIdx = selfIdx || 0;
    this.dead = false; this.rtt = 0;
    this.kf = [];
    this.delay = 0.09;
    this._jitter = 0.015;   // 快照到达间隔抖动的滑动平均（秒）
    this._lastArr = 0;      // 上一帧快照到达时间（performance.now ms）
    this.pingT = -9;
    this.inAcc = 0; this.lastSig = ''; this.contactT = 0;
    this._synced = false;
    this._prevStat = [];
    session.onmessage = (m) => { if (!this.dead) this.onMsg(m); };
    session.onclose = () => { if (!this.dead && !this.game.ended) this.game.handlePeerLeft(); };
  }

  onMsg(m) {
    const g = this.game;
    if (m.t === 's') {
      const nowMs = performance.now();
      this._noteArrival(nowMs);
      this.applySnap(m, nowMs / 1000);
    } else if (m.t === 'ping') {
      this.session.send({ t: 'pong', ts: m.ts });
    } else if (m.t === 'pong') {
      this.rtt = Math.max(0, performance.now() - m.ts);
    } else if (m.t === 'ev') {
      if (m.k === 'repair') {
        if (m.ok) { g.stats.repairs++; g.toast('损管：已修复 1 个方块并排出部分进水', 'good', 1500); }
        else g.toast('没有可修复的方块', '', 1200);
      } else if (m.k === 'int') {
        if (m.by === g.player.team) { g.stats.intercepted++; g.toast('近防系统拦截成功', 'good', 1600); }
      } else if (m.k === 'air') {
        const b = g.player.blocks.find(x => x.id === m.b);
        const f = b && g.air ? g.air.fighterForBlock(b) : null;
        if (m.ok) {
          if (f) { f.state = 'takeoff'; f.auto = false; f.cmd.thr = 0; f.mesh.visible = true; }
          g.toast('舰载机已在升降平台生成：按住 W 加速滑跑起飞', 'good', 2400);
        } else if (m.reason) g.toast(`无法起飞：${m.reason}`, 'warn', 2600);
        if (g.fp && g.fp.type === 'fighter') g._refreshFighterHelp();
      } else if (m.k === 'left') {
        // 服务器权威对局中有玩家退出/掉线：通知 app 更新大厅/房间名单（对局本身由权威服务器继续）
        if (g.app && g.app.onBattlePeerLeft) g.app.onBattlePeerLeft(m.id);
      }
    } else if (m.t === 'end') {
      g.finishFromNet(!!m.win, m.reason || '', m.stats || {});
    } else if (m.t === 'bye') {
      g.handlePeerLeft();
    } else if (m.t === 'room' || m.t === 'go' || m.t === 'sd' || m.t === 'back' || m.t === 'rdy') {
      // 战斗/结算期间房间状态消息（结算阶段、新一局开局、房主回大厅等）交给 app
      if (g.app && g.app.onRoomMessage) g.app.onRoomMessage(m, null);
    }
  }

  // 客机 -> 主机：输入状态（按键 / 手动武器 / 瞄准角 / 开火 / 舰载机驾驶）
  _buildInput() {
    const g = this.game, f = g.fp;
    const keys = [];
    for (const k in g.keys) if (g.keys[k]) keys.push(k);
    let fire = 0;
    if (f) { const gc = g.player.gunControl.get(f.b.id); if (gc && gc.firing) fire = 1; }
    const msg = {
      t: 'in', k: keys,
      f: f ? f.b.id : 0,
      u: f ? r3(f.rawYaw ?? 0) : 0,
      v: f ? r3(f.rawPitch ?? 0) : 0,
      fire
    };
    if (f && f.type === 'fighter' && f.fighter) {
      const fc = f.fighter;
      msg.fy = r3(fc.cmd.yaw || 0); msg.fpi = r3(fc.cmd.pitch || 0); msg.ft = r3(fc.cmd.thr || 0); msg.fmg = fc.cmd.mg ? 1 : 0;
    }
    return msg;
  }
  flushInput() { if (!this.dead) this.session.send(this._buildInput()); }
  sendInput(now, dt) {
    if (this.dead) return;
    this.inAcc += dt;
    const f = this.game.fp;
    const aiming = !!(f && (f.type === 'gun' || f.type === 'rocket' || f.type === 'aa' || f.type === 'fighter'));
    const msg = this._buildInput();
    const sig = msg.k.join(',') + '|' + msg.f + '|' + msg.fire;
    const instant = sig !== this.lastSig;
    const interval = aiming ? 0.033 : 0.09;
    if (!instant && this.inAcc < interval) return;
    this.inAcc = 0; this.lastSig = sig;
    this.session.send(msg);
  }

  // 统计快照到达抖动（只统计正常间隔，忽略暂停/卡顿后的长间隔）
  _noteArrival(nowMs) {
    if (this._lastArr) {
      const gap = (nowMs - this._lastArr) / 1000;
      if (gap > 0.005 && gap < 0.4) {
        const dev = Math.min(0.15, Math.abs(gap - SNAP_DT));
        this._jitter += (dev - this._jitter) * 0.12;
        if (this._jitter < 0.002) this._jitter = 0.002;
      }
    }
    this._lastArr = nowMs;
  }

  applySnap(m, t) {
    const g = this.game;
    if (!this._synced) { this._synced = true; g.time = m.ts || 0; }
    const ships = g.ships;
    const n = Math.min(ships.length, m.s ? m.s.length : 0);
    for (let i = 0; i < n; i++) {
      const s = ships[i], d = m.s[i];
      if (s && d) this._applyShip(s, d, i, t);
    }
    g.weapons.netApply(m.w || [], t, g.player ? g.player.team : 0);
    if (m.air !== undefined) this.applyAir(m.air);
    if (m.fx && m.fx.length) this._replayFx(m.fx);
  }

  _applyShip(s, d, idx, t) {
    const p = d.p;
    let kf = this.kf[idx];
    if (!kf) kf = this.kf[idx] = { prev: null, cur: null };
    const cur = {
      t, x: p[0], z: p[1], heading: p[2], speed: p[3], turnRate: p[4],
      roll: p[7], pitch: p[8], extraCells: p[9]
    };
    if (!kf.cur) { kf.cur = cur; kf.prev = null; }
    else { kf.prev = kf.cur; kf.cur = cur; }

    const code = p[10];
    const left = p[17] === 1;
    const prevSt = this._prevStat[idx];
    const newSt = (code === 2 || left) ? 'dead' : (code === 1 ? 'sinking' : 'ok');
    s.status = newSt; s.alive = newSt !== 'dead'; s.sinking = code === 1 && !left;
    s.speed = p[3]; s.turnRate = p[4]; s.throttle = p[5] ?? 0; s.steer = p[6] ?? 0;
    s.extraCells = p[9];
    s.sunkTimer = p[11] || 0; s.sunkBase = p[12] || 0;
    s.sunkRoll = p[13] === 0 ? 1 : p[13]; s.sunkPitch = p[14] || 0;
    s._netFlood = p[16] ?? 0;
    if (s.group) s.group.visible = !left;

    // 方块存活 / 弹药 / 结构值 / 冷却
    if (d.al) {
      let lost = 0;
      const blocks = s.blocks, n = Math.min(blocks.length, d.al.length);
      for (let i = 0; i < n; i++) {
        const alive = d.al.charCodeAt(i) === 49;
        if (!alive) lost++;
        s.setNetAlive(blocks[i], alive);
      }
      s.lostCells = lost;
    }
    if (d.am) for (let i = 0; i < d.am.length && i < s.blocks.length; i++) s.blocks[i].ammo = d.am[i];
    if (d.hp) for (let i = 0; i < d.hp.length && i < s.blocks.length; i++) { const b = s.blocks[i]; b.hp = b.maxHp * d.hp[i] / 100; }
    if (d.cd) for (let i = 0; i < d.cd.length && i < s.blocks.length; i++) s.blocks[i].cd = d.cd[i];
    if (d.r) {
      for (const [i, yaw, pitch] of d.r) {
        const b = s.blocks[i]; if (!b || !b.alive) continue;
        const c = s.ctrl(b); c.yaw = c.wantYaw = yaw; c.pitch = c.wantPitch = pitch;
        if (b.meta.turret) b.meta.turret.rotation.y = yaw;
        if (b.meta.pivot) b.meta.pivot.rotation.z = pitch;
      }
    }

    // 状态变化提示（沉没 / 击沉）
    if (newSt !== prevSt && prevSt) {
      const gm = this.game, mine = gm.player && s.team === gm.player.team;
      if (newSt === 'sinking') {
        if (s === gm.player) gm.toast('你的战舰正在沉没……', 'bad', 4000);
        else gm.toast(`${s.name} 正在沉没！`, mine ? 'warn' : 'good', 3000);
      } else if (newSt === 'dead' && !left && s !== gm.player) {
        gm.toast(`${s.name} 已被击沉！`, mine ? 'warn' : 'good', 2600);
      } else if (newSt === 'dead' && s === gm.player && prevSt !== 'dead') {
        // 客机本舰沉没：若队友仍在作战则进入观战
        gm.enterSpectate();
      }
    }
    this._prevStat[idx] = newSt;
  }

  // 舰载机快照：客机本地只维护「幽灵」战机（不改写主机权威状态）
  applyAir(list) {
    const g = this.game, ships = g.ships;
    if (!g.air) return;
    const seen = new Set();
    for (const a of (list || [])) {
      const [si, bid, sc, x, y, z, h, p, r, sp, bombs] = a;
      const s = ships[si]; if (!s) continue;
      let f = g.air.list.find(x => x.ship === s && x.b.id === bid && !x.dead);
      if (!f) {
        const blk = s.blocks.find(b => b.id === bid);
        if (!blk) continue;
        try { f = new Fighter(g.air, s, blk); g.air.list.push(f); } catch (e) { continue; }
      }
      seen.add(f);
      f.state = AIR_ST[sc] || 'ready';
      f.pos.set(x, y, z); f.heading = h; f.pitch = p; f.roll = r; f.speed = sp || 0;
      if (bombs != null) f.bombs = bombs;
      const vis = f.state !== 'ready' && f.state !== 'crashed';
      f.mesh.visible = vis;
      if (vis) g.air._syncMesh(f, 0);
    }
    for (const f of g.air.list) {
      if (f.dead || seen.has(f)) continue;
      if (f.state !== 'ready') { f.state = 'ready'; f.pitch = 0; f.roll = 0; f.speed = 0; }
      f.mesh.visible = false;
    }
  }

  _replayFx(list) {
    const g = this.game;
    for (const item of list) {
      const [kind, name, args] = item;
      const obj = kind === 'e' ? g.effects : g.sfx;
      const fn = obj && obj[name];
      if (typeof fn !== 'function') continue;
      const a = [];
      for (const v of args) {
        if (Array.isArray(v)) a.push(new THREE.Vector3(v[0], v[1], v[2]));
        else a.push(v);
      }
      try { fn.apply(obj, a); } catch (e) { }
    }
  }

  // 每个渲染帧：插值所有战舰位置/姿态 + 武器插值 + 刷新雷达接触
  frame(now, dt) {
    if (this.dead) return;
    const g = this.game, t = now / 1000;
    if (t - this.pingT >= 1.0) { this.pingT = t; this.session.send({ t: 'ping', ts: now }); }
    // 自适应插值延迟：公网抖动大时缓冲更深（少追帧），网络平稳时逐步收回（低延迟）；逐步变化避免画面跳变
    const targetDelay = interpTargetDelay(this._jitter);
    if (this.delay !== targetDelay) {
      const delta = targetDelay - this.delay;
      const maxStep = dt * 0.15;
      this.delay += Math.abs(delta) <= maxStep ? delta : Math.sign(delta) * maxStep;
    }
    const rt = t - this.delay;
    const ships = g.ships;
    for (let i = 0; i < ships.length; i++) {
      const s = ships[i]; if (!s) continue;
      const kf = this.kf[i]; if (!kf || !kf.cur) continue;
      const c = kf.cur, p = kf.prev;
      let x = c.x, z = c.z, heading = c.heading, roll = c.roll, pitch = c.pitch, ex = c.extraCells;
      if (p && c.t > p.t) {
        const seg = c.t - p.t;
        const u = (rt - p.t) / seg;
        if (u <= 1) {
          const w = Math.max(0, u);
          x = p.x + (c.x - p.x) * w; z = p.z + (c.z - p.z) * w;
          heading = p.heading + angDiff(p.heading, c.heading) * w;
          roll = p.roll + (c.roll - p.roll) * w; pitch = p.pitch + (c.pitch - p.pitch) * w;
          ex = p.extraCells + (c.extraCells - p.extraCells) * w;
        } else {
          // 已越过最新关键帧（网络抖动或短时丢包）：从最新关键帧按速度/转向短时外推，保持运动连贯不冻结
          const dtt = Math.min(0.25, rt - c.t);
          x = c.x + Math.cos(c.heading) * c.speed * dtt;
          z = c.z - Math.sin(c.heading) * c.speed * dtt;
          heading = c.heading + c.turnRate * dtt;
          roll = c.roll; pitch = c.pitch; ex = c.extraCells;
        }
      } else if (rt > c.t) {
        // 只有一个关键帧时按速度短时外推
        const dtt = Math.min(0.25, rt - c.t);
        x = c.x + Math.cos(c.heading) * c.speed * dtt;
        z = c.z - Math.sin(c.heading) * c.speed * dtt;
        heading = c.heading + c.turnRate * dtt;
      }
      s.x = x; s.z = z; s.heading = heading; s.roll = roll; s.pitch = pitch; s.extraCells = Math.max(0, ex);
    }
    // 舰载机幽灵列表随方块存活状态维护（修复/损毁后增减）
    if (g.air && g.air.sync) {
      try { g.air.sync(); } catch (e) { }
    }
    g.weapons.netRender(rt);
    this.contactT -= dt;
    if (this.contactT <= 0) { this.contactT = 0.12; g.refreshContacts(); }
  }

  cmd(obj) {
    if (this.dead) return false;
    obj.t = 'c';
    return this.session.send(obj);
  }
  dispose(keep = false) {
    if (this.dead) return;
    this.dead = true;
    if (keep) {
      if (this.session) { this.session.onmessage = null; this.session.onclose = null; }
      return;
    }
    try { this.session.send({ t: 'bye' }); } catch (e) { }
    this.session.close(120);
  }
}
