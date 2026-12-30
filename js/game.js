// 战斗场景：生成舰船、驾驶、武器操控（第一人称）、HUD（仪表盘/雷达图/舰体情况图）
import * as THREE from '../lib/three.module.js';
import { TT, ammoName, rangeOf, damageOf, blastOf } from './data.js?v=0.1.4';
import { createOcean, createSky, Effects, waveHeight, clamp, angDiff, SEA_FX } from './naval.js?v=0.1.4';
import { FloodFX } from './floodfx.js?v=0.1.4';
import { DiagTracer } from './diag.js?v=0.1.4';
import { Warship } from './ship.js?v=0.1.4';
import { Weapons } from './weapons.js?v=0.1.4';
import { updateWeaponSystems, launchMissile, aimRotaryWorld, muzzleSpeedOf } from './weaponsys.js?v=0.1.4';
import { initAI, updateAI, AI_SKILL } from './ai.js?v=0.1.4';
import { updateAutoFire } from './autofire.js?v=0.1.4';
import { drawTopView } from './builder.js?v=0.1.4';
import { IslandField } from './islands.js?v=0.1.4';
import { AirSystem } from './air.js?v=0.1.4';
import { NetHost, NetGuest } from './net.js?v=0.1.4';
import { teamName, teamColor } from './teams.js?v=0.1.4';

const $ = id => document.getElementById(id);
const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
const STEP = 1 / 60;
const VISUAL_RANGE = 450; // 无雷达时的目视探测距离
// 视线与轴对齐包围盒求交（返回进入距离 t，不相交返回 -1）
function rayAabb(o, d, minx, miny, minz, maxx, maxy, maxz) {
  let tmin = 0, tmax = 1e9;
  const ds = [d.x, d.y, d.z], os = [o.x, o.y, o.z], mn = [minx, miny, minz], mx = [maxx, maxy, maxz];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(ds[i]) < 1e-9) { if (os[i] < mn[i] || os[i] > mx[i]) return -1; }
    else {
      let t1 = (mn[i] - os[i]) / ds[i], t2 = (mx[i] - os[i]) / ds[i];
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmin > tmax) return -1;
    }
  }
  return tmin;
}

// 2D OBB（船体水平投影）碰撞检测：返回最小分离轴（从 A 指向 B）、穿透深度与接触点
function shipObb(s) {
  const cx = (s.minX + s.maxX) / 2, cz = (s.minZ + s.maxZ) / 2;
  const c = Math.cos(s.heading), sn = Math.sin(s.heading);
  return {
    cx: s.x + cx * c + cz * sn, cz: s.z - cx * sn + cz * c,
    hx: Math.max(0.5, (s.maxX - s.minX) / 2), hz: Math.max(0.5, (s.maxZ - s.minZ) / 2),
    ax: c, az: -sn, bx: sn, bz: c,
  };
}
function obbContact(A, B) {
  const dx = B.cx - A.cx, dz = B.cz - A.cz;
  const axes = [[A.ax, A.az], [A.bx, A.bz], [B.ax, B.az], [B.bx, B.bz]];
  let best = null;
  for (const [ux, uz] of axes) {
    const ra = A.hx * Math.abs(A.ax * ux + A.az * uz) + A.hz * Math.abs(A.bx * ux + A.bz * uz);
    const rb = B.hx * Math.abs(B.ax * ux + B.az * uz) + B.hz * Math.abs(B.bx * ux + B.bz * uz);
    const d = dx * ux + dz * uz;
    const overlap = ra + rb - Math.abs(d);
    if (overlap <= 0) return null;
    if (!best || overlap < best.depth) {
      const sgn = d < 0 ? -1 : 1;
      best = { nx: ux * sgn, nz: uz * sgn, depth: overlap, ra, rb };
    }
  }
  if (!best) return null;
  const pAx = A.cx + best.nx * best.ra, pAz = A.cz + best.nz * best.ra;
  const pBx = B.cx - best.nx * best.rb, pBz = B.cz - best.nz * best.rb;
  best.px = (pAx + pBx) * 0.5; best.pz = (pAz + pBz) * 0.5;
  return best;
}

export class Battle {
  constructor(app, config) {
    this.app = app;
    this.config = config;
    this.headless = !!config.headless; // 服务器权威模式：在 Node.js 中只跑模拟，不创建渲染器 / HUD / 输入监听
    this.canvas = this.headless ? null : $('battle-canvas');
    if (this.headless) {
      this.renderer = null;
      this.camera = null;
      this.scene = new THREE.Scene();
      this.sky = null; this.ocean = null;
      const noop = () => { };
      const makeNoop = () => new Proxy({}, {
        get(t, p) { if (typeof p !== 'string') return undefined; if (!(p in t)) t[p] = noop; return t[p]; },
        set(t, p, v) { t[p] = v; return true; },
      });
      this.effects = config.effects || makeNoop();
      this.sfx = config.sfx || makeNoop();
      this.floodFX = null; // 服务器权威无渲染模式不创建进水视觉特效（依赖 canvas 贴图）
      this.diag = null; // 服务器权威无渲染模式不创建诊断追踪器（依赖 renderer/canvas/DOM）
    } else {
      this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: 'high-performance' });
      this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.08;
      this.scene = new THREE.Scene();
      this.scene.fog = new THREE.FogExp2(0xa9c7dd, 0.00085);
      this.camera = new THREE.PerspectiveCamera(58, 1, 0.25, 7000);
      this.scene.add(new THREE.HemisphereLight(0xd2ebff, 0x26405a, 1.0));
      const sun = new THREE.DirectionalLight(0xfff0d8, 2.2); sun.position.set(60, 90, 40); this.scene.add(sun);
      this.sky = createSky(this.scene);
      this.ocean = createOcean(this.scene);
      this.effects = new Effects(this.scene);
      this.floodFX = new FloodFX(this.scene);
      this.diag = new DiagTracer(this); // 实战诊断追踪器：自动扫描海面遮挡破洞 + F4 手动抓拍（见 js/diag.js）
      this.sfx = app.sfx;
    }
    // 带山脉的岛屿地形：遮挡视线、雷达、炮弹与导弹
    this.islands = new IslandField(this.scene, this.config.islands === false ? { empty: true } : {});
    this.weapons = new Weapons(this);
    this.air = new AirSystem(this);
    this.ships = [];
    this.spawnQueue = [];
    this.deferred = [];
    this.radarPings = [];
    this.time = 0;
    this.active = false; this.paused = false; this.ended = false;
    this.acc = 0;
    this.contacts = [];
    this.contactT = 0;
    this.stats = { shots: 0, intercepted: 0, repairs: 0, kills: 0, time: 0, lost: 0 };
    this.endTimer = -1; this.endResult = null;
    this.fp = null;
    this.keys = {};
    this.cam = { theta: 0.0, dist: 38, phi: 0.42, pos: new THREE.Vector3(), look: new THREE.Vector3() };
    this.shake = 0; this.recoil = 0;
    this.drag = false; this.lastX = 0; this.lastY = 0; this.dragMoved = 0;
    this.tacIndex = -1;
    this.alertText = '';
    this.hitMarkerT = 0;
    this.startLabelT = 5.5; // 开局敌我标注显示时长（秒）
    this.netMode = config.net?.role || null; // null | 'host' | 'guest' | 'server'
    this.netHost = null; this.netGuest = null;
    this.netMenuOpen = false;
    this.spectate = null;       // 多队联机：本舰沉没但队伍仍在作战时跟随观战的舰船
    this.selfIndex = 0;         // 本端战舰在 this.ships 中的下标

    this.buildShips();
    this.air.sync();
    if (this.headless) return; // 服务器权威：不建 HUD、不绑定输入、不需要相机
    this.buildHUD();
    this.bindInput();
    this.resize();
    this.updateCamera(0, true);
    if (this.netMode === 'host' && config.net?.peers) this.netHost = new NetHost(this, config.net.peers);
    else if (this.netMode === 'guest' && config.net?.session) this.netGuest = new NetGuest(this, config.net.session, this.selfIndex);
    if (this.netMode) {
      const hv = $('hud-version');
      if (hv) hv.textContent = this.netMode === 'host' ? 'v0.1.4 · 联机主机' : (config.net?.serverAuth ? 'v0.1.4 · 服务器权威' : 'v0.1.4 · 联机客机');
    }
  }

  // ================= 舰船生成 =================
  buildShips() {
    // 联机多队：所有端按同一份 roster 顺序生成全部玩家战舰（快照/输入按该下标对应）。
    // 同队战舰在圆周上相邻列队、船头朝向中心；2 队时队 0 在 -X、队 1 在 +X（与旧 1v1 阵位一致）。
    if (this.netMode) {
      const net = this.config.net;
      const roster = (net.players && net.players.length) ? net.players : [];
      const isServer = this.netMode === 'server'; // 权威服务器：所有战舰都是客机舰（由 NetHost 根据玩家输入驱动）
      let selfIdx = roster.findIndex(p => p.id === net.myId);
      if (selfIdx < 0) selfIdx = 0;
      this.selfIndex = isServer ? -1 : selfIdx;
      const R = 430, GAP = 110;
      const teamIds = [...new Set(roster.map(p => p.team | 0))].sort((a, b) => a - b);
      const T = Math.max(1, teamIds.length);
      const slot = new Array(roster.length);
      teamIds.forEach((team, ti) => {
        const idxs = [];
        roster.forEach((p, i) => { if ((p.team | 0) === team) idxs.push(i); });
        const base = Math.PI + ti * Math.PI * 2 / T;
        idxs.forEach((ri, k) => {
          const ang = base + (k - (idxs.length - 1) / 2) * (GAP / R);
          const x = Math.cos(ang) * R, z = Math.sin(ang) * R;
          slot[ri] = { x, z, heading: Math.atan2(z, -x) }; // 船首方向 (cos h, -sin h) 指向圆心
        });
      });
      this.ships = roster.map((p, i) => {
        const isSelf = !isServer && i === selfIdx;
        const q = slot[i];
        return new Warship(this, p.sd, {
          id: 'p' + p.id, name: p.name || '玩家',
          isPlayer: isSelf, isGuest: !isSelf, team: p.team | 0,
          x: q.x, z: q.z, heading: q.heading,
        });
      });
      this.player = isServer ? null : this.ships[selfIdx];
      for (const s of this.ships) s.syncWorld(0);
      return;
    }
    const ais = this.config.ais || [];
    // 同阵营聚簇出生：蓝方（玩家 + 友军）在 -X 侧编队，红方（敌军）在 +X 侧编队，两队相距约 1.5km 相向而行；
    // 同队舰船并排 / 错位排在旗舰侧后方（横向 94m、纵向 78m），既紧凑又不重叠。
    const D = 760;
    const form = (k) => {
      if (k === 0) return { back: 0, lat: 0 };
      const row = Math.ceil(k / 2);
      const sgn = (k % 2 === 1) ? 1 : -1;
      return { back: row * 78, lat: sgn * (94 + (row - 1) * 12) };
    };
    // 玩家（蓝方旗舰，编队最前方居中）
    this.player = new Warship(this, this.config.playerSd, { id: 'player', name: this.config.playerSd.meta?.name || '我的战舰', isPlayer: true, team: 0, x: -D, z: 0, heading: 0 });
    this.ships.push(this.player);
    let blueK = 1, redK = 0;
    ais.forEach((a, i) => {
      const ally = !!a.ally;
      const k = ally ? blueK++ : redK++;
      const f = form(k);
      const x = ally ? (-D - f.back) : (D + f.back);
      const z = ally ? f.lat : -f.lat;
      const h = ally ? 0 : Math.PI;
      const s = new Warship(this, a.sd, { id: 'ai' + i, name: a.name || a.sd.meta?.name || ('AI ' + (i + 1)), team: ally ? 0 : 1, x, z, heading: h });
      // 所有敌舰/友军 AI 使用统一火控水平（不随等级提高命中率）
      initAI(s, { skill: AI_SKILL });
      if (ally) s.ai.ally = true;
      this.ships.push(s);
    });
    // 让所有舰船初始化世界矩阵
    for (const s of this.ships) s.syncWorld(0);
  }

  // 岛屿地形高度（米，0 = 海平面）
  islandHeightAt(x, z) { return this.islands ? this.islands.heightAt(x, z) : 0; }
  seabedAt(x, z) { return this.islands ? this.islands.seabedAt(x, z) : -40; }
  // 两点之间视线是否被山体/岛屿遮挡（眼高默认取舰体水线以上 9m）
  losBlocked(a, b) {
    if (!this.islands || !this.islands.list.length) return false;
    const ay = Math.max(9, (a.y || 0) + 9), by = Math.max(9, (b.y || 0) + 9);
    return this.islands.losBlocked(a.x, ay, a.z, b.x, by, b.z);
  }

  // ================= HUD 初始化 =================
  buildHUD() {
    this.dom = {
      speed: $('dash-speed'), heading: $('dash-heading'), turn: $('dash-turn'), power: $('dash-power'),
      throttle: $('dash-throttle'), draft: $('dash-draft'), flood: $('dash-flood'), hull: $('dash-hull'),
      barThrottle: $('bar-throttle'), barDraft: $('bar-draft'), barFlood: $('bar-flood'), barHull: $('bar-hull'),
      status: $('dash-status'), radar: $('radar-canvas'), radarLabel: $('radar-range-label'),
      diagram: $('ship-diagram'), diagramLabel: $('diagram-label'),
      toast: $('hud-toast'), alert: $('hud-alert'), vignette: $('damage-vignette'),
      objective: $('hud-objective'), teamStatus: $('hud-team-status'), crosshair: $('crosshair'), fpOverlay: $('fp-overlay'), fpHelp: $('fp-help'),
      weaponBar: $('weapon-bar'),
    };
    this.dom.vignette.style.opacity = 0;
    this.dom.alert.textContent = '';
    // 武器栏
    this.weaponSlots = [];
    this.hoverSlot = null;
    this.dom.weaponBar.innerHTML = '';
    let keyIdx = 0;
    for (const b of this.player.blocks) {
      const cat = TT[b.type].cat;
      if (cat !== 'weapon' && cat !== 'ammo') continue;
      const controllable = (b.type !== 'ciws' && b.type !== 'radar');
      const toggleable = controllable || b.type === 'ciws'; // 所有武器（含近防炮）都可以开关自动射击
      const el = document.createElement('div');
      el.className = 'wslot' + (controllable ? '' : ' auto');
      const key = controllable && keyIdx < 9 ? String(++keyIdx) : (b.type === 'ciws' ? '近防' : '雷达');
      el.innerHTML = `<span class="wk">${key}</span><div class="wn">${TT[b.type].name}</div><div class="wa"><span class="am">—</span><b class="an">0</b></div><div class="wbar"><i></i></div>`;
      const slot = { b, el, am: el.querySelector('.am'), an: el.querySelector('.an'), bar: el.querySelector('.wbar i'), maxAmmo: Math.max(1, b.ammo), autoEl: null, _autoSt: '' };
      if (toggleable) {
        if (this.netMode) {
          // 联机对局：禁用所有自动攻击系统（进攻武器只能手动操控）；防御系统（近防炮等）保持自动
          const tag = document.createElement('span');
          const isDef = b.type === 'ciws';
          tag.className = 'wauto static ' + (isDef ? 'on' : 'off');
          tag.textContent = isDef ? '自动' : '手动';
          tag.title = isDef ? '近防炮自动拦截（防御系统保持自动）' : '联机对局已禁用自动攻击：仅可手动操控射击';
          el.appendChild(tag);
        } else {
          const ab = document.createElement('button');
          ab.type = 'button'; ab.className = 'wauto on'; ab.textContent = '自动';
          ab.title = '自动射击：开（点击切换；或鼠标悬停后按 F）';
          ab.addEventListener('click', (e) => { e.stopPropagation(); this.toggleWeaponAuto(b); });
          el.appendChild(ab);
          slot.autoEl = ab;
        }
      }
      if (controllable) el.addEventListener('click', () => { if (this.fp && this.fp.b === b) this.exitFP(); else this.enterFP(b); });
      el.addEventListener('mouseenter', () => { this.hoverSlot = slot; });
      el.addEventListener('mouseleave', () => { if (this.hoverSlot === slot) this.hoverSlot = null; });
      this.dom.weaponBar.appendChild(el);
      this.weaponSlots.push(slot);
      this.updateAutoBadge(slot);
    }
    if (!this.weaponSlots.length) this.dom.weaponBar.innerHTML = '<div class="hud-chip">本舰未安装任何武器</div>';
    this.radarCtx = this.dom.radar.getContext('2d');
    this.diagCtx = this.dom.diagram.getContext('2d');
    this.diagT = 0;
    // 开局标注层（敌我 / 舰名 / 距离）
    let sl = $('start-labels');
    if (!sl) { sl = document.createElement('div'); sl.id = 'start-labels'; document.body.appendChild(sl); }
    sl.innerHTML = ''; sl.style.display = '';
    this.dom.startLabels = sl;
    this._slEls = new Map();
  }

  // ================= 输入 =================
  bindInput() {
    this._onKeyDown = (e) => {
      if (!this.active) return;
      if (e.code === 'F4') { e.preventDefault(); if (!e.repeat && this.diag) this.diag.manual(); return; }
      if (e.code === 'Escape') {
        if (this.fp) { this.exitFP(); e.preventDefault(); }
        else if (this.netMode) { this.togglePause(true); e.preventDefault(); }
        else this.togglePause();
        return;
      }
      if (this.paused || this.netMenuOpen) return;
      if (e.code === 'Tab') {
        e.preventDefault();
        if (this.fp && (this.fp.type === 'vls' || this.fp.type === 'sam')) this.cycleTactical();
        return;
      }
      if (this.fp && this.fp.type === 'torpedo' && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) e.preventDefault();
      if (this.fp && (this.fp.type === 'vls' || this.fp.type === 'sam') && e.code === 'Space') { e.preventDefault(); this.fireTactical(); return; }
      if (this.fp && this.fp.type === 'fighter') {
        if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) this.fighterAction(); return; }
        if (e.code === 'Tab') { e.preventDefault(); if (!e.repeat) this.cycleFighterTarget(); return; }
        if (e.code === 'KeyF') { e.preventDefault(); if (!e.repeat) this.toggleWeaponAuto(this.fp.b); return; }
      }
      if (e.repeat) { this.keys[e.code] = true; return; }
      if (e.code === 'KeyF' && !this.fp) {
        if (this.hoverSlot && this.hoverSlot.autoEl) { this.toggleWeaponAuto(this.hoverSlot.b); e.preventDefault(); }
        return;
      }
      if (e.code === 'KeyR' && !this.fp) { this.playerRepair(); return; }
      // 数字键选择武器
      if (e.code.startsWith('Digit')) {
        const n = parseInt(e.code.slice(5), 10);
        if (n >= 1 && n <= this.controllableWeapons().length) {
          const b = this.controllableWeapons()[n - 1];
          if (this.fp && this.fp.b === b) this.exitFP(); else this.enterFP(b);
        }
        return;
      }
      this.keys[e.code] = true;
      if (e.code === 'Space' && !this.fp) e.preventDefault();
    };
    this._onKeyUp = (e) => { this.keys[e.code] = false; };
    this._onMouseMove = (e) => {
      if (!this.active || this.paused || this.netMenuOpen) return;
      if (this.fp) {
        if (document.pointerLockElement === this.canvas) {
          const dx = e.movementX || 0, dy = e.movementY || 0;
          this.applyFPMouse(dx, dy);
        } else if (this.fp.type === 'vls' || this.fp.type === 'sam') {
          this.tacMouse = { x: e.clientX, y: e.clientY };
        }
        return;
      }
      if (this.drag) {
        const dx = e.clientX - this.lastX, dy = e.clientY - this.lastY;
        this.dragMoved += Math.abs(dx) + Math.abs(dy);
        this.lastX = e.clientX; this.lastY = e.clientY;
        this.cam.theta -= dx * 0.006;
        this.cam.phi = clamp(this.cam.phi + dy * 0.004, 0.08, 1.05);
      }
    };
    this._onMouseDown = (e) => {
      if (!this.active || this.paused || this.netMenuOpen) return;
      if (!this.fp) {
        if (e.button === 0 || e.button === 2) { this.drag = true; this.lastX = e.clientX; this.lastY = e.clientY; this.dragMoved = 0; }
        return;
      }
      if (this.fp.type === 'vls' || this.fp.type === 'sam') {
        if (e.button === 0) this.tacticalClick(e.clientX, e.clientY);
        else if (e.button === 2) this.exitFP();
        return;
      }
      if (e.button === 0) {
        if (this.fp.type === 'gun' || this.fp.type === 'rocket' || this.fp.type === 'aa') this.setFiring(true);
        else if (this.fp.type === 'torpedo') this.fireTorpedo();
        else if (this.fp.type === 'depth') this.fireDepth();
        else if (this.fp.type === 'fighter') { const f = this.fp.fighter; if (f && f.state === 'fly' && !f.auto) f.cmd.mg = true; }
      } else if (e.button === 2) this.exitFP();
    };
    this._onMouseUp = (e) => {
      if (!this.fp) { this.drag = false; return; }
      if (e.button === 0 && (this.fp.type === 'gun' || this.fp.type === 'rocket' || this.fp.type === 'aa')) this.setFiring(false);
      if (e.button === 0 && this.fp.type === 'fighter') { const f = this.fp.fighter; if (f) f.cmd.mg = false; }
    };
    this._onWheel = (e) => {
      if (!this.active || this.fp || this.netMenuOpen) return;
      this.cam.dist = clamp(this.cam.dist * Math.exp(e.deltaY * 0.001), 14, 110);
    };
    this._onContext = (e) => e.preventDefault();
    this._onLockChange = () => {
      if (this.fp && ['gun', 'rocket', 'torpedo', 'depth', 'aa', 'fighter'].includes(this.fp.type) && document.pointerLockElement !== this.canvas) {
        // 用户按 Esc 退出锁定 → 退出操控
        if (this.active && !this._exitingFP) this.exitFP();
      }
    };
    this._onBlur = () => { this.keys = {}; if (this.fp) { this.setFiring(false); if (this.fp.type === 'fighter' && this.fp.fighter) this.fp.fighter.cmd.mg = false; } };
    this._onResize = () => { if (this.active) this.resize(); };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('mousemove', this._onMouseMove);
    window.addEventListener('mousedown', this._onMouseDown);
    window.addEventListener('mouseup', this._onMouseUp);
    window.addEventListener('wheel', this._onWheel, { passive: true });
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('resize', this._onResize);
    this.canvas.addEventListener('contextmenu', this._onContext);
    document.addEventListener('pointerlockchange', this._onLockChange);
  }

  controllableWeapons() { return this.player.blocks.filter(b => b.alive && (TT[b.type].cat === 'weapon' || TT[b.type].cat === 'ammo') && b.type !== 'ciws' && b.type !== 'radar'); }

  // ================= 自动射击开关（每件武器独立） =================
  // 武器栏角标状态：自动 = 自动射击开；操控中 = 玩家正手动接管，自动暂时退出，退出后恢复；手动 = 玩家关闭了自动射击
  updateAutoBadge(w) {
    if (!w || !w.autoEl) return;
    const b = w.b;
    const on = b.autoOn !== false;
    const manual = !!this.fp && this.fp.b === b;
    const st = !on ? 'off' : manual ? 'manual' : 'on';
    if (w._autoSt === st) return;
    w._autoSt = st;
    const el = w.autoEl;
    el.classList.remove('on', 'off', 'manual');
    el.classList.add(st);
    el.textContent = st === 'off' ? '手动' : st === 'manual' ? '操控中' : '自动';
    if (b.type === 'fighter') {
      el.title = st === 'off' ? '自动任务：关（玩家第三人称手动驾驶；需进入战斗机操控）' : st === 'manual' ? '玩家操控中，自动任务暂停' : '自动任务：开（玩家决定起飞与目标后由飞控执行；进入操控可按 F 切换手动）';
    } else {
      el.title = st === 'off'
        ? '自动射击：关（点击或悬停后按 F 开启；关闭后仍需手动操控射击）'
        : st === 'manual'
          ? '玩家手动操控中，自动射击暂时退出；退出操控后自动恢复（点击或按 F 可关闭自动射击）'
          : '自动射击：开（点击或悬停后按 F 关闭）';
    }
  }
  toggleWeaponAuto(b) {
    if (!b || !b.alive) return;
    if (this.netMode) { this.toast('联机对局已禁用自动攻击，仅可手动操控射击', '', 1600); return; }
    const on = b.autoOn === false; // 要切换到的新状态
    b.autoOn = on;
    if (!on) {
      // 关闭自动：旋转武器立即停火（手动开火仍可用），近防炮停止拦截
      const gc = this.player.gunControl.get(b.id);
      if (gc) gc.firing = false;
      if (b.type === 'ciws') { b.ciwsBurst = 0; b.ciwsTarget = null; }
    }
    const manual = !!this.fp && this.fp.b === b;
    const extra = on && manual ? '（退出操控后恢复）' : (on ? '' : (manual ? '（当前手动操控不受影响）' : ''));
    if (b.type === 'fighter') {
      const f = this.air.fighterForBlock(b);
      if (f) { f.auto = on; if (f.state === 'fly') { f.sub = 'toBase'; } if (f.state === 'takeoff' && on) f.cmd.thr = Math.max(f.cmd.thr, 0.7); f.cmd.mg = false; }
      this.toast(`战斗机 ${on ? '自动任务已开启' : '切换为手动驾驶'}${on ? '' : '（进入战斗机操控后鼠标/键盘驾驶）'}`, on ? 'good' : '', 1900);
      if (this.fp && this.fp.b === b) this._refreshFighterHelp();
    } else {
      this.toast(`${TT[b.type].name} 自动射击已${on ? '开启' : '关闭'}${extra}`, on ? 'good' : '', 1500);
    }
    const w = this.weaponSlots.find(x => x.b === b);
    if (w) { w._autoSt = ''; this.updateAutoBadge(w); }
    this.sfx.click();
  }

  // ================= 生命周期 =================
  start() {
    this.active = true;
    this.paused = false; this.netMenuOpen = false;
    this.resize();
    this.lastT = performance.now();
    requestAnimationFrame(this.loop);
    if (this.netMode) {
      const myTeam = this.player.team;
      const nTeams = new Set(this.ships.map(s => s.team)).size;
      const nFoes = this.ships.filter(s => s.team !== myTeam).length;
      const nAllies = this.ships.filter(s => s.team === myTeam).length - 1;
      const modeTxt = nTeams > 2 ? `${nTeams} 队混战` : '2 队对抗';
      this.toast(`联机对战开始！${modeTxt} · 你的队伍：${teamName(myTeam)}（友军 ${nAllies} 艘 / 其他队伍 ${nFoes} 艘）· 自动攻击已禁用（近防炮等防御系统仍自动）`, '', 4600);
    } else {
      this.toast(`战斗开始！敌方 ${this.ships.filter(s => s.team !== 0).length} 艘，友军 ${this.ships.filter(s => s.team === 0).length - 1} 艘 · 开局已标注各舰方位`, '', 3600);
    }
    if (this.diag) this.diag.announce();
  }
  dispose(opts) {
    const keepSession = !!(opts && opts.keepSession); // 联机房间结算/连打下一局：保留数据通道
    this.active = false;
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('mousemove', this._onMouseMove);
    window.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    window.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('resize', this._onResize);
    this.canvas.removeEventListener('contextmenu', this._onContext);
    document.removeEventListener('pointerlockchange', this._onLockChange);
    try { if (document.pointerLockElement) document.exitPointerLock(); } catch (e) { }
    // 联机：keepSession=true 时只还原特效包装并停止收发，不关闭房间连接（下一局继续用同一连接）
    if (this.netHost) { this.netHost.dispose(keepSession); this.netHost = null; }
    if (this.netGuest) { this.netGuest.dispose(keepSession); this.netGuest = null; }
    if (!keepSession && this.app && this.app.room && this.config && this.config.net && this.config.net.room === this.app.room) {
      this.app.leaveRoom();
    }
    this.weapons.clearAll();
    if (this.air) this.air.dispose();
    if (this.islands) this.islands.dispose();
    if (this.floodFX) { this.floodFX.dispose(); this.floodFX = null; }
    if (this.diag) { this.diag.dispose(); this.diag = null; }
    if (this.sfx && this.sfx.setFlood) this.sfx.setFlood(0);
    if (this.dom && this.dom.startLabels && this.dom.startLabels.parentNode) this.dom.startLabels.parentNode.removeChild(this.dom.startLabels);
    for (const s of this.ships) s.dispose();
    this.renderer.dispose();
    document.body.classList.remove('mode-fp', 'mode-tactical');
    $('battle-menu').classList.add('hidden');
  }
  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    if (this.tacCanvas) { this.tacCanvas.width = w; this.tacCanvas.height = h; }
  }
  togglePause(force) {
    // 联机对战不能暂停模拟（否则一端暂停另一端还在挨打）：Esc 只打开本端菜单遮罩，战斗继续
    if (this.netMode) {
      const show = force !== undefined ? force : !this.netMenuOpen;
      this.netMenuOpen = show;
      $('battle-menu').classList.toggle('hidden', !show);
      if (show) {
        this.keys = {}; this.setFiring(false);
        // 立即把“无输入”状态发给主机，避免菜单打开期间船继续满舵前进
        this.netGuest?.flushInput();
      }
      return;
    }
    this.paused = force !== undefined ? force : !this.paused;
    $('battle-menu').classList.toggle('hidden', !this.paused);
    if (this.paused) { this.keys = {}; this.setFiring(false); }
  }

  // ================= 主循环 =================
  loop = (now) => {
    if (!this.active) return;
    const dt = Math.min(0.06, (now - this.lastT) / 1000); this.lastT = now;
    if (this.netGuest) {
      // 客机：不跑权威物理，只做快照插值渲染 + 本端输入/镜头
      this.time += dt; this.stats.time += dt;
      if (!this.netMenuOpen) { this.playerControls(dt); this.netGuest.sendInput(now, dt); }
      this.netGuest.frame(now, dt);
      this.updateVisual(dt);
      this.updateCamera(dt);
      this.ocean.update(this.camera.position, this.time, this.ships);
      this.sky.position.copy(this.camera.position);
      this.renderer.render(this.scene, this.camera);
      if (this.diag) this.diag.tick(now);
      this.updateHUD(dt);
      requestAnimationFrame(this.loop);
      return;
    }
    if (!this.paused && !this.ended) {
      this.acc += dt;
      let n = 0;
      while (this.acc >= STEP && n < 5) { this.fixedUpdate(STEP); this.acc -= STEP; n++; }
      if (n === 5) this.acc = 0;
      this.playerControls(dt);
    }
    if (this.netHost) this.netHost.tick(dt, now);
    this.updateVisual(dt);
    this.updateCamera(dt);
    this.ocean.update(this.camera.position, this.time, this.ships);
    this.sky.position.copy(this.camera.position);
    this.renderer.render(this.scene, this.camera);
    if (this.diag) this.diag.tick(now);
    this.updateHUD(dt);
    requestAnimationFrame(this.loop);
  };

  // ---------- 玩家操纵船 ----------
  applyPilotInput(p, keys, fpOn, dt) {
    if (!p.alive) return;
    // 操控武器时船保持当前油门，方向键可微调航向
    const canThrottle = !fpOn;
    const th = canThrottle && keys['KeyW'] ? 1 : 0;
    const back = canThrottle && keys['KeyS'] ? 1 : 0;
    if (th) p.throttle = clamp(p.throttle + dt * 0.85, -0.4, 1);
    if (back) p.throttle = clamp(p.throttle - dt * 0.85, -0.4, 0.0);
    if (canThrottle && keys['Space']) p.throttle += (0 - p.throttle) * Math.min(1, dt * 5);
    const st = (keys['KeyA'] ? 1 : 0) - (keys['KeyD'] ? 1 : 0);
    p.steer += (st - p.steer) * Math.min(1, dt * 6);
  }
  playerControls(dt) {
    const p = this.player;
    if (!p.alive) return;
    if (this.fp && this.fp.type === 'fighter') {
      // 驾驶战斗机：按住 W 加速（在升降平台上就是起飞滑跑）/ S 减速，A/D 与鼠标转向，左键机枪，空格投弹；此时不操纵母舰
      const f = this.fp.fighter;
      if (f && !f.auto && (f.state === 'takeoff' || f.state === 'fly')) {
        const cm = f.cmd;
        if (f.state === 'fly') {
          const kt = (this.keys['KeyD'] ? 1 : 0) - (this.keys['KeyA'] ? 1 : 0);
          cm.yaw = clamp(cm.yaw * Math.exp(-dt * 4.0) + kt * 2.2 * dt, -1, 1);
        }
        if (this.keys['KeyW']) cm.thr = clamp(cm.thr + dt * (f.state === 'takeoff' ? 0.9 : 0.8), 0, 1);
        if (this.keys['KeyS']) cm.thr = clamp(cm.thr - dt * (f.state === 'takeoff' ? 1.2 : 0.8), 0, 1);
      }
      return;
    }
    if (this.fp) {
      // 操控武器时船保持当前油门，方向键可微调航向
      this.keys['KeyW'] = false; this.keys['KeyS'] = false;
    }
    this.applyPilotInput(p, this.keys, !!this.fp, dt);
  }

  // 船体碰撞：相互推挤防止穿模；高速撞击时按接触方块结构强度比拼决定双方损伤
  resolveShipCollisions(dt) {
    const ships = this.ships;
    for (const s of ships) if (s._collisionCd > 0) s._collisionCd = Math.max(0, s._collisionCd - dt);
    let touched = false;
    for (let iter = 0; iter < 2; iter++) {
      let any = false;
      for (let i = 0; i < ships.length; i++) {
        const A = ships[i];
        if (!A.alive || A.status !== 'ok' || A.sinking) continue;
        for (let j = i + 1; j < ships.length; j++) {
          const B = ships[j];
          if (!B.alive || B.status !== 'ok' || B.sinking) continue;
          const ddx = B.x - A.x, ddz = B.z - A.z;
          const maxR = (A.L + A.W + B.L + B.W) * 0.6;
          if (ddx * ddx + ddz * ddz > maxR * maxR) continue;
          const hit = obbContact(shipObb(A), shipObb(B));
          if (!hit) continue;
          any = true; touched = true;
          const mA = Math.max(20, A.stats0.weight + A.extraCells * 1.025);
          const mB = Math.max(20, B.stats0.weight + B.extraCells * 1.025);
          // 位置分离：重的少让、轻的多让，保证不再重叠（防穿模）
          const wa = mB / (mA + mB), wb = mA / (mA + mB);
          A.x -= hit.nx * hit.depth * wa; A.z -= hit.nz * hit.depth * wa;
          B.x += hit.nx * hit.depth * wb; B.z += hit.nz * hit.depth * wb;
          // 撞击前的相对速度（沿法线接近为正）
          const fAx = Math.cos(A.heading), fAz = -Math.sin(A.heading);
          const fBx = Math.cos(B.heading), fBz = -Math.sin(B.heading);
          const vAx = fAx * A.speed, vAz = fAz * A.speed;
          const vBx = fBx * B.speed, vBz = fBz * B.speed;
          const closing = (vAx - vBx) * hit.nx + (vAz - vBz) * hit.nz;
          if (closing > 0) {
            // 消去指向对方的法向速度分量（保留沿船壳切向的滑擦），避免持续“顶穿”
            const vAn = vAx * hit.nx + vAz * hit.nz;
            if (vAn > 0) {
              const nx2 = vAx - vAn * hit.nx, nz2 = vAz - vAn * hit.nz;
              A.speed = clamp(nx2 * fAx + nz2 * fAz, -Math.abs(A.speed), Math.abs(A.speed));
            }
            const vBn = vBx * hit.nx + vBz * hit.nz;
            if (vBn < 0) {
              const nx2 = vBx - vBn * hit.nx, nz2 = vBz - vBn * hit.nz;
              B.speed = clamp(nx2 * fBx + nz2 * fBz, -Math.abs(B.speed), Math.abs(B.speed));
            }
          }
          // 损伤只在首次检测且相对撞击速度足够大时结算；同队只碰撞不掉血
          if (iter === 0 && closing > 2.2 && A.team !== B.team && A._collisionCd <= 0 && B._collisionCd <= 0) {
            const cA = A.collisionContact(hit.px, hit.pz);
            const cB = B.collisionContact(hit.px, hit.pz);
            if (cA.blocks.length && cB.blocks.length) {
              const mu = (mA * mB) / (mA + mB);
              const impactV = Math.min(22, closing); // 撞击能量按抵近速度平方计，封顶避免高速一撞瞬毁
              const energy = 0.018 * mu * impactV * impactV; // 撞击动能标度
              const sA = cA.strength || 1, sB = cB.strength || 1;
              // 结构强度比拼：对方越强自己损伤越大、自身越强损伤越小
              const dmgA = energy * (sB / (sA + sB));
              const dmgB = energy * (sA / (sA + sB));
              A._collisionCd = 0.5; B._collisionCd = 0.5;
              A.applyCollisionDamage(cA.blocks, dmgA, { killer: B });
              B.applyCollisionDamage(cB.blocks, dmgB, { killer: A });
              const wy = waveHeight(hit.px, hit.pz, this.time) + 0.8;
              const ip = V3(hit.px, wy, hit.pz);
              if (this.effects) {
                this.effects.smoke(ip, 1.4 + Math.min(2.2, closing * 0.08), 0x555555, 1.0);
                if (closing > 6) this.effects.explosion(ip, Math.min(1.1, 0.5 + closing * 0.03), { color: 0xffb040, water: false });
              }
              if (this.sfx) this.sfx.explosion(ip, Math.min(1.6, 0.6 + closing * 0.05));
              this.shakeAt?.(ip, Math.min(0.5, 0.12 + closing * 0.02));
            }
          }
        }
      }
      if (!any) break;
    }
    if (touched) { for (const s of ships) if (s.alive && s.status !== 'dead') s.syncWorld(this.time); }
  }

  // ---------- 固定步长模拟 ----------
  fixedUpdate(dt) {
    this.time += dt;
    this.stats.time += dt;
    // 延时事件
    for (let i = this.deferred.length - 1; i >= 0; i--) {
      const d = this.deferred[i]; d.t -= dt;
      if (d.t <= 0) { this.deferred.splice(i, 1); try { d.fn(); } catch (e) { console.error(e); } }
    }
    // 舰船
    for (const s of this.ships) {
      if (s.status === 'dead') continue;
      if (s.sinking) { s.step(dt); s.syncWorld(this.time); continue; }
      if (s.ai) updateAI(this, s, dt);
      else if (s.isPlayer) { this.updatePlayerAim(dt); updateAutoFire(this, s, dt, this.fp ? this.fp.b.id : null); }
      else if (s.isGuest && this.netHost) this.netHost.controlGuest(s, dt, this.netHost.peerByShip.get(s));
      s.updateTurrets(dt);
      updateWeaponSystems(this, s, dt);
      s.step(dt);
      s.syncWorld(this.time);
    }
    // 舰船之间的碰撞（防穿模 + 撞击损伤）
    this.resolveShipCollisions(dt);
    // 弹药
    this.weapons.update(dt);
    // 舰载战斗机（起飞/任务/着舰/坠毁）
    this.air.update(dt);
    // 雷达接触与来袭告警
    this.contactT -= dt;
    if (this.contactT <= 0) { this.contactT = 0.15; this.refreshContacts(); }
    // 结束判定
    if (!this.ended) {
      if (this.endTimer >= 0) {
        this.endTimer -= dt;
        if (this.endTimer <= 0) this.finish(this.endResult.win, this.endResult.reason, this.endResult.winTeam);
      } else if (this.netMode) {
        // 联机多队：只剩一支队伍还有未沉没战舰时结束；获胜队伍 = 最后存活的队伍（全灭则同归于尽）
        const aliveTeams = new Set();
        for (const s of this.ships) if (s.status === 'ok') aliveTeams.add(s.team);
        const allTeams = new Set(this.ships.map(s => s.team));
        const anyLost = this.ships.some(s => s.status !== 'ok');
        if (allTeams.size > 1 && anyLost && aliveTeams.size <= 1) {
          const winTeam = aliveTeams.size === 1 ? [...aliveTeams][0] : -1;
          if (this.headless) {
            this.endTimer = 2.2; this.endResult = { win: false, winTeam, reason: '' };
          } else {
            const myTeam = this.player.team;
            const win = winTeam === myTeam;
            const reason = winTeam < 0 ? '所有战舰均已沉没'
              : win ? `你的队伍（${teamName(myTeam)}）获胜` : `${teamName(winTeam)}获胜 · 你的队伍已被击沉`;
            this.endTimer = 2.2; this.endResult = { win, winTeam, reason };
          }
        }
      } else {
        const enemies = this.ships.filter(s => s.team !== this.player.team);
        if (enemies.length > 0 && enemies.every(s => s.status !== 'ok')) {
          this.endTimer = 2.2; this.endResult = { win: true, reason: '所有敌方战舰已被击沉' };
        }
      }
    }
  }

  refreshContacts() {
    if (this.headless || !this.player) { this.contacts = []; return; }
    const p = this.player;
    const range = Math.max(p.radarRange, VISUAL_RANGE);
    const list = [];
    for (const s of this.ships) {
      if (s === p || s.status === 'dead') continue;
      const d = Math.hypot(s.x - p.x, s.z - p.z);
      // 同阵营始终可见；敌方需在探测距离内且未被岛屿山脉遮挡视线
      const vis = s.team === p.team || (d <= range && !this.losBlocked(p.pos, s.pos));
      if (!vis) continue;
      list.push({ kind: 'ship', ref: s, x: s.x, z: s.z, team: s.team, dist: d, name: s.name, sinking: s.sinking });
    }
    // 空中目标（战斗机）
    if (this.air) for (const f of this.air.list) {
      if (f.dead || !f.airborne) continue;
      const d = Math.hypot(f.pos.x - p.x, f.pos.z - p.z);
      const own = f.team === p.team;
      if (!own && d > range) continue;
      list.push({ kind: 'air', ref: f, x: f.pos.x, y: f.pos.y, z: f.pos.z, team: f.team, own, dist: d, name: '战斗机', sub: 'fighter' });
    }
    for (const w of this.weapons.list) {
      if (w.dead) continue;
      // 近防炮炮弹 / 防空炮弹 / 机枪弹 / 普通炮弹 不属于雷达接触：不显示在雷达上
      if (w.kind === 'shell' || w.kind === 'aa' || w.kind === 'mg') continue;
      const own = w.team === p.team;
      // 己方弹药中雷达只显示射出的鱼雷（来袭鱼雷/导弹/火箭仍照常显示）
      if (own && w.kind !== 'torpedo') continue;
      const d = Math.hypot(w.pos.x - p.x, w.pos.z - p.z);
      if (d > range) continue;
      list.push({ kind: 'weapon', sub: w.kind, ref: w, x: w.pos.x, y: w.pos.y, z: w.pos.z, team: w.team, own, dist: d });
    }
    this.contacts = list;
    // 清除过期 ping
    for (let i = this.radarPings.length - 1; i >= 0; i--) { this.radarPings[i].t += 0.15; if (this.radarPings[i].t > 2.2) this.radarPings.splice(i, 1); }
    // 告警：来袭弹药
    let incoming = 0, nearShip = 0;
    for (const c of list) {
      if (c.kind !== 'weapon') continue;
      if (c.own) continue; // 己方射出的鱼雷不算来袭警报
      const w = c.ref;
      if (w.state === 'boost') continue;
      if (c.dist > range) continue;
      incoming++;
      if (c.dist < 160) nearShip++;
    }
    const pSinking = this.player.sinking;
    this.alertText = pSinking ? '舰体正在沉没！' : (nearShip > 0 ? `⚠ 来袭弹药接近（${nearShip}）` : (incoming > 0 ? `雷达发现来袭弹药（${incoming}）` : ''));
    // 战术目标列表（导弹选择用）
    if (this.fp && (this.fp.type === 'vls' || this.fp.type === 'sam')) this.rebuildTacticalTargets();
  }

  // ================= 事件回调 =================
  toast(msg, type = '', dur = 2600) {
    if (this.headless || !this.dom) return;
    const el = document.createElement('div');
    el.className = 'toast-msg ' + type; el.textContent = msg;
    this.dom.toast.appendChild(el);
    while (this.dom.toast.children.length > 4) this.dom.toast.removeChild(this.dom.toast.firstChild);
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, dur);
  }
  addRadarHit(pos, team) {
    if (this.headless || !this.player) return;
    if (team === this.player.team) { this.radarPings.push({ x: pos.x, z: pos.z, t: 0 }); if (this.radarPings.length > 24) this.radarPings.shift(); }
  }
  // 爆炸点离镜头越近，画面震动越强
  shakeAt(pos, amt) {
    if (!this.camera || !pos) return;
    const d = Math.hypot(pos.x - this.camera.position.x, pos.y - this.camera.position.y, pos.z - this.camera.position.z);
    if (d > 340) return;
    const k = 1 - d / 340;
    this.shake = Math.max(this.shake, Math.min(1.1, amt * k * k));
  }
  playerShotsFired() { this.stats.shots++; }
  onIntercepted(w, byTeam) {
    if (this.headless) { if (this.netHost) this.netHost.noteIntercept(byTeam); return; }
    if (byTeam === this.player.team) {
      this.stats.intercepted++;
      if (byTeam !== undefined) this.toast('近防系统拦截成功', 'good', 1600);
    } else if (w && w.owner === this.player) {
      this.toast('我方导弹被敌方近防炮拦截！', 'warn', 2200);
    }
    if (this.netHost) this.netHost.noteIntercept(byTeam);
  }
  onShipSinking(ship) {
    const p = this.player;
    if (p && ship === p) {
      this.toast('你的战舰正在沉没……', 'bad', 4000);
      // 联机多队：是否结束由 fixedUpdate 按“剩余存活队伍”统一判定（可能还有队友在战）
      if (!this.netMode && !this.ended && this.endTimer < 0) { this.endTimer = 2.8; this.endResult = { win: false, reason: '你的战舰沉没了' }; }
      return;
    }
    if (p) {
      const d = Math.hypot(ship.x - p.x, ship.z - p.z);
      if (d < 700) this.toast(`${ship.name} 正在沉没！`, ship.team === p.team ? 'warn' : 'good', 3000);
    }
    // 服务器权威模式（p == null）同样要产生爆炸特效：NetHost 会把它们录下来转发给客机重放
    for (let i = 0; i < 5; i++) {
      const t = i * 0.35;
      this.deferred.push({ t, fn: () => {
        const b = ship.blocks.find(x => x.alive) || ship.blocks[0];
        const wp = V3(b.lx + (Math.random() - 0.5) * 4, b.ly + 1 + Math.random() * 2, b.lz + (Math.random() - 0.5) * 4).applyMatrix4(ship.body.matrixWorld);
        this.effects.explosion(wp, 2.6 + Math.random() * 1.2, { color: 0xffaa44, water: wp.y < 2.6 });
        this.sfx.explosion(wp, 3);
        this.shakeAt(wp, 0.55);
      } });
    }
  }
  onShipDead(ship, reason) {
    if (this.headless) return;
    if (ship === this.player) {
      if (this.netMode) {
        // 联机多队：本舰沉没后不立刻结算——队友还在作战则进入观战，等待本队分出胜负
        this.enterSpectate();
        return;
      }
      if (!this.ended) { this.endTimer = -1; this.finish(false, '你的战舰沉没了'); }
      return;
    }
    if (ship.team !== this.player.team) { this.stats.kills++; }
    else this.stats.lost++;
  }
  // 联机多队：本舰沉没后观战（优先存活队友，否则任选一艘存活敌舰）
  enterSpectate() {
    if (!this.netMode || this.ended || this.spectate) return;
    this.exitFP(true);
    this.spectate = this.pickSpectateTarget();
    if (this.spectate) {
      this.cam.dist = Math.max(this.cam.dist, 62);
      this.toast(`你的战舰沉没了 · 观战中：${this.spectate.name}`, 'bad', 3200);
    } else this.toast('你的战舰沉没了', 'bad', 3000);
  }
  pickSpectateTarget() {
    const alive = this.ships.filter(s => s !== this.player && s.status === 'ok');
    if (!alive.length) return null;
    return alive.find(s => s.team === this.player.team) || alive[0];
  }
  repairShipCells(ship, n) {
    let ok = 0;
    for (let i = 0; i < n; i++) if (ship.repairOne()) ok++;
    return ok;
  }
  playerRepair() {
    const p = this.player;
    if (this.netMenuOpen) return;
    if (this.netGuest) {
      // 客机：由主机权威执行损管，本地只做冷却与反馈
      if (!p.alive || p.sinking) return;
      if ((p._repairCd || 0) > 0) return;
      p._repairCd = 2.2;
      this.netGuest.cmd({ c: 'repair' });
      return;
    }
    if (!p.alive || p.sinking) return;
    if ((p._repairCd || 0) > 0) return;
    if (this.repairShipCells(p, 1)) {
      this.stats.repairs++; p._repairCd = 2.2;
      this.toast('损管：已修复 1 个方块并排出部分进水', 'good', 1500);
    } else this.toast('没有可修复的方块', '', 1200);
  }

  finish(win, reason, winTeam) {
    if (this.ended) return;
    this.ended = true;
    if (this.headless) {
      // 服务器权威：不操作 DOM；由权威进程通过 NetHost.sendEnd 把结果发给每个客户端
      if (winTeam === undefined) winTeam = -1;
      const st = { ...this.stats, win: false, reason, time: this.stats.time };
      if (this.onHeadlessFinish) this.onHeadlessFinish(winTeam, st);
      else if (this.netHost) this.netHost.sendEnd(winTeam, st.time);
      return;
    }
    this.exitFP(true);
    this.togglePause(false);
    if (winTeam === undefined) {
      winTeam = win ? this.player.team : (this.ships.find(s => s.team !== this.player.team && s.status === 'ok')?.team ?? -1);
    }
    // 结算时把正在沉没的敌舰也计入战果（沉没动画尚未播完时战斗已结束）
    const sunkEnemies = this.ships.filter(s => s.team !== this.player.team && s.status !== 'ok' && s.status !== 'dead').length;
    const st = { ...this.stats, kills: Math.max(this.stats.kills, sunkEnemies), win, reason, time: this.stats.time };
    if (this.netHost) {
      // 多客机：按每名客机所在队伍分别告知胜负（同队队友共享胜利）
      this.netHost.sendEnd(winTeam, st.time);
    }
    setTimeout(() => { if (this.active) this.app.showResult(st, this.config); }, 350);
  }
  // 客机收到主机结算
  finishFromNet(win, reason, stats) {
    if (this.ended) return;
    this.ended = true;
    this.exitFP(true);
    this.togglePause(false);
    // 本地统计（开火/损管/拦截次数）+ 主机给出的战果与对局时长
    const st = { shots: 0, intercepted: 0, repairs: 0, kills: 0, time: 0, lost: 0, ...this.stats, ...(stats || {}), win, reason };
    setTimeout(() => { if (this.active) this.app.showResult(st, this.config); }, 300);
  }
  // 客机：与房主的连接断开（房主关闭页面/离开房间）——判定本端获胜并结束对局
  handlePeerLeft() {
    if (this.ended) return;
    if (this.netGuest) {
      this.netGuest.dead = true;
      this.spectate = null;
      const why = this.config.net?.authority ? '与权威服务器的连接已断开，判定获胜' : '房主已断开连接，判定获胜';
      this.finishFromNet(true, why, { time: this.time });
    }
  }
  // 主机：某位客机离开/断线——其战舰退出战斗（其余玩家继续），由 app 更新房间名单
  handleGuestLeft(peer, explicit) {
    if (!peer) return;
    if (explicit && peer.session && !peer.session.closed) {
      try { peer.session.close(60); } catch (e) { }
    }
    peer.gone = true;
    if (this.app && this.app.onNetPeerLeft) this.app.onNetPeerLeft(peer);
    if (this.ended) return;
    // peer 可能来自房间层（未带 idx）：按战舰 id 'p'+cid 反查下标
    let idx = peer.idx;
    if (idx === undefined || idx === null) idx = this.ships.findIndex(x => x.id === 'p' + peer.cid);
    const s = idx >= 0 ? this.ships[idx] : null;
    if (s && !s._netLeft) {
      s._netLeft = true; s.status = 'dead'; s.alive = false; s.sinking = false;
      if (s.group) s.group.visible = false;
      if (this.air) for (const f of this.air.list) {
        if (f.ship === s && !f.dead) { f.dead = true; if (f.mesh) f.mesh.visible = false; }
      }
      this.toast(`${s.name} 已离开战斗`, '', 2200);
    }
  }

  // ================= 第一人称武器操控 =================
  enterFP(b) {
    if (!this.active || this.paused || this.ended || this.netMenuOpen) return;
    if (!this.player.alive) return;
    if (!b.alive) { this.toast('该武器已被摧毁', 'warn'); return; }
    if (b.type === 'ciws') { this.toast('近防炮自动开机，无需操控', '', 2000); return; }
    if (b.type === 'radar') { this.toast('雷达自动工作，无需操控', '', 2000); return; }
    if (b.type === 'fighter') { this.enterFighterFP(b); return; }
    if (this.fp) this.exitFP();
    const c = this.player.ctrl(b);
    this.fp = { b, type: b.type, aimYaw: 0, lastFire: 0, torpCd: 0, depthCd: 0 };
    if (b.type === 'gun' || b.type === 'rocket' || b.type === 'aa') {
      // rawYaw/rawPitch 是玩家的视线方向（镜头跟着它）；炮管由 updatePlayerAim 直接指向鼠标落点（平直弹道）
      c.wantYaw = c.yaw;
      this.fp.rawYaw = c.yaw; this.fp.rawPitch = 0;
    }
    const gc = this.player.gunControl;
    if (!gc.has(b.id)) gc.set(b.id, { firing: false });
    gc.get(b.id).firing = false;
    document.body.classList.add('mode-fp');
    if (b.type === 'vls' || b.type === 'sam') {
      document.body.classList.add('mode-tactical');
      this.setupTacticalOverlay();
    } else {
      this.requestLock();
    }
    this.setupCrosshair(b);
    const tips = {
      gun: '鼠标瞄准 · 左键开火 · 右键 / Esc 退出武器操控',
      rocket: '鼠标瞄准 · 按住左键齐射 · 右键 / Esc 退出',
      torpedo: '鱼雷沿安装朝向发射，鼠标可左右微调（限 ±24°）· 左键发射 · 右键 / Esc 退出',
      depth: '左键投放深水炸弹 · 右键 / Esc 退出',
      vls: '点击雷达上的目标发射导弹 · Tab 切换目标 · 空格发射 · 右键 / Esc 退出',
      sam: '点击雷达上的目标发射防空导弹 · Tab 切换 · 空格发射 · 右键 / Esc 退出',
      aa: '防空炮 · 鼠标瞄准（可打高空/天顶）· 按住左键高射速开火，近炸引信空爆 · 右键 / Esc 退出',
    };
    this.dom.fpHelp.style.display = 'block';
    const autoTip = this.netMode
      ? ' · 联机对局：仅手动操控（自动攻击已禁用）'
      : (b.autoOn !== false ? ' · 操控期间本武器自动射击暂停，退出后恢复' : ' · 本武器自动射击已关闭（退出后不会自动开火）');
    this.dom.fpHelp.textContent = (tips[b.type] || '') + autoTip;
    this.sfx.click();
  }

  // ================= 舰载战斗机操控（第一人称） =================
  enterFighterFP(b) {
    if (!this.air) { this.toast('航空系统未就绪', 'warn'); return; }
    this.air.sync();
    const f = this.air.fighterForBlock(b);
    if (!f) { this.toast('战斗机不可用（该弹药方块已被摧毁）', 'warn'); return; }
    if (this.fp) this.exitFP();
    this.fp = { b, type: 'fighter', fighter: f, aimYaw: 0, lastFire: 0, torpCd: 0, depthCd: 0 };
    let gc = this.player.gunControl.get(b.id);
    if (!gc) { gc = { firing: false }; this.player.gunControl.set(b.id, gc); }
    gc.firing = false;
    document.body.classList.add('mode-fp');
    this.requestLock();
    this.setupCrosshair(b);
    this.dom.fpHelp.style.display = 'block';
    // 虚拟舰载机：登机时若还在储备状态，立即在升降平台生成（不按 W 不会移动）
    if (f.state === 'ready') {
      if (this.netGuest) {
        // 客机：请求主机在升降平台生成（结果由主机事件回执）
        this.netGuest.cmd({ c: 'air', b: b.id });
      } else {
        const r = this.air.prepareForPlayer(f);
        if (r.ok) {
          if (!this.netMode) b.autoOn = false;
          const w = this.weaponSlots.find(x => x.b === b);
          if (w) { w._autoSt = ''; this.updateAutoBadge(w); }
          this.toast('舰载机已在升降平台生成：按住 W 加速滑跑起飞，S 减速；飞回航母舰尾对准跑道即自动着舰', 'good', 2800);
        } else if (r.reason) this.toast(`无法起飞：${r.reason}`, 'warn', 2600);
      }
    }
    this._refreshFighterHelp();
    this.sfx.click();
  }
  _refreshFighterHelp() {
    const f = this.fp && this.fp.fighter; if (!f) return;
    const b = this.fp.b, p = this.player;
    const deck = this.air.shipDeck(p);
    const tg = (f.target && f.target.status === 'ok') ? `${f.target.name}（${Math.round(Math.hypot(f.target.x - p.x, f.target.z - p.z))}m）` : '未指定';
    const autoMode = !this.netMode && b.autoOn !== false;
    const mode = autoMode ? '自动飞控' : '手动驾驶';
    const fTip = this.netMode ? '' : ` · F 自动/手动（当前：${mode}）`;
    let tip;
    if (f.state === 'ready') {
      const why = !deck.elevator ? '未安装战斗机升降平台' : '起降平台被占用';
      tip = `虚拟舰载机储备待命（${why}）· 条件满足后点击武器槽登机，会在升降平台生成 · Tab 切换目标（${tg}）· 右键 / Esc 退出`;
    } else if (f.state === 'takeoff') {
      tip = `升降平台待命 · 按住 W 加速滑跑起飞（S 减速/刹车）· 鼠标 控制机头 · Tab 切换目标（${tg}）${fTip} · 右键 / Esc 退出`;
    } else if (f.state === 'crashed') {
      tip = `舰载机已损毁，正在补充（${Math.max(0, Math.ceil(f.respawnT))}s 后补充完毕，可再次登机在升降平台生成）· 右键 / Esc 退出`;
    } else if (f.state === 'fly') {
      tip = `第三人称追尾视角 · 按住 W 加速 / S 减速 · 鼠标 控制机头（A/D 辅助转向）· 左键 机枪（${f.mg}）· 空格 投弹（${f.bombs}）· 飞回航母舰尾对准跑道即自动着舰 · Tab 目标（${tg}）${fTip} · 右键 / Esc 退出`;
    } else {
      tip = `自动返航着舰中 · 由飞控下滑并钩住阻拦索 · 右键 / Esc 退出`;
    }
    if (this.dom.fpHelp.textContent !== tip) this.dom.fpHelp.textContent = tip;
  }
  // 空格：飞行中投弹（起飞不需要按键：在平台上按住 W 加速滑跑即可；降落：飞回航母舰尾自动着舰）
  fighterAction() {
    const f = this.fp && this.fp.fighter; if (!f) return;
    if (f.state === 'fly') {
      if (f.bombs <= 0) { this.toast('炸弹已投完', '', 1200); return; }
      if (this.netGuest) {
        this.netGuest.cmd({ c: 'bomb', b: this.fp.b.id });
        this.toast(`投弹！剩余炸弹 ${Math.max(0, f.bombs - 1)}`, '', 900);
      } else if (this.air.dropBomb(f)) { this.toast(`投弹！剩余炸弹 ${f.bombs}`, '', 900); }
    } else if (f.state === 'takeoff') {
      this.toast('按住 W 加速滑跑即可起飞（无需其他按键）', '', 1200);
    } else if (f.state === 'ready') {
      this.toast('舰载机尚未在升降平台生成：请满足起飞条件后重新点击武器槽登机', 'warn', 1600);
    } else if (f.state === 'crashed') {
      // 无操作
    } else {
      this.toast('当前阶段无法投弹', '', 1000);
    }
    this._refreshFighterHelp();
  }
  // Tab：在雷达范围内的敌舰之间切换空袭目标
  cycleFighterTarget() {
    const f = this.fp && this.fp.fighter; if (!f) return;
    const p = this.player;
    const list = this.ships.filter(s => s.team !== p.team && s.status === 'ok' && !s.sinking)
      .sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z));
    if (!list.length) { this.toast('没有可攻击的敌方舰船', '', 1400); return; }
    const i = list.indexOf(f.target);
    f.target = list[(i + 1) % list.length]; f.sub = 'toBase';
    if (this.netGuest) this.netGuest.cmd({ c: 'ftgt', b: this.fp.b.id, id: f.target.id });
    this.toast(`战斗机目标：${f.target.name}（${Math.round(Math.hypot(f.target.x - p.x, f.target.z - p.z))}m）`, '', 1600);
    this.sfx.click();
    this._refreshFighterHelp();
  }

  requestLock() {
    try {
      const p = this.canvas.requestPointerLock && this.canvas.requestPointerLock();
      if (p && p.catch) p.catch(() => { });
    } catch (e) { }
  }

  setupCrosshair(b) {
    const ch = this.dom.crosshair;
    ch.className = ''; ch.style.display = 'block';
    ch.innerHTML = '';
    const add = (cls) => { const d = document.createElement('div'); d.className = 'ch ' + cls; ch.appendChild(d); };
    if (b.type === 'gun') {
      ch.classList.add('scope');
      ['t', 'b', 'l', 'r', 'c'].forEach(add);
      const txt = document.createElement('div'); txt.className = 'fptxt'; txt.id = 'fp-chtxt'; ch.appendChild(txt);
    } else if (b.type === 'rocket' || b.type === 'depth' || b.type === 'aa') {
      ['t', 'b', 'l', 'r', 'c'].forEach(add);
      const ring = document.createElement('div'); ring.className = 'ring'; ch.appendChild(ring);
      if (b.type === 'aa') { const txt = document.createElement('div'); txt.className = 'fptxt'; txt.id = 'fp-chtxt'; ch.appendChild(txt); }
    } else if (b.type === 'fighter') {
      ['t', 'b', 'l', 'r', 'c'].forEach(add);
      const ring = document.createElement('div'); ring.className = 'ring'; ch.appendChild(ring);
      const txt = document.createElement('div'); txt.className = 'fptxt'; txt.id = 'fp-chtxt'; ch.appendChild(txt);
    } else if (b.type === 'torpedo') {
      ['t', 'b', 'l', 'r', 'c'].forEach(add);
      const txt = document.createElement('div'); txt.className = 'fptxt'; txt.id = 'fp-chtxt'; txt.style.top = '26px'; txt.style.left = '-40px'; ch.appendChild(txt);
    } else {
      ch.style.display = 'none';
    }
  }

  exitFP(silent) {
    if (!this.fp) return;
    const b = this.fp.b;
    const gc = this.player.gunControl.get(b.id);
    if (gc) gc.firing = false;
    if (this.fp.type === 'fighter' && this.fp.fighter) {
      // 退出驾驶：还在平台上没起飞 → 收回为虚拟储备；已起飞 → 自动飞控接管（返航着舰）
      const f = this.fp.fighter; f.cmd.mg = false; f.cmd.yaw = 0; f.cmd.pitch = 0;
      if (this.netGuest) {
        // 客机：通知主机执行收回/返航；本地幽灵机状态等待快照同步
        this.netGuest.cmd({ c: 'airrec', b: b.id });
        this.toast('已退出驾驶，舰载机返航着舰', '', 1800);
      } else {
        if (f.state === 'takeoff' && f.speed < 1.5) this.air.recover(f);
        else if (f.airborne) { f.auto = true; f.cmd.thr = Math.max(f.cmd.thr, 0.7); f.sub = 'toBase'; f.phase = 'approach'; f.runT = 0; }
        if (f.airborne && f.ship.isPlayer) this.toast(this.netMode ? '已退出驾驶，舰载机自动返航着舰' : '已退出驾驶，舰载机由自动飞控接管返航着舰', '', 1800);
      }
    }
    this.fp = null;
    this._exitingFP = true;
    try { if (document.pointerLockElement) document.exitPointerLock(); } catch (e) { }
    setTimeout(() => { this._exitingFP = false; }, 60);
    document.body.classList.remove('mode-fp', 'mode-tactical');
    this.dom.fpHelp.style.display = 'none';
    this.dom.crosshair.style.display = 'none';
    this.dom.crosshair.className = '';
    this.dom.fpOverlay.innerHTML = '';
    this.tacCanvas = null; this.tacTargets = [];
    if (this.camera.fov !== 58) { this.camera.fov = 58; this.camera.updateProjectionMatrix(); }
    if (!silent) this.sfx.click();
  }

  setFiring(on) {
    if (!this.fp) return;
    const b = this.fp.b;
    let gc = this.player.gunControl.get(b.id);
    if (!gc) { gc = { firing: false }; this.player.gunControl.set(b.id, gc); }
    gc.firing = on && b.alive;
  }

  applyFPMouse(dx, dy) {
    const f = this.fp, b = f.b;
    if (!b.alive) { this.exitFP(); return; }
    if (f.type === 'gun' || f.type === 'rocket' || f.type === 'aa') {
      // 移动灵敏度与镜头视场 1:1 对应（屏幕上的目标跟着鼠标走，不飘不跳）
      const fovDeg = f.type === 'gun' ? 24 : 56;
      const zoomF = (fovDeg * Math.PI / 180) / Math.max(320, window.innerHeight || 720);
      f.rawYaw -= dx * zoomF;
      f.rawPitch = clamp(f.rawPitch - dy * zoomF, -0.35, 0.6);
    } else if (f.type === 'fighter') {
      // 手动驾驶：鼠标右移 → 机头右转；鼠标上移 → 抬头
      const fc = f.fighter;
      if (fc && fc.state === 'fly' && !fc.auto) {
        fc.heading -= dx * 0.0016;
        fc.cmd.yaw = clamp(fc.cmd.yaw + dx * 0.03, -1, 1);
        fc.cmd.pitch = clamp(fc.cmd.pitch - dy * 0.0022, -0.5, 0.5);
      }
    } else if (f.type === 'torpedo') {
      f.aimYaw = clamp(f.aimYaw - dx * 0.0016, -0.42, 0.42);
    }
  }

  // 发射鱼雷（玩家/联机主机/客机指令共用；ship 可以是任意一方的战舰）
  spawnTorpedo(ship, b, aimYaw = 0) {
    if (!b || !b.alive || b.type !== 'torpedo' || b.ammo <= 0) return false;
    const mz = ship.muzzleWorld(b, ship.ctrl(b));
    // 方向 = 炮管朝向绕竖直轴偏移 aimYaw（限位内沿鼠标）
    const yaw = Math.atan2(-mz.dir.z, mz.dir.x) + aimYaw;
    const dir = V3(Math.cos(yaw), 0.08, -Math.sin(yaw)).normalize();
    b.tubeIdx = (b.tubeIdx + 1) % Math.max(1, (b.meta.tubes || []).length);
    this.spawnQueue.push({ owner: ship, kind: 'torpedo', origin: mz.pos, dir, range: rangeOf('torpedo', b.params), team: ship.team });
    b.ammo -= 1;
    this.effects.muzzle(mz.pos, 1.6, 0x99ddff);
    this.effects.smoke(mz.pos, 2.0, 0xeeeeee, 1.0);
    this.sfx.torpedo(mz.pos);
    return true;
  }
  spawnDepth(ship, b) {
    if (!b || !b.alive || b.type !== 'depth' || b.ammo <= 0) return false;
    const mz = ship.muzzleWorld(b, ship.ctrl(b));
    this.spawnQueue.push({ owner: ship, kind: 'depth', origin: mz.pos, dir: mz.dir, team: ship.team });
    b.ammo -= 1;
    this.effects.muzzle(mz.pos, 1.4, 0xffdd88);
    this.sfx.gun(mz.pos, 0.9);
    return true;
  }
  fireTorpedo() {
    const f = this.fp, b = f.b, p = this.player;
    if (!b.alive) return;
    if (f.torpCd > 0) return;
    if (b.ammo <= 0) { this.toast('鱼雷已耗尽', 'warn', 1400); return; }
    if (this.netGuest) {
      f.torpCd = 2.0; f.lastFire = this.time; this.stats.shots++;
      this.netGuest.cmd({ c: 'torp', b: b.id, yaw: f.aimYaw });
      return;
    }
    if (this.spawnTorpedo(p, b, f.aimYaw)) { f.torpCd = 2.0; f.lastFire = this.time; this.stats.shots++; }
  }

  fireDepth() {
    const f = this.fp, b = f.b, p = this.player;
    if (!b.alive || f.depthCd > 0) return;
    if (b.ammo <= 0) { this.toast('深水炸弹已耗尽', 'warn', 1400); return; }
    if (this.netGuest) {
      f.depthCd = 1.2; this.stats.shots++;
      this.netGuest.cmd({ c: 'depth', b: b.id });
      return;
    }
    if (this.spawnDepth(p, b)) { f.depthCd = 1.2; this.stats.shots++; }
  }

  // ---------- 战术（导弹）视图 ----------
  setupTacticalOverlay() {
    const cv = document.createElement('canvas');
    cv.className = 'tac-canvas';
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    cv.width = window.innerWidth; cv.height = window.innerHeight;
    this.dom.fpOverlay.appendChild(cv);
    this.tacCanvas = cv;
    this.tacCtx = cv.getContext('2d');
    this.tacTargets = [];
    this.tacIndex = -1;
    this.tacHover = null;
    this.tacMouse = null;
    this.refreshContacts();
    this.rebuildTacticalTargets();
  }
  rebuildTacticalTargets() {
    const p = this.player;
    const range = Math.max(p.radarRange, VISUAL_RANGE);
    const arr = [];
    for (const c of this.contacts) {
      if (c.team === p.team) continue;
      if (c.kind === 'ship') arr.push({ c, label: c.name });
      else if (c.kind === 'weapon' && c.dist <= range) arr.push({ c, label: c.sub === 'missile' ? '来袭导弹' : c.sub === 'rocket' ? '来袭火箭' : c.sub === 'bomb' ? '来袭航弹' : c.sub === 'torpedo' ? '鱼雷' : '来袭弹药' });
    }
    arr.sort((a, b) => a.c.dist - b.c.dist);
    this.tacTargets = arr;
    if (this.tacIndex >= arr.length) this.tacIndex = arr.length ? 0 : -1;
  }
  cycleTactical() {
    const n = this.tacTargets.length;
    if (!n) { this.toast('雷达范围内没有目标', '', 1400); return; }
    this.tacIndex = (this.tacIndex + 1) % n;
  }
  tacticalGeom() {
    const w = window.innerWidth, h = window.innerHeight;
    return { cx: w / 2, cy: h / 2 + 6, R: Math.min(w, h) * 0.36 };
  }
  tacScreenPos(c, g) {
    const p = this.player;
    const range = Math.max(p.radarRange, VISUAL_RANGE);
    const dx = c.x - p.x, dz = c.z - p.z;
    const h = p.heading;
    const lx = dx * Math.cos(h) - dz * Math.sin(h);
    const lz = dx * Math.sin(h) + dz * Math.cos(h);
    const k = g.R / range;
    return { x: g.cx + lz * k, y: g.cy - lx * k, k };
  }
  tacticalClick(sx, sy) {
    const g = this.tacticalGeom();
    let best = -1, bd = 26;
    for (let i = 0; i < this.tacTargets.length; i++) {
      const pos = this.tacScreenPos(this.tacTargets[i].c, g);
      const d = Math.hypot(pos.x - sx, pos.y - sy);
      if (d < bd) { bd = d; best = i; }
    }
    if (best >= 0) { this.tacIndex = best; this.fireTactical(); }
  }
  fireTactical() {
    const f = this.fp; if (!f) return;
    const b = f.b;
    if (!b.alive) return;
    if (b.ammo <= 0) { this.toast(`${TT[b.type].name} 弹药耗尽`, 'warn', 1500); return; }
    if (!this.tacTargets.length) { this.toast('雷达范围内没有可攻击目标', '', 1600); return; }
    if (this.tacIndex < 0) this.tacIndex = 0;
    const t = this.tacTargets[this.tacIndex];
    const target = t.c.ref;
    if ((target.status && target.status === 'dead') || target.dead) { this.toast('目标已消失', '', 1200); return; }
    if (f.launchCd > 0) return;
    if (this.netGuest) {
      f.launchCd = 0.9; this.stats.shots++; this.sfx.missile(this.player.pos);
      this.netGuest.cmd({ c: f.type === 'vls' ? 'vls' : 'sam', b: b.id, kind: t.c.kind, id: target.id });
      return;
    }
    const ok = launchMissile(this, this.player, b, target, { cruiseAlt: f.type === 'vls' ? 16 : 18 });
    if (ok) { f.launchCd = 0.9; this.stats.shots++; this.sfx.missile(this.player.pos); }
  }

  // 玩家视线方向（世界系）：rawYaw/rawPitch 定义在船体局部系（0 = 船首方向），随船体姿态旋转
  fpAimDir(p, f = this.fp) {
    const yaw = f.rawYaw ?? 0, pit = f.rawPitch ?? 0;
    const d = V3(Math.cos(yaw) * Math.cos(pit), Math.sin(pit), -Math.sin(yaw) * Math.cos(pit));
    const q = this._fpQ || (this._fpQ = new THREE.Quaternion());
    p.body.getWorldQuaternion(q);
    return d.applyQuaternion(q).normalize();
  }
  // 玩家旋转武器瞄准：弹道平直（高初速、不补偿重力），炮管直接指向鼠标落点。
  // 提前量由玩家自己判断（不自动加提前量、不做自动锁定/磁吸）。
  updatePlayerAim() {
    const f = this.fp;
    if (!f) return;
    this.aimShipWeapon(this.player, f);
  }
  // 指定战舰 + 操控状态（本地玩家或联机主机代管客机的手动武器）瞄准转动武器
  aimShipWeapon(p, f) {
    if (!f || (f.type !== 'gun' && f.type !== 'rocket' && f.type !== 'aa')) return;
    const b = f.b;
    if (!b || !b.alive) return;
    const aimDir = this.fpAimDir(p, f);
    const isGun = b.type === 'gun';
    const gx = isGun ? 0.9 : 0;
    const gy = b.type === 'aa' ? 0.04 : (isGun ? -b.size[1] / 2 + 0.62 + 0.42 : -b.size[1] / 2 + 0.68 + 0.62);
    const originW = V3(b.lx + gx, b.ly + gy, b.lz).applyMatrix4(p.body.matrixWorld);
    const maxR = rangeOf(b.type, b.params);
    // 瞄准点：视线命中的敌方舰船（水线以上船体）> 海面 > 最远射程
    let tp = null, bestT = maxR;
    for (const s of this.ships) {
      if (s.team === p.team || s.status === 'dead' || s.status === 'sinking') continue;
      if (Math.hypot(s.x - originW.x, s.z - originW.z) > maxR + s.L) continue;
      const inv = this._aimInv || (this._aimInv = new THREE.Matrix4());
      const o = this._aimO || (this._aimO = new THREE.Vector3());
      const d = this._aimD || (this._aimD = new THREE.Vector3());
      inv.copy(s.body.matrixWorld).invert();
      o.copy(originW).applyMatrix4(inv);
      d.copy(aimDir).transformDirection(inv);
      const t = rayAabb(o, d, s.minX - 0.2, s.wlRel - 0.2, s.minZ - 0.2, s.maxX + 0.2, s.maxY + 0.3, s.maxZ + 0.2);
      if (t > 0.5 && t < bestT) bestT = t;
    }
    const speedMul = 1 + 0.05 * p.blocks.filter(x => x.alive && x.type === 'boiler').length;
    const spd = muzzleSpeedOf(b) * speedMul;
    if (bestT < maxR) tp = originW.clone().addScaledVector(aimDir, bestT);
    else if (aimDir.y < -0.002) {
      const t = clamp((originW.y - 0.8) / (-aimDir.y), 25, maxR);
      tp = originW.clone().addScaledVector(aimDir, t);
    } else tp = originW.clone().addScaledVector(aimDir, maxR);
    aimRotaryWorld(p, b, originW, tp, spd);
  }
  // ================= 每帧视觉 =================
  updateVisual(dt) {
    SEA_FX.uSeaT.value = this.time; // 水面特效（水花淡出 / 泡沫贴浪）与海面共用同一时间基准
    for (const s of this.ships) s.update(dt, this.time);
    this.effects.update(dt);
    if (this.floodFX) {
      this.floodFX.update(dt, this.time, this.ships, this.camera, this.player);
      if (this.sfx && this.sfx.setFlood) this.sfx.setFlood(this.floodFX.audioLevel);
    }
    if (this._repairCd > 0) this._repairCd -= dt;
    for (const s of this.ships) if (s._repairCd > 0) s._repairCd -= dt;
    if (this.spectate && this.spectate.status !== 'ok') this.spectate = this.pickSpectateTarget();
    if (this.fp) { this.fp.torpCd = Math.max(0, this.fp.torpCd - dt); this.fp.depthCd = Math.max(0, this.fp.depthCd - dt); this.fp.launchCd = Math.max(0, (this.fp.launchCd || 0) - dt); }
    if (this.shake > 0) this.shake = Math.max(0, this.shake - dt * 2.2);
    if (this.recoil > 0) this.recoil = Math.max(0, this.recoil - dt * 4);
    const p = this.player;
    if (p.hitFlash > 0 && p.alive) this.dom.vignette.style.opacity = Math.min(0.85, p.hitFlash * 4 + (p.floodRatio() * 0.4));
    else this.dom.vignette.style.opacity = 0;
  }

  // ================= 相机 =================
  updateCamera(dt, snap) {
    const cam = this.camera;
    // 操控武器时跟本舰；本舰沉没进入观战时跟随观战目标
    const p = this.fp ? this.player : (this.spectate || this.player);
    const t = this.time;
    cam.up.set(0, 1, 0);
    if (this.fp && p.alive) {
      const f = this.fp, b = f.b;
      const body = p.body;
      if (f.type === 'gun' || f.type === 'rocket' || f.type === 'aa') {
        const isGun = f.type === 'gun';
        // 镜头沿玩家视线（rawYaw/rawPitch）观察（弹道平直，炮管与视线同向，提前量由玩家自行把握）
        const aimDir = this.fpAimDir(p);
        // 炮塔枢轴世界位置
        const px = isGun ? 0.9 : 0, py = f.type === 'aa' ? 0.04 : (isGun ? -b.size[1] / 2 + 0.62 + 0.42 : -b.size[1] / 2 + 0.68 + 0.62);
        const pivot = V3(b.lx + px, b.ly + py, b.lz).applyMatrix4(body.matrixWorld);
        const back = isGun ? 2.3 + this.recoil * 0.5 : (f.type === 'aa' ? 4.4 : 3.6) + this.recoil * 0.4;
        const upv = new THREE.Vector3(0, 1, 0);
        const camPos = pivot.clone().addScaledVector(aimDir, -back).addScaledVector(upv, isGun ? 0.75 : 1.2);
        cam.position.copy(camPos);
        const look = camPos.clone().addScaledVector(aimDir, 90);
        if (this.recoil > 0) look.x += (Math.random() - 0.5) * this.recoil * 0.6, look.y += (Math.random() - 0.5) * this.recoil * 0.5;
        cam.lookAt(look);
        const fov = isGun ? 24 : 56;
        if (Math.abs(cam.fov - fov) > 0.1) { cam.fov = fov; cam.updateProjectionMatrix(); }
      } else if (f.type === 'fighter') {
        const fc = f.fighter;
        if (fc && fc.airborne) {
          // 第三人称追尾视角：镜头挂在机尾后上方，随航向/俯仰拖在机身后面并平滑跟随；
          // 镜头只随机身滚转倾斜约 30%，既能看到战机压坡度转弯，又不会让画面天旋地转
          const roll = fc.roll || 0, pitch = fc.pitch || 0, hd = fc.heading || p.heading;
          const cp = Math.cos(pitch), sp = Math.sin(pitch);
          const fw = V3(Math.cos(hd) * cp, sp, -Math.sin(hd) * cp);
          const right = V3(Math.sin(hd), 0, Math.cos(hd));
          const desired = fc.pos.clone().addScaledVector(fw, -12.5).add(V3(0, 4.2, 0));
          const lookT = fc.pos.clone().addScaledVector(fw, 24).add(V3(0, 1.4, 0));
          if (!this._fcCam) this._fcCam = { pos: desired.clone(), look: lookT.clone() };
          const camS = this._fcCam;
          if (snap || camS.pos.distanceToSquared(desired) > 60 * 60 || camS.look.distanceToSquared(lookT) > 80 * 80) {
            camS.pos.copy(desired); camS.look.copy(lookT);
          } else {
            const sdt = Math.max(0.001, dt);
            camS.pos.lerp(desired, 1 - Math.exp(-sdt * 8));
            camS.look.lerp(lookT, 1 - Math.exp(-sdt * 12));
          }
          cam.position.copy(camS.pos);
          const rBlend = roll * 0.3;
          cam.up.copy(V3(0, Math.cos(rBlend), 0).addScaledVector(right, -Math.sin(rBlend)).normalize());
          // 追尾镜头保持在水面之上，避免贴海穿模
          const minY = waveHeight(cam.position.x, cam.position.z, this.time) + 1.2;
          if (cam.position.y < minY) cam.position.y = minY;
          cam.lookAt(camS.look);
          if (Math.abs(cam.fov - 66) > 0.1) { cam.fov = 66; cam.updateProjectionMatrix(); }
        } else {
          this._fcCam = null;
          // 机库待命中/补充中：站在甲板/升降平台后上方，看向起飞线
          const dock = this.air.shipDeck(p).elevator;
          const base = dock ? V3(dock.lx, dock.ly + 1.6, dock.lz).applyMatrix4(body.matrixWorld) : p.pos.clone().add(V3(0, 12, 0));
          const fwd = V3(Math.cos(p.heading), 0, -Math.sin(p.heading));
          cam.position.copy(base.clone().addScaledVector(fwd, -8).add(V3(0, 3.6, 0)));
          cam.lookAt(base.clone().addScaledVector(fwd, 30).add(V3(0, 1.5, 0)));
          if (Math.abs(cam.fov - 58) > 0.1) { cam.fov = 58; cam.updateProjectionMatrix(); }
        }
      } else if (f.type === 'torpedo') {
        const mz = p.muzzleWorld(b, p.ctrl(b));
        // 以鱼雷管的安装朝向为基准（可能朝船首/船尾/左舷/右舷），相机站在管口后方沿发射方向看
        const baseYaw = Math.atan2(-mz.dir.z, mz.dir.x);
        const back = V3(Math.cos(baseYaw), 0, -Math.sin(baseYaw));
        const camPos = mz.pos.clone().addScaledVector(back, -5.5).add(V3(0, 1.5, 0));
        cam.position.copy(camPos);
        const yaw = baseYaw + f.aimYaw;
        const dir = V3(Math.cos(yaw), -0.02, -Math.sin(yaw));
        cam.lookAt(camPos.clone().addScaledVector(dir, 50));
        if (Math.abs(cam.fov - 56) > 0.1) { cam.fov = 56; cam.updateProjectionMatrix(); }
      } else if (f.type === 'depth') {
        const mz = p.muzzleWorld(b, p.ctrl(b));
        const fwd = V3(Math.cos(p.heading), 0, -Math.sin(p.heading));
        const camPos = mz.pos.clone().addScaledVector(fwd, 7).add(V3(0, 3.2, 0));
        cam.position.copy(camPos);
        cam.lookAt(mz.pos.clone().addScaledVector(fwd, -10).add(V3(0, -3, 0)));
        if (Math.abs(cam.fov - 58) > 0.1) { cam.fov = 58; cam.updateProjectionMatrix(); }
      } else if (f.type === 'vls' || f.type === 'sam') {
        const camPos = V3(p.x, 95, p.z + 26);
        cam.position.copy(camPos);
        cam.lookAt(V3(p.x, 0, p.z + 2));
        if (Math.abs(cam.fov - 50) > 0.1) { cam.fov = 50; cam.updateProjectionMatrix(); }
      }
      if (this.shake > 0) { cam.position.x += (Math.random() - 0.5) * this.shake * 0.6; cam.position.y += (Math.random() - 0.5) * this.shake * 0.5; }
      return;
    }
    // 第三人称跟随
    if (!p) return;
    const fwd = V3(Math.cos(p.heading), 0, -Math.sin(p.heading));
    const right = V3(Math.sin(p.heading), 0, Math.cos(p.heading));
    const dist = this.cam.dist, phi = this.cam.phi, th = this.cam.theta;
    // 跟随焦点：船体几何中心（高大上层建筑/高重心船也能居中取景），但不低于水面上方
    const centerY = p.pos.y + (p.minY + p.maxY) * 0.5;
    const focusY = Math.max(centerY, waveHeight(p.x, p.z, this.time) + 2.0);
    const focus = V3(p.x, focusY, p.z).addScaledVector(fwd, 2.5);
    const off = fwd.clone().multiplyScalar(-Math.cos(th) * Math.cos(phi) * dist)
      .addScaledVector(right, Math.sin(th) * Math.cos(phi) * dist)
      .add(V3(0, Math.sin(phi) * dist + 2, 0));
    const desired = focus.clone().add(off);
    if (snap) { this.cam.pos.copy(desired); this.cam.look.copy(focus); }
    else {
      this.cam.pos.lerp(desired, Math.min(1, dt * 4.5));
      this.cam.look.lerp(focus, Math.min(1, dt * 6));
    }
    cam.position.copy(this.cam.pos);
    if (this.shake > 0) { cam.position.x += (Math.random() - 0.5) * this.shake; cam.position.y += (Math.random() - 0.5) * this.shake * 0.6; }
    // 相机保持在水面之上
    const wy = waveHeight(cam.position.x, cam.position.z, this.time) + 1.2;
    if (cam.position.y < wy) cam.position.y = wy;
    cam.lookAt(this.cam.look);
    if (Math.abs(cam.fov - 58) > 0.1) { cam.fov = 58; cam.updateProjectionMatrix(); }
  }

  // ================= HUD =================
  // 开局短暂标注：把每艘舰的位置投影到屏幕，显示敌我 / 舰名 / 距离，数秒后淡出
  updateStartLabels(dt) {
    const box = this.dom.startLabels; if (!box) return;
    if (this.startLabelT <= 0) { if (box.style.display !== 'none') box.style.display = 'none'; return; }
    this.startLabelT -= dt;
    box.style.display = 'block';
    const p = this.player, w = window.innerWidth, h = window.innerHeight;
    const op = clamp(this.startLabelT / 1.3, 0, 1);
    const v = this._slV || (this._slV = new THREE.Vector3());
    for (const s of this.ships) {
      let el = this._slEls.get(s);
      if (!el) { el = document.createElement('div'); el.className = 'sl-tag'; box.appendChild(el); this._slEls.set(s, el); }
      if (s === p || s.status === 'dead') { el.style.display = 'none'; continue; }
      v.set(s.x, (s.pos ? s.pos.y : 0) + s.maxY + 16, s.z).project(this.camera);
      if (v.z > 1 || v.z < -1 || Math.abs(v.x) > 1.15 || Math.abs(v.y) > 1.15) { el.style.display = 'none'; continue; }
      const sx = (v.x * 0.5 + 0.5) * w, sy = (-v.y * 0.5 + 0.5) * h;
      const ally = s.team === p.team;
      const dist = Math.round(Math.hypot(s.x - p.x, s.z - p.z));
      el.style.display = 'block';
      el.style.transform = `translate(-50%, -100%) translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)`;
      el.style.opacity = op.toFixed(2);
      const cls = 'sl-tag ' + (ally ? 'ally' : 'enemy');
      if (el.className !== cls) el.className = cls;
      const html = `<b><i style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px;background:${teamColor(s.team)}"></i>${ally ? '▲ 友军' : '▼ 敌军'} · ${s.name}</b><span>${dist} m</span>`;
      if (el._html !== html) { el.innerHTML = html; el._html = html; }
    }
  }

  updateHUD(dt) {
    const p = this.player;
    const d = this.dom;
    if (!p) return;
    this.updateStartLabels(dt);
    if (this.fp && this.fp.type === 'fighter') {
      const nf = this.air.fighterForBlock(this.fp.b);
      if (nf) this.fp.fighter = nf;
      this._refreshFighterHelp();
    }
    // 仪表盘
    const kn = Math.abs(p.speed) * 1.944;
    d.speed.textContent = kn.toFixed(1);
    let hd = (p.heading * 180 / Math.PI) % 360; if (hd < 0) hd += 360;
    d.heading.textContent = String(Math.round(hd)).padStart(3, '0') + '°';
    d.turn.textContent = (p.turnRate * 180 / Math.PI).toFixed(0) + '°/s';
    d.power.textContent = Math.round(p.thrustRatio() * 100) + '%';
    const thr = Math.round(p.throttle * 100);
    d.throttle.textContent = thr + '%';
    d.barThrottle.style.width = clamp(Math.abs(p.throttle) * 100, 0, 100) + '%';
    // 吃水/进水
    const st = p.stats0;
    const flood = p.floodRatio();
    const sag = flood * 2.4;
    d.draft.textContent = (st.draft + sag).toFixed(1) + 'm';
    d.barDraft.style.width = clamp((st.draft + sag) / Math.max(1, st.maxY - st.minY) * 100, 0, 100) + '%';
    d.barDraft.className = flood > 0.75 ? 'danger' : flood > 0.4 ? 'warn' : '';
    d.flood.textContent = Math.round(flood * 100) + '%';
    d.barFlood.style.width = clamp(flood * 100, 0, 100) + '%';
    d.flood.className = flood > 0.66 ? 'bad' : flood > 0.3 ? 'warn' : '';
    const hull = (1 - p.damageRatio()) * 100;
    d.hull.textContent = Math.round(hull) + '%';
    d.barHull.style.width = clamp(hull, 0, 100) + '%';
    d.hull.className = hull < 100 ? 'bad' : '';
    // 状态标签
    const chips = [];
    if (p.sinking) chips.push(['bad', '沉没中']);
    else {
      if (flood > 0.66) chips.push(['bad', '即将沉没']);
      else if (flood > 0.3) chips.push(['warn', '进水 ' + Math.round(flood * 100) + '%']);
      const tr = p.thrustRatio();
      const aliveProps = p.blocks.filter(b => b.alive && b.type === 'propeller');
      const dryProps = aliveProps.filter(b => b.wet === false);
      if (dryProps.length) {
        if (dryProps.length === aliveProps.length) chips.push(['bad', '螺旋桨出水 · 无动力']);
        else chips.push(['warn', `螺旋桨出水 ${dryProps.length}/${aliveProps.length}`]);
      }
      if (tr <= 0.01) { if (!(dryProps.length && dryProps.length === aliveProps.length)) chips.push(['bad', '失去动力']); }
      else if (tr < 0.7) chips.push(['warn', '动力受损 ' + Math.round(tr * 100) + '%']);
      if (Math.abs(p.roll) > 0.45) chips.push(['bad', '船体倾斜']);
      if (p.grounded) chips.push(['warn', '搁浅 · 倒车脱浅 (S)']);
      if (p.pumpRate > 0) chips.push(['good', '排水泵工作']);
      // 航空设施提示（有战斗机方块时）
      if (p.blocks.some(b => b.alive && b.type === 'fighter')) {
        const dk = this.air.shipDeck(p);
        if (!dk.elevator) chips.push(['warn', '航空：缺升降平台']);
        if (!dk.arrestor) chips.push(['warn', '航空：缺阻拦索']);
      }
      const repCd = p._repairCd || this._repairCd || 0;
      if (repCd > 0) chips.push(['', `损管冷却 ${repCd.toFixed(1)}s`]);
      else chips.push(['good', '损管就绪 (R)']);
    }
    d.status.innerHTML = chips.map(([c, t]) => `<span class="st ${c}">${t}</span>`).join('');
    // 告警
    d.alert.textContent = this.alertText || '';
    // 目标/队伍状态
    const enemies = this.ships.filter(s => s.team !== p.team);
    const aliveEnemies = enemies.filter(s => s.status === 'ok').length;
    const allies = this.ships.filter(s => s !== p && s.team === p.team && s.status === 'ok').length;
    if (this.netMode) {
      const teamIds = [...new Set(this.ships.map(s => s.team))].sort((a, b) => a - b);
      const parts = teamIds.map(t => {
        const ships = this.ships.filter(s => s.team === t);
        const aliveN = ships.filter(s => s.status === 'ok').length;
        const isMine = t === p.team;
        return `<b style="color:${teamColor(t)}${isMine ? ';text-decoration:underline' : ''}">${teamName(t)}</b> ${aliveN}/${ships.length}`;
      });
      const mode = teamIds.length > 2 ? `${teamIds.length} 队混战` : '2 队对抗';
      let obj = `联机 ${mode} · ${parts.join(' · ')}`;
      if (this.spectate) obj += ` · <span style="color:#ffd27a">观战：${this.spectate.name}</span>`;
      else if (!p.alive) obj += ' · <span style="color:#ff7b7b">已沉没</span>';
      d.objective.innerHTML = obj;
      let ping = this.netGuest ? `延迟 ${Math.round(this.netGuest.rtt || 0)}ms` : (this.netHost ? '主机 · 权威同步' : '');
      if (this.netGuest && this.netGuest.session && this.netGuest.session.kind === 'relay') ping += ' · 服务器中继';
      d.teamStatus.textContent = `${ping}`;
    } else {
      d.teamStatus.textContent = '';
      d.objective.innerHTML = `红方剩余 <b class="red">${aliveEnemies}</b> / ${enemies.length} · 蓝方友军 <b class="blue">${allies}</b>`;
    }
    // 开火后坐力/震动检测
    for (const b of p.blocks) {
      if (!b.alive) { b._prevCd = 0; continue; }
      if (b.cd > (b._prevCd || 0) + 0.003) {
        if (this.fp && this.fp.b === b) {
          this.recoil = 1;
          if (b.type === 'gun') this.shake = Math.min(0.5, (b.params.caliber ?? 127) / 900);
        }
        if (b.type === 'gun' && b.params.caliber >= 280) this.shake = Math.max(this.shake, 0.18);
      }
      b._prevCd = b.cd;
    }
    // 武器槽
    for (const w of this.weaponSlots) {
      const b = w.b;
      if (!b.alive) { w.el.classList.add('dead'); w.an.textContent = '损毁'; w.am.textContent = ''; w.bar.style.width = '0%'; continue; }
      w.el.classList.toggle('active', !!this.fp && this.fp.b === b);
      this.updateAutoBadge(w);
      if (b.type === 'fighter') {
        const f = this.air.fighterForBlock(b);
        if (this.fp && this.fp.type === 'fighter' && this.fp.b === b) this._refreshFighterHelp();
        w.am.textContent = `炸弹×${f ? f.bombs : (b?.params?.bombs ?? 0)} · 机枪`;
        const stTxt = !f ? '—' : f.state === 'ready' ? '待命' : f.state === 'crashed' ? `补充 ${Math.max(0, Math.ceil(f.respawnT))}s` : f.state === 'fly' ? '作战中' : f.state === 'takeoff' ? '起飞' : f.state === 'rtb' ? '返航' : '着舰中';
        w.an.textContent = stTxt;
        w.an.className = '';
        w.bar.style.width = clamp(f ? (f.state === 'ready' ? 100 : f.hp / f.maxHp * 100) : 0, 0, 100) + '%';
        w.el.style.borderColor = f && f.airborne ? '#6fb1ff' : '';
        continue;
      }
      const isAuto = b.type === 'ciws' || b.type === 'radar';
      if (b.type === 'radar') {
        w.am.textContent = `探测 ${Math.round(b.params.range ?? 0)}m`;
        w.an.textContent = '工作中';
        w.bar.style.width = '100%';
      } else {
        w.am.textContent = ammoName(b.type);
        w.an.textContent = String(b.ammo);
        w.an.className = b.ammo <= Math.max(2, 0.15 * w.maxAmmo) ? 'low' : '';
        if (isAuto) w.bar.style.width = clamp(b.ammo / w.maxAmmo * 100, 0, 100) + '%';
        else {
          const cdMax = b.type === 'gun' ? 60 / Math.max(1, 42 - (b.params.caliber ?? 127) / 8) : 1.2;
          w.bar.style.width = clamp((1 - Math.max(0, b.cd) / cdMax) * 100, 0, 100) + '%';
        }
        if (b.type === 'ciws' && b.ciwsBurst > 0) w.el.style.borderColor = '#ffb04d';
        else if (b.type === 'ciws') w.el.style.borderColor = '';
      }
    }
    // 准星文字
    if (this.fp) {
      const eb = document.getElementById('fp-chtxt');
      if (eb) {
        const b = this.fp.b;
        if (this.fp.type === 'gun') eb.textContent = `${b.params.caliber ?? 127}mm · 炮弹 ${b.ammo} · ${Math.round(rangeOf('gun', b.params))}m`;
        else if (this.fp.type === 'aa') eb.textContent = `${b.params.caliber ?? 40}mm 防空炮 · 弹药 ${b.ammo} · 近炸空爆近界 ${Math.round(blastOf('aa', b.params) * 2)}m · 射程 ${Math.round(rangeOf('aa', b.params))}m`;
        else if (this.fp.type === 'fighter') {
          const f = this.fp.fighter;
          if (f) {
            if (f.state === 'ready') eb.textContent = `舰载机待命（未生成）· 需升降平台与同层甲板（按住 W 加速滑跑起飞）`;
            else if (f.state === 'takeoff') eb.textContent = `升降平台待命 · 按住 W 加速起飞（油门 ${Math.round(clamp(f.cmd.thr, 0, 1) * 100)}%）· 速度 ${Math.round(f.speed * 1.944)} 节 · 炸弹×${f.bombs} · 机枪 ${f.mg}`;
            else if (f.state === 'crashed') eb.textContent = `补充中 ${Math.max(0, Math.ceil(f.respawnT))}s`;
            else eb.textContent = `第三人称追尾 · 速度 ${Math.round(f.speed * 1.944)} 节 · 高度 ${Math.round(Math.max(0, f.pos.y - waveHeight(f.pos.x, f.pos.z, this.time)))}m · 炸弹×${f.bombs} · 机枪 ${f.mg} · 燃油 ${Math.max(0, Math.round(f.fuel))}s · ${f.auto ? '自动飞控' : '手动驾驶'}`;
          }
        }
        else if (this.fp.type === 'rocket') eb.textContent = '';
        else if (this.fp.type === 'torpedo') eb.textContent = `安装朝向 ${['船首','右舷','船尾','左舷'][(b.dir || 0) % 4]} · 偏角 ${(this.fp.aimYaw * 180 / Math.PI).toFixed(0)}° (限 ±24°) · 剩余 ${b.ammo}`;
      }
    }
    // 雷达图
    this.drawRadar();
    // 战术界面
    if (this.fp && (this.fp.type === 'vls' || this.fp.type === 'sam')) this.drawTactical();
    // 舰体情况图（约 7fps）
    this.diagT -= dt;
    if (this.diagT <= 0) { this.diagT = 0.14; this.drawDiagram(); }
  }

  drawDiagram() {
    const p = this.player;
    const hpMap = new Map();
    for (const b of p.blocks) hpMap.set(b.id, b.alive ? clamp(b.hp / b.maxHp, 0, 1) : -1);
    drawTopView(this.diagCtx, 240, 158, p.blocks, p.stats0, hpMap);
    const lost = p.lostCells, total = p.totalCells;
    this.dom.diagramLabel.textContent = `损毁 ${lost} / ${total} 方块 · 进水 ${Math.round(p.floodRatio() * 100)}% · ${p.sinking ? '沉没中' : '浮力 ' + Math.round((1 - p.floodRatio()) * 100) + '%'}`;
  }

  // 小雷达
  drawRadar() {
    const ctx = this.radarCtx, W = 224, H = 224, cx = 112, cy = 112, R = 100;
    const p = this.player;
    const range = Math.max(p.radarRange, VISUAL_RANGE);
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    // 背景（浅色海图风格）
    const bg = ctx.createRadialGradient(cx, cy, 6, cx, cy, R);
    bg.addColorStop(0, 'rgba(255,255,255,.92)'); bg.addColorStop(1, 'rgba(222,240,247,.62)');
    ctx.fillStyle = bg; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
    // 环
    ctx.strokeStyle = 'rgba(20, 108, 160, .22)'; ctx.lineWidth = 1;
    for (let i = 1; i <= 3; i++) { ctx.beginPath(); ctx.arc(cx, cy, R * i / 3, 0, Math.PI * 2); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy); ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R); ctx.stroke();
    // 扫描
    const sw = (this.time * 1.5) % (Math.PI * 2);
    const grad = ctx.createConicGradient ? ctx.createConicGradient(sw, cx, cy) : null;
    if (grad) {
      grad.addColorStop(0, 'rgba(24, 160, 215, .28)'); grad.addColorStop(0.12, 'rgba(24, 160, 215, 0)'); grad.addColorStop(1, 'rgba(24, 160, 215, 0)');
      ctx.fillStyle = grad; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
    } else {
      ctx.strokeStyle = 'rgba(24, 160, 215, .5)'; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(sw) * R, cy + Math.sin(sw) * R); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(16, 132, 196, .8)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(sw) * R, cy + Math.sin(sw) * R); ctx.stroke();
    // 岛屿地形（按玩家朝向旋转绘制成不规则山体块）
    const k = R / range;
    const h = p.heading;
    if (this.islands && this.islands.list.length) {
      for (const isl of this.islands.list) {
        const dx = isl.cx - p.x, dz = isl.cz - p.z;
        const lx = dx * Math.cos(h) - dz * Math.sin(h), lz = dx * Math.sin(h) + dz * Math.cos(h);
        const sx = cx + lz * k, sy = cy - lx * k, rr = Math.max(3, isl.foot * k);
        if (Math.hypot(sx - cx, sy - cy) - rr > R) continue;
        ctx.save();
        ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
        const grad = ctx.createRadialGradient(sx - rr * 0.15, sy - rr * 0.15, rr * 0.1, sx, sy, rr);
        grad.addColorStop(0, 'rgba(120,132,112,.95)'); grad.addColorStop(0.55, 'rgba(96,130,86,.9)'); grad.addColorStop(1, 'rgba(110,140,96,.45)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        for (let i = 0; i <= 18; i++) {
          const a = i / 18 * Math.PI * 2;
          const rad = rr * (0.82 + 0.16 * Math.sin(a * 3 + isl.cx) + 0.08 * Math.cos(a * 5 + isl.cz));
          const px2 = sx + Math.cos(a) * rad, py2 = sy + Math.sin(a) * rad;
          if (i === 0) ctx.moveTo(px2, py2); else ctx.lineTo(px2, py2);
        }
        ctx.closePath(); ctx.fill();
        ctx.restore();
      }
    }
    // 接触
    for (const c of this.contacts) {
      const dx = c.x - p.x, dz = c.z - p.z;
      const lx = dx * Math.cos(h) - dz * Math.sin(h);
      const lz = dx * Math.sin(h) + dz * Math.cos(h);
      const sx = cx + lz * k, sy = cy - lx * k;
      if (Math.hypot(sx - cx, sy - cy) > R) continue;
      if (c.kind === 'ship') {
        const col = teamColor(c.team);
        ctx.save(); ctx.translate(sx, sy);
        // 朝向三角
        const sh = c.ref.heading - h;
        ctx.rotate(-sh);
        ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(6, 0); ctx.lineTo(-4, 4); ctx.lineTo(-4, -4); ctx.closePath(); ctx.fill();
        ctx.restore();
        if (c.ref === this.selectedTargetRef) { ctx.strokeStyle = '#e8961a'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(sx, sy, 9, 0, Math.PI * 2); ctx.stroke(); }
      } else if (c.kind === 'air') {
        const col = teamColor(c.team);
        ctx.save(); ctx.translate(sx, sy); ctx.rotate(-(c.ref.heading - h));
        ctx.fillStyle = col; ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(6, 0); ctx.lineTo(-1, 2); ctx.lineTo(-3.5, 6); ctx.lineTo(-3.5, -6); ctx.lineTo(-1, -2); ctx.closePath(); ctx.fill(); ctx.stroke();
        ctx.restore();
      } else if (c.sub === 'torpedo') {
        const w = c.ref;
        const wy = w.state === 'water' ? w.yaw : Math.atan2(-w.vel.z, w.vel.x);
        const col = c.own ? '#1279d6' : '#cf2f2a';
        ctx.save(); ctx.translate(sx, sy); ctx.rotate(-(wy - h));
        // 尾迹短划（雷达上的航向标记）
        ctx.strokeStyle = col; ctx.globalAlpha = 0.32; ctx.lineWidth = 2.2;
        ctx.beginPath(); ctx.moveTo(-3, 0); ctx.lineTo(-15, 0); ctx.stroke();
        ctx.globalAlpha = 1;
        // 鱼雷三角箭头（比普通弹药点更大、指向航行方向）
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.moveTo(8, 0); ctx.lineTo(-4.5, 4.2); ctx.lineTo(-2.2, 0); ctx.lineTo(-4.5, -4.2); ctx.closePath(); ctx.fill();
        ctx.strokeStyle = c.own ? 'rgba(18,121,214,.9)' : '#ffffff'; ctx.lineWidth = 1; ctx.stroke();
        if (!c.own) {
          // 来袭鱼雷：闪烁告警圈
          const pr = 10 + Math.sin(this.time * 7) * 2;
          ctx.strokeStyle = `rgba(207,47,42,${0.45 + 0.3 * Math.sin(this.time * 7)})`; ctx.lineWidth = 1.4;
          ctx.beginPath(); ctx.arc(0, 0, pr, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.restore();
      } else {
        ctx.fillStyle = c.sub === 'missile' ? '#e07a1a' : '#b97c0a';
        ctx.beginPath(); ctx.arc(sx, sy, c.sub === 'missile' ? 3 : 2, 0, Math.PI * 2); ctx.fill();
      }
    }
    // 命中 ping
    for (const pg of this.radarPings) {
      const dx = pg.x - p.x, dz = pg.z - p.z;
      const lx = dx * Math.cos(h) - dz * Math.sin(h), lz = dx * Math.sin(h) + dz * Math.cos(h);
      const sx = cx + lz * k, sy = cy - lx * k;
      ctx.strokeStyle = `rgba(230, 130, 20, ${Math.max(0, 1 - pg.t / 2.2)})`; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(sx, sy, 3 + pg.t * 4, 0, Math.PI * 2); ctx.stroke();
    }
    // 玩家
    ctx.fillStyle = '#0f9a6c'; ctx.save(); ctx.translate(cx, cy);
    ctx.beginPath(); ctx.moveTo(0, -7); ctx.lineTo(5, 5); ctx.lineTo(0, 2); ctx.lineTo(-5, 5); ctx.closePath(); ctx.fill(); ctx.restore();
    ctx.fillStyle = 'rgba(60,100,130,.9)'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(range)}m`, cx, 14);
    ctx.restore();
    this.dom.radarLabel.textContent = p.hasRadar ? `${Math.round(p.radarRange)}m` : `目视 ${VISUAL_RANGE}m`;
  }

  // 战术（导弹）界面
  drawTactical() {
    const cv = this.tacCanvas; if (!cv) return;
    const ctx = this.tacCtx;
    if (cv.width !== window.innerWidth || cv.height !== window.innerHeight) { cv.width = window.innerWidth; cv.height = window.innerHeight; }
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    // 浅色半透明遮罩
    ctx.fillStyle = 'rgba(228, 242, 251, .78)'; ctx.fillRect(0, 0, W, H);
    const g = this.tacticalGeom();
    const p = this.player;
    const f = this.fp;
    const range = Math.max(p.radarRange, VISUAL_RANGE);
    // 圆盘
    ctx.save();
    ctx.beginPath(); ctx.arc(g.cx, g.cy, g.R, 0, Math.PI * 2);
    const bg = ctx.createRadialGradient(g.cx, g.cy, 10, g.cx, g.cy, g.R);
    bg.addColorStop(0, 'rgba(255, 255, 255, .96)'); bg.addColorStop(1, 'rgba(223, 241, 249, .96)');
    ctx.fillStyle = bg; ctx.fill();
    ctx.strokeStyle = 'rgba(16, 118, 178, .55)'; ctx.lineWidth = 2; ctx.stroke();
    ctx.clip();
    // 网格
    ctx.strokeStyle = 'rgba(20, 118, 168, .20)'; ctx.lineWidth = 1;
    for (let i = 1; i <= 4; i++) { ctx.beginPath(); ctx.arc(g.cx, g.cy, g.R * i / 4, 0, Math.PI * 2); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(g.cx - g.R, g.cy); ctx.lineTo(g.cx + g.R, g.cy); ctx.moveTo(g.cx, g.cy - g.R); ctx.lineTo(g.cx, g.cy + g.R); ctx.stroke();
    // 扫描扇
    const sw = (this.time * 1.1) % (Math.PI * 2);
    const cg = ctx.createConicGradient ? ctx.createConicGradient(sw, g.cx, g.cy) : null;
    if (cg) { cg.addColorStop(0, 'rgba(24, 160, 215, .20)'); cg.addColorStop(0.14, 'rgba(24, 160, 215, 0)'); cg.addColorStop(1, 'rgba(24, 160, 215, 0)'); ctx.fillStyle = cg; ctx.beginPath(); ctx.arc(g.cx, g.cy, g.R, 0, Math.PI * 2); ctx.fill(); }
    // 目标
    this.tacTargets.forEach((t, i) => {
      const pos = this.tacScreenPos(t.c, g);
      const isShip = t.c.kind === 'ship';
      const sel = i === this.tacIndex;
      ctx.strokeStyle = sel ? '#e8961a' : 'rgba(208, 66, 58, .82)';
      ctx.lineWidth = sel ? 2.4 : 1.5;
      const r = isShip ? 11 : 7;
      ctx.beginPath(); ctx.arc(pos.x, pos.y, r + (sel ? 4 : 0), 0, Math.PI * 2); ctx.stroke();
      if (sel) {
        ctx.beginPath();
        for (const [ax, ay] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          ctx.moveTo(pos.x + ax * (r + 10), pos.y + ay * (r + 10) - ay * 6 * -1 * 0);
        }
        ctx.moveTo(pos.x - r - 12, pos.y - r - 12); ctx.lineTo(pos.x - r - 4, pos.y - r - 12); ctx.moveTo(pos.x - r - 12, pos.y - r - 12); ctx.lineTo(pos.x - r - 12, pos.y - r - 4);
        ctx.moveTo(pos.x + r + 12, pos.y + r + 12); ctx.lineTo(pos.x + r + 4, pos.y + r + 12); ctx.moveTo(pos.x + r + 12, pos.y + r + 12); ctx.lineTo(pos.x + r + 12, pos.y + r + 4);
        ctx.stroke();
      }
      ctx.fillStyle = isShip ? teamColor(t.c.team) : '#e07a1a';
      ctx.beginPath(); ctx.arc(pos.x, pos.y, isShip ? 4 : 3, 0, Math.PI * 2); ctx.fill();
      ctx.font = (sel ? 'bold ' : '') + '12px sans-serif'; ctx.textAlign = 'left';
      ctx.fillStyle = sel ? '#a8580a' : (isShip ? '#14324a' : '#8a4a0a');
      const nm = isShip ? `${t.label}  ${Math.round(t.c.dist)}m` : `${t.label} ${Math.round(t.c.dist)}m`;
      ctx.fillText(nm, pos.x + r + 8, pos.y + 4);
    });
    // 玩家（中心）
    ctx.fillStyle = '#0f9a6c';
    ctx.beginPath(); ctx.moveTo(g.cx, g.cy - 9); ctx.lineTo(g.cx + 6, g.cy + 7); ctx.lineTo(g.cx, g.cy + 3); ctx.lineTo(g.cx - 6, g.cy + 7); ctx.closePath(); ctx.fill();
    ctx.restore();
    // 环外文字
    ctx.textAlign = 'center'; ctx.fillStyle = '#14324a'; ctx.font = 'bold 15px sans-serif';
    ctx.fillText(`${TT[f.b.type].name} · 弹药 ${f.b.ammo} · 射程 ${Math.round(rangeOf(f.b.type, f.b.params))}m · 探测半径 ${Math.round(range)}m`, g.cx, g.cy - g.R - 22);
    ctx.font = '12.5px sans-serif'; ctx.fillStyle = '#4a6c85';
    ctx.fillText('移动鼠标选择目标 · 左键点击目标发射 · Tab 切换 · 空格 发射 · 右键 / Esc 退出', g.cx, g.cy + g.R + 26);
    ctx.textAlign = 'left';
    // 鼠标悬停高亮
    if (this.tacMouse) {
      let best = -1, bd = 28;
      this.tacTargets.forEach((t, i) => { const pos = this.tacScreenPos(t.c, g); const dd = Math.hypot(pos.x - this.tacMouse.x, pos.y - this.tacMouse.y); if (dd < bd) { bd = dd; best = i; } });
      this.tacHover = best;
      if (best >= 0) { cv.style.cursor = 'crosshair'; } else cv.style.cursor = 'default';
      if (best >= 0) {
        ctx.strokeStyle = 'rgba(20, 80, 120, .7)'; ctx.lineWidth = 1.5;
        const pos = this.tacScreenPos(this.tacTargets[best].c, g);
        ctx.beginPath(); ctx.arc(pos.x, pos.y, 20, 0, Math.PI * 2); ctx.stroke();
      }
    }
    if (!this.tacTargets.length) {
      ctx.textAlign = 'center'; ctx.fillStyle = '#8a4a0a'; ctx.font = '15px sans-serif';
      ctx.fillText(p.hasRadar ? '雷达范围内没有目标' : `没有雷达，只能探测 ${VISUAL_RANGE}m 内目标`, g.cx, g.cy + g.R + 52);
      ctx.textAlign = 'left';
    }
  }
}
