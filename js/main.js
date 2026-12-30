// 应用入口：屏幕切换、菜单、对战配置、存档、结果结算
import { Sfx } from './naval.js?v=0.1.3';
import { Builder } from './builder.js?v=0.1.3';
import { Battle } from './game.js?v=0.1.3';
import { fullStats, ShipData } from './shipdata.js?v=0.1.3';
import { makeTemplate, makeShip, autoDesignShip, DESIGN_ARCHETYPES, PLAYER_TEMPLATES, AI_NAMES, TIERS } from './designs.js?v=0.1.3';
import * as store from './store.js?v=0.1.3';
import { createOfferPeer, acceptOfferPeer, RelayChannel, WsSession, DEFAULT_ICE_SERVERS } from './net.js?v=0.1.3';
import { Signal } from './signal.js?v=0.1.3';
import { MIN_TEAMS, MAX_TEAMS, MAX_PLAYERS, teamInfo, teamName, teamColor } from './teams.js?v=0.1.3';

const $ = id => document.getElementById(id);
const lanServerExample = () => '192.168.x.x:8765';
const RELAY_WAIT_MS = 4000; // 点对点直连等待上限（毫秒），超时自动切换服务器中继

const app = {
  sfx: new Sfx(),
  shipData: null,
  state: 'menu',
  builder: null,
  battle: null,
  ais: [],
  lastConfig: null,
  sfxReady: false,
  lan: null,
  room: null,
  _resultRoom: null,
  lanApi: null,
  lanNick: '',

  init() {
    // 构建版本标识：任何界面底部都能看到，便于确认浏览器加载的是最新脚本
    this.version = 'v0.1.3';
    if (!document.getElementById('build-tag')) {
      const tag = document.createElement('div');
      tag.id = 'build-tag'; tag.textContent = `Iron Sea · 钢铁怒海 ${this.version} · 真实海战`;
      document.body.appendChild(tag);
    }
    console.log('[Iron Sea] 构建版本', this.version);

    // 音效需要用户手势才能启动
    const kick = () => { if (!this.sfxReady) { this.sfx.init(); this.sfxReady = true; } this.sfx.resume(); };
    window.addEventListener('pointerdown', kick, { passive: true });
    window.addEventListener('keydown', kick, { passive: true });

    // 载入上次的船或默认模板
    let sd = store.getCurrent();
    if (!sd || !sd.blocks.length) sd = makeTemplate(3);
    if (!sd.meta?.name) sd.meta = { ...(sd.meta || {}), name: '初航号' };
    this.shipData = sd;

    this.bindMenu();
    this.bindPauseMenu();
    this.bindSetup();
    this.bindResult();
    // 邀请链接参数：?room=ABCD（打开联机弹窗并自动加入房间）；?srv=服务器地址（可选，用自己的本地页面联机时用）
    this._autoRoom = '';
    try {
      const qp = new URLSearchParams(location.search);
      const srvQ = qp.get('srv');
      if (srvQ) { const nb = this.lanNormServer(srvQ); if (nb) { try { localStorage.setItem('boat-lan-server', nb); } catch (e) { } } }
      const rm = String(qp.get('room') || '').trim().toUpperCase();
      if (/^[A-Z0-9]{4}$/.test(rm)) this._autoRoom = rm;
    } catch (e) { }
    this.lanApi = new Signal(this.lanServerSaved());
    try { this.lanNick = localStorage.getItem('boat-lan-nick') || ''; } catch (e) { this.lanNick = ''; }
    if (!this.lanNick) this.lanNick = '指挥官' + Math.floor(100 + Math.random() * 900);
    this.bindLan();
    this.updateMenu();
    this.showScreen('menu');
    if (this._autoRoom) this.openLan();
    window.addEventListener('beforeunload', () => {
      const room = this.room;
      if (room) { try { this.lanApi.leaveRoom(room.code, room.myId); } catch (e) { } }
    });
  },

  // 战斗暂停菜单（只绑定一次，操作 app.battle）
  bindPauseMenu() {
    const drop = () => { this.leaveRoom(); if (this.battle) { this.battle.dispose(); this.battle = null; } };
    $('btn-resume').addEventListener('click', () => { if (this.battle) { this.battle.togglePause(false); this.sfx.click(); } });
    $('btn-to-builder').addEventListener('click', () => { drop(); this.gotoBuilder(); this.sfx.click(); });
    $('btn-abandon').addEventListener('click', () => { drop(); this.ais = []; this.updateMenu(); this.showScreen('menu'); this.sfx.click(); });
  },

  showScreen(name) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    const el = $('screen-' + name);
    if (el) el.classList.add('active');
    this.state = name;
    document.body.classList.remove('mode-fp', 'mode-tactical');
    // 战斗界面用 HUD 顶部自带的版本标签，避免底部标签压到武器栏
    const tag = document.getElementById('build-tag');
    if (tag) tag.style.display = name === 'battle' ? 'none' : '';
  },

  // ---------- 主菜单 ----------
  bindMenu() {
    $('btn-goto-builder').addEventListener('click', () => this.gotoBuilder());
    $('btn-goto-setup').addEventListener('click', () => this.gotoSetup());
    $('btn-quick-battle').addEventListener('click', () => this.quickBattle());
    $('btn-saves-export-all').addEventListener('click', () => this.doExportSaves(null));
    $('saves-import-btn').addEventListener('click', () => { this.sfx.click(); const f = $('saves-import-file'); if (f) { f.value = ''; f.click(); } });
    $('saves-import-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0]; e.target.value = '';
      if (!file) return;
      const r = await this.readSavesFile(file);
      if (!r.ok) { this.savesMsg(r.error, 'bad'); return; }
      this.savesMsg(r.msg, 'good'); this.sfx.click();
    });
  },

  updateMenu() {
    const st = fullStats(this.shipData);
    const meta = this.shipData.meta || {};
    const knots = st.speed * 1.944;
    const weapons = this.shipData.blocks.filter(b => /^(torpedo|gun|ciws|vls|radar|sam|rocket|depth|aa|fighter)$/.test(b.type)).length;
    const aviation = this.shipData.blocks.filter(b => /^(elevator|arrestor)$/.test(b.type)).length;
    const totalAmmo = this.shipData.blocks.reduce((s, b) => s + (b.ammo && b.type !== 'radar' ? (b.ammo[b.type] || 0) : 0), 0);
    $('menu-ship-info').innerHTML = st.count ? `
      <div>舰名：<b>${meta.name || '我的战舰'}</b></div>
      <div>方块：<b>${st.count}</b></div>
      <div>重量：<b>${st.weight.toFixed(0)} t</b></div>
      <div>吃水：<b>${st.draft.toFixed(1)} m</b>${st.sunk ? '（会沉没！）' : ''}</div>
      <div>速度：<b>${knots.toFixed(0)} 节</b></div>
      <div>灵活度：<b>${st.turnDeg.toFixed(0)}°/s</b></div>
      <div>武器方块：<b>${weapons}</b>（弹药共 <b>${totalAmmo}</b> 发）</div>
      ${aviation ? `<div>航空设施：<b>${aviation}</b>（升降平台 / 阻拦索）</div>` : ''}
      <div><button class="btn btn-sm" id="btn-menu-edit">修改这艘船</button></div>
    ` : '<div>还没有战舰，点击「进入船坞」开始建造。</div>';
    const be = $('btn-menu-edit');
    if (be) be.addEventListener('click', () => this.gotoBuilder());

    const saves = store.listSaves();
    const box = $('menu-saves');
    if (!saves.length) { box.innerHTML = '<div class="empty-tip">暂无存档。在船坞中点击「保存」即可保存当前战舰。</div>'; return; }
    box.innerHTML = '';
    for (const s of saves) {
      const row = document.createElement('div'); row.className = 'save-item';
      const d = new Date(s.time);
      row.innerHTML = `<div><div class="save-name">${this.esc(s.name)}</div><div class="save-meta">${s.blocks} 方块 · ${s.stats ? Math.round(s.stats.weight) + 't' : ''} · ${d.toLocaleDateString()} ${d.toLocaleTimeString().slice(0, 5)}</div></div>
        <div class="save-btns"><button class="btn btn-sm" data-act="export" title="把这个存档导出为 JSON 文件，可在别的打开地址/电脑或好友那里导入">导出</button><button class="btn btn-sm" data-act="load">装填</button><button class="btn btn-sm" data-act="del">删除</button></div>`;
      row.querySelector('[data-act=export]').addEventListener('click', () => { this.doExportSaves([s.name]); });
      row.querySelector('[data-act=load]').addEventListener('click', () => {
        const sd = store.loadSave(s.name);
        if (!sd) return;
        this.shipData = sd;
        store.setCurrent(sd);
        this.updateMenu();
        this.builderToast(`已装填存档「${s.name}」`);
      });
      row.querySelector('[data-act=del]').addEventListener('click', () => {
        store.deleteSave(s.name);
        this.updateMenu();
      });
      box.appendChild(row);
    }
  },

  // ---------- 船坞 ----------
  gotoBuilder() {
    this.showScreen('builder');
    if (!this.builder) this.builder = new Builder(this);
    this.builder.setShip(this.shipData);
    $('b-name').value = this.shipData.meta?.name || '我的战舰';
    $('b-save-name').value = '';
    this.builder.start();
  },
  onShipChanged(sd) {
    this.shipData = sd;
    store.setCurrent(sd);
    if (this.state === 'menu') this.updateMenu();
  },
  saveCurrentShip(name) {
    const sd = this.builder ? this.builder.sd : this.shipData;
    sd.meta = { ...(sd.meta || {}), name };
    if (!sd.blocks.length) { this.builderToast('船坞是空的，没有可保存的内容'); return; }
    const ok = store.saveShip(name, sd);
    store.setCurrent(sd);
    if (ok) { this.builderToast(`已保存「${name}」到本地存档`); this.sfx.click(); }
    else this.builderToast('保存失败：浏览器存储不可用');
  },
  builderToast(msg) {
    const el = $('b-toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(this._btoastT);
    this._btoastT = setTimeout(() => el.classList.remove('show'), 2200);
  },
  savesMsg(msg, cls = '') {
    const el = $('saves-msg'); if (!el) return;
    el.textContent = msg || ''; el.className = 'saves-msg' + (cls ? ' ' + cls : '');
    clearTimeout(this._savesMsgT);
    if (msg) this._savesMsgT = setTimeout(() => { if (el.textContent === msg) { el.textContent = ''; el.className = 'saves-msg'; } }, 4500);
  },
  // 导出船坞存档（names 为空 = 全部；否则只导出指定存档）为 JSON 文件
  doExportSaves(names) {
    const data = store.exportData(names);
    const keys = Object.keys(data.saves || {});
    if (!keys.length) { this.savesMsg('没有可导出的存档', 'bad'); return; }
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const tag = (names && names.length === 1) ? '-' + String(names[0]).replace(/[\\/:*?"<>|\s]+/g, '_') : '-全部';
    try {
      const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `钢铁怒海-船坞存档${tag}-${stamp}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      this.savesMsg(keys.length === 1 ? `已导出存档「${keys[0]}」` : `已导出全部 ${keys.length} 条存档`, 'good');
      this.sfx.click();
    } catch (e) {
      this.savesMsg('导出失败：' + (e && e.message ? e.message : e), 'bad');
    }
  },
  // 读取并导入一个存档 JSON 文件：写入本地存档 → 刷新界面，返回 { ok, msg, added, skipped, first, count }
  async readSavesFile(file) {
    let data;
    try { data = JSON.parse(await file.text()); }
    catch (e) { return { ok: false, error: '导入失败：文件不是有效的 JSON 存档' }; }
    const parsed = store.parseImport(data);
    const cnt = Object.keys(parsed).length;
    if (!cnt) return { ok: false, error: '导入失败：文件里没有可用的战舰存档（需要含 blocks 的 .json 存档）' };
    const res = store.importSaves(parsed);
    if (!res.ok) return { ok: false, error: '导入失败：写入浏览器本地存储失败（可能空间不足或被浏览器禁用）' };
    this.updateMenu();
    const first = res.added[0] || res.skipped[0] || null;
    const msg = res.added.length
      ? `已导入 ${res.added.length} 条存档${res.added.length === 1 ? '「' + res.added[0] + '」' : '：' + res.added.join('、')}${res.skipped.length ? '（跳过重复 ' + res.skipped.length + ' 条）' : ''}`
      : '存档已存在且内容相同，无需重复导入';
    return { ok: true, msg, added: res.added, skipped: res.skipped, first, count: cnt };
  },
  lanImportPick(toRoom) {
    const f = $('lan-import-file'); if (!f) return;
    this._lanImportTarget = toRoom ? 'room' : 'home';
    f.value = ''; f.click();
  },
  // LAN 弹窗内导入存档：导入后刷新出战战舰下拉并自动切到新导入的船
  async lanImportFile(file) {
    const target = this._lanImportTarget === 'room' ? 'room' : 'home';
    const r = await this.readSavesFile(file);
    const inRoom = target === 'room' && this.room && this.room.phase === 'lobby';
    const say = (msg, cls) => { if (inRoom) this.roomStatus(msg, cls); else this.lanStatus(msg, cls); };
    if (!r.ok) { say(r.error, 'bad'); return; }
    this.lanPopulateShips();
    if (r.added.length && (this.room ? inRoom : (this.lan && this.lan.open))) {
      this.lanPickShip('save:' + encodeURIComponent(r.added[0]));
      say(r.msg + '，已切换为出战战舰', 'good');
    } else {
      say(r.msg, 'good');
    }
    this.sfx.click();
  },

  // ---------- 对战配置 ----------
  // AI 自主设计：每艘 AI 战舰都由 AI 船坞现场设计（取向/主尺度/线型/隔舱/装甲/武器/动力随机组合并自检）
  designAIShip(tier, name) {
    const seed = Math.floor(Math.random() * 9999999) + 1;
    const sd = autoDesignShip(tier, seed, name);
    const st = fullStats(sd);
    const info = `${sd.meta.archetype} · ${st.count} 方块 · ${Math.round(st.weight)}t · ${(st.speed * 1.944).toFixed(0)}节 · ${sd.meta.hull.L}×${sd.meta.hull.W}m`;
    return { sd, st, info };
  },
  bindSetup() {
    $('btn-setup-back').addEventListener('click', () => this.gotoBuilder());
    $('btn-add-ai').addEventListener('click', () => {
      const tier = parseInt($('ai-tier').value, 10);
      const ally = $('ai-ally').checked;
      const names = AI_NAMES[tier];
      const used = new Set(this.ais.map(a => a.name));
      let name = names.find(n => !used.has(n)) || (names[0] + '·' + (this.ais.length + 1));
      const { sd, info } = this.designAIShip(tier, name);
      this.ais.push({ tier, ally, name, sd, info });
      this.sfx.click();
      this.renderSetup();
    });
    $('btn-start-battle').addEventListener('click', () => this.startBattle());
  },

  gotoSetup() {
    if (this.builder) this.builder.stop();
    if (!this.shipData.blocks.length) { this.gotoBuilder(); this.builderToast('请先建造一艘战舰'); return; }
    this.showScreen('setup');
    this.renderSetup();
  },

  renderSetup() {
    const st = fullStats(this.shipData);
    $('setup-ship-info').innerHTML = `
      <div>舰名：<b>${this.shipData.meta?.name || '我的战舰'}</b></div>
      <div>方块：<b>${st.count}</b></div>
      <div>重量：<b>${st.weight.toFixed(0)} t</b></div>
      <div>吃水：<b>${st.draft.toFixed(1)} m</b>${st.sunk ? ' <span style="color:#ff7b7b">（会沉没！请回船坞修改）</span>' : ''}</div>
      <div>速度：<b>${(st.speed * 1.944).toFixed(0)} 节</b></div>
      <div>灵活度：<b>${st.turnDeg.toFixed(0)}°/s</b></div>`;
    const list = $('ai-list');
    let html = `<div class="ai-item"><span class="ai-tag player">玩家</span><span class="ai-name">${this.shipData.meta?.name || '我的战舰'}</span><span class="ai-meta">${st.count} 方块 · 蓝方指挥舰</span></div>`;
    this.ais.forEach((a, i) => {
      html += `<div class="ai-item"><span class="ai-tag ${a.ally ? 'blue' : 'red'}">${a.ally ? '友军' : '敌军'}</span><span class="ai-name">${a.name}</span><span class="ai-meta">${a.tier} 级 · ${a.info}</span><button class="ai-del ai-redesign" data-redesign="${i}" title="让 AI 重新自主设计一艘战舰">🎲 重设计</button><button class="ai-del" data-i="${i}">移除</button></div>`;
    });
    list.innerHTML = html;
    list.querySelectorAll('.ai-del[data-i]').forEach(btn => btn.addEventListener('click', () => {
      this.ais.splice(parseInt(btn.dataset.i, 10), 1); this.renderSetup();
    }));
    // AI 重新设计：同一艘 AI 由 AI 船坞重新自主设计一艘新船（等级、结盟关系、舰名不变）
    list.querySelectorAll('[data-redesign]').forEach(btn => btn.addEventListener('click', () => {
      const i = parseInt(btn.dataset.redesign, 10), a = this.ais[i];
      if (!a) return;
      const { sd, info } = this.designAIShip(a.tier, a.name);
      a.sd = sd; a.info = info;
      this.sfx.click();
      this.renderSetup();
    }));
    const reds = this.ais.filter(a => !a.ally).length, blues = this.ais.filter(a => a.ally).length + 1;
    $('setup-counts').textContent = `蓝方 ${blues} 艘 / 红方 ${reds} 艘`;
    $('btn-start-battle').disabled = reds === 0;
    $('btn-start-battle').textContent = reds === 0 ? '至少生成 1 个敌方 AI' : `🔥 开始海战（对抗 ${reds} 艘）`;
  },

  quickBattle() {
    if (!this.shipData.blocks.length) { this.gotoBuilder(); return; }
    this.ais = [];
    const tier = 2;
    const name = AI_NAMES[tier][Math.floor(Math.random() * 3)];
    const { sd, info } = this.designAIShip(tier, name);
    this.ais.push({ tier, ally: false, name: sd.meta.name, sd, info });
    this.startBattle();
  },

  startBattle() {
    this.leaveRoom();
    if (!this.ais.some(a => !a.ally)) { this.builderToast('至少需要 1 个敌方 AI'); return; }
    if (this.builder) this.builder.stop();
    if (this.battle) { this.battle.dispose(); this.battle = null; }
    const st = fullStats(this.shipData);
    if (st.sunk) { alert('当前战舰浮力不足，会直接沉没，请回到船坞减轻重量或增加浮力方块。'); this.gotoBuilder(); return; }
    this.lastConfig = {
      playerSd: this.shipData.clone(),
      ais: this.ais.map(a => ({ tier: a.tier, ally: a.ally, name: a.name, sd: a.sd.clone() })),
    };
    this.showScreen('battle');
    this.battle = new Battle(this, this.lastConfig);
    this.battle.start();
    this.sfx.resume();
  },

  // ---------- 局域网联机（房间列表 / 4 位房间码 + 显式房间大厅 + 多队 WebRTC 星型联机） ----------
  lanFresh() {
    return { open: false, homeTimer: null, apiOk: false, cid: null, sd: null, shipKey: 'current', _autoRoom: '' };
  },
  // ===== 公网联机：连接方式（自动优先直连 / 始终经服务器中继）、STUN/TURN、邀请链接 =====
  lanSavedConnMode() {
    try { return localStorage.getItem('boat-lan-conn') === 'relay' ? 'relay' : 'auto'; } catch (e) { return 'auto'; }
  },
  lanConnMode() {
    const el = $('lan-conn-mode');
    if (el && (el.value === 'relay' || el.value === 'auto')) return el.value;
    return this.lanSavedConnMode();
  },
  lanSetConnMode(v) {
    v = v === 'relay' ? 'relay' : 'auto';
    const el = $('lan-conn-mode'); if (el) el.value = v;
    try { localStorage.setItem('boat-lan-conn', v); } catch (e) { }
  },
  iceServers() { return (this.lanIce && this.lanIce.length) ? this.lanIce : DEFAULT_ICE_SERVERS; },
  async lanLoadIce() {
    const api = this.lanApi; if (!api) return;
    try {
      const r = await api.ice();
      if (api !== this.lanApi) return;
      if (r && r.ok) {
        if (Array.isArray(r.iceServers) && r.iceServers.length) this.lanIce = r.iceServers;
        if (r.public) this.lanPublic = String(r.public).replace(/\/+$/, '');
        if (Array.isArray(r.lan) && r.lan.length) this.lanUrls = r.lan;
      }
    } catch (e) { }
  },
  // 生成好友可打开的邀请地址（优先服务器 --public-url 指定的公网地址，其次非本机页面来源 / 服务器下发的局域网地址）
  inviteBase() {
    const cands = [this.lanPublic, (this.lanApi && this.lanApi.base) || '', location.protocol === 'file:' ? '' : location.origin].concat(this.lanUrls || []);
    for (const c of cands) {
      if (!c) continue;
      const b = String(c).replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(b)) continue;
      if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(b)) continue;
      return b;
    }
    return '';
  },
  // ===== 联机服务器地址（页面来源与信令服务器分离）=====
  // 浏览器本地存档（船坞）按“页面地址（协议+主机+端口）”隔离。允许玩家用自己原来的本地地址打开页面，
  // 只把信令请求指向房主 server.py（server.py 已允许跨域），这样既保留本地船坞存档，又能联机。
  lanServerSaved() {
    try { return localStorage.getItem('boat-lan-server') || ''; } catch (e) { return ''; }
  },
  // ---------- 服务器权威战斗服务（部署在网关机器上的 authority.mjs）----------
  // pr 为 Signal.probe() 的返回值（或携带 {authority:{port,url}} 的对象）
  authorityBaseFrom(pr) {
    const a = pr && pr.authority;
    if (!a) return '';
    if (a.url) return String(a.url).replace(/\/+$/, '');
    if (!a.port) return '';
    let u; try { u = new URL(this.lanApi.base || location.href); } catch (e) { return ''; }
    if (!/^https?:$/.test(u.protocol)) return '';
    return `${u.protocol}//${u.hostname}:${a.port}`;
  },
  authorityWsUrl(base, battleId, playerId) {
    const ws = String(base).replace(/\/+$/, '').replace(/^http/i, 'ws');
    return `${ws}/ws?battle=${encodeURIComponent(battleId)}&player=${encodeURIComponent(playerId)}`;
  },
  // 大厅连接断开但服务器权威战斗仍在继续：只关闭大厅/房间，不结束当前对局
  markLobbyLost(room, msg) {
    if (room !== this.room) return;
    room.closed = true;
    room.goneMsg = msg;
    try { this.lanApi.stopPoll(); } catch (e) { }
    if (this.lan) this.lan.open = false;
    const modal = $('lan-modal'); if (modal) modal.classList.add('hidden');
    if (room.session) {
      try { room.session.onclose = null; room.session.onmessage = null; room.session.close(0); } catch (e) { }
    }
    this.roomStatus(msg, 'warn');
  },
  lanNormServer(v) {
    let s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
    try {
      const u = new URL(s);
      if (!/^https?:$/.test(u.protocol)) return null;
      // 只给 http 省略端口的情况补 server.py 默认端口 8765；https 域名/内网穿透地址默认 443，不能强加端口
      if (u.protocol === 'http:' && !u.port) u.port = '8765';
      return u.origin;
    } catch (e) { return null; }
  },
  lanUpdateServerHint() {
    const el = $('lan-server-hint'); if (!el) return;
    const base = (this.lanApi && this.lanApi.base) || '';
    const page = location.protocol === 'file:' ? 'file://（直接双击打开的 index.html）' : location.origin;
    if (location.protocol === 'file:' && !base) {
      el.textContent = '当前页面是 file:// 本地文件：必须填写房主 server.py 的地址（如 192.168.31.131:8765）并点「应用」才能联机。';
    } else if (base) {
      el.textContent = `当前联机服务器：${base}（页面来自 ${page}；浏览器按页面地址保存船坞存档，因此你自己的存档仍在这里，不会被换走）`;
    } else {
      el.textContent = `当前联机服务器：与页面同地址（${page}）。如果你用的是自己电脑上原来的本地页面/预览地址，请填入房主启动 server.py 时打印的地址（如 192.168.31.131:8765）并点「应用」，即可用回原来的本地船坞存档。`;
    }
  },
  lanApplyServer(show = true) {
    const l = this.lan; if (!l) return;
    const inp = $('lan-server-in');
    const base = this.lanNormServer(inp ? inp.value : '');
    if (base === null) {
      this.lanStatus('联机服务器地址格式不正确：请填 192.168.31.131:8765 或 http://192.168.31.131:8765', 'bad');
      return;
    }
    try { if (base) localStorage.setItem('boat-lan-server', base); else localStorage.removeItem('boat-lan-server'); } catch (e) { }
    if (inp) inp.value = base;
    if (!this.lanApi || this.lanApi.base !== base) {
      try { if (this.lanApi) this.lanApi.stopPoll(); } catch (e) { }
      this.lanApi = new Signal(base);
      this.lanIce = null; this.lanPublic = ''; this.lanUrls = [];
      l.apiOk = false;
      this.lanLoadIce();
    }
    this.lanUpdateServerHint();
    if (show) this.lanStatus(base ? `正在连接联机服务器 ${base} …` : '正在连接当前页面地址的联机服务器…', '');
    this.lanHomeRefresh(true);
  },
  esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); },
  lanCid() { return 'c' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3); },
  lanStatus(msg, cls = '') {
    const el = $('lan-status');
    if (el) { el.textContent = msg; el.className = 'lan-status' + (cls ? ' ' + cls : ''); }
  },
  roomStatus(msg, cls = '') {
    const el = $('room-status');
    if (el) { el.textContent = msg; el.className = 'lan-status' + (cls ? ' ' + cls : ''); }
  },
  lanPane(name) {
    const home = $('lan-home'), room = $('lan-room');
    if (home) home.classList.toggle('hidden', name !== 'home');
    if (room) room.classList.toggle('hidden', name !== 'room');
    const nick = $('lan-nick'); if (nick) nick.disabled = name === 'room';
  },
  lanTeardown() {
    const l = this.lan;
    if (l && l.homeTimer) { clearInterval(l.homeTimer); l.homeTimer = null; }
    try { if (this.lanApi) this.lanApi.stopPoll(); } catch (e) { }
  },
  lanGetNick() {
    const el = $('lan-nick');
    let n = String((el && el.value) || this.lanNick || '').trim().replace(/\s+/g, ' ').slice(0, 10);
    if (!n) n = '指挥官' + Math.floor(100 + Math.random() * 900);
    this.lanNick = n;
    if (el && el.value !== n) el.value = n;
    try { localStorage.setItem('boat-lan-nick', n); } catch (e) { }
    return n;
  },

  // ===== 出战战舰选择（当前战舰 / 船坞存档），首页与房间大厅共用 =====
  populateShipSelects(key) {
    const cur = this.shipData;
    const curName = (cur && cur.meta && cur.meta.name) || '当前战舰';
    const opts = [`<option value="current">当前战舰 · ${this.esc(curName)}（${cur ? cur.blocks.length : 0} 方块）</option>`];
    for (const sv of store.listSaves()) opts.push(`<option value="save:${encodeURIComponent(sv.name)}">船坞存档 · ${this.esc(sv.name)}（${sv.blocks} 方块）</option>`);
    for (const id of ['lan-ship-select', 'room-ship-select']) {
      const sel = $(id); if (!sel) continue;
      sel.innerHTML = opts.join('');
      sel.value = key;
      if (sel.value !== key) sel.value = 'current';
    }
  },
  updateShipSummaryUI(sd) {
    let txt = '还没有战舰，请先进入船坞建造或选择已有存档';
    if (sd && sd.blocks && sd.blocks.length) {
      const st = fullStats(sd);
      txt = `${sd.meta && sd.meta.name || '我的战舰'}（${sd.blocks.length} 方块 · ${Math.round(st.weight)}t · ${st.sunk ? '浮力不足会沉没！' : '可出战'}）`;
    }
    const a = $('lan-ship-name'); if (a) a.textContent = txt;
    const b = $('room-ship-name'); if (b) b.textContent = txt;
  },
  lanPopulateShips() {
    const l = this.lan;
    let key = (l && l.shipKey) || 'current';
    const cur = this.shipData;
    let sd = null;
    if (key.startsWith('save:')) {
      const name = decodeURIComponent(key.slice(5));
      sd = store.loadSave(name);
      if (!sd) { key = 'current'; sd = null; }
      else sd.meta = { ...(sd.meta || {}), name };
    }
    if (!sd && cur) {
      key = 'current';
      sd = cur.clone();
      sd.meta = { ...(cur.meta || {}), ...(sd.meta || {}), name: (cur.meta && cur.meta.name) || (sd.meta && sd.meta.name) || '我的战舰' };
    }
    if (l) { l.sd = sd; l.shipKey = key; }
    this.populateShipSelects(key);
    this.updateShipSummaryUI(sd);
  },
  lanPickShip(key, opts = {}) {
    const l = this.lan;
    let sd = null;
    if (key && key.startsWith('save:')) {
      const name = decodeURIComponent(key.slice(5));
      sd = store.loadSave(name);
      if (sd) sd.meta = { ...(sd.meta || {}), name };
    } else if (this.shipData) {
      sd = this.shipData.clone();
      sd.meta = { ...(this.shipData.meta || {}), ...(sd.meta || {}), name: (this.shipData.meta && this.shipData.meta.name) || (sd.meta && sd.meta.name) || '我的战舰' };
      key = 'current';
    }
    if (!sd) key = 'current';
    if (l) { l.sd = sd; l.shipKey = key || 'current'; }
    this.populateShipSelects(l ? l.shipKey : 'current');
    this.updateShipSummaryUI(sd);
    // 房间大厅内更换出战战舰（仅大厅阶段、且战舰可浮起时生效；换船后自动取消准备）
    const room = this.room;
    if (!opts.init && room && room.phase === 'lobby' && sd && sd.blocks && sd.blocks.length) {
      const st = fullStats(sd);
      if (st.sunk) { this.roomStatus('该战舰浮力不足会沉没，不能作为出战战舰', 'bad'); return; }
      const sum = this.shipSummary(sd);
      if (room.role === 'host') {
        const hp = room.players.find(p => p.id === room.myId);
        if (hp) {
          hp.sd = sd.clone(); hp.ship = sum;
          this.broadcastRoom(room); this.renderRoom(); this.afterRoomChange(room);
          if (!this.shipInTonnage(sum, room.tonnage)) this.roomStatus(`你选择的战舰「${sum.name}」总吨位 ${sum.weight} t 不符合本房间吨位要求（${this.tonnageLabel(room.tonnage)}），无法开始战斗；请更换战舰或调整要求`, 'warn');
        }
      } else {
        room.mySd = sd.clone();
        const gp = room.players.find(p => p.id === room.myId);
        if (gp) { gp.ship = sum; gp.ready = false; }
        if (room.session && room.session.open) room.session.send({ t: 'ship', sd: this.serializeSd(sd) });
        if (!this.shipInTonnage(sum, room.tonnage)) this.roomStatus(`你选择的战舰「${sum.name}」总吨位 ${sum.weight} t 不符合本房间吨位要求（${this.tonnageLabel(room.tonnage)}），无法准备/出战；请更换战舰或让房主调整要求`, 'warn');
        this.renderRoom();
      }
    }
  },
  lanOwnSd() {
    const l = this.lan;
    if (l && l.sd && l.sd.blocks && l.sd.blocks.length) return l.sd;
    return this.shipData;
  },
  lanCheckOwn() {
    const sd = this.lanOwnSd();
    if (!sd || !sd.blocks || !sd.blocks.length) {
      const msg = '还没有战舰：请先进入船坞建造一艘，或选择已有存档';
      if (this.lan && this.lan.open) this.lanStatus(msg, 'bad'); else this.builderToast(msg);
      return null;
    }
    const st = fullStats(sd);
    if (st.sunk) {
      const msg = '所选战舰浮力不足，会直接沉没：请回到船坞减轻重量或增加浮力方块（或改选其他存档）';
      if (this.lan && this.lan.open) this.lanStatus(msg, 'bad'); else this.builderToast(msg);
      return null;
    }
    return sd;
  },
  serializeSd(sd) {
    return {
      meta: { ...(sd.meta || {}) },
      nextId: sd.nextId || (sd.blocks.reduce((mm, b) => Math.max(mm, b.id || 0), 0) + 1),
      blocks: sd.blocks.map(b => ({ id: b.id, type: b.type, x: b.x, y: b.y, z: b.z, dir: b.dir || 0, params: { ...(b.params || {}) }, ammo: { ...(b.ammo || {}) } })),
    };
  },
  hydrateSd(o, name) {
    if (o && typeof o.clone === 'function') return o;
    const d = new ShipData();
    d.blocks = ((o && o.blocks) || []).filter(b => b && b.type).map((b, i) => ({
      id: b.id ?? (i + 1), type: b.type, x: b.x, y: b.y, z: b.z, dir: b.dir || 0,
      params: { ...(b.params || {}) }, ammo: { ...(b.ammo || {}) },
    }));
    d.nextId = (o && o.nextId) || (d.blocks.reduce((m, b) => Math.max(m, b.id), 0) + 1);
    d.meta = { ...((o && o.meta) || {}), name: (o && o.meta && o.meta.name) || name || '战舰' };
    d._occ = null;
    return d;
  },
  shipSummary(sd) {
    if (!sd || !sd.blocks || !sd.blocks.length) return { name: '无', count: 0, weight: 0, sunk: true, ok: false };
    const st = fullStats(sd);
    return { name: (sd.meta && sd.meta.name) || '我的战舰', count: sd.blocks.length, weight: Math.round(st.weight), sunk: !!st.sunk, ok: !st.sunk };
  },

  // ===== 联机房间吨位档次要求（房主设置；只允许总吨位在范围内的战舰加入和出战）=====
  tonnageNorm(t) {
    const mn = Math.max(0, Math.min(200000, Math.round(Number(t && t.min) || 0)));
    const mx = Math.max(0, Math.min(200000, Math.round(Number(t && t.max) || 0)));
    return { min: mn, max: mx };
  },
  tonnageLabel(t) {
    const { min, max } = this.tonnageNorm(t);
    if (min > 0 && max > 0) return `${min} ~ ${max} t`;
    if (min > 0) return `≥ ${min} t`;
    if (max > 0) return `≤ ${max} t`;
    return '不限';
  },
  shipInTonnage(ship, t) {
    const { min, max } = this.tonnageNorm(t);
    const w = ship && typeof ship.weight === 'number' ? ship.weight : 0;
    if (min > 0 && w < min) return false;
    if (max > 0 && w > max) return false;
    return true;
  },
  tonnagePresetOf(t) {
    const { min, max } = this.tonnageNorm(t);
    if (!min && !max) return 'any';
    if (!min && max === 500) return 'light';
    if (min === 500 && max === 1500) return 'medium';
    if (min === 1500 && !max) return 'heavy';
    return 'custom';
  },
  hostSetTonnage(room, min, max) {
    if (!room || room.role !== 'host' || room.phase !== 'lobby') return;
    const tn = this.tonnageNorm({ min, max });
    if (tn.min > 0 && tn.max > 0 && tn.min > tn.max) {
      this.roomStatus('吨位范围无效：下限不能大于上限（例如下限 500、上限 1500）', 'bad');
      this.renderRoom();
      return;
    }
    const prev = this.tonnageNorm(room.tonnage);
    if (prev.min === tn.min && prev.max === tn.max) { this.renderRoom(); return; }
    room.tonnage = tn;
    // 要求变了：客机需要重新确认准备（避免沿用旧要求下的准备状态）
    for (const p of room.players) if (!p.host) p.ready = false;
    this.broadcastRoom(room);
    this.afterRoomChange(room);
    const label = this.tonnageLabel(tn);
    if (!tn.min && !tn.max) { this.roomStatus('已取消吨位要求：任何战舰都可以加入和出战', 'good'); return; }
    const bad = room.players.filter(p => !this.shipInTonnage(p.ship, tn));
    if (bad.length) this.roomStatus(`吨位要求已设为 ${label}：${bad.map(p => `${p.name}（${p.ship ? p.ship.weight : '?'} t）`).join('、')} 不符合，需更换战舰后才能准备/开始`, 'warn');
    else this.roomStatus(`吨位要求已设为 ${label}：只有总吨位在范围内的战舰才能加入房间和出战`, 'good');
  },

  // ===== 联机弹窗：首页（昵称 / 战舰 / 房间列表 / 房间码） =====
  openLan() {
    this.leaveRoom();
    if (this.battle) { this.battle.dispose(); this.battle = null; }
    this._resultRoom = null;
    this.lanTeardown();
    this.lan = this.lanFresh();
    this.lan.open = true;
    const autoRoom = this._autoRoom || ''; this._autoRoom = '';
    if (autoRoom) this.lan._autoRoom = autoRoom;
    $('lan-modal').classList.remove('hidden');
    this.lanPane('home');
    $('lan-nick').value = this.lanNick || '';
    $('lan-code-in').value = '';
    $('lan-api-warn').classList.add('hidden');
    $('lan-room-list').innerHTML = '<div class="empty-tip">正在搜索房间（局域网 / 公网）…</div>';
    const cm = $('lan-conn-mode'); if (cm) cm.value = this.lanSavedConnMode();
    const srv = $('lan-server-in');
    if (srv) {
      srv.value = this.lanServerSaved();
      srv.placeholder = location.protocol === 'file:'
        ? '填房主 server.py 地址，如 192.168.31.131:8765 或公网 https://xxx.example.com'
        : '留空 = 当前页面地址；本地页面联机时填房主地址（局域网 IP:8765 或公网/穿透 https 地址）';
    }
    this.lanUpdateServerHint();
    this.lanLoadIce();
    this.lanPopulateShips();
    this.lanStatus('正在连接联机服务器…', '');
    this.lanHomeRefresh(true);
    const l = this.lan;
    l.homeTimer = setInterval(() => {
      if (!this.lan || this.lan !== l || !l.open) return;
      if ($('lan-home').classList.contains('hidden') || this.room) return;
      if (!l.apiOk) this.lanHomeRefresh(false); else this.lanRefreshRooms();
    }, 2500);
  },
  closeLan() {
    const wasRoom = !!this.room;
    this.lanTeardown();
    this.leaveRoom();
    this.lan = null;
    $('lan-modal').classList.add('hidden');
    if (this.state === 'result' && this._resultRoom && (!this.room || wasRoom)) {
      // 联机对局结束后关闭房间界面：回主菜单
      this.updateMenu(); this.showScreen('menu');
    }
  },
  async lanHomeRefresh(first) {
    const l = this.lan; if (!l) return;
    const pr = await this.lanApi.probe();
    if (!this.lan || this.lan !== l) return;
    const ok = !!pr.ok;
    l.apiOk = ok; l.probe = pr;
    if (ok) {
      if (pr.public) this.lanPublic = String(pr.public).replace(/\/+$/, '');
      if (Array.isArray(pr.lan) && pr.lan.length) this.lanUrls = pr.lan;
    }
    this.lanUpdateServerHint();
    $('lan-api-warn').classList.toggle('hidden', ok);
    for (const id of ['lan-btn-host', 'lan-btn-join', 'lan-btn-refresh']) { const b = $(id); if (b) b.disabled = !ok; }
    if (ok) {
      if (first) this.lanStatus('已连接联机服务器：可创建房间，或在右侧列表 / 输入房间码加入', 'good');
      await this.lanRefreshRooms();
      // 邀请链接（?room=CODE）：连上服务器后自动加入该房间
      if (this.lan === l && !this.room && l._autoRoom) {
        const code = l._autoRoom; l._autoRoom = '';
        this.lanJoinRoom(code);
      }
    } else {
      const page = location.protocol === 'file:' ? 'file://（直接双击打开的 index.html）' : location.origin;
      const pingPage = pr.url.replace(/\/api\/ping.*$/, '/api/ping');
      $('lan-room-list').innerHTML = `<div class="empty-tip">未检测到联机服务器（当前页面来自 <b>${this.esc(page)}</b>，请求 ${this.esc(pr.url)} 失败：${this.esc(pr.reason)}）。</div>`;
      $('lan-api-warn').innerHTML = `未连接到联机服务器：当前页面来自 <b>${this.esc(page)}</b>，${this.esc(pr.url)} 无法访问（${this.esc(pr.reason)}）。请检查：<br>
        ① 运行游戏的电脑上已在 boat 文件夹执行 <b>python server.py</b>（必须用它；不要用 <b>python -m http.server</b>、编辑器预览等普通静态服务器代替），且命令行窗口没有关闭；若页面能打开但提示 <b>HTTP 404</b>，说明该端口是别的静态服务器占用了：请关掉它，或改用 <b>python server.py --port 8766</b> 并以打印的新地址（如 http://127.0.0.1:8766/index.html）打开；<br>
        ② 若你用的是自己电脑上原来的本地页面 / 预览地址（或 file:// 打开），请在上方「联机服务器」填入房主启动时打印的地址（如 <b>${this.esc(lanServerExample())}</b>，不写端口默认 8765）并点「应用」；用服务器地址打开页面的玩家无需填写；<br>
        ③ 其它设备打不开时，在客户端浏览器直接访问 <b>${this.esc(pingPage)}</b> 应显示 {"ok": true, ...}；否则确认是否同一 Wi-Fi，以及 Windows 防火墙是否放行 Python（8765 端口）。<br>
        服务器启动后此处会自动重连。`;
      if (first) this.lanStatus('未连接到联机服务器：请确认已运行 python server.py，或在上方填写房主的服务器地址后点「应用」', 'bad');
    }
  },
  async lanRefreshRooms() {
    const l = this.lan; if (!l || l._listing) return;
    l._listing = true;
    let rooms = [];
    try { rooms = await this.lanApi.listRooms(); } catch (e) { rooms = []; }
    l._listing = false;
    if (!this.lan || this.lan !== l) return;
    const box = $('lan-room-list'); if (!box) return;
    if (!rooms.length) { box.innerHTML = '<div class="empty-tip">暂无房间：点击右侧「创建房间」开一个吧</div>'; return; }
    box.innerHTML = '';
    for (const r of rooms) {
      const row = document.createElement('div');
      row.className = 'lan-room-row';
      row.innerHTML = `<span class="lrr-code">${this.esc(r.code)}</span><span class="lrr-info">房主 <b>${this.esc(r.host)}</b> · ${r.count}/${r.max} 人</span><button type="button" class="btn btn-sm btn-primary">加入</button>`;
      const btn = row.querySelector('button');
      if (r.count >= r.max) btn.disabled = true;
      btn.addEventListener('click', () => { this.sfx.click(); this.lanJoinRoom(r.code); });
      box.appendChild(row);
    }
  },
  makeRoom(role, code, cid, nick, hostCid) {
    return {
      role, code, myId: cid, nick, hostCid: hostCid || cid,
      teamCount: 2, tonnage: { min: 0, max: 0 }, players: [], phase: 'lobby', round: 0, starting: false,
      peers: new Map(), session: null, hostPc: null, hostName: '',
      hostConnecting: false, _helloSent: false, _startingRound: 0,
      mySd: null, sdMap: new Map(), pendingGo: null,
      goneMsg: '', closed: false,
      connMode: this.lanConnMode(), relayStarted: false, connectTimer: null,
      candQ: [], _candOut: [], _candT: 0,
    };
  },
  hostPlayerEntry(room, sd) {
    return { id: room.myId, name: room.nick, team: 0, ready: false, host: true, connected: true, ship: this.shipSummary(sd), sd };
  },
  pickJoinTeam(room) {
    const cnt = new Array(room.teamCount).fill(0);
    for (const p of room.players) if (p.team >= 0 && p.team < room.teamCount) cnt[p.team]++;
    let best = 0;
    for (let t = 1; t < room.teamCount; t++) if (cnt[t] < cnt[best]) best = t;
    return best;
  },
  resetReady(room) { for (const p of room.players) p.ready = false; },

  async lanCreateRoom() {
    if (!this.lanCheckOwn()) return;
    const l = this.lan; if (!l) return;
    if (!l.apiOk) { this.lanStatus('未连接到联机服务器：请用 python server.py 启动并访问其地址', 'bad'); return; }
    const nick = this.lanGetNick();
    const sd = this.lanOwnSd().clone();
    sd.meta = { ...(sd.meta || {}), name: (sd.meta && sd.meta.name) || '我的战舰' };
    const cid = this.lanCid();
    this.lanStatus('正在创建房间…', 'warn');
    let res;
    try { res = await this.lanApi.createRoom(cid, nick); }
    catch (e) { this.lanStatus('创建房间失败：' + (e.message || e), 'bad'); return; }
    if (!this.lan || this.lan !== l) { if (res && res.ok) this.lanApi.leaveRoom(res.code, cid); return; }
    if (!res || !res.ok) { this.lanStatus('创建房间失败：' + ((res && res.error) || '未知错误'), 'bad'); return; }
    if (l.homeTimer) { clearInterval(l.homeTimer); l.homeTimer = null; }
    const room = this.makeRoom('host', res.code, cid, nick);
    room.players.push(this.hostPlayerEntry(room, sd));
    this.room = room; this._resultRoom = null;
    l.cid = cid;
    this.lanStartPoll(room, res.seq || 0);
    this.lanPane('room');
    this.renderRoom();
    const ib = this.inviteBase();
    this.roomStatus(ib
      ? `房间已创建：把房间码 ${res.code} 告诉好友，或发送邀请链接 ${ib}/index.html?room=${res.code}（打开即自动加入）`
      : `房间已创建：把房间码 ${res.code} 告诉其他玩家，或让他们在房间列表里点击加入`, 'good');
    this.lanStatus(`已在房间 ${res.code} 中（房间大厅）：同一 Wi-Fi 或同一联机服务器的玩家打开本页即可在房间列表看到它（公网直连失败会自动走服务器中继）`, 'good');
    this.sfx.click();
  },

  async lanJoinRoom(codeArg) {
    const l = this.lan; if (!l) return;
    if (!this.lanCheckOwn()) return;
    const code = String(typeof codeArg === 'string' ? codeArg : ($('lan-code-in') ? $('lan-code-in').value : '')).trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) { this.lanStatus('请输入 4 位房间码，或直接点击房间列表中的「加入」', 'bad'); return; }
    if (!l.apiOk) { this.lanStatus('未连接到联机服务器：请用 python server.py 启动并访问其地址', 'bad'); return; }
    const nick = this.lanGetNick();
    const sd = this.lanOwnSd().clone();
    sd.meta = { ...(sd.meta || {}), name: (sd.meta && sd.meta.name) || '我的战舰' };
    const cid = this.lanCid();
    this.lanStatus('正在加入房间 ' + code + '…', 'warn');
    let res;
    try { res = await this.lanApi.joinRoom(code, cid, nick); }
    catch (e) { this.lanStatus('加入失败：' + (e.message || e), 'bad'); return; }
    if (!this.lan || this.lan !== l) { if (res && res.ok) this.lanApi.leaveRoom(code, cid); return; }
    if (!res || !res.ok) { this.lanStatus('加入失败：' + ((res && res.error) || '未知错误'), 'bad'); return; }
    if (l.homeTimer) { clearInterval(l.homeTimer); l.homeTimer = null; }
    const room = this.makeRoom('guest', res.code, cid, nick, res.host && res.host.id);
    room.mySd = sd;
    room.hostName = (res.host && res.host.name) || '房主';
    this.room = room; this._resultRoom = null;
    l.cid = cid;
    this.lanStartPoll(room, res.seq || 0);
    this.lanPane('room');
    this.renderRoom();
    if (room.connMode === 'relay') {
      this.roomStatus('已加入房间：正在通过服务器中继连接房主…', 'warn');
      try { this.lanApi.signal(room.code, room.myId, room.hostCid, { kind: 'relay_req' }).catch(() => { }); } catch (e) { }
      this.guestStartRelay(room);
    } else {
      this.roomStatus('已加入房间：正在等待房主建立点对点连接…', 'warn');
    }
    this.lanStatus(`已加入房间 ${res.code}（房间大厅）`, 'good');
    this.sfx.click();
  },

  // ===== 信令事件（房间成员变化 / WebRTC offer·answer / 房间关闭） =====
  lanStartPoll(room, since) {
    this.lanApi.startPoll(room.code, room.myId, since, {
      onEvent: (ev) => this.onSignalEvent(room, ev),
      onClosed: (j) => this.onSignalClosed(room, j),
    });
  },
  onSignalEvent(room, ev) {
    if (room !== this.room || !ev) return;
    if (room.role === 'host') {
      if (ev.type === 'join' && ev.peer) this.hostPeerJoined(room, ev.peer);
      else if (ev.type === 'leave' && ev.id) this.hostServerPeerLeft(room, ev.id);
      else if (ev.type === 'sig' && ev.from) this.hostOnSignal(room, ev);
    } else {
      if (ev.type === 'sig' && ev.from) this.guestOnSignal(room, ev);
      else if (ev.type === 'closed') this.onSignalClosed(room, { reason: ev.reason });
    }
  },
  // 对局中房主离开/掉线（客机侧）：判定本端获胜，结算屏提示房间已结束、不可再来一局
  hostGoneDuringBattle(room, msg) {
    if (room !== this.room) return;
    const r = room;
    r.closed = true; r.goneMsg = msg;
    try { this.lanApi.stopPoll(); } catch (e) { }
    this._resultRoom = r; this.room = null;
    if (this.lan) this.lan.open = false;
    $('lan-modal').classList.add('hidden');
    if (r.session) { try { r.session.onclose = null; r.session.onmessage = null; r.session.close(0); } catch (e) { } }
    if (this.battle && !this.battle.ended) this.battle.handlePeerLeft();
    if (this.state === 'result') this.updateRoomResultUI();
  },
  onSignalClosed(room, j) {
    if (room !== this.room) return;
    if (this.battle && room.phase === 'battle') {
      // 对局中：服务器权威模式下，房主退出只是大厅关闭，当前对局由权威服务器继续打完；
      // WebRTC 兼容模式保持原行为：房主退出 → 客机判定获胜并结束房间
      if (room.role === 'guest') {
        if (this.battle.config?.net?.authority) this.markLobbyLost(room, '房主已断开连接，房间大厅已关闭；当前对局由权威服务器继续，结束后请返回主菜单。');
        else this.hostGoneDuringBattle(room, '房主已断开连接，房间已结束；请返回主菜单。');
      }
      return;
    }
    if (room.role === 'guest') {
      room.closed = true; room.goneMsg = '房主已关闭房间，本房间已结束；请返回主菜单重新创建或加入房间。';
      try { this.lanApi.stopPoll(); } catch (e) { }
      const r = room; this.room = null;
      if (r.session) { try { r.session.close(0); } catch (e) { } }
      if (this.state === 'result') this.updateRoomResultUI();
      if (this.lan && this.lan.open) {
        this.lanPane('home'); this.lanHomeRefresh(false);
        this.lanStatus('房主已关闭房间', 'bad');
      } else if (this.state !== 'result') {
        this.updateMenu(); this.showScreen('menu');
      }
    } else {
      this.leaveRoom();
      if (this.lan && this.lan.open) this.lanStatus('房间已关闭（与服务器的连接中断）', 'bad');
    }
  },

  // ===== 房主：接受新玩家，优先 WebRTC 直连（STUN 穿透），失败/超时自动切换服务器中继 =====
  attachHostSession(room, peer, session) {
    peer.session = session;
    const markOpen = () => {
      if (room !== this.room || room.peers.get(peer.cid) !== peer || peer.gone) return;
      peer.connected = true;
      clearTimeout(peer.connectTimer); peer.connectTimer = null;
      clearTimeout(peer.hsTimer);
      peer.hsTimer = setTimeout(() => {
        if (room !== this.room || room.peers.get(peer.cid) !== peer || peer.playerId || peer.gone) return;
        this.rejectPeer(room, peer, '长时间未收到你的战舰数据，请重新加入房间');
      }, 20000);
    };
    session.onopen = markOpen;
    if (session.open) markOpen();
    session.onmessage = (m) => this.roomHostMsg(room, peer, m);
    session.onclose = () => this.roomHostPeerGone(room, peer);
  },
  // 丢弃旧会话（先解绑回调，避免关闭时误触发 peer 离开）
  discardSession(session) {
    if (!session) return;
    try { session.onopen = null; session.onmessage = null; session.onclose = null; } catch (e) { }
    try { session.close(0); } catch (e) { }
  },
  discardPeerPc(peer) {
    if (!peer) return;
    clearTimeout(peer._candT); peer._candT = 0; peer._candOut = []; peer.candQ = [];
    const pc = peer.pc; peer.pc = null;
    if (!pc) return;
    try { pc.onicecandidate = null; pc.oniceconnectionstatechange = null; pc.ondatachannel = null; } catch (e) { }
    try { pc.close(); } catch (e) { }
  },
  // 切换（或直接建立）到服务器 WebSocket 中继
  hostStartRelay(room, peer) {
    if (room !== this.room || !peer || peer.gone || room.peers.get(peer.cid) !== peer) return;
    if (peer.relayStarted) return;
    peer.relayStarted = true;
    clearTimeout(peer.connectTimer); peer.connectTimer = null;
    clearTimeout(peer.hsTimer);
    if (peer.session) { this.discardSession(peer.session); peer.session = null; }
    this.discardPeerPc(peer);
    peer.connected = false;
    const url = this.lanApi.relayUrl(room.code, room.myId, 'host', peer.cid);
    if (!url) {
      this.roomStatus('无法切换服务器中继：联机服务器地址无效', 'bad');
      this.roomHostPeerGone(room, peer);
      return;
    }
    const ch = new RelayChannel(url, { isHost: true });
    peer.mode = 'relay';
    this.attachHostSession(room, peer, ch);
    if (ch.closed) { this.roomHostPeerGone(room, peer); return; }
    if (this.lan && this.lan.open) this.roomStatus(`正在通过服务器中继连接 ${peer.name}…`, 'warn');
    try { this.lanApi.signal(room.code, room.myId, peer.cid, { kind: 'relay' }).catch(() => { }); } catch (e) { }
  },
  hostFallbackRelay(room, peer) {
    if (room !== this.room || !peer || peer.gone || room.peers.get(peer.cid) !== peer) return;
    if (peer.relayStarted) return;
    if (peer.session && peer.session.open) return;
    this.hostStartRelay(room, peer);
  },
  hostSendCand(room, peer, cand) {
    if (room !== this.room || peer.gone || peer.relayStarted || room.peers.get(peer.cid) !== peer) return;
    let c;
    try {
      c = cand.toJSON ? cand.toJSON() : { candidate: cand.candidate, sdpMid: cand.sdpMid, sdpMLineIndex: cand.sdpMLineIndex, usernameFragment: cand.usernameFragment };
    } catch (e) { return; }
    peer._candOut.push(c);
    if (peer._candT) return;
    peer._candT = setTimeout(() => {
      peer._candT = 0;
      const cs = peer._candOut; peer._candOut = [];
      if (!cs.length || room !== this.room || peer.gone || peer.relayStarted) return;
      try { this.lanApi.signal(room.code, room.myId, peer.cid, { kind: 'cand', cands: cs }).catch(() => { }); } catch (e) { }
    }, 30);
  },
  async hostPeerJoined(room, info) {
    if (room !== this.room || room.role !== 'host') return;
    if (room.peers.has(info.id)) return;
    if (room.players.length >= MAX_PLAYERS) {
      try { await this.lanApi.signal(room.code, room.myId, info.id, { kind: 'reject', reason: '房间已满（最多 8 人）' }); } catch (e) { }
      return;
    }
    const peer = {
      cid: info.id, name: info.name || '玩家', session: null, pc: null, connected: false, gone: false,
      candQ: [], _candOut: [], _candT: 0, connectTimer: null, relayStarted: false, mode: '',
    };
    room.peers.set(peer.cid, peer);
    if (room.connMode === 'relay') { this.hostStartRelay(room, peer); return; }
    let off;
    try { off = await createOfferPeer({ iceServers: this.iceServers(), onCand: (c) => this.hostSendCand(room, peer, c) }); }
    catch (e) {
      if (room !== this.room || room.peers.get(peer.cid) !== peer) return;
      if (peer.relayStarted) return;
      // WebRTC 不可用（或创建失败）：直接回退服务器中继
      this.hostStartRelay(room, peer);
      return;
    }
    if (room !== this.room || room.peers.get(peer.cid) !== peer || peer.gone || peer.relayStarted) {
      try { off.session.close(0); } catch (e) { }
      try { off.pc.close(); } catch (e) { }
      return;
    }
    peer.session = off.session; peer.pc = off.pc; peer.mode = 'p2p';
    this.attachHostSession(room, peer, off.session);
    // 公网直连超时（严格 NAT / 防火墙拦截 UDP）自动切服务器中继；ICE 明确失败时立即切换
    peer.connectTimer = setTimeout(() => this.hostFallbackRelay(room, peer), RELAY_WAIT_MS);
    try {
      off.pc.oniceconnectionstatechange = () => {
        if (peer.relayStarted || !peer.pc) return;
        if (off.pc.iceConnectionState === 'failed') this.hostFallbackRelay(room, peer);
      };
    } catch (e) { }
    try { await this.lanApi.signal(room.code, room.myId, peer.cid, { kind: 'offer', sdp: off.offerSdp }); }
    catch (e) {
      if (room.peers.get(peer.cid) === peer) {
        clearTimeout(peer.connectTimer); peer.connectTimer = null;
        this.discardSession(peer.session); peer.session = null;
        this.discardPeerPc(peer);
        room.peers.delete(peer.cid);
        peer.gone = true;
      }
    }
  },
  hostOnSignal(room, ev) {
    const d = ev.data || {};
    const peer = room.peers.get(ev.from);
    if (!peer) return;
    if (d.kind === 'cand') {
      const list = d.cands || (d.cand ? [d.cand] : []);
      for (const c of list) {
        if (!peer.pc || peer.relayStarted) continue;
        if (peer.pc.remoteDescription && peer.pc.remoteDescription.type) {
          try { peer.pc.addIceCandidate(c).catch(() => { }); } catch (e) { }
        } else peer.candQ.push(c);
      }
      return;
    }
    if (d.kind === 'relay_req') { this.hostStartRelay(room, peer); return; }
    if (d.kind !== 'answer') return;
    if (!peer.pc) return;
    peer.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp }).then(() => {
      const q = peer.candQ; peer.candQ = [];
      for (const c of q) { try { peer.pc && peer.pc.addIceCandidate(c).catch(() => { }); } catch (e) { } }
    }).catch((e) => {
      if (peer.relayStarted || !peer.pc) return;
      this.hostFallbackRelay(room, peer);
    });
  },
  hostServerPeerLeft(room, cid) {
    const peer = room.peers.get(cid);
    if (peer) this.roomHostPeerGone(room, peer);
    else {
      const idx = room.players.findIndex(p => p.id === cid);
      if (idx >= 0) {
        room.players.splice(idx, 1);
        this.broadcastRoom(room);
        this.afterRoomChange(room);
        if (this.lan && this.lan.open) this.roomStatus('有玩家已离开房间', 'warn');
      }
    }
  },
  roomHostPeerGone(room, peer) {
    if (room !== this.room || !peer) return;
    clearTimeout(peer.connectTimer); peer.connectTimer = null;
    clearTimeout(peer.hsTimer);
    clearTimeout(peer._candT); peer._candT = 0;
    if (this.battle && !this.battle.ended && room.phase === 'battle') {
      // 对局中客机离开 / 掉线（含服务器 leave 事件触发的主动离开）：交给 Game 让其战舰退出战斗、刷新房间名单，
      // 再由剩余存活队伍判定胜负（Game.handleGuestLeft 会回调 onNetPeerLeft 移除玩家并广播房间）
      this.battle.handleGuestLeft(peer, true);
      return;
    }
    peer.gone = true;
    room.peers.delete(peer.cid);
    this.discardPeerPc(peer);
    if (peer.session) { this.discardSession(peer.session); peer.session = null; }
    const idx = room.players.findIndex(p => p.id === peer.cid);
    if (idx >= 0) {
      room.players.splice(idx, 1);
      try { this.lanApi.leaveRoom(room.code, peer.cid); } catch (e) { }
      this.broadcastRoom(room);
      this.afterRoomChange(room);
      if (this.lan && this.lan.open) this.roomStatus(`${peer.name} 已离开房间`, 'warn');
    }
  },
  // 对局中客机离开/断线（由 game.handleGuestLeft 回调；战舰已由 Game 处理）
  onNetPeerLeft(peer) {
    const room = this.room; if (!room || room.role !== 'host' || !peer) return;
    room.peers.delete(peer.cid);
    const idx = room.players.findIndex(p => p.id === peer.cid);
    if (idx >= 0) {
      room.players.splice(idx, 1);
      try { this.lanApi.leaveRoom(room.code, peer.cid); } catch (e) { }
      this.broadcastRoom(room);
      if (this.lan && this.lan.open) this.roomStatus(`${peer.name} 已离开房间`, 'warn');
    }
  },
  // 服务器权威对局中有玩家离开/掉线（权威服务发来的 ev:left；客机侧用于更新大厅名单，房主离开则关闭大厅但不动当前战斗）
  onBattlePeerLeft(id) {
    const room = this.room; if (!room || room.role !== 'guest' || !id) return;
    if (room.hostCid && id === room.hostCid) {
      if (this.battle && this.battle.config?.net?.authority) {
        this.markLobbyLost(room, '房主已离开战斗，房间大厅已关闭；当前对局由权威服务器继续，结束后请返回主菜单。');
      }
      return;
    }
    const i = room.players.findIndex(p => p.id === id);
    if (i >= 0) room.players.splice(i, 1);
    if (this.state === 'result') this.updateRoomResultUI();
  },

  // ===== 房主/客机房间消息 =====
  roomHostMsg(room, peer, m) {
    if (room !== this.room || !m || !peer) return;
    if (m.t === 'hello') {
      if (room.phase === 'battle') { this.rejectPeer(room, peer, '战斗进行中，请稍后再加入'); return; }
      if (peer.playerId) return;
      let sd;
      try { sd = this.hydrateSd(m.sd, m.name || peer.name); } catch (e) { this.rejectPeer(room, peer, '战舰数据无法解析'); return; }
      const st = fullStats(sd);
      if (!sd || !sd.blocks.length || st.sunk) { this.rejectPeer(room, peer, '战舰无效或浮力不足'); return; }
      if (room.players.length >= MAX_PLAYERS) { this.rejectPeer(room, peer, '房间已满（最多 8 人）'); return; }
      const pname = String(m.name || peer.name || '玩家').trim().slice(0, 10) || '玩家';
      const sum = this.shipSummary(sd);
      // 吨位档次要求：只允许总吨位在范围内的战舰加入；不符合直接拒绝并告知实际吨位
      if (!this.shipInTonnage(sum, room.tonnage)) {
        const label = this.tonnageLabel(room.tonnage);
        this.rejectPeer(room, peer, `本房间吨位要求 ${label}，你的战舰「${sum.name}」总吨位 ${sum.weight} t 不符合要求，无法加入；请更换战舰或让房主调整吨位要求`);
        if (this.lan && this.lan.open) this.roomStatus(`${pname} 的战舰「${sum.name}」（${sum.weight} t）不符合本房间吨位要求 ${label}，已拒绝加入`, 'warn');
        return;
      }
      clearTimeout(peer.hsTimer);
      peer.playerId = peer.cid;
      peer.name = pname;
      room.players.push({
        id: peer.cid, name: peer.name, team: this.pickJoinTeam(room), ready: false, host: false, connected: true,
        ship: sum, sd,
      });
      if (room.phase !== 'lobby') { room.phase = 'lobby'; room.starting = false; this.resetReady(room); }
      this.broadcastRoom(room);
      this.afterRoomChange(room);
      if (this.lan && this.lan.open) this.roomStatus(`${peer.name} 加入了房间`, 'good');
      return;
    }
    const pl = room.players.find(p => p.id === peer.cid);
    if (!pl) return;
    if (m.t === 'pick') {
      const t = m.team | 0;
      if (t < 0 || t >= room.teamCount || pl.team === t) return;
      pl.team = t; pl.ready = false;
      this.broadcastRoom(room); this.afterRoomChange(room);
    } else if (m.t === 'rdy') {
      if (m.v && !this.shipInTonnage(pl.ship, room.tonnage)) {
        try { if (peer.session && peer.session.open) peer.session.send({ t: 'info', cls: 'bad', text: `无法准备：你的战舰总吨位 ${pl.ship ? pl.ship.weight : '?'} t 不符合本房间吨位要求（${this.tonnageLabel(room.tonnage)}），请先更换出战战舰` }); } catch (e) { }
        return;
      }
      pl.ready = !!m.v;
      this.broadcastRoom(room); this.afterRoomChange(room);
    } else if (m.t === 'ship') {
      if (room.phase === 'battle') return;
      let sd;
      try { sd = this.hydrateSd(m.sd, pl.name + '的战舰'); } catch (e) { return; }
      const st = fullStats(sd);
      if (!sd.blocks.length || st.sunk) return;
      const sum = this.shipSummary(sd);
      pl.sd = sd; pl.ship = sum; pl.ready = false;
      if (!this.shipInTonnage(sum, room.tonnage)) {
        try { if (peer.session && peer.session.open) peer.session.send({ t: 'info', cls: 'warn', text: `你选择的战舰「${sum.name}」总吨位 ${sum.weight} t 不符合本房间吨位要求（${this.tonnageLabel(room.tonnage)}）：请更换出战战舰，否则无法准备和出战` }); } catch (e) { }
      }
      this.broadcastRoom(room); this.afterRoomChange(room);
    } else if (m.t === 'back') {
      if (room.phase !== 'result') return;
      room.phase = 'lobby'; room.starting = false; this.resetReady(room);
      this.broadcastRoom(room); this.afterRoomChange(room);
    } else if (m.t === 'bye') {
      this.roomHostPeerGone(room, peer);
    }
  },
  rejectPeer(room, peer, reason) {
    clearTimeout(peer.connectTimer); peer.connectTimer = null;
    clearTimeout(peer.hsTimer);
    clearTimeout(peer._candT); peer._candT = 0;
    try { if (peer.session) peer.session.send({ t: 'reject', reason }); } catch (e) { }
    const s = peer.session;
    room.peers.delete(peer.cid);
    peer.gone = true;
    this.discardPeerPc(peer);
    setTimeout(() => { try { if (s) s.close(30); } catch (e) { } }, 180);
    try { this.lanApi.leaveRoom(room.code, peer.cid); } catch (e) { }
  },
  broadcastRoom(room) {
    if (!room || room.role !== 'host') return;
    const state = {
      t: 'room', code: room.code, teamCount: room.teamCount, tonnage: this.tonnageNorm(room.tonnage), phase: room.phase, round: room.round,
      players: room.players.map(p => ({
        id: p.id, name: p.name, team: p.team | 0, ready: !!p.ready, host: !!p.host, connected: p.connected !== false,
        ship: p.ship || null,
      })),
    };
    for (const pl of room.players) {
      if (pl.host) continue;
      const peer = room.peers.get(pl.id);
      if (peer && peer.session && peer.session.open) peer.session.send(state);
    }
  },
  applyRoomState(room, m) {
    if (room !== this.room) return;
    room.teamCount = Math.max(MIN_TEAMS, Math.min(MAX_TEAMS, (m.teamCount | 0) || 2));
    room.tonnage = this.tonnageNorm(m.tonnage);
    if (m.phase) room.phase = m.phase;
    if (m.round != null) room.round = m.round;
    const prevPhase = room._phase || room.phase;
    room.players = (m.players || []).map(p => ({
      id: p.id, name: p.name, team: p.team | 0, ready: !!p.ready, host: !!p.host, connected: p.connected !== false,
      ship: p.ship || null, sd: p.id === room.myId ? room.mySd : undefined,
    }));
    if (this.lan && this.lan.open && this.room === room && !$('lan-room').classList.contains('hidden')) this.renderRoom();
    if (this.state === 'result') this.updateRoomResultUI();
    if (room.phase === 'lobby' && room.role === 'guest' && this.state === 'result' && this._resultRoom === room) {
      // 房主回到大厅（或来了新玩家重置为大厅）：客机跟随打开房间大厅
      this.openRoomModal();
    }
    room._phase = room.phase;
  },
  roomGuestMsg(room, m) {
    if (room !== this.room || !m) return;
    if (m.t === 'room') {
      const first = !room._gotRoom;
      if (first) { room._gotRoom = true; clearTimeout(room._helloTimer); }
      this.applyRoomState(room, m);
      if (first && room.phase === 'lobby') this.roomStatus(`已进入房间 ${room.code}（${room.players.length} 人）：可换船/选边，准备好了点「准备」`, 'good');
    }
    else if (m.t === 'reject') this.lanKickedOut(room, m.reason || '无法加入房间');
    else if (m.t === 'info') this.roomStatus(m.text || '', m.cls || '');
    else if (m.t === 'go') {
      room.pendingGo = { round: m.round || (room.round + 1), roster: m.roster || [], teamCount: m.teamCount || room.teamCount, auth: m.auth || null };
      room.round = room.pendingGo.round;
      room.phase = 'battle'; room.starting = true;
      this.guestTryStartBattle(room);
    } else if (m.t === 'sd') {
      if (m.sd && m.id) { try { room.sdMap.set(m.id, this.hydrateSd(m.sd, m.name)); } catch (e) { } }
      this.guestTryStartBattle(room);
    }
  },
  // ===== 客机：WebRTC 信令（Offer/候选/切换中继）→ 直连失败自动服务器中继 =====
  guestAddCands(room, list) {
    for (const c of list) {
      if (room.hostPc && room.hostPc.remoteDescription && room.hostPc.remoteDescription.type) {
        try { room.hostPc.addIceCandidate(c).catch(() => { }); } catch (e) { }
      } else room.candQ.push(c);
    }
  },
  guestQueueCand(room, hostId, cand) {
    if (room !== this.room) return;
    let c;
    try {
      c = cand.toJSON ? cand.toJSON() : { candidate: cand.candidate, sdpMid: cand.sdpMid, sdpMLineIndex: cand.sdpMLineIndex, usernameFragment: cand.usernameFragment };
    } catch (e) { return; }
    room._candOut.push(c);
    if (room._candT) return;
    room._candT = setTimeout(() => {
      room._candT = 0;
      const cs = room._candOut; room._candOut = [];
      if (!cs.length || room !== this.room || room.relayStarted) return;
      const to = room.hostCid || hostId;
      if (!to) return;
      try { this.lanApi.signal(room.code, room.myId, to, { kind: 'cand', cands: cs }).catch(() => { }); } catch (e) { }
    }, 30);
  },
  guestFallbackRelay(room) {
    if (room !== this.room || room.relayStarted) return;
    if (room.session && room.session.open) return;
    clearTimeout(room.connectTimer); room.connectTimer = null;
    this.roomStatus('点对点直连未成功，正在切换为服务器中继（公网也可稳定连接）…', 'warn');
    try { this.lanApi.signal(room.code, room.myId, room.hostCid, { kind: 'relay_req' }).catch(() => { }); } catch (e) { }
    this.guestStartRelay(room);
  },
  guestStartRelay(room) {
    if (room !== this.room || room.relayStarted) return;
    clearTimeout(room.connectTimer); room.connectTimer = null;
    if (room.session && room.session.open) return; // 直连已成功，无需中继
    room.relayStarted = true; room.hostConnecting = false;
    if (room.session) { this.discardSession(room.session); room.session = null; }
    if (room.hostPc) {
      const pc = room.hostPc; room.hostPc = null;
      try { pc.onicecandidate = null; pc.oniceconnectionstatechange = null; } catch (e) { }
      try { pc.close(); } catch (e) { }
    }
    room.candQ = []; clearTimeout(room._candT); room._candT = 0; room._candOut = [];
    const url = this.lanApi.relayUrl(room.code, room.myId, 'guest');
    if (!url) {
      this.roomStatus('无法使用服务器中继：联机服务器地址无效', 'bad');
      this.roomGuestClosed(room);
      return;
    }
    const ch = new RelayChannel(url, { isHost: false });
    room.session = ch;
    room._helloSent = false; room._gotRoom = false;
    clearTimeout(room._helloTimer);
    ch.onopen = () => this.roomGuestOpen(room);
    ch.onmessage = (m) => this.roomGuestMsg(room, m);
    ch.onclose = () => { if (room === this.room && room.session === ch) this.roomGuestClosed(room); };
    if (ch.closed) { this.roomStatus('无法连接服务器中继：联机服务器地址无效', 'bad'); this.roomGuestClosed(room); }
  },
  async guestOnSignal(room, ev) {
    if (room !== this.room || room.role !== 'guest') return;
    const d = ev.data || {};
    if (d.kind === 'reject') { this.lanKickedOut(room, d.reason || '无法加入房间'); return; }
    if (d.kind === 'cand') { this.guestAddCands(room, d.cands || (d.cand ? [d.cand] : [])); return; }
    if (d.kind === 'relay') { this.guestStartRelay(room); return; }
    if (d.kind !== 'offer' || room.session || room.hostConnecting || room.relayStarted) return;
    if (room.connMode === 'relay') return; // 已选始终中继：忽略 WebRTC offer
    room.hostCid = room.hostCid || ev.from;
    room.hostConnecting = true;
    this.roomStatus('房主已响应，正在建立点对点连接…', 'warn');
    let off;
    try { off = await acceptOfferPeer(d.sdp, { iceServers: this.iceServers(), onCand: (c) => this.guestQueueCand(room, ev.from, c) }); }
    catch (e) {
      room.hostConnecting = false;
      if (room === this.room && !room.relayStarted) {
        this.roomStatus('点对点连接失败：' + (e.message || e), 'warn');
        this.guestFallbackRelay(room);
      }
      return;
    }
    if (room !== this.room || room.relayStarted || room.connMode === 'relay') {
      room.hostConnecting = false;
      try { off.session.close(0); } catch (e) { } try { off.pc.close(); } catch (e) { }
      return;
    }
    room.session = off.session; room.hostPc = off.pc;
    off.session.onopen = () => this.roomGuestOpen(room);
    off.session.onmessage = (m) => this.roomGuestMsg(room, m);
    off.session.onclose = () => { if (room === this.room && room.session === off.session) this.roomGuestClosed(room); };
    try {
      off.pc.oniceconnectionstatechange = () => {
        if (room !== this.room || room.relayStarted || room.hostPc !== off.pc) return;
        if (off.pc.iceConnectionState === 'failed') this.guestFallbackRelay(room);
      };
    } catch (e) { }
    const q = room.candQ; room.candQ = [];
    for (const c of q) { try { off.pc.addIceCandidate(c).catch(() => { }); } catch (e) { } }
    try { await this.lanApi.signal(room.code, room.myId, room.hostCid || ev.from, { kind: 'answer', sdp: off.answerSdp }); }
    catch (e) { if (room === this.room && room.session === off.session) this.roomGuestClosed(room); return; }
    if (off.session.open) this.roomGuestOpen(room);
    clearTimeout(room.connectTimer);
    room.connectTimer = setTimeout(() => this.guestFallbackRelay(room), RELAY_WAIT_MS);
  },
  roomGuestOpen(room) {
    if (room !== this.room || room._helloSent) return;
    room._helloSent = true; room.hostConnecting = false;
    clearTimeout(room.connectTimer); room.connectTimer = null;
    const sd = room.mySd || this.lanOwnSd();
    const n = (sd.blocks && sd.blocks.length) || 0;
    const via = room.session && room.session.kind === 'relay' ? '（服务器中继）' : '';
    this.roomStatus(`已连通房主${via}，正在交换战舰与房间信息…（发送 ${n} 方块）`, 'good');
    // 大船战舰数据会由通道自动分片发送，不再受单条消息大小上限影响
    const ok = room.session.send({ t: 'hello', name: room.nick, sd: this.serializeSd(sd) });
    if (!ok) { this.roomStatus('战舰数据发送失败：与房主的连接已断开，请退出房间后重试', 'bad'); return; }
    clearTimeout(room._helloTimer);
    room._helloTimer = setTimeout(() => {
      if (room !== this.room || room._gotRoom) return;
      this.roomStatus(`房主尚未确认收到战舰数据（${n} 方块）：可能仍在传输/处理中，请稍候；若一直无响应请退出房间重试`, 'warn');
    }, 15000);
  },
  roomGuestClosed(room) {
    if (room !== this.room) return;
    clearTimeout(room._helloTimer);
    clearTimeout(room.connectTimer); room.connectTimer = null;
    clearTimeout(room._candT); room._candT = 0;
    if (this.battle && !this.battle.ended) {
      if (room.phase === 'battle') {
        if (this.battle.config?.net?.authority) { this.markLobbyLost(room, '与房主的大厅连接已断开；当前对局由权威服务器继续，结束后请返回主菜单。'); return; }
        this.hostGoneDuringBattle(room, '与房主的连接已断开，房间已结束；请返回主菜单。'); return;
      }
      this.battle.handlePeerLeft(); return;
    }
    room.closed = true;
    room.goneMsg = this.state === 'result' ? '房主已关闭房间，本房间已结束；请返回主菜单。' : '与房主的连接已断开，请重新加入房间。';
    try { this.lanApi.stopPoll(); } catch (e) { }
    const r = room; this.room = null;
    try { if (r.session) r.session.close(0); } catch (e) { }
    if (this.state === 'result') this.updateRoomResultUI();
    if (this.lan && this.lan.open) {
      this.lanPane('home'); this.lanHomeRefresh(false);
      this.lanStatus(room.goneMsg, 'bad');
    } else if (this.state !== 'result') {
      this.updateMenu(); this.showScreen('menu');
    }
  },
  lanKickedOut(room, msg) {
    if (room !== this.room) return;
    if (this.battle && !this.battle.ended) { this.leaveRoom(); this.battle.handlePeerLeft(); return; }
    this.leaveRoom();
    if (this.lan && this.lan.open) this.lanStatus(msg, 'bad');
    else this.builderToast(msg);
  },

  // ===== 房间大厅操作（房主权威；客机请求，房主广播房间状态） =====
  canHostStart(room, allowLobby) {
    if (!room || room.role !== 'host' || room.starting) return false;
    if (room.phase === 'battle') return false;
    if (room.phase === 'lobby' && !allowLobby) return false;
    const ps = room.players;
    if (ps.length < 2) return false;
    if (new Set(ps.map(p => p.team)).size < 2) return false;
    for (const p of ps) {
      if (!p.ship || !p.ship.ok) return false;
      if (!this.shipInTonnage(p.ship, room.tonnage)) return false;
      if (p.host) {
        if (room.phase === 'result' && !p.ready) return false; // 再来一局：房主也需点准备
      } else {
        if (p.connected === false || !p.ready) return false;
      }
    }
    return true;
  },
  hostStartHint(room) {
    const ps = room.players;
    if (ps.length < 2) return '等待其他玩家加入…';
    if (new Set(ps.map(p => p.team)).size < 2) return '至少需要 2 支队伍有玩家（点击玩家旁的队伍按钮选边）';
    if (ps.some(p => !p.ship || !p.ship.ok)) return '有玩家的战舰无效，无法出战';
    const tnOff = ps.filter(p => !this.shipInTonnage(p.ship, room.tonnage));
    if (tnOff.length) return `吨位不符（要求 ${this.tonnageLabel(room.tonnage)}）：${tnOff.map(p => p.name).join('、')} 需更换战舰`;
    const wait = ps.filter(p => !p.host && !p.ready).map(p => p.name);
    if (wait.length) return `等待 ${wait.join('、')} 准备…`;
    const off = ps.filter(p => !p.host && p.connected === false);
    if (off.length) return `等待 ${off.map(p => p.name).join('、')} 重新连接…`;
    return '⚔ 开始战斗';
  },
  roomPickTeam(room, pid, team) {
    if (!room || room.phase !== 'lobby') return;
    const pl = room.players.find(p => p.id === pid); if (!pl) return;
    if (team < 0 || team >= room.teamCount || pl.team === team) return;
    if (room.role === 'host') {
      pl.team = team; pl.ready = false;
      this.broadcastRoom(room); this.afterRoomChange(room);
    } else if (pid === room.myId) {
      pl.team = team; pl.ready = false;
      if (room.session && room.session.open) room.session.send({ t: 'pick', team });
      this.renderRoom();
    }
  },
  roomToggleReady(room) {
    if (!room || room.phase !== 'lobby' || room.role !== 'guest') return;
    const me = room.players.find(p => p.id === room.myId); if (!me) return;
    const next = !me.ready;
    if (next) {
      const mySd = room.mySd || this.lanOwnSd();
      const mySum = mySd ? this.shipSummary(mySd) : me.ship;
      if (!this.shipInTonnage(mySum, room.tonnage)) {
        this.roomStatus(`你的战舰「${mySum.name}」总吨位 ${mySum.weight} t 不符合本房间吨位要求（${this.tonnageLabel(room.tonnage)}），请先更换出战战舰再准备`, 'bad');
        this.renderRoom();
        return;
      }
    }
    me.ready = next;
    if (room.session && room.session.open) room.session.send({ t: 'rdy', v: me.ready });
    this.renderRoom();
  },
  hostSetTeamCount(room, k) {
    if (!room || room.role !== 'host' || room.phase !== 'lobby') return;
    k = Math.max(MIN_TEAMS, Math.min(MAX_TEAMS, k | 0));
    if (k === room.teamCount) return;
    room.teamCount = k;
    room.players.forEach((p, i) => { if (p.team >= k) { p.team = i % k; p.ready = false; } });
    this.broadcastRoom(room); this.afterRoomChange(room);
  },
  hostAutoBalance(room) {
    if (!room || room.role !== 'host' || room.phase !== 'lobby') return;
    room.players.forEach((p, i) => { p.team = i % room.teamCount; if (!p.host) p.ready = false; });
    this.broadcastRoom(room); this.afterRoomChange(room);
  },
  // 房主：开始新一局（大厅开始 / 结算后再来一局共用）
  // 默认把战斗交给部署联机服务器的机器上的权威战斗服务（authority.mjs）模拟：房主浏览器也只是普通客户端。
  // 只有旧版服务器（/api/ping 没有 authority 字段或 authority.ok=false）才回退到 WebRTC 房主浏览器权威的兼容模式。
  async hostStartBattle(room) {
    if (!room || room.role !== 'host' || room.starting || room.phase === 'battle') return;
    if (!this.canHostStart(room, room.phase === 'lobby')) return;
    if (!room.players.every(p => p.host || (room.peers.get(p.id) && room.peers.get(p.id).session && room.peers.get(p.id).session.open))) return;
    const players = room.players.map(p => ({ id: p.id, name: p.name, team: p.team | 0, sd: p.sd.clone() }));
    room.starting = true;
    let pr = null;
    try { pr = await this.lanApi.probe(); } catch (e) { pr = null; }
    if (this.room !== room) return;
    if (!pr || !pr.ok) {
      room.starting = false; this.roomStatus('联机服务器不可用，无法开始战斗', 'bad'); this.renderRoom();
      return;
    }
    let authority = null; // { battleId, port, url }；null = 旧版服务器 → WebRTC 房主权威兼容模式
    if (pr.authority && pr.authority.ok && pr.authority.port) {
      const base = this.authorityBaseFrom(pr);
      if (!base) { room.starting = false; this.roomStatus('权威战斗服务地址无效，无法开始战斗', 'bad'); this.renderRoom(); return; }
      this.roomStatus('正在启动服务器权威战斗（战斗模拟运行在网关机器上）…', 'warn');
      try {
        const r = await fetch(base + '/api/battles', {
          method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ round: room.round + 1, teamCount: room.teamCount, players: players.map(p => ({ id: p.id, name: p.name, team: p.team, sd: this.serializeSd(p.sd) })) }),
        });
        let j = null; try { j = await r.json(); } catch (e) { }
        if (!j || !j.ok || !j.battleId) throw new Error((j && j.error) || ('HTTP ' + r.status));
        authority = { battleId: j.battleId, port: pr.authority.port, url: pr.authority.url || null };
      } catch (e) {
        if (this.room !== room) return;
        room.starting = false; this.roomStatus('无法启动服务器权威战斗：' + (e && e.message ? e.message : e), 'bad'); this.renderRoom();
        return;
      }
    } else {
      console.warn('[Iron Sea] 联机服务器未提供权威战斗服务：回退到 WebRTC 房主浏览器权威的兼容模式');
    }
    if (this.room !== room) return;
    room.phase = 'battle'; room.round++; room.starting = true;
    this.resetReady(room);
    for (const pl of room.players) {
      if (pl.host) continue;
      const peer = room.peers.get(pl.id);
      if (!peer || !peer.session || !peer.session.open) continue;
      const go = { t: 'go', round: room.round, teamCount: room.teamCount, roster: players.map(p => ({ id: p.id, name: p.name, team: p.team })) };
      if (authority) go.auth = authority;
      peer.session.send(go);
      for (const p of players) {
        if (p.id === pl.id) continue; // 客机自己的战舰本地已有
        peer.session.send({ t: 'sd', id: p.id, name: p.name, sd: this.serializeSd(p.sd) });
      }
    }
    this.beginNetBattle(room, 'host', players, authority);
  },
  guestTryStartBattle(room) {
    const pg = room.pendingGo;
    if (!pg || room._startingRound === pg.round) return;
    const roster = pg.roster;
    if (!roster.length) return;
    const ready = roster.every(p => p.id === room.myId ? !!room.mySd : room.sdMap.has(p.id));
    if (!ready) return;
    room._startingRound = pg.round;
    const players = roster.map(p => ({
      id: p.id, name: p.name, team: p.team | 0,
      sd: p.id === room.myId ? room.mySd.clone() : room.sdMap.get(p.id).clone(),
    }));
    const auth = pg.auth || null;
    room.pendingGo = null; room.sdMap.clear(); room.starting = false;
    this.beginNetBattle(room, 'guest', players, auth);
  },
  // 双方共用：用同一份 roster 创建联机战斗（主机/客机都按相同下标生成全部战舰）
  // authority != null：双方都作为权威服务器的客户端（role 配置为 guest → NetGuest + WS）；否则为 WebRTC 路径（房主权威 / 中继）
  beginNetBattle(room, role, players, authority = null) {
    if (this.builder) this.builder.stop();
    if (this.battle) { this.battle.dispose({ keepSession: true }); this.battle = null; }
    this.ais = [];
    const selfId = room.myId;
    let selfIdx = players.findIndex(p => p.id === selfId);
    if (selfIdx < 0) selfIdx = 0;
    const cfg = {
      playerSd: players[selfIdx].sd.clone(),
      ais: [],
      net: {
        role, room, myId: selfId,
        players: players.map(p => ({ id: p.id, name: p.name, team: p.team | 0, sd: p.sd.clone() })),
        peers: null, session: null,
      },
    };
    if (authority) {
      cfg.net.role = 'guest';
      cfg.net.serverAuth = true;
      cfg.net.authority = authority;
      const base = this.authorityBaseFrom({ authority });
      cfg.net.session = new WsSession(this.authorityWsUrl(base, authority.battleId, selfId));
    } else if (role === 'host') {
      const peers = [];
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.id === selfId) continue;
        const peer = room.peers.get(p.id);
        if (peer && peer.session) { peer.idx = i; peers.push({ cid: p.id, name: p.name, idx: i, session: peer.session }); }
      }
      cfg.net.peers = peers;
    } else {
      cfg.net.session = room.session;
    }
    room.phase = 'battle'; room.starting = false;
    if (this.lan) this.lan.open = false;
    $('lan-modal').classList.add('hidden');
    this.lastConfig = cfg;
    this.showScreen('battle');
    this.battle = new Battle(this, cfg);
    this.battle.start();
    this.sfx.resume();
  },
  // 房主视角：房间状态变化后的统一收尾（刷新界面 / 结算再来一局自动开局）
  afterRoomChange(room) {
    if (room !== this.room) return;
    if (this.lan && this.lan.open && this.room === room && !$('lan-room').classList.contains('hidden')) this.renderRoom();
    if (this.state === 'result' && this._resultRoom === room) this.updateRoomResultUI();
    if (room.role === 'host' && room.phase === 'result' && !room.starting && this.canHostStart(room, false)) {
      this.hostStartBattle(room);
    }
  },
  // 返回房间大厅（结算屏的「返回房间」按钮 / 客机收到房主回大厅）
  openRoomModal() {
    const room = this.room; if (!room) return;
    if (!this.lan) { this.lan = this.lanFresh(); this.lan.cid = room.myId; }
    this.lan.open = true;
    if (this.lan.homeTimer) { clearInterval(this.lan.homeTimer); this.lan.homeTimer = null; }
    $('lan-modal').classList.remove('hidden');
    this.lanPane('room');
    this.lanPopulateShips();
    this.renderRoom();
  },
  renderRoom() {
    const room = this.room; if (!room) return;
    $('room-code').textContent = room.code;
    $('room-you').textContent = `你是：${room.nick}${room.role === 'host' ? '（房主）' : ''}`;
    $('room-count').textContent = `${room.players.length}/${MAX_PLAYERS} 人`;
    const tc = $('room-teamcount'), ro = $('room-teamcount-ro'), ab = $('room-autobalance');
    if (room.role === 'host' && room.phase === 'lobby') {
      tc.classList.remove('hidden'); ro.classList.add('hidden'); ab.classList.remove('hidden');
      tc.innerHTML = '';
      for (let k = MIN_TEAMS; k <= MAX_TEAMS; k++) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'tcount-btn' + (room.teamCount === k ? ' active' : '');
        b.textContent = `${k} 队`;
        b.addEventListener('click', () => { this.sfx.click(); this.hostSetTeamCount(room, k); });
        tc.appendChild(b);
      }
    } else {
      tc.classList.add('hidden'); ro.classList.remove('hidden'); ab.classList.add('hidden');
      ro.textContent = `${room.teamCount} 队`;
    }
    // ===== 吨位档次要求（房主可在房间大厅设置；客机只读展示）=====
    const tn = this.tonnageNorm(room.tonnage);
    const canSetTn = room.role === 'host' && room.phase === 'lobby';
    const tnEdit = $('room-tonnage-edit'), tnRo = $('room-tonnage-ro');
    if (tnEdit) tnEdit.classList.toggle('hidden', !canSetTn);
    if (tnRo) { tnRo.textContent = `要求：${this.tonnageLabel(tn)}`; tnRo.classList.toggle('hidden', canSetTn); }
    const tnSel = $('room-tonnage-preset'), tnMin = $('room-tonnage-min'), tnMax = $('room-tonnage-max'), tnCustom = $('room-tonnage-custom');
    if (canSetTn && tnSel) {
      const pre = this.tonnagePresetOf(tn);
      if (tnSel.value !== pre) tnSel.value = pre;
      if (tnCustom) tnCustom.classList.toggle('hidden', pre !== 'custom');
      if (tnMin && document.activeElement !== tnMin) tnMin.value = tn.min ? String(tn.min) : '';
      if (tnMax && document.activeElement !== tnMax) tnMax.value = tn.max ? String(tn.max) : '';
    }
    const meP = room.players.find(p => p.id === room.myId);
    const mySum = meP && meP.ship;
    const note = $('room-tonnage-note');
    if (note) {
      if (!tn.min && !tn.max) note.innerHTML = '';
      else if (!mySum || (!mySum.count && !mySum.weight)) note.innerHTML = '';
      else if (this.shipInTonnage(mySum, tn)) note.innerHTML = `<span class="ok">✓ 你的战舰「${this.esc(mySum.name)}」总吨位 ${mySum.weight} t，符合本房间吨位要求（${this.tonnageLabel(tn)}）</span>`;
      else note.innerHTML = `<span class="bad">✗ 你的战舰「${this.esc(mySum.name)}」总吨位 ${mySum.weight} t 不符合本房间吨位要求（${this.tonnageLabel(tn)}）：${room.role === 'guest' ? '请更换出战战舰后才能准备/出战' : '请更换战舰或调整要求后才能开始战斗'}</span>`;
    }
    const box = $('room-players');
    box.innerHTML = '';
    if (!room.players.length) {
      box.innerHTML = `<div class="empty-tip">${room.role === 'guest' ? '正在等待房主同步房间信息…' : '还没有玩家，等待其他人加入房间 ' + room.code + '…'}</div>`;
    }
    for (const pl of room.players) {
      const row = document.createElement('div');
      const tnOk = !pl.ship || this.shipInTonnage(pl.ship, tn);
      row.className = 'room-player' + (pl.id === room.myId ? ' me' : '') + (tnOk ? '' : ' out-tonnage');
      const canEditTeam = room.phase === 'lobby' && (room.role === 'host' || pl.id === room.myId);
      const info = pl.ship ? `${pl.ship.name} · ${pl.ship.count} 块 · ${pl.ship.weight} t${pl.ship.sunk ? ' · 会沉没' : ''}${tnOk ? '' : ' · 吨位不符'}` : '未选择战舰';
      let chips = '';
      for (let t = 0; t < room.teamCount; t++) {
        const ti = teamInfo(t);
        const on = pl.team === t;
        chips += `<button type="button" class="tchip${on ? ' active' : ''}" data-t="${t}" ${canEditTeam ? '' : 'disabled'} style="${on ? `background:${ti.color};border-color:${ti.color};color:#fff` : `color:${ti.color}`}">${ti.name}</button>`;
      }
      let stateTxt = '';
      if (pl.host) stateTxt = '<span class="rp-state host">房主</span>';
      else if (!tnOk && (room.phase === 'lobby' || room.phase === 'result')) stateTxt = '<span class="rp-state tonnage">吨位不符</span>';
      else if (room.phase === 'lobby' || room.phase === 'result') stateTxt = pl.ready ? '<span class="rp-state ready">已准备</span>' : '<span class="rp-state">未准备</span>';
      row.innerHTML = `<span class="rp-dot" style="background:${teamColor(pl.team)}"></span>
        <span class="rp-name">${this.esc(pl.name)}${pl.id === room.myId ? ' <em>你</em>' : ''}${pl.host ? ' <em>房主</em>' : ''}</span>
        <span class="rp-ship" title="${this.esc(info)}">${this.esc(info)}</span>
        <span class="rp-teams">${chips}</span>${stateTxt}`;
      row.querySelectorAll('.tchip').forEach(btn => {
        btn.addEventListener('click', () => { this.sfx.click(); this.roomPickTeam(room, pl.id, btn.dataset.t | 0); });
      });
      box.appendChild(row);
    }
    const startBtn = $('room-start'), readyBtn = $('room-ready');
    if (room.role === 'host') {
      startBtn.classList.remove('hidden'); readyBtn.classList.add('hidden');
      const okStart = this.canHostStart(room, room.phase === 'lobby');
      startBtn.disabled = !okStart;
      startBtn.textContent = room.phase === 'lobby' ? (okStart ? '⚔ 开始战斗' : this.hostStartHint(room)) : '等待下一局…';
    } else {
      startBtn.classList.add('hidden'); readyBtn.classList.remove('hidden');
      const me = room.players.find(p => p.id === room.myId);
      const rdy = !!(me && me.ready);
      const ownOk = !!me && this.shipInTonnage(me.ship, tn);
      readyBtn.disabled = room.phase !== 'lobby' || !me || !ownOk;
      readyBtn.className = 'btn' + (rdy ? '' : ' btn-primary');
      readyBtn.textContent = (room.phase === 'lobby' && me && !ownOk) ? '吨位不符' : (rdy ? '取消准备' : '准备');
    }
  },

  // 复制邀请链接（好友打开 ?room=CODE 页面会自动打开联机并加入房间）
  copyInviteLink() {
    const room = this.room; if (!room) return;
    const ib = this.inviteBase();
    if (!ib) {
      this.roomStatus(`当前通过 localhost 打开页面且服务器未配置公网地址，无法生成好友可用的邀请链接：请让好友打开你的局域网/公网服务器地址，再输入房间码 ${room.code}`, 'warn');
      return;
    }
    const link = `${ib}/index.html?room=${room.code}`;
    const done = () => this.roomStatus(`邀请链接已复制：${link}（好友打开即自动加入房间；也可只发房间码 ${room.code}）`, 'good');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(done).catch(done);
      else done();
    } catch (e) { done(); }
  },

  // 主动离开房间（通知对端并关闭数据通道与信令轮询）
  leaveRoom(opts = {}) {
    const room = this.room;
    if (!room) return;
    this.room = null;
    clearTimeout(room.connectTimer); room.connectTimer = null;
    clearTimeout(room._candT); room._candT = 0;
    if (room.role === 'host') {
      for (const p of room.peers.values()) {
        if (!p) continue;
        clearTimeout(p.connectTimer); p.connectTimer = null;
        clearTimeout(p.hsTimer);
        clearTimeout(p._candT); p._candT = 0;
        if (!p.session) continue;
        try { p.session.send({ t: 'bye' }); } catch (e) { }
        try { p.session.close(20); } catch (e) { }
      }
      room.peers.clear();
    } else if (room.session) {
      try { room.session.send({ t: 'bye' }); } catch (e) { }
      try { room.session.close(20); } catch (e) { }
    }
    try { this.lanApi.stopPoll(); } catch (e) { }
    try { this.lanApi.leaveRoom(room.code, room.myId); } catch (e) { }
    if (this._resultRoom === room && this.state === 'result') {
      room.closed = true; room.goneMsg = room.goneMsg || '你已离开房间，本房间已结束；请返回主菜单。';
      this.updateRoomResultUI();
    }
    if (this.lan && this.lan.open && !opts.keepModal) {
      // 房间界面开着：回到首页并刷新房间列表
      const l = this.lan;
      if (l.homeTimer) { clearInterval(l.homeTimer); l.homeTimer = null; }
      this.lanPane('home');
      this.lanStatus('已离开房间，可重新创建或加入其它房间', '');
      this.lanHomeRefresh(false);
      l.homeTimer = setInterval(() => {
        if (!this.lan || this.lan !== l || !l.open) return;
        if ($('lan-home').classList.contains('hidden') || this.room) return;
        if (!l.apiOk) this.lanHomeRefresh(false); else this.lanRefreshRooms();
      }, 2500);
    }
  },

  bindLan() {
    $('btn-lan-battle').addEventListener('click', () => { this.sfx.click(); this.openLan(); });
    $('lan-close').addEventListener('click', () => { this.sfx.click(); this.closeLan(); });
    $('lan-nick').addEventListener('change', () => { this.lanGetNick(); });
    $('lan-btn-refresh').addEventListener('click', () => { this.sfx.click(); this.lanHomeRefresh(false); });
    $('lan-ship-select').addEventListener('change', (e) => { this.sfx.click(); this.lanPickShip(e.target.value); });
    $('room-ship-select').addEventListener('change', (e) => { this.sfx.click(); this.lanPickShip(e.target.value); });
    $('lan-btn-server').addEventListener('click', () => { this.sfx.click(); this.lanApplyServer(true); });
    const cmode = $('lan-conn-mode');
    if (cmode) cmode.addEventListener('change', (e) => { this.sfx.click(); this.lanSetConnMode(e.target.value); });
    const clink = $('room-copy-link');
    if (clink) clink.addEventListener('click', () => { this.sfx.click(); this.copyInviteLink(); });
    $('lan-server-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.sfx.click(); this.lanApplyServer(true); } });
    $('lan-btn-import').addEventListener('click', () => { this.sfx.click(); this.lanImportPick(false); });
    $('room-btn-import').addEventListener('click', () => { this.sfx.click(); this.lanImportPick(true); });
    $('lan-import-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0]; e.target.value = '';
      if (file) await this.lanImportFile(file);
    });
    $('lan-btn-host').addEventListener('click', () => { this.sfx.click(); this.lanCreateRoom(); });
    $('lan-btn-join').addEventListener('click', () => { this.sfx.click(); this.lanJoinRoom(); });
    $('lan-code-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.sfx.click(); this.lanJoinRoom(); } });
    $('lan-code-in').addEventListener('input', (e) => { const v = String(e.target.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4); if (e.target.value !== v) e.target.value = v; });
    $('room-start').addEventListener('click', () => { this.sfx.click(); this.hostStartBattle(this.room); });
    $('room-ready').addEventListener('click', () => { this.sfx.click(); this.roomToggleReady(this.room); });
    $('room-leave').addEventListener('click', () => { this.sfx.click(); this.leaveRoom(); });
    $('room-autobalance').addEventListener('click', () => { this.sfx.click(); this.hostAutoBalance(this.room); });
    const tnPreset = $('room-tonnage-preset');
    if (tnPreset) tnPreset.addEventListener('change', (e) => {
      const room = this.room; if (!room || room.role !== 'host' || room.phase !== 'lobby') return;
      const v = e.target.value; this.sfx.click();
      if (v === 'custom') {
        const wrap = $('room-tonnage-custom'); if (wrap) wrap.classList.remove('hidden');
        const mi = $('room-tonnage-min');
        if (mi) { if (!mi.value && room.tonnage && room.tonnage.min) mi.value = String(room.tonnage.min); try { mi.focus(); } catch (err) { } }
        return;
      }
      const map = { any: [0, 0], light: [0, 500], medium: [500, 1500], heavy: [1500, 0] };
      const r = map[v] || [0, 0];
      this.hostSetTonnage(room, r[0], r[1]);
    });
    const applyTonnage = () => {
      const room = this.room; if (!room || room.role !== 'host' || room.phase !== 'lobby') return;
      this.sfx.click();
      const mn = $('room-tonnage-min'), mx = $('room-tonnage-max');
      this.hostSetTonnage(room, mn ? mn.value : 0, mx ? mx.value : 0);
    };
    const tnApply = $('room-tonnage-apply');
    if (tnApply) tnApply.addEventListener('click', applyTonnage);
    for (const id of ['room-tonnage-min', 'room-tonnage-max']) {
      const el = $(id);
      if (el) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyTonnage(); } });
    }
    $('room-copy-code').addEventListener('click', () => {
      const room = this.room; if (!room) return;
      const done = () => this.roomStatus(`房间码 ${room.code} 已复制，发给好友即可加入`, 'good');
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(room.code).then(done).catch(done);
        else done();
      } catch (e) { done(); }
    });
  },

  // ---------- 结算 ----------
  bindResult() {
    $('btn-result-again').addEventListener('click', () => {
      const room = this.room;
      if (room) {
        // 联机房间：所有玩家点「再来一局」准备后，由房主自动开始下一局（沿用房间内各自战舰）
        if (this.state !== 'result' || room.phase !== 'result') return;
        const me = room.players.find(p => p.id === room.myId);
        if (!me || me.ready) return;
        if (room.role === 'host') {
          me.ready = true;
          this.broadcastRoom(room);
          this.afterRoomChange(room);
          this.updateRoomResultUI();
        } else {
          if (!room.session || !room.session.open) { this.roomGuestClosed(room); return; }
          me.ready = true;
          room.session.send({ t: 'rdy', v: true });
          this.updateRoomResultUI();
        }
        return;
      }
      if (this._resultRoom) { this.updateRoomResultUI(); return; } // 联机房间已结束
      if (!this.lastConfig) { this.gotoSetup(); return; }
      this.showScreen('battle');
      if (this.battle) { this.battle.dispose(); this.battle = null; }
      this.battle = new Battle(this, {
        playerSd: this.lastConfig.playerSd.clone(),
        ais: this.lastConfig.ais.map(a => ({ ...a, sd: a.sd.clone() })),
      });
      this.battle.start();
    });
    $('btn-result-room').addEventListener('click', () => {
      const room = this.room;
      if (!room || room.phase === 'battle') return;
      this.sfx.click();
      if (room.role === 'host') {
        room.phase = 'lobby'; room.starting = false; this.resetReady(room);
        this.broadcastRoom(room);
        this.openRoomModal();
      } else {
        if (room.session && room.session.open) room.session.send({ t: 'back' });
        this.roomStatus('正在返回房间大厅…', 'warn');
      }
    });
    $('btn-result-builder').addEventListener('click', () => {
      const wasNet = !!this.room || !!this._resultRoom;
      this.leaveRoom();
      if (wasNet) { this._resultRoom = null; this.updateMenu(); this.showScreen('menu'); return; }
      this.gotoBuilder();
    });
    $('btn-result-menu').addEventListener('click', () => {
      this.leaveRoom();
      this._resultRoom = null;
      this.updateMenu(); this.showScreen('menu');
    });
  },
  // 结算屏上的房间消息（战斗期间 NetHost/NetGuest 转发；结算后直接由房间处理器接管）
  onRoomMessage(m, peer) {
    const room = this.room;
    if (!room || !m) return;
    if (room.role === 'guest') {
      if (m.t === 'room' || m.t === 'go' || m.t === 'sd' || m.t === 'reject') this.roomGuestMsg(room, m);
    } else if (peer) {
      if (m.t === 'rdy' || m.t === 'back' || m.t === 'pick' || m.t === 'ship' || m.t === 'hello' || m.t === 'bye') this.roomHostMsg(room, peer, m);
    }
  },
  // 联机结算屏的房间状态（房间码 / 队伍 / 准备情况 / 再来一局提示）
  updateRoomResultUI() {
    const netEl = $('result-net'), again = $('btn-result-again'), roomBtn = $('btn-result-room');
    const res = this._resultRoom;
    if (!res) {
      if (netEl) { netEl.style.display = 'none'; netEl.textContent = ''; }
      if (roomBtn) roomBtn.style.display = 'none';
      return;
    }
    const room = this.room;
    if (netEl) netEl.style.display = '';
    if (!room || room.closed) {
      if (again) { again.style.display = ''; again.disabled = true; again.textContent = '房间已结束'; }
      if (roomBtn) roomBtn.style.display = 'none';
      if (netEl) netEl.textContent = res.goneMsg || '房间已结束；请返回主菜单重新创建或加入房间。';
      return;
    }
    if (roomBtn) { roomBtn.style.display = ''; roomBtn.textContent = '返回房间大厅'; }
    const lines = room.players.map(p => {
      const isMe = p.id === room.myId;
      const rdy = p.host ? (p.ready ? '已准备' : '未准备') : (p.ready ? '已准备' : '未准备');
      return `<span class="rn-p"><i style="background:${teamColor(p.team)}"></i>${this.esc(p.name)}${isMe ? '（你）' : ''} · ${teamName(p.team)}${p.host ? ' · 房主' : ''} · ${rdy}</span>`;
    }).join('');
    let tip;
    if (room.starting) tip = '正在开始下一局…';
    else {
      const allReady = room.players.every(p => p.host ? p.ready : (p.connected !== false && p.ready));
      const occupied = new Set(room.players.map(p => p.team)).size >= 2;
      const me = room.players.find(p => p.id === room.myId);
      if (allReady && occupied) tip = '所有玩家已准备，即将开始下一局…';
      else if (me && me.ready) tip = '你已准备，等待其他玩家准备后自动开始下一局；也可点「返回房间大厅」重新选边 / 换船。';
      else tip = '所有玩家点击「再来一局」准备后自动开始下一局（沿用各自战舰）；想换船 / 重新选边可点「返回房间大厅」。';
    }
    if (netEl) netEl.innerHTML = `<div class="rn-head">房间 <b>${this.esc(room.code)}</b> · ${room.teamCount} 队 · 第 ${room.round} 局</div><div class="rn-list">${lines}</div><div class="rn-tip">${tip}</div>`;
    if (again) {
      again.style.display = '';
      const me = room.players.find(p => p.id === room.myId);
      const rdy = !!(me && me.ready);
      again.disabled = rdy || !!room.starting || !me;
      again.textContent = rdy ? (room.starting ? '正在开始…' : '已准备 · 等待其他玩家') : '再来一局';
    }
  },

  showResult(st, config) {
    const isNet = !!(config && config.net);
    // 联机结算保留房间连接，供所有玩家准备后再来一局；单机结算正常销毁对局
    if (this.battle) { this.battle.dispose(isNet ? { keepSession: true } : undefined); this.battle = null; }
    this.showScreen('result');
    const card = document.querySelector('.result-card');
    card.classList.toggle('win', st.win); card.classList.toggle('lose', !st.win);
    $('result-kicker').textContent = st.win ? 'VICTORY · BATTLE REPORT' : 'DEFEAT · BATTLE REPORT';
    $('result-title').textContent = st.win ? '胜利' : '战败';
    $('result-sub').textContent = st.reason || '';
    const again = $('btn-result-again');
    const netEl = $('result-net');
    const roomBtn = $('btn-result-room');
    const room = isNet ? this.room : null;
    if (room) {
      this._resultRoom = room;
      // 结算阶段：房主把房间切到 result 并广播（重置所有玩家准备状态），随后由 app 接管全部连接的消息
      room.phase = 'result'; room.starting = false;
      this.resetReady(room);
      if (room.role === 'host') {
        for (const peer of room.peers.values()) {
          if (!peer.session) continue;
          peer.session.onmessage = (m) => this.roomHostMsg(room, peer, m);
          peer.session.onclose = () => this.roomHostPeerGone(room, peer);
        }
        this.broadcastRoom(room);
      } else if (room.session) {
        room.session.onmessage = (m) => this.roomGuestMsg(room, m);
        room.session.onclose = () => this.roomGuestClosed(room);
      }
      if (this.lan) this.lan.open = false;
      $('lan-modal').classList.add('hidden');
      this.updateRoomResultUI();
    } else {
      this._resultRoom = isNet ? this._resultRoom : null;
      if (isNet && this._resultRoom) {
        this.updateRoomResultUI();
      } else {
        if (again) { again.style.display = ''; again.disabled = false; again.textContent = '再来一局'; }
        if (roomBtn) roomBtn.style.display = 'none';
        if (netEl) { netEl.style.display = 'none'; netEl.textContent = ''; }
      }
    }
    const mm = Math.floor(st.time / 60), ss = Math.floor(st.time % 60);
    $('result-stats').innerHTML = `
      <div><span>作战时长</span><b>${mm}分${String(ss).padStart(2, '0')}秒</b></div>
      <div><span>击沉敌舰</span><b>${st.kills}</b></div>
      <div><span>开火次数</span><b>${st.shots}</b></div>
      <div><span>成功拦截</span><b>${st.intercepted}</b></div>
      <div><span>损管修复</span><b>${st.repairs}</b></div>
      <div><span>损失友军</span><b>${st.lost}</b></div>`;
  },
};

window.__app = app;
app.init();
