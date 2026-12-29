// 联机信令客户端：对接 server.py 的房间接口（房间列表 / 4 位房间码 / WebRTC 握手信令长轮询）
// 对局数据走 WebRTC 数据通道（主机权威星型拓扑），服务器只负责撮合连接。
export class Signal {
  constructor(base = '') {
    this.base = base;
    this._gen = 0;
    this._ctl = null;
  }
  async _req(path, opts = {}) {
    const r = await fetch(this.base + path, {
      cache: 'no-store',
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    let j = null;
    try { j = await r.json(); } catch (e) { }
    if (!j) throw new Error('联机服务器响应异常');
    return j;
  }
  // 探活：返回详细结果（url / reason），便于界面告诉用户为什么连不上服务器
  async probe() {
    let url = '/api/ping';
    try { url = new URL(this.base + '/api/ping', location.href).href; } catch (e) { }
    let r;
    try { r = await fetch(url, { cache: 'no-store' }); }
    catch (e) { return { ok: false, url, reason: '网络错误：' + (e && e.message ? e.message : '无法连接') }; }
    let j = null;
    try { j = await r.json(); } catch (e) { }
    if (!r.ok) {
      let extra = '';
      if (r.status === 404) extra = '（该端口没有联机接口：多半是 python -m http.server / 编辑器预览等普通静态服务器占着，而不是 server.py；请关闭它，或改用 python server.py --port 8766 并打开打印的新地址）';
      else if (r.status === 501) extra = '（该静态服务器不支持 POST 接口，请用 python server.py 启动）';
      return { ok: false, url, reason: 'HTTP ' + r.status + extra };
    }
    if (!j || !j.ok || j.app !== 'iron-sea-signal') return { ok: false, url, reason: '返回内容不是联机服务器（该地址可能被其它网页服务占用）' };
    const a = (j.authority && typeof j.authority === 'object') ? j.authority : null;
    return {
      ok: true, url, app: j.app, version: j.version, public: j.public || '', lan: Array.isArray(j.lan) ? j.lan : [],
      authority: a ? { ok: !!a.ok, port: a.port || null, url: a.url || null } : null,
    };
  }
  // 拉取服务器下发的 ICE 配置（公网 STUN / 可选 TURN）与公网地址
  async ice() {
    try {
      const j = await this._req('/api/ice');
      if (j && j.ok) {
        return {
          ok: true,
          iceServers: Array.isArray(j.iceServers) ? j.iceServers : [],
          public: j.public || '',
          lan: Array.isArray(j.lan) ? j.lan : [],
        };
      }
    } catch (e) { }
    return { ok: false, iceServers: [], public: '', lan: [] };
  }
  // 服务器中继 WebSocket 地址（http→ws / https→wss；base 为空表示与页面同源）
  relayUrl(code, cid, role, target) {
    let base = this.base;
    if (!base) {
      if (location.protocol === 'file:') return null;
      base = location.origin;
    }
    if (!/^https?:/i.test(base)) return null;
    const ws = base.replace(/^http/i, 'ws').replace(/\/+$/, '');
    let u = `${ws}/ws/relay?code=${encodeURIComponent(code)}&cid=${encodeURIComponent(cid)}&role=${encodeURIComponent(role)}`;
    if (role === 'host') u += `&target=${encodeURIComponent(target || '')}`;
    return u;
  }
  async ping() {
    try { const p = await this.probe(); return !!p.ok; } catch (e) { return false; }
  }
  async listRooms() {
    try { const j = await this._req('/api/rooms'); return (j && j.rooms) || []; } catch (e) { return []; }
  }
  async createRoom(cid, name) {
    return this._req('/api/rooms', { method: 'POST', body: JSON.stringify({ cid, name }) });
  }
  async joinRoom(code, cid, name) {
    return this._req('/api/rooms/' + encodeURIComponent(code) + '/join', { method: 'POST', body: JSON.stringify({ cid, name }) });
  }
  // 离开房间（页面关闭时用 sendBeacon 也能送达）
  leaveRoom(code, cid) {
    if (!code || !cid) return;
    try {
      const url = this.base + '/api/rooms/' + encodeURIComponent(code) + '/leave';
      const body = JSON.stringify({ cid });
      if (navigator.sendBeacon) navigator.sendBeacon(url, body);
      else fetch(url, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } });
    } catch (e) { }
  }
  async signal(code, from, to, data) {
    return this._req('/api/rooms/' + encodeURIComponent(code) + '/signal', { method: 'POST', body: JSON.stringify({ from, to, data }) });
  }
  // 长轮询：收到房间事件（join/leave/sig/closed）回调；onClosed 表示房间解散/自身被移出
  startPoll(code, cid, since, handlers) {
    this.stopPoll();
    const gen = ++this._gen;
    const ctl = new AbortController();
    this._ctl = ctl;
    let seq = since || 0;
    const loop = async () => {
      while (gen === this._gen && !ctl.signal.aborted) {
        let j = null;
        try {
          const url = `${this.base}/api/rooms/${encodeURIComponent(code)}/poll?cid=${encodeURIComponent(cid)}&since=${seq}&timeout=12`;
          const r = await fetch(url, { cache: 'no-store', signal: ctl.signal });
          j = await r.json();
        } catch (e) {
          if (ctl.signal.aborted || gen !== this._gen) return;
          await new Promise(res => setTimeout(res, 1000));
          continue;
        }
        if (gen !== this._gen) return;
        if (!j) continue;
        if (j.closed || j.notFound || (j.ok === false && j.error === 'not_in_room')) {
          if (handlers && handlers.onClosed) handlers.onClosed(j);
          return;
        }
        if (j.seq != null && j.seq > seq) seq = j.seq;
        for (const ev of (j.events || [])) {
          if (gen !== this._gen) return;
          try { handlers && handlers.onEvent && handlers.onEvent(ev); } catch (e) { console.error('[signal]', e); }
        }
      }
    };
    loop();
  }
  stopPoll() {
    this._gen++;
    try { if (this._ctl) this._ctl.abort(); } catch (e) { }
    this._ctl = null;
  }
}
