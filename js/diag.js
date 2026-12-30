// js/diag.js — 实战诊断追踪器
// 目标：抓住“进水/倾斜/下沉时船体局部透视（海面缺一块、露出船内或水下结构）”这类实战中偶发、难复现的渲染异常。
//
// 做三件事：
//  1) 自动扫描（默认 4Hz）：像海面着色器一样从相机向屏幕网格发射线，求与波浪海面的交点 P；
//     按海面着色器的同一套映射（body.matrixWorld 逆转 + occ 网格）查 P 落在哪艘船的 occ 遮挡格里（该处海面片元会被 discard）；
//     若相机到 P 之间没有被任何存活方块挡住（即这块海面“本该被看见却没画出来”），就记录一条事件——
//     附带【当帧画面截图（红圈标出命中像素）+ 相机/全部船只/遮挡掩码全量状态 + 最近几秒采样】并上传到服务器 diag/ 目录。
//  2) 遮挡漂移检查（默认 2 次扫描一次）：按 _occSync 的规则独立重算期望掩码，与 occ.rows 对比（stale=该解除没解除 / missing=该遮没遮），
//     并核对 occ.top 与 cellMap 实际最高实心格是否一致；发现过期立即记录。
//  3) 手动抓拍：战斗中按 F4，保存当前帧截图 + 全部船状态 + 遮挡掩码（自动扫描没命中时也能靠它人工定位）。
//
// 结果保存：POST /api/diag → 服务器写入 boat/diag/diag_*.json（截图另存同名 .jpg）。
// 若服务器不支持（例如用别的静态服务器），自动退化为浏览器下载 JSON。
// 关闭：URL 加 ?nodiag=1（或控制台执行 __app?.battle?.diag?.setEnabled(false)）。
import * as THREE from '../lib/three.module.js';
import { waveHeight } from './naval.js?v=0.1.4';

const MAX_OCC_SHIPS = 8, ATLAS_W = 4096, ATLAS_H = 1024;
const MAX_UPLOADS = 80;
const RANK = { stale: 2, masked: 1 };
const MAX_SCAN_DIST = 700;

const _o = new THREE.Vector3(), _d = new THREE.Vector3(), _p = new THREE.Vector3();
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _na = new THREE.Vector3(), _nb = new THREE.Vector3();

function b64(u8) {
  let s = ''; const n = u8.length, CH = 0x8000;
  for (let i = 0; i < n; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(n, i + CH)));
  return btoa(s);
}
const rn = (v, n = 2) => { const x = Number(v); if (!isFinite(x)) return 0; const p = Math.pow(10, n); return Math.round(x * p) / p; };

export class DiagTracer {
  constructor(battle) {
    this.b = battle;
    this.enabled = true;
    this.stats = { scans: 0, hitScans: 0, hits: 0, uploads: 0, saved: 0, failures: 0 };
    this.interval = 250;   // 自动扫描间隔 ms
    this.driftEvery = 2;   // 每 N 次扫描做一次遮挡漂移检查
    this.gridX = 30; this.gridY = 16;
    this._nextScan = 0;
    this._scanIdx = 0;
    this._manual = false;
    this._dead = false;
    this._uploads = 0;
    this._sevCount = {};
    this._lastUp = new Map();
    this._seenKey = new Set();
    this._lastAnyUp = -1e9;
    this._samples = [];
    this._chip = null;
    this._chipDirty = true;
    this._announced = false;
    this._annTimer = 0;
    try { if (/[?&]nodiag=1/.test(location.search)) this.enabled = false; } catch (e) { }
    if (this.enabled) this._mkChip();
  }

  setEnabled(v) { this.enabled = !!v; if (this._chip) this._chip.style.display = this.enabled ? '' : 'none'; }

  _mkChip() {
    try {
      const old = document.getElementById('diag-chip'); if (old && old.parentNode) old.parentNode.removeChild(old);
      const el = document.createElement('div');
      el.id = 'diag-chip';
      el.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:99998;pointer-events:none;user-select:none;' +
        'font-size:10px;line-height:1.5;padding:0 8px;border-radius:8px;background:rgba(255,255,255,.72);color:#2b6a92;letter-spacing:.3px;white-space:nowrap;';
      document.body.appendChild(el);
      this._chip = el; this._chipDirty = true; this._updateChip();
    } catch (e) { this._chip = null; }
  }

  _updateChip() {
    if (!this._chip || !this._chipDirty) return;
    this._chipDirty = false;
    const st = this.stats;
    this._chip.textContent = `诊断追踪 · 命中 ${st.hits} · 上传 ${this._uploads}` + (st.failures ? ` · 失败 ${st.failures}` : '') + ' · F4 抓拍';
  }

  announce() {
    if (!this.enabled || this._announced || this._dead) return;
    this._announced = true;
    this._annTimer = setTimeout(() => {
      if (this._dead || !this.b || !this.b.active || !this.b.toast) return;
      this.b.toast('诊断追踪器运行中：出现透视时按 F4 抓拍当前画面（后台也在自动扫描记录）', '', 3600);
    }, 4200);
  }

  manual() {
    if (!this.enabled || this._dead) return;
    this._manual = true; // 实际截图在下一帧渲染完成后（tick）执行
    if (this.b && this.b.toast) this.b.toast('诊断抓拍：已记录当前画面与状态', '', 1400);
  }

  dispose() {
    this._dead = true;
    try { clearTimeout(this._annTimer); } catch (e) { }
    try { if (this._chip && this._chip.parentNode) this._chip.parentNode.removeChild(this._chip); } catch (e) { }
    this._chip = null;
    this._lastUp.clear(); this._samples.length = 0;
  }

  // 渲染循环每帧在 renderer.render() 之后调用（此时 canvas 绘制缓冲仍可截图）
  tick(now) {
    if (!this.enabled || this._dead) return;
    try {
      const b = this.b;
      if (!b || !b.camera || !b.scene || !b.ships || !b.ships.length) return;
      if (this._manual) {
        this._manual = false;
        const res = this.scanNow({ drift: true });
        this._pushSample(now, res);
        this._emit('manual', res, res.hits, { allDump: true });
        this._updateChip();
        return;
      }
      if (now < this._nextScan) return;
      this._nextScan = now + this.interval;
      this._scanIdx++;
      const wantDrift = (this._scanIdx % Math.max(1, this.driftEvery)) === 0;
      const res = this.scanNow({ drift: wantDrift });
      this.stats.scans++;
      this._pushSample(now, res);
      if (res.drift) this._checkDriftEvent(res, now);
      if (res.hits.length) {
        this.stats.hitScans++; this.stats.hits += res.hits.length; this._chipDirty = true;
        this._maybeAutoUpload(res, now);
      }
      this._updateChip();
    } catch (err) {
      this.stats.errors = (this.stats.errors || 0) + 1;
      if (this.stats.errors <= 3) console.warn('[diag] tick error', err);
    }
  }

  // ---------- 扫描 ----------
  // 复刻 createOcean.update 的图集打包顺序：最多 8 艘、同序、同网格紧凑排布
  _packed(ships) {
    const out = [];
    let cx = 0, cy = 0, rowH = 0;
    for (const s of ships) {
      if (out.length >= MAX_OCC_SHIPS) break;
      const occ = s && s._occ;
      if (!occ || !occ.any || !occ.rows || !s.body) continue;
      const w = occ.Lx * occ.Lz, h = occ.Ly;
      if (w > ATLAS_W || h > ATLAS_H) continue;
      if (cx + w > ATLAS_W) { cx = 0; cy += rowH + 1; rowH = 0; }
      if (cy + h > ATLAS_H) break;
      out.push({ s, occ, slotX: cx, slotY: cy });
      cx += w + 1; rowH = Math.max(rowH, h);
    }
    return out;
  }

  scanNow(opts = {}) {
    const b = this.b, cam = b.camera, t = b.time, ships = b.ships || [];
    const out = { hits: [], drift: null, t };
    if (!cam || !ships.length) return out;
    const packed = this._packed(ships);
    if (!packed.length && !opts.drift) return out;
    const invCache = new Map();
    for (const e of packed) {
      const s = e.s;
      e.inv = this._inv(s, invCache);
      e.bx = s.x; e.bz = s.z;
      e.bound = Math.hypot(e.occ.rx || e.occ.Lx, e.occ.rz || e.occ.Lz) + 1.0;
      e._topReady = 0;
    }
    // 单点探测（测试用）：opts.ndc = [[x,y], ...]
    if (opts.ndc) {
      for (const q of opts.ndc) {
        const raw = this._probe(q[0], q[1], cam, t, packed, ships, invCache);
        if (raw) out.hits.push(this._makeHitInfo(raw, t));
      }
    } else {
      const gx = opts.dense ? 200 : this.gridX, gy = opts.dense ? 110 : this.gridY;
      const ndcX = new Float64Array(gx), ndcY = new Float64Array(gy);
      for (let i = 0; i < gx; i++) ndcX[i] = ((i + 0.5) / gx * 2 - 1) * 0.94;
      for (let j = 0; j < gy; j++) ndcY[j] = ((j + 0.5) / gy * 2 - 1) * 0.90;
      for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) {
        const raw = this._probe(ndcX[i], ndcY[j], cam, t, packed, ships, invCache);
        if (raw) out.hits.push(this._makeHitInfo(raw, t));
      }
    }
    if (opts.drift && packed.length) out.drift = this._checkDrift(packed, ships);
    return out;
  }

  _inv(s, cache) {
    let m = cache.get(s);
    if (!m) {
      m = new THREE.Matrix4();
      if (s.body && s.body.matrixWorld) m.copy(s.body.matrixWorld).invert();
      cache.set(s, m);
    }
    return m;
  }

  // 单条屏幕射线：ndc → 海面交点 → occ 遮挡格 → 视线是否被方块遮挡
  _probe(nx, ny, cam, t, packed, ships, invCache) {
    _na.set(nx, ny, -1).unproject(cam);
    _nb.set(nx, ny, 1).unproject(cam);
    _o.copy(_na); _d.copy(_nb).sub(_na);
    const dl = _d.length(); if (!(dl > 1e-6)) return null;
    _d.multiplyScalar(1 / dl);
    if (_d.y > -1e-4) return null; // 射线朝上/与海面平行：不会落到海面
    const oy = _o.y;
    if (oy < waveHeight(_o.x, _o.z, t) - 0.2) return null; // 相机在水下：跳过
    const ts = this._seaHit(_o, _d, t);
    if (!(ts > 0.5) || ts > MAX_SCAN_DIST) return null;
    _p.set(_o.x + _d.x * ts, _o.y + _d.y * ts, _o.z + _d.z * ts);
    for (const e of packed) {
      const dx = _p.x - e.bx, dz = _p.z - e.bz;
      if (dx * dx + dz * dz > e.bound * e.bound) continue;
      const occ = e.occ;
      _v.copy(_p).applyMatrix4(e.inv);
      const fx = _v.x + occ.ox, fy = _v.y + occ.oy, fz = _v.z + occ.oz;
      const ccx = Math.floor(fx), ccy = Math.floor(fy), ccz = Math.floor(fz);
      if (ccx < 0 || ccx >= occ.Lx || ccy < 0 || ccy >= occ.Ly || ccz < 0 || ccz >= occ.Lz) continue;
      const idx = (ccy * occ.Lz + ccz) * occ.Lx + ccx;
      if (!occ.rows[idx]) continue; // 该处海面正常绘制
      // 命中遮挡格：检查相机 → P 是否被任意存活方块挡住（挡住的像素看到的是方块，不是海面破洞）
      if (this._rayBlocked(_o, _d, ts, ships, invCache)) continue;
      const ex = fx - ccx, ey = fy - ccy, ez = fz - ccz;
      const edge = Math.min(ex, 1 - ex, ey, 1 - ey, ez, 1 - ez);
      return { e, ccx, ccy, ccz, idx, ts, nx, ny, edge, P: _p.clone() };
    }
    return null;
  }

  // 射线与起伏海面的交点（高度场步进 + 二分；波浪最大斜率约 0.17，步长按 diff/(|dy|+0.18) 保守前进）
  _seaHit(o, d, tGame) {
    const dy = -d.y; // > 0
    if (dy <= 1e-4) return -1;
    let prev = 0, t = 0.25;
    let diff = o.y - waveHeight(o.x, o.z, tGame);
    if (diff <= 0) return -1; // 相机已在水下
    for (let i = 0; i < 200; i++) {
      const px = o.x + d.x * t, py = o.y + d.y * t, pz = o.z + d.z * t;
      if (py < -1.0 || t > MAX_SCAN_DIST) return -1;
      diff = py - waveHeight(px, pz, tGame);
      if (diff <= 0) {
        let a = prev, b = t;
        for (let k = 0; k < 12; k++) {
          const m = (a + b) * 0.5;
          const h = (o.y + d.y * m) - waveHeight(o.x + d.x * m, o.z + d.z * m, tGame);
          if (h > 0) a = m; else b = m;
        }
        return (a + b) * 0.5;
      }
      prev = t;
      const step = Math.min(60, Math.max(0.35, diff / (dy + 0.18)));
      t += step;
    }
    return -1;
  }

  // 沿视线做体素 DDA：任一存活方块格被穿过 → 视线被挡
  _rayBlocked(o, d, tMax, ships, invCache) {
    for (const s of ships) {
      if (!s || !s.body || !s.cellMap || !s.cellMap.size) continue;
      const occ = s._occ;
      if (!occ) continue;
      const inv = this._inv(s, invCache);
      // q = invBody * world + origin（设计坐标，格 = floor(q)）
      _v.copy(o).applyMatrix4(inv);
      const qx = _v.x + s.origin.x, qy = _v.y + s.origin.y, qz = _v.z + s.origin.z;
      _v2.copy(d).transformDirection(inv);
      const dx = _v2.x, dy = _v2.y, dz = _v2.z;
      // 与 occ 网格包围盒求交（设计坐标 = 网格坐标 + min）
      let t0 = 0, t1 = tMax;
      const mn = [occ.minX, occ.minY, occ.minZ], mx = [occ.minX + occ.Lx, occ.minY + occ.Ly, occ.minZ + occ.Lz];
      const q = [qx, qy, qz], dv = [dx, dy, dz];
      let miss = false;
      for (let a = 0; a < 3; a++) {
        if (Math.abs(dv[a]) < 1e-9) { if (q[a] < mn[a] || q[a] > mx[a]) { miss = true; break; } continue; }
        let ta = (mn[a] - q[a]) / dv[a], tb = (mx[a] - q[a]) / dv[a];
        if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
        if (ta > t0) t0 = ta; if (tb < t1) t1 = tb;
        if (t0 > t1) { miss = true; break; }
      }
      if (miss) continue;
      const cm = s.cellMap;
      let px = qx + dx * t0, py = qy + dy * t0, pz = qz + dz * t0;
      let ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz);
      const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1, sz = dz > 0 ? 1 : -1;
      const tdx = Math.abs(dx) > 1e-9 ? Math.abs(1 / dx) : Infinity;
      const tdy = Math.abs(dy) > 1e-9 ? Math.abs(1 / dy) : Infinity;
      const tdz = Math.abs(dz) > 1e-9 ? Math.abs(1 / dz) : Infinity;
      let tmx = Math.abs(dx) > 1e-9 ? t0 + (((sx > 0 ? ix + 1 : ix) - px) / dx) : Infinity;
      let tmy = Math.abs(dy) > 1e-9 ? t0 + (((sy > 0 ? iy + 1 : iy) - py) / dy) : Infinity;
      let tmz = Math.abs(dz) > 1e-9 ? t0 + (((sz > 0 ? iz + 1 : iz) - pz) / dz) : Infinity;
      let tt = t0, steps = 0;
      while (tt <= t1 + 1e-6 && steps++ < 512) {
        if (cm.has(ix + ',' + iy + ',' + iz)) return true;
        if (tmx <= tmy && tmx <= tmz) { tt = tmx; ix += sx; tmx += tdx; }
        else if (tmy <= tmz) { tt = tmy; iy += sy; tmy += tdy; }
        else { tt = tmz; iz += sz; tmz += tdz; }
      }
    }
    return false;
  }

  // ---------- 每船：实际最高格 + 规则期望掩码 + 命中分类索引 ----------
  _ensureTop(e) {
    if (e._topReady) return;
    e._topReady = 1;
    const occ = e.occ, s = e.s, cm = s.cellMap;
    const { Lx, Ly, Lz, minX, minY, minZ } = occ;
    const top = new Int16Array(Lx * Lz).fill(-1);
    if (cm) for (let iz = 0; iz < Lz; iz++) for (let ix = 0; ix < Lx; ix++) {
      const px = ix + minX, pz = iz + minZ; let t = -1;
      for (let iy = Ly - 1; iy >= 0; iy--) if (cm.has(px + ',' + (iy + minY) + ',' + pz)) { t = iy; break; }
      top[iz * Lx + ix] = t;
    }
    e.topActual = top;
    // 期望掩码：完全复刻 Warship._occSync 的规则
    const exp = new Uint8Array(Lx * Ly * Lz);
    const sinking = !!s.sinking || s.status === 'sinking';
    const guestFlood = s.isGuest ? (s._netFlood || 0) : 0;
    const damaged = sinking || s.status !== 'ok' || (s.extraCells || 0) > 0.05 || guestFlood > 0.02 || (s.lostCells || 0) > 0;
    if (s.airComps) for (const c of s.airComps) {
      const flooded = s.isGuest ? guestFlood : (c.flooded || 0);
      if (sinking || flooded > 0.02) continue;
      for (const cell of (c.cells || [])) {
        const ix = cell[0] - minX, iy = cell[1] - minY, iz = cell[2] - minZ;
        if (ix < 0 || ix >= Lx || iy < 0 || iy >= Ly || iz < 0 || iz >= Lz) continue;
        if (iy >= top[iz * Lx + ix]) continue;
        exp[(iy * Lz + iz) * Lx + ix] = 255;
      }
    }
    const lost = s.lostMap;
    const localWl = (typeof s._localWaterY === 'function') ? (gx, gz) => s._localWaterY(gx, gz) : () => 0;
    for (const r of (occ.recess || [])) {
      const ix = r.ix, iy = r.iy, iz = r.iz;
      if (ix < 0 || ix >= Lx || iy < 0 || iy >= Ly || iz < 0 || iz >= Lz) continue;
      if (lost && r.key && lost.has(r.key)) continue;
      const dry = !sinking && (!damaged || !(localWl(r.gx, r.gz) + (r.env || 0) > r.floor + 0.02));
      if (dry) exp[(iy * Lz + iz) * Lx + ix] = 255;
    }
    e.exp = exp;
    e.airIdx = new Map();
    if (s.airComps) s.airComps.forEach((c, ci) => {
      for (const cell of (c.cells || [])) {
        const ix = cell[0] - minX, iy = cell[1] - minY, iz = cell[2] - minZ;
        if (ix >= 0 && ix < Lx && iy >= 0 && iy < Ly && iz >= 0 && iz < Lz) e.airIdx.set((iy * Lz + iz) * Lx + ix, ci);
      }
    });
    e.recMap = new Map();
    for (const r of (occ.recess || [])) {
      const ix = r.ix, iy = r.iy, iz = r.iz;
      if (ix >= 0 && ix < Lx && iy >= 0 && iy < Ly && iz >= 0 && iz < Lz) e.recMap.set((iy * Lz + iz) * Lx + ix, r);
    }
  }

  _cellOf(occ, k) {
    const { Lx, Lz, minX, minY, minZ } = occ;
    const iy = Math.floor(k / (Lx * Lz)), rem = k - iy * Lx * Lz, iz = Math.floor(rem / Lx), ix = rem - iz * Lx;
    return [ix + minX, iy + minY, iz + minZ];
  }

  _checkDrift(packed, ships) {
    const res = { total: 0, stale: 0, missing: 0, topDrift: 0, cells: [], ships: [] };
    for (const e of packed) {
      const s = e.s, occ = e.occ;
      if (occ.topDirty) continue; // 本帧刚标记待重算：等 _occSync 刷完再比较，避免误报
      this._ensureTop(e);
      const rows = occ.rows, exp = e.exp, topA = e.topActual, topO = occ.top;
      let sd = 0, md = 0, td = 0;
      if (topO) for (let k = 0; k < topA.length; k++) if ((topO[k] | 0) !== topA[k]) td++;
      for (let k = 0; k < rows.length; k++) {
        const r = rows[k] ? 1 : 0, x = exp[k] ? 1 : 0;
        if (r === x) continue;
        if (r && !x) sd++; else md++;
        if (res.cells.length < 16) res.cells.push({ t: r ? 'stale' : 'missing', ship: ships.indexOf(s), cell: this._cellOf(occ, k), rows: rows[k] ? 255 : 0, exp: exp[k] ? 255 : 0 });
      }
      if (sd || md || td) {
        res.stale += sd; res.missing += md; res.topDrift += td; res.total += sd + md + td;
        if (!res.ships.includes(ships.indexOf(s))) res.ships.push(ships.indexOf(s));
      }
    }
    return res.total ? res : null;
  }

  _makeHitInfo(h, t) {
    const e = h.e, s = e.s, occ = e.occ;
    const { Lx, Ly, Lz, minX, minY, minZ } = occ;
    this._ensureTop(e);
    const ccx = h.ccx, ccy = h.ccy, ccz = h.ccz, idx = h.idx;
    const gx = ccx + minX, gy = ccy + minY, gz = ccz + minZ;
    const cellKey = gx + ',' + gy + ',' + gz;
    const blk = s.cellMap ? s.cellMap.get(cellKey) : null;
    let kind = 'open', comp = null, rec = null;
    if (e.airIdx.has(idx)) {
      kind = 'air'; const ci = e.airIdx.get(idx); const c = s.airComps[ci] || {};
      comp = { i: ci, n: (c.cells || []).length, flooded: rn(c.flooded || 0, 2), breached: !!c.breached };
    }
    if (e.recMap.has(idx)) {
      kind = 'recess'; const r = e.recMap.get(idx) || {};
      rec = { floor: r.floor, env: rn(r.env || 0, 3), gx: rn(r.gx, 2), gz: rn(r.gz, 2) };
    }
    if (blk && blk.alive) kind += '+solid';
    // 世界坐标（格中心 / 格顶面中心）
    _v.set(gx + 0.5 - s.origin.x, gy + 0.5 - s.origin.y, gz + 0.5 - s.origin.z).applyMatrix4(s.body.matrixWorld);
    const wc = [rn(_v.x, 2), rn(_v.y, 2), rn(_v.z, 2)];
    _v2.set(gx + 0.5 - s.origin.x, gy + 1.0 - s.origin.y, gz + 0.5 - s.origin.z).applyMatrix4(s.body.matrixWorld);
    const cellTopY = _v2.y;
    const waterY = waveHeight(h.P.x, h.P.z, t);
    const expectedMasked = !!e.exp[idx];
    // stale：按 _occSync 规则此刻已不该遮挡（掩码过期/规则漏判）→ 必然异常
    // masked：规则说该遮（干舱/干槽）却能从开口看见海面被丢弃 → 多为“干舱透视”（正常开口内景）也可能是规则本身没覆盖的透视
    const sev = expectedMasked ? 'masked' : 'stale';
    const cv = this.b.renderer && this.b.renderer.domElement;
    const cssW = (cv && cv.clientWidth) || 1, cssH = (cv && cv.clientHeight) || 1;
    const shipIdx = (this.b.ships || []).indexOf(s);
    return {
      ship: shipIdx, cell: [gx, gy, gz], grid: [ccx, ccy, ccz], idx,
      ndc: [rn(h.nx, 3), rn(h.ny, 3)], px: [rn((h.nx * 0.5 + 0.5) * cssW, 1), rn((0.5 - h.ny * 0.5) * cssH, 1)],
      dist: rn(h.ts, 2), edge: rn(h.edge, 2),
      kind, sev, aboveWater: cellTopY > waterY,
      world: wc, cellTopY: rn(cellTopY, 2), waterY: rn(waterY, 2),
      rule: { expectedMasked, top: (occ.top ? occ.top[ccz * Lx + ccx] | 0 : null), topActual: e.topActual[ccz * Lx + ccx], lostHit: !!(s.lostMap && s.lostMap.has(cellKey)), localWl: (typeof s._localWaterY === 'function') ? rn(s._localWaterY(gx + 0.5, gz + 0.5), 2) : null },
      comp, rec,
    };
  }

  // ---------- 采样环 ----------
  _pushSample(now, res) {
    try {
      const b = this.b, ships = b.ships || [], cam = b.camera;
      const sm = { ms: Math.round(now), t: rn(b.time, 2), c: [rn(cam.position.x, 1), rn(cam.position.y, 1), rn(cam.position.z, 1)], s: [] };
      let maskTotal = 0;
      for (const s of ships) {
        let n = 0; const occ = s._occ;
        if (occ && occ.rows) { const rr = occ.rows; for (let k = 0; k < rr.length; k++) if (rr[k]) n++; }
        maskTotal += n;
        sm.s.push([rn(s.x, 1), rn(s.z, 1), rn(s.pos ? s.pos.y : 0, 1), rn(s.roll, 2), rn(s.pitch, 2), s.status, rn(s.extraCells, 1), s.lostCells | 0, n]);
      }
      sm.m = maskTotal;
      if (res && res.hits.length) sm.h = res.hits.length;
      this._samples.push(sm);
      if (this._samples.length > 32) this._samples.shift();
    } catch (e) { }
  }

  // ---------- 事件上传 ----------
  _checkDriftEvent(res, now) {
    const d = res.drift; if (!d) return;
    const k = 'drift';
    if (now - (this._lastUp.get(k) || -1e9) < 6000) return;
    if (this._uploads >= MAX_UPLOADS) return;
    if (now - this._lastAnyUp < 900) return;
    if (d.total < (this._lastDriftTotal || 0)) this._lastDriftTotal = d.total;
    this._lastUp.set(k, now);
    this._emit('drift', res, [], {});
  }

  _maybeAutoUpload(res, now) {
    const groups = new Map();
    for (const h of res.hits) {
      const g = groups.get(h.ship);
      if (!g) groups.set(h.ship, { sev: h.sev, hits: [h] });
      else { g.hits.push(h); if (RANK[h.sev] > RANK[g.sev]) g.sev = h.sev; }
    }
    const order = Array.from(groups.entries()).sort((a, b) => RANK[b[1].sev] - RANK[a[1].sev] || b[1].hits.length - a[1].hits.length);
    for (const [shipIdx, g] of order) {
      const sev = g.sev;
      const cap = sev === 'stale' ? 40 : 14;
      if ((this._sevCount[sev] || 0) >= cap) continue;
      if (this._uploads >= MAX_UPLOADS) break;
      // 同一片格（4m 粒度）每局只上传一次：避免常驻的干舱/开口反复刷屏
      const fresh = g.hits.filter(h => {
        const k = shipIdx + ':' + (h.cell[0] >> 2) + ',' + (h.cell[1] >> 1) + ',' + (h.cell[2] >> 2);
        if (this._seenKey.has(k)) return false;
        this._seenKey.add(k); return true;
      });
      if (!fresh.length) continue;
      const cd = sev === 'stale' ? 3000 : 6000;
      const k = shipIdx + ':' + sev;
      if (now - (this._lastUp.get(k) || -1e9) < cd) continue;
      if (now - this._lastAnyUp < 900) continue;
      this._lastUp.set(k, now);
      this._sevCount[sev] = (this._sevCount[sev] || 0) + 1;
      this._emit('auto-' + sev, res, fresh, {});
      break;
    }
  }

  _emit(kind, res, hitInfos, opts = {}) {
    const b = this.b, ships = b.ships || [];
    let shot = null;
    try { shot = this._capture(hitInfos); } catch (e) { shot = null; }
    const dumpIds = new Set();
    if (opts.allDump) for (let i = 0; i < ships.length; i++) dumpIds.add(i);
    else for (const h of hitInfos) dumpIds.add(h.ship);
    if (res && res.drift && res.drift.ships) for (const i of res.drift.ships) dumpIds.add(i);
    const occDump = {};
    for (const i of dumpIds) { const d = this._occDump(ships[i]); if (d) occDump[i] = d; }
    const payload = {
      v: 1, kind, app: (b.app && b.app.version) || '', createdAt: new Date().toISOString(),
      t: rn(b.time, 2), netMode: b.netMode || null, netRole: b.netHost ? 'host' : b.netGuest ? 'guest' : null,
      paused: !!b.paused, ended: !!b.ended,
      camera: this._camInfo(), canvas: this._canvasInfo(), player: this._playerInfo(),
      hits: hitInfos.slice(0, 28), drift: (res && res.drift) || null,
      ships: ships.map((s, i) => this._shipSummary(s, i)),
      occDump, samples: this._samples.slice(-30),
      stats: { ...this.stats }, uploads: this._uploads, shot,
    };
    this._uploads++; this.stats.uploads = this._uploads;
    this._lastAnyUp = performance.now();
    this._chipDirty = true;
    this._post(payload, kind);
  }

  async _post(payload, kind) {
    try {
      const r = await fetch('/api/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json().catch(() => null);
      if (!j || !j.ok) throw new Error('server: ' + (j && j.error));
      this.stats.saved = (this.stats.saved || 0) + 1;
      console.log('[diag] 已保存 ' + j.name + ' (' + kind + ', ' + payload.hits.length + ' hits)');
    } catch (err) {
      this.stats.failures = (this.stats.failures || 0) + 1;
      this._chipDirty = true;
      console.warn('[diag] 上传失败，改为下载 JSON：', err && err.message);
      try {
        const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'boat_diag_' + Date.now() + '_' + kind + '.json';
        a.style.display = 'none';
        document.body.appendChild(a); a.click();
        setTimeout(() => { try { document.body.removeChild(a); URL.revokeObjectURL(a.href); } catch (e) { } }, 1500);
      } catch (e) { }
    }
  }

  // 当前帧画面截图（JPEG），并在命中像素上画红圈便于人工定位
  _capture(hits) {
    const b = this.b, cv = b.renderer && b.renderer.domElement;
    if (!cv || !cv.width || !cv.height) return null;
    const maxW = 1100, sc = Math.min(1, maxW / cv.width);
    const c2 = document.createElement('canvas');
    c2.width = Math.max(1, Math.round(cv.width * sc));
    c2.height = Math.max(1, Math.round(cv.height * sc));
    const g = c2.getContext('2d');
    if (!g) return null;
    g.drawImage(cv, 0, 0, c2.width, c2.height);
    const kx = c2.width / (cv.clientWidth || cv.width), ky = c2.height / (cv.clientHeight || cv.height);
    g.lineWidth = 2; g.strokeStyle = '#ff2d55'; g.fillStyle = 'rgba(255,45,85,0.16)';
    for (const h of (hits || []).slice(0, 28)) {
      const x = h.px[0] * kx, y = h.px[1] * ky;
      g.beginPath(); g.arc(x, y, 11, 0, Math.PI * 2); g.fill(); g.stroke();
    }
    try { return c2.toDataURL('image/jpeg', 0.8); } catch (e) { return null; }
  }

  _canvasInfo() {
    const cv = this.b.renderer && this.b.renderer.domElement;
    if (!cv) return null;
    return { w: cv.width, h: cv.height, cssW: cv.clientWidth, cssH: cv.clientHeight, dpr: window.devicePixelRatio || 1 };
  }

  _camInfo() {
    const c = this.b.camera;
    return {
      pos: [rn(c.position.x, 2), rn(c.position.y, 2), rn(c.position.z, 2)],
      quat: [rn(c.quaternion.x, 4), rn(c.quaternion.y, 4), rn(c.quaternion.z, 4), rn(c.quaternion.w, 4)],
      fov: rn(c.fov, 1), near: c.near, far: c.far, aspect: rn(c.aspect, 3),
      fp: this.b.fp ? this.b.fp.type : null, tac: this.b.tacIndex, spectate: !!this.b.spectate,
    };
  }

  _playerInfo() {
    const p = this.b.player; if (!p) return null;
    return { ship: (this.b.ships || []).indexOf(p), team: p.team, pos: [rn(p.x, 1), rn(p.pos ? p.pos.y : 0, 1), rn(p.z, 1)], status: p.status };
  }

  _shipSummary(s, i) {
    if (!s) return { i };
    const occ = s._occ;
    let rowsN = 0;
    if (occ && occ.rows) { const rr = occ.rows; for (let k = 0; k < rr.length; k++) if (rr[k]) rowsN++; }
    return {
      i, name: s.name, isPlayer: !!s.isPlayer, isGuest: !!s.isGuest, team: s.team, alive: s.alive !== false,
      x: rn(s.x, 2), y: rn(s.pos ? s.pos.y : 0, 2), z: rn(s.z, 2),
      heading: rn(s.heading, 3), roll: rn(s.roll, 3), pitch: rn(s.pitch, 3), wlRel: rn(s.wlRel || 0, 2),
      status: s.status, sinking: !!s.sinking,
      extraCells: rn(s.extraCells || 0, 2), lostCells: s.lostCells | 0, totalCells: s.totalCells | 0,
      lostMap: s.lostMap ? s.lostMap.size : 0,
      netFlood: s._netFlood != null ? rn(s._netFlood, 3) : undefined,
      occ: occ ? { Lx: occ.Lx, Ly: occ.Ly, Lz: occ.Lz, any: !!occ.any, rowsN, recessN: (occ.recess || []).length, dirty: !!occ.dirty, topDirty: !!occ.topDirty, slotX: occ.slotX, slotY: occ.slotY } : null,
      airComps: (s.airComps || []).map(c => ({ n: (c.cells || []).length, flooded: rn(c.flooded || 0, 2), breached: !!c.breached, opened: c.openings ? c.openings.length : 0 })),
    };
  }

  _occDump(s) {
    if (!s || !s._occ) return null;
    const occ = s._occ;
    if (!occ.rows) return null;
    return {
      Lx: occ.Lx, Ly: occ.Ly, Lz: occ.Lz, minX: occ.minX, minY: occ.minY, minZ: occ.minZ,
      ox: rn(occ.ox, 3), oy: rn(occ.oy, 3), oz: rn(occ.oz, 3), rx: rn(occ.rx, 2), rz: rn(occ.rz, 2),
      rowsB64: b64(occ.rows),
      top: occ.top ? Array.from(occ.top) : null,
      topDirty: !!occ.topDirty,
      recess: (occ.recess || []).slice(0, 400).map(r => [r.ix, r.iy, r.iz, r.floor, rn(r.gx, 2), rn(r.gz, 2), rn(r.env || 0, 3), r.key]),
      lost: s.lostMap ? Array.from(s.lostMap.keys()).slice(0, 600) : [],
    };
  }
}
