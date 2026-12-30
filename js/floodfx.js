// 进水视觉特效：破口射流、水线翻涌泡沫、舱内沸水、沉没瀑布/气泡与进水音效电平
// 所有粒子均为程序化贴图 + 对象池，不依赖外部素材；由 Battle.updateVisual 每帧驱动。
import * as THREE from '../lib/three.module.js';
import { waveHeight, clamp, SEA_FX, addSeaFade, addWaveFollow } from './naval.js?v=0.1.4';

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

export class FloodFX {
  constructor(scene) {
    this.scene = scene;
    this.audioLevel = 0;
    this.stats = { jets: 0, drops: 0, foam: 0, bursts: 0, bubbles: 0 };
    this._ships = new WeakMap();

    // ---------- 贴图 ----------
    this.texDrop = makeSoftDotTexture(32, 0.34);
    this.texMist = makeSoftDotTexture(128, 0.0);
    this.texStreak = makeStreakTexture();
    this.texFoam = makeFoamTexture();
    this.texRing = makeFoamRingTexture();
    this.texFoam.anisotropy = 8; this.texRing.anisotropy = 8;

    // ---------- 水珠/水雾精灵池 ----------
    const SPR_N = 680;
    this.parts = [];
    this.pool = [];
    this.group = new THREE.Group();
    this.group.name = 'floodFX';
    scene.add(this.group);
    for (let i = 0; i < SPR_N; i++) {
      const mat = new THREE.SpriteMaterial({ map: this.texDrop, transparent: true, depthWrite: false, opacity: 0, toneMapped: false, blending: THREE.NormalBlending });
      addSeaFade(mat); // 贴近海面的水珠/水雾柔和淡出，不被海面齐刷刷切断
      const sp = new THREE.Sprite(mat);
      sp.visible = false; sp.renderOrder = 3;
      this.group.add(sp);
      this.pool.push({
        sp, pos: new THREE.Vector3(), vel: new THREE.Vector3(), life: 0, dur: 1, s0: 0.2, s1: 0.2, op0: 1, opPow: 1,
        grav: 0, drag: 0, c0: new THREE.Color(1, 1, 1), c1: null, mist: false, streak: false,
      });
    }

    // ---------- 水面泡沫片（平铺四边形，贴合浪面） ----------
    const FOAM_N = 190;
    const fgeo = new THREE.PlaneGeometry(1, 1, 8, 8); // 细分后顶点按波浪公式贴到浪面，随浪起伏
    fgeo.rotateX(-Math.PI / 2);
    this.foams = [];
    this.foamPool = [];
    for (let i = 0; i < FOAM_N; i++) {
      const mat = new THREE.MeshBasicMaterial({ map: this.texFoam, transparent: true, depthWrite: false, opacity: 0, toneMapped: false, side: THREE.DoubleSide, color: 0xffffff });
      addWaveFollow(mat, 0.1);
      const m = new THREE.Mesh(fgeo, mat);
      m.visible = false; m.renderOrder = 1;
      m.frustumCulled = false;
      this.group.add(m);
      this.foamPool.push({ mesh: m, life: 0, dur: 1, x: 0, z: 0, vx: 0, vz: 0, s0: 1, s1: 2, rot: 0, rotV: 0, op0: 0.6, opPow: 1, ease: 1, ring: false, yOff: 0.06 });
    }
  }

  _state(s) {
    let f = this._ships.get(s);
    if (!f) {
      f = { leaks: [], leaksT: 0, act: [], acc: {}, wasSinking: false, sinkT: 0, bubbleT: 0.3, sfxCd: 0, lastFlood: -1, leakIdx: 0 };
      this._ships.set(s, f);
    }
    return f;
  }

  // ---------- 粒子发射 ----------
  _takePart() {
    if (!this.pool.length) {
      // 池耗尽时回收最老的粒子
      const rec = this.parts.shift();
      if (!rec) return null;
      return rec;
    }
    return this.pool.pop();
  }

  _emit(o) {
    const rec = this._takePart();
    if (!rec) return null;
    const sp = rec.sp, mat = sp.material;
    rec.pos.copy(o.pos);
    rec.vel.copy(o.vel || _v2.set(0, 0, 0));
    rec.life = 0; rec.dur = o.dur ?? 0.7;
    rec.s0 = o.s0 ?? 0.2; rec.s1 = o.s1 ?? rec.s0 * 1.6;
    rec.op0 = o.op0 ?? 0.9; rec.opPow = o.opPow ?? 1.2;
    rec.grav = o.grav ?? 0; rec.drag = o.drag ?? 0;
    rec.mist = !!o.mist;
    rec.streak = !!o.streak;
    rec.c0.set(o.color ?? 0xffffff);
    rec.c1 = o.color2 != null ? new THREE.Color(o.color2) : null;
    mat.map = o.streak ? this.texStreak : (o.mist ? this.texMist : this.texDrop);
    mat.color.copy(rec.c0);
    mat.opacity = rec.op0;
    mat.rotation = o.rot ?? (o.mist ? rand(0, 6.28) : 0);
    if (rec.streak) sp.scale.set(rec.s0 * 0.9, rec.s0 * 1.8, 1); else sp.scale.setScalar(rec.s0);
    sp.position.copy(rec.pos);
    sp.visible = true;
    this.parts.push(rec);
    return rec;
  }

  // 水珠 / 飞沫：重力 + 空气阻力；高速水珠用沿速度方向的拉长条纹（更像飞溅的水线）
  emitDrop(pos, vel, o = {}) {
    this.stats.drops++;
    const spd = Math.hypot(vel.x, vel.y, vel.z);
    return this._emit({
      pos, vel, dur: o.dur ?? rand(0.45, 0.85), s0: o.s0 ?? rand(0.14, 0.3), s1: o.s1 ?? (o.s0 ?? 0.2) * 0.75,
      op0: o.op0 ?? 0.92, opPow: o.opPow ?? 1.25, grav: o.grav ?? 9.5, drag: o.drag ?? 0.35,
      color: o.color ?? pick([0xf4fbff, 0xe6f5ff, 0xd6efff]),
      streak: o.streak ?? (spd > 3.2 && Math.random() < 0.7),
    });
  }

  // 水雾：缓慢膨胀散开
  emitMist(pos, vel, s0, s1, dur, op0 = 0.24, color = 0xe8f5ff) {
    return this._emit({
      pos, vel, dur, s0, s1, op0, opPow: 1.5, grav: 0, drag: 0.7, mist: true, color,
    });
  }

  // 水面泡沫片：平铺在浪面上，逐渐扩散/淡出
  emitFoam(x, z, o = {}) {
    const rec = this.foamPool.pop();
    if (!rec) return null;
    const m = rec.mesh, mat = m.material;
    const ring = !!o.ring;
    if (rec.ring !== ring) { rec.ring = ring; mat.map = ring ? this.texRing : this.texFoam; mat.needsUpdate = true; }
    rec.life = 0; rec.dur = o.dur ?? 2.2;
    rec.x = x; rec.z = z; rec.vx = o.vx ?? 0; rec.vz = o.vz ?? 0;
    rec.s0 = o.s0 ?? 1.0; rec.s1 = o.s1 ?? 3.0;
    rec.rot = o.rot ?? rand(0, Math.PI * 2); rec.rotV = o.rotV ?? rand(-0.35, 0.35);
    rec.op0 = o.op0 ?? 0.75; rec.opPow = o.opPow ?? 1.15; rec.ease = o.ease ?? 0.7;
    rec.yOff = o.yOff ?? rand(0.12, 0.18);
    mat.color.set(o.color ?? 0xf2fbff);
    mat.opacity = 0;
    m.position.set(x, waveHeight(x, z, 0) + rec.yOff, z);
    m.scale.set(rec.s0, 1, rec.s0);
    m.rotation.y = rec.rot;
    m.visible = true;
    this.foams.push(rec);
    this.stats.foam++;
    return rec;
  }

  // 水面气泡爆裂：一圈扩散白沫 + 上涌气泡/水珠
  emitBubbleBurst(x, z, scale = 1, time = 0) {
    const y = waveHeight(x, z, time);
    this.stats.bubbles++;
    this.emitFoam(x, z, { ring: true, s0: 0.4 * scale, s1: 2.9 * scale, dur: 0.8 + rand(0, 0.4), op0: 0.9, opPow: 1.25, ease: 1, yOff: 0.16 });
    this.emitFoam(x, z, { s0: 0.8 * scale, s1: 3.2 * scale, dur: 1.7 + rand(0, 1.0), op0: 0.55, opPow: 1.35, rotV: rand(-0.4, 0.4), yOff: 0.14 });
    const n = Math.min(12, Math.round(4 + scale * 4));
    for (let i = 0; i < n; i++) {
      const a = rand(0, 6.28), r = rand(0.1, 0.55) * scale;
      this.emitDrop(_v3.set(x + Math.cos(a) * r, y + 0.12, z + Math.sin(a) * r),
        _v2.set(Math.cos(a) * rand(0.3, 1.4), rand(1.2, 3.4) * Math.min(1.7, scale), Math.sin(a) * rand(0.3, 1.4)),
        { s0: rand(0.06, 0.14) * Math.min(1.5, scale), s1: rand(0.04, 0.08), dur: rand(0.3, 0.65), grav: 8.5, drag: 0.5, op0: 0.9 });
    }
  }

  // ---------- 事件：方块在水下被击穿 → 破口喷溅 ----------
  onBreach(ship, block, cells, opts = {}) {
    if (!ship || !ship.body || ship.status === 'dead') return;
    const st = ship.stats0; if (!st) return;
    const game = ship.game;
    const cam = game && game.camera;
    const dist = cam ? Math.hypot(ship.x - cam.position.x, ship.z - cam.position.z) : 0;
    const detail = dist < 60 ? 1 : dist < 130 ? 0.6 : dist < 260 ? 0.25 : 0;
    if (detail <= 0) return;
    const time = (game && game.time) || 0;
    const fx = this._state(ship);
    const under = (cells && cells.length) || 1;
    const scale = clamp(0.9 + under * 0.26, 0.9, 2.1) * detail;
    ship.body.updateWorldMatrix(true, false);
    const p = _v.set(block.lx, block.ly, block.lz).applyMatrix4(ship.body.matrixWorld);
    const seaY = waveHeight(p.x, p.z, time);
    let dx = p.x - ship.x, dz = p.z - ship.z; const dl = Math.hypot(dx, dz) || 1; dx /= dl; dz /= dl;
    const tx = -dz, tz = dx;
    const baseY = Math.max(p.y, seaY + 0.15);
    this.stats.bursts++;
    // 1) 白亮水柱/飞溅：从破口处向外上方喷出（大量细碎水珠 + 少量大颗粒水花）
    const n = Math.round(clamp(13 + under * 4, 14, 36) * detail);
    for (let i = 0; i < n; i++) {
      const lat = rand(-1, 1), out = rand(0.7, 4.2), up = rand(1.8, 6.6) + Math.min(3.0, under * 0.5);
      this.emitDrop(_v3.set(p.x + dx * rand(-0.2, 0.6) + tx * rand(-0.5, 0.5), baseY + rand(-0.25, 0.35), p.z + dz * rand(-0.2, 0.6) + tz * rand(-0.5, 0.5)),
        _v2.set(dx * out + tx * lat * 2.2, up, dz * out + tz * lat * 2.2),
        { s0: rand(0.07, 0.24) * (0.75 + scale * 0.28), s1: rand(0.04, 0.09), dur: rand(0.5, 1.2), grav: 11.5, drag: 0.35, op0: 0.96 });
    }
    // 2) 水面多圈泡沫 + 水雾
    const fx0 = p.x + dx * 0.45, fz0 = p.z + dz * 0.45;
    this.emitFoam(fx0, fz0, { ring: true, s0: 0.4 * scale, s1: rand(3.6, 5.6) * scale, dur: rand(0.95, 1.4), op0: 0.95, opPow: 1.3, ease: 1, yOff: 0.17 });
    this.emitFoam(fx0, fz0, { s0: 1.0 * scale, s1: rand(3.0, 4.6) * scale, dur: rand(2.0, 3.4), op0: 0.72, opPow: 1.2, vx: dx * 0.35, vz: dz * 0.35 });
    this.emitFoam(fx0 + rand(-0.7, 0.7), fz0 + rand(-0.7, 0.7), { s0: 0.7 * scale, s1: rand(2.2, 3.4) * scale, dur: rand(2.4, 3.8), op0: 0.55, opPow: 1.4 });
    for (let i = 0; i < 3; i++) {
      this.emitMist(_v3.set(p.x + dx * rand(0, 1.0) + tx * rand(-0.6, 0.6), baseY + rand(0, 0.9), p.z + dz * rand(0, 1.0) + tz * rand(-0.6, 0.6)),
        _v2.set(dx * rand(0.3, 1.2), rand(0.7, 2.0), dz * rand(0.3, 1.2)),
        rand(0.8, 1.4) * scale, rand(2.2, 3.4) * scale, rand(1.0, 1.7), 0.3);
    }
    // 3) 音效（节流，避免范围爆炸时连成一片）
    if (!opts.silent && game && game.sfx && game.sfx.floodBurst) {
      const now = (typeof performance !== 'undefined' ? performance.now() : 0);
      if (now > (fx.sfxCd || 0)) { fx.sfxCd = now + 140; game.sfx.floodBurst(p, scale); }
    }
  }

  // ---------- 破口点收集（每 0.2s 刷新一次） ----------
  _rebuildLeaks(s, st, wlBase) {
    const fx = this._state(s);
    const out = fx.leaks; out.length = 0;
    const com = st.com;
    const seen = new Set();
    if (s.airComps) {
      for (const c of s.airComps) {
        if (!c.breached || !c.openings || !c.openings.length) continue;
        for (const o of c.openings) {
          const lx = o.x - com.x, ly = o.y - com.y, lz = o.z - com.z;
          let inX = o.dx || 0, inY = o.dy || 0, inZ = o.dz || 0; // 由破口指向舱内的法向（= 进水方向）
          if (!inX && !inY && !inZ) { const l = Math.hypot(lx, lz) || 1; inX = -lx / l; inZ = -lz / l; }
          out.push({ lx, ly, lz, ox: -inX, oy: -inY, oz: -inZ, kind: 1, comp: c });
          const ck = o.key ? o.key.slice(0, o.key.indexOf('#')) : `${o.x},${o.y},${o.z}`;
          seen.add(ck);
          if (out.length >= 18) break;
        }
        if (out.length >= 18) break;
      }
    }
    // 实心/普通破损格：只收集水线附近或以下的破口（用于水线翻涌与射流）
    if (s._lostList && s.lostMap && out.length < 26) {
      let n = 0;
      for (const e of s._lostList) {
        if (!s.lostMap.has(e.k) || seen.has(e.k)) continue;
        const lx = e.x + 0.5 - com.x, ly = e.y + 0.5 - com.y, lz = e.z + 0.5 - com.z;
        const tilt = Math.abs(s.pitch || 0) * Math.abs(lx) + Math.abs(s.roll || 0) * Math.abs(lz);
        if (ly > wlBase + tilt + 0.7) continue; // 高于水线：暂不进水，不产生特效
        let ox = lx, oz = lz; const l = Math.hypot(ox, oz);
        if (l > 0.8) { ox /= l; oz /= l; } else { ox = 0; oz = 0; }
        out.push({ lx, ly, lz, ox, oy: 0, oz, kind: 0, comp: null });
        if (++n >= 24) break;
      }
    }
    fx.leaksT = 0.2;
  }

  // 局部坐标 → 世界坐标（写入 out）
  _toWorld(s, x, y, z, out) {
    return out.set(x, y, z).applyMatrix4(s.body.matrixWorld);
  }
  // 局部方向 → 世界方向（仅旋转）
  _dirToWorld(s, x, y, z, out) {
    return out.set(x, y, z).transformDirection(s.body.matrixWorld);
  }

  // 沿船体足印外沿取一个随机点（局部 xz + 外法向局部）
  _perimeter(st, out) {
    const com = st.com;
    const x0 = st.minX - com.x + 0.25, x1 = st.maxX - com.x - 0.25;
    const z0 = st.minZ - com.z + 0.25, z1 = st.maxZ - com.z - 0.25;
    const side = (Math.random() * 4) | 0;
    if (side === 0) { out.x = rand(x0, x1); out.z = z1; out.nx = 0; out.nz = 1; }
    else if (side === 1) { out.x = rand(x0, x1); out.z = z0; out.nx = 0; out.nz = -1; }
    else if (side === 2) { out.x = x1; out.z = rand(z0, z1); out.nx = 1; out.nz = 0; }
    else { out.x = x0; out.z = rand(z0, z1); out.nx = -1; out.nz = 0; }
    return out;
  }

  // ---------- 沉没瞬间：大范围翻涌 ----------
  _onSinkStart(s, st, fx, time, detail) {
    const wl = waveHeight(s.x, s.z, time);
    const pt = { x: 0, z: 0, nx: 0, nz: 0 };
    const ds = Math.max(0.3, detail);
    // 船体中央大泡沫毯
    this.emitFoam(s.x, s.z, { s0: Math.max(st.maxX - st.minX, st.maxZ - st.minZ) * 0.5, s1: Math.max(st.maxX - st.minX, st.maxZ - st.minZ) * 0.85, dur: 3.6, op0: 0.62, opPow: 1.2, ease: 0.6, yOff: 0.16, rotV: 0.05 });
    // 四周大圈泡沫环
    const nRing = Math.round(14 * ds) + 4;
    for (let i = 0; i < nRing; i++) {
      this._perimeter(st, pt);
      this._toWorld(s, pt.x, 0, pt.z, _v);
      this._dirToWorld(s, pt.nx, 0, pt.nz, _v2);
      const dx = _v2.x, dz = _v2.z;
      const wx = _v.x, wz = _v.z;
      const s0 = rand(0.8, 1.6);
      this.emitFoam(wx, wz, { ring: true, s0, s1: rand(7.0, 12.0), dur: rand(2.2, 3.6), op0: 0.9, opPow: 1.25, ease: 1, vx: dx * rand(0.35, 0.85), vz: dz * rand(0.35, 0.85), yOff: 0.17 });
      this.emitFoam(wx, wz, { s0: rand(1.6, 2.6), s1: rand(5.5, 9.0), dur: rand(2.6, 4.2), op0: 0.65, opPow: 1.2, vx: dx * rand(0.25, 0.6), vz: dz * rand(0.25, 0.6) });
    }
    // 几处冲天水柱
    const nCol = Math.round(5 * ds) + 1;
    for (let c = 0; c < nCol; c++) {
      this._perimeter(st, pt);
      this._toWorld(s, pt.x, 0, pt.z, _v);
      this._dirToWorld(s, pt.nx, 0, pt.nz, _v2);
      const wx = _v.x, wz = _v.z, dx = _v2.x, dz = _v2.z;
      const n = Math.round(22 * Math.max(0.4, detail));
      for (let i = 0; i < n; i++) {
        const lat = rand(-1, 1), out = rand(0.3, 2.6), up = rand(4.5, 12.5);
        this.emitDrop(_v3.set(wx + rand(-0.6, 0.6), wl + 0.15, wz + rand(-0.6, 0.6)),
          _v2.set(dx * out - dz * lat * 1.8, up, dz * out + dx * lat * 1.8),
          { s0: rand(0.09, 0.36), s1: rand(0.04, 0.12), dur: rand(0.75, 1.5), grav: 11, drag: 0.22, op0: 0.96 });
      }
      this.emitMist(_v3.set(wx, wl + rand(0.6, 1.6), wz), _v2.set(dx * 0.5, rand(1.2, 2.6), dz * 0.5), rand(1.4, 2.2), rand(4.0, 6.0), rand(1.5, 2.4), 0.3);
    }
    if (s.game && s.game.sfx && s.game.sfx.sinkBurst) s.game.sfx.sinkBurst(new THREE.Vector3(s.x, wl, s.z));
  }

  // ---------- 每艘船的持续进水特效 ----------
  _emitShip(s, dt, time, cam, player) {
    if (!s || !s.stats0 || s.status === 'dead' || !s.body) return;
    const st = s.stats0;
    const dist = Math.hypot(s.x - cam.x, s.z - cam.z);
    const detail = dist < 55 ? 1 : dist < 115 ? 0.55 : dist < 230 ? 0.22 : 0;
    if (detail <= 0) return;

    const fx = this._state(s);
    const isSink = !!s.sinking;
    const disp = s.displaySinkY ? s.displaySinkY() : (s.sinkDepth ? s.sinkDepth() : 0);
    const wlBase = (s.wlRel != null ? s.wlRel : (st.waterlineY - st.com.y)) + disp;
    if (fx.leaksT <= 0) this._rebuildLeaks(s, st, wlBase); else fx.leaksT -= dt;

    // 进水速率（与 Warship.step 保持同一口径）
    let compRate = 0;
    if (s.airComps) for (const c of s.airComps) if (c.rate > 0) compRate += c.rate;
    const capRate = s.floodCapRate ? s.floodCapRate() : 5;
    const baseIn = Math.min(s.floodRate || 0, capRate);
    const pump = s.pumpPower ? s.pumpPower() : 0;
    const totalCap = Math.max(4, st.weight * 0.055);
    const inflow = Math.min(totalCap, baseIn + compRate);
    let net = Math.max(0, inflow - pump);

    // 联机客机/无 local 舱室数据时的兜底：按 floodRatio 上升速率估算
    let est = 0;
    const fr = s.floodRatio ? s.floodRatio() : 0;
    if (fx.lastFlood < 0) fx.lastFlood = fr;
    const dFr = (fr - fx.lastFlood) / Math.max(1e-4, dt);
    fx.lastFlood = fr;
    if (!(net > 0.03) && dFr > 0.004) est = Math.min(totalCap, dFr * Math.max(20, s.extraMax ? s.extraMax() : 30));

    s.body.updateWorldMatrix(true, false);

    // 当前位于水线附近的破口
    const act = fx.act; act.length = 0;
    for (const L of fx.leaks) {
      const head = wlBase - (s.pitch || 0) * L.lx + (s.roll || 0) * L.lz - L.ly;
      if (head > -0.35) { L.head = head; act.push(L); }
    }
    const activeFlow = (net > 0.03 || est > 0.03 || compRate > 0.03) && (act.length > 0 || compRate > 0.03);
    const strength = clamp((net + est) / Math.max(1.5, capRate) * 2.2 + compRate * 0.12, 0, 2.4);

    // 音效电平（按与相机的距离衰减；玩家本舰最响）
    const audio = clamp((net * 0.03 + compRate * 0.012 + (isSink ? 0.85 : 0)) * (dist < 40 ? 1 : 1 / (1 + (dist - 40) / 45)), 0, 1);
    if (audio > this.audioLevel) this.audioLevel = audio;

    // ----- 1) 破口进水射流（舱室）-----
    if (!isSink && s.airComps) {
      for (const c of s.airComps) {
        if (!c.breached || !(c.rate > 0) || c.flooded >= c.vol - 0.02) continue;
        const inten = clamp(c.rate / 2.2, 0.25, 2.2);
        for (const o of c.openings) {
          const lx = o.x - st.com.x, ly = o.y - st.com.y, lz = o.z - st.com.z;
          const head = wlBase - (s.pitch || 0) * lx + (s.roll || 0) * lz - ly;
          if (head < 0.02) continue;
          let inX = o.dx || 0, inY = o.dy || 0, inZ = o.dz || 0;
          if (!inX && !inY && !inZ) { const l = Math.hypot(lx, lz) || 1; inX = -lx / l; inZ = -lz / l; }
          this._toWorld(s, lx + inX * 0.18, ly + inY * 0.18 + rand(-0.2, 0.2), lz + inZ * 0.18, _v);
          this._dirToWorld(s, inX, inY, inZ, _v2);
          const inWx = _v2.x, inWy = _v2.y, inWz = _v2.z;
          const px = _v.x, py = _v.y, pz = _v.z;
          const depthBoost = Math.min(2.2, head) * 0.9;

          // 水柱射流：从破口向舱内高速涌入（密集细水线 + 少量粗水珠）
          fx.acc.jet = (fx.acc.jet || 0) + dt * detail * (6 + 14 * inten + depthBoost * 3.5);
          let guard = 0;
          while (fx.acc.jet >= 1 && guard++ < 9) {
            fx.acc.jet -= 1;
            const sp = 2.8 + rand(0, 3.0) + Math.min(2.2, head) * 1.4;
            this.emitDrop(_v3.set(px + rand(-0.2, 0.2), py + rand(-0.2, 0.2), pz + rand(-0.2, 0.2)),
              _v2.set(inWx * sp + rand(-1.2, 1.2), inWy * sp + rand(-0.7, 1.0), inWz * sp + rand(-1.2, 1.2)),
              { s0: rand(0.07, 0.21), s1: rand(0.035, 0.08), dur: rand(0.26, 0.56), grav: 4.5, drag: 1.0, op0: 0.95, color: pick([0xf6fcff, 0xe2f3ff, 0xcfeaff]) });
            this.stats.jets++;
          }
          // 破口处翻腾的水雾
          fx.acc.jmist = (fx.acc.jmist || 0) + dt * detail * (1.1 + 2.0 * inten);
          let gm2 = 0;
          while (fx.acc.jmist >= 1 && gm2++ < 2) {
            fx.acc.jmist -= 1;
            this.emitMist(_v3.set(px + inWx * 0.25, py + inWy * 0.25 + rand(-0.1, 0.25), pz + inWz * 0.25),
              _v2.set(inWx * rand(0.5, 1.4), inWy * 0.5 + rand(0.1, 0.5), inWz * rand(0.5, 1.4)),
              rand(0.4, 0.65), rand(1.0, 1.7), rand(0.4, 0.7), 0.25, 0xdcf1fb);
          }
          // 水流撞舱壁后从破口翻涌出来（向外反溅）
          fx.acc.jout = (fx.acc.jout || 0) + dt * detail * (2.4 + 5.5 * inten);
          let g2 = 0;
          while (fx.acc.jout >= 1 && g2++ < 4) {
            fx.acc.jout -= 1;
            const outSp = rand(0.9, 2.6);
            this.emitDrop(_v3.set(px - inWx * 0.05 + rand(-0.3, 0.3), py + 0.12 + rand(-0.15, 0.3), pz - inWz * 0.05 + rand(-0.3, 0.3)),
              _v2.set(-inWx * outSp + rand(-0.8, 0.8), rand(0.6, 2.2), -inWz * outSp + rand(-0.8, 0.8)),
              { s0: rand(0.08, 0.2), s1: rand(0.04, 0.08), dur: rand(0.35, 0.7), grav: 8.5, drag: 0.5, op0: 0.9 });
          }
        }
      }
    }

    // ----- 2) 破口水线翻涌：泡沫片 + 跳动水珠 + 水雾 -----
    if (activeFlow && act.length) {
      const foamRate = clamp(1.0 + strength * 3.0 + compRate * 0.4, 1.0, 12) * detail;
      fx.acc.foam = (fx.acc.foam || 0) + dt * foamRate;
      let gf = 0;
      while (fx.acc.foam >= 1 && gf++ < 5) {
        fx.acc.foam -= 1;
        const L = act[(fx.leakIdx++) % act.length];
        this._toWorld(s, L.lx, L.ly, L.lz, _v);
        this._dirToWorld(s, L.ox, L.oy, L.oz, _v2);
        let dx = _v2.x, dz = _v2.z; const hl = Math.hypot(dx, dz);
        if (hl > 0.05) { dx /= hl; dz /= hl; } else { dx = Math.cos(time + L.lx) * 0.5; dz = Math.sin(time + L.lx) * 0.5; }
        const wx = _v.x + dx * rand(0.3, 0.95), wz = _v.z + dz * rand(0.3, 0.95);
        const s0 = rand(0.65, 1.2) * (0.8 + Math.min(1.2, strength * 0.32));
        this.emitFoam(wx + rand(-0.4, 0.4), wz + rand(-0.4, 0.4), {
          s0, s1: s0 * rand(2.3, 3.7), dur: rand(1.7, 3.1), op0: rand(0.45, 0.78), opPow: 1.2,
          vx: dx * rand(0.12, 0.5) + rand(-0.12, 0.12), vz: dz * rand(0.12, 0.5) + rand(-0.12, 0.12),
          ring: Math.random() < 0.24, ease: 0.75, yOff: rand(0.13, 0.18),
        });
      }
      // 翻涌处向上跳动的小水珠
      fx.acc.churn = (fx.acc.churn || 0) + dt * clamp(1.8 + strength * 3.2, 1.5, 12) * detail;
      let gc = 0;
      while (fx.acc.churn >= 1 && gc++ < 6) {
        fx.acc.churn -= 1;
        const L = act[(fx.leakIdx * 3 + gc) % act.length];
        this._toWorld(s, L.lx, L.ly, L.lz, _v);
        this._dirToWorld(s, L.ox, L.oy, L.oz, _v2);
        const dx = _v2.x, dz = _v2.z;
        const wx = _v.x + dx * rand(0.2, 1.0) + rand(-0.35, 0.35), wz = _v.z + dz * rand(0.2, 1.0) + rand(-0.35, 0.35);
        const sy = waveHeight(wx, wz, time);
        this.emitDrop(_v3.set(wx, sy + 0.12, wz),
          _v2.set(dx * rand(0.2, 1.2) + rand(-0.6, 0.6), rand(0.7, 2.4), dz * rand(0.2, 1.2) + rand(-0.6, 0.6)),
          { s0: rand(0.05, 0.15), s1: rand(0.03, 0.07), dur: rand(0.35, 0.7), grav: 8.8, drag: 0.45, op0: 0.9 });
      }
      // 低矮水雾
      fx.acc.lmist = (fx.acc.lmist || 0) + dt * clamp(0.4 + strength * 0.9, 0.4, 3) * detail;
      if (fx.acc.lmist >= 1) {
        fx.acc.lmist -= 1;
        const L = act[(fx.leakIdx * 5) % act.length];
        this._toWorld(s, L.lx, L.ly, L.lz, _v);
        this._dirToWorld(s, L.ox, L.oy, L.oz, _v2);
        const wx = _v.x + _v2.x * 0.4, wz = _v.z + _v2.z * 0.4;
        this.emitMist(_v3.set(wx, waveHeight(wx, wz, time) + rand(0.35, 0.8), wz),
          _v2.set(_v2.x * rand(0.2, 0.7), rand(0.3, 0.8), _v2.z * rand(0.2, 0.7)),
          rand(0.7, 1.2), rand(1.8, 2.8), rand(0.9, 1.5), 0.16, 0xe2f3fc);
      }
    }

    // ----- 3) 沉没阶段：四周翻涌泡沫、甲板溢流瀑布、气泡爆裂 -----
    if (isSink) {
      if (!fx.wasSinking) {
        fx.wasSinking = true; fx.sinkT = 0; fx.bubbleT = 0.15;
        this._onSinkStart(s, st, fx, time, detail);
      }
      fx.sinkT += dt;
      const t = fx.sinkT;
      const wlGrid = st.waterlineY + disp;
      const overDeck = clamp((wlGrid - (st.maxY - 1.1)) / 1.1, 0, 1); // 0=甲板尚未上水，1=甲板已没入
      const pt = { x: 0, z: 0, nx: 0, nz: 0 };

      // 四周扩散泡沫圈
      fx.acc.sinkFoam = (fx.acc.sinkFoam || 0) + dt * (26 + 12 * Math.sin(Math.min(1, t / 2.5) * Math.PI)) * detail;
      let gs = 0;
      while (fx.acc.sinkFoam >= 1 && gs++ < 6) {
        fx.acc.sinkFoam -= 1;
        this._perimeter(st, pt);
        this._toWorld(s, pt.x, 0, pt.z, _v);
        this._dirToWorld(s, pt.nx, 0, pt.nz, _v2);
        const dx = _v2.x, dz = _v2.z, wx = _v.x, wz = _v.z;
        const s0 = rand(1.1, 2.1);
        this.emitFoam(wx + rand(-0.5, 0.5), wz + rand(-0.5, 0.5), {
          s0, s1: rand(5.5, 10.0), dur: rand(2.6, 4.5), op0: rand(0.52, 0.82), opPow: 1.2,
          vx: dx * rand(0.3, 0.85), vz: dz * rand(0.3, 0.85), ring: Math.random() < 0.3, ease: 0.8, yOff: 0.16,
        });
      }

      // 向上溅起的水花（船体下沉排开海水）
      fx.acc.sinkSpray = (fx.acc.sinkSpray || 0) + dt * (34 + 18 * overDeck) * detail;
      let gsp = 0;
      while (fx.acc.sinkSpray >= 1 && gsp++ < 8) {
        fx.acc.sinkSpray -= 1;
        this._perimeter(st, pt);
        this._toWorld(s, pt.x, 0, pt.z, _v);
        this._dirToWorld(s, pt.nx, 0, pt.nz, _v2);
        const dx = _v2.x, dz = _v2.z;
        const wx = _v.x + rand(-0.5, 0.5), wz = _v.z + rand(-0.5, 0.5);
        const sy = waveHeight(wx, wz, time);
        this.emitDrop(_v3.set(wx, sy + 0.15, wz),
          _v2.set(dx * rand(0.4, 2.6) + rand(-0.6, 0.6), rand(1.4, 5.2), dz * rand(0.4, 2.6) + rand(-0.6, 0.6)),
          { s0: rand(0.08, 0.3), s1: rand(0.04, 0.1), dur: rand(0.45, 1.05), grav: 10, drag: 0.35, op0: 0.93 });
      }

      // 甲板上水后：海水从甲板边缘倾泻而下
      if (overDeck > 0.03) {
        fx.acc.cascade = (fx.acc.cascade || 0) + dt * 52 * overDeck * detail;
        let gd = 0;
        while (fx.acc.cascade >= 1 && gd++ < 8) {
          fx.acc.cascade -= 1;
          this._perimeter(st, pt);
          const deckY = st.maxY - st.com.y + 0.15;
          this._toWorld(s, pt.x, deckY, pt.z, _v);
          this._dirToWorld(s, pt.nx, 0, pt.nz, _v2);
          const dx = _v2.x, dz = _v2.z;
          // 从甲板边缘向外下方倾泻的水舌
          this.emitDrop(_v3.set(_v.x + rand(-0.25, 0.25), _v.y + rand(-0.1, 0.15), _v.z + rand(-0.25, 0.25)),
            _v2.set(dx * rand(1.0, 2.8) + rand(-0.55, 0.55), rand(-1.4, 0.3), dz * rand(1.0, 2.8) + rand(-0.55, 0.55)),
            { s0: rand(0.1, 0.32), s1: rand(0.06, 0.16), dur: rand(0.55, 1.0), grav: 9.8, drag: 0.15, op0: 0.9, color: pick([0xeaf7ff, 0xd4eeff, 0xffffff]) });
          if (Math.random() < 0.55) {
            this.emitFoam(_v.x + dx * rand(0.3, 1.1), _v.z + dz * rand(0.3, 1.1), {
              s0: rand(0.8, 1.5), s1: rand(3.0, 5.2), dur: rand(1.8, 3.0), op0: 0.52, opPow: 1.25,
              vx: dx * rand(0.25, 0.6), vz: dz * rand(0.25, 0.6),
            });
          }
        }
      }

      // 水雾 + 船体四周低压水汽
      fx.acc.sinkMist = (fx.acc.sinkMist || 0) + dt * (4.5 + 3.0 * overDeck) * detail;
      if (fx.acc.sinkMist >= 1) {
        fx.acc.sinkMist -= 1;
        this._perimeter(st, pt);
        this._toWorld(s, pt.x, 0, pt.z, _v);
        const wx = _v.x, wz = _v.z, sy = waveHeight(wx, wz, time);
        this.emitMist(_v3.set(wx, sy + rand(0.4, 1.4), wz), _v2.set(rand(-0.5, 0.5), rand(0.5, 1.6), rand(-0.5, 0.5)),
          rand(1.4, 2.4), rand(3.8, 5.6), rand(1.4, 2.4), 0.18, 0xe6f5ff);
      }

      // 气泡爆裂（大团空气从舱内逸出）
      fx.bubbleT -= dt;
      if (fx.bubbleT <= 0) {
        fx.bubbleT = rand(0.28, 0.65) * (1 + t * 0.06);
        this._perimeter(st, pt);
        this._toWorld(s, pt.x + rand(-1.5, 1.5), 0, pt.z + rand(-0.6, 0.6), _v);
        const scale = rand(0.95, 1.8) * (1 + Math.min(0.6, t * 0.08));
        this.emitBubbleBurst(_v.x, _v.z, scale, time);
        if (s.game && s.game.sfx && s.game.sfx.bubble && dist < 120) s.game.sfx.bubble(_v, scale);
      }

      // 船体完全没入后不再持续产生（留白让其自然下沉）
      if (s.sunkTimer > 7.0) fx.wasSinking = false;
    } else if (fx.wasSinking) {
      fx.wasSinking = false;
    }
  }

  // ---------- 每帧更新 ----------
  update(dt, time, ships, camera, player) {
    if (!ships || !camera) return;
    SEA_FX.uSeaT.value = time;
    dt = Math.min(0.06, Math.max(0.001, dt));
    // 粒子积分
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const a = this.parts[i];
      a.life += dt;
      const t = a.life / a.dur;
      if (t >= 1) {
        a.sp.visible = false; this.parts.splice(i, 1); this.pool.push(a); continue;
      }
      if (a.grav) a.vel.y -= a.grav * dt;
      if (a.drag) a.vel.multiplyScalar(Math.max(0, 1 - a.drag * dt));
      a.pos.addScaledVector(a.vel, dt);
      // 水珠落到海面以下即回收（水雾继续飘散）
      if (!a.mist && a.grav > 0) {
        if (a.pos.y < -0.6) { a.life = a.dur; }
      }
      const sp = a.sp, mat = sp.material;
      const g = 1 - (1 - t) * (1 - t);
      const sc = a.s0 + (a.s1 - a.s0) * g;
      if (a.streak) {
        // 沿屏幕上的速度方向拉伸水珠，形成飞溅水线
        let rot = a.rot || 0;
        if (camera) {
          _v.copy(a.pos).project(camera);
          _v2.copy(a.pos).addScaledVector(a.vel, 0.07).project(camera);
          const dx = _v2.x - _v.x, dy = _v2.y - _v.y;
          if (dx * dx + dy * dy > 1e-10) rot = Math.atan2(-dx, dy);
        }
        mat.rotation = rot;
        const spd = a.vel.length();
        sp.scale.set(sc * 1.0, sc * (1.15 + Math.min(1.5, spd * 0.16)), 1);
      } else {
        sp.scale.set(sc, sc, 1);
      }
      mat.opacity = a.op0 * Math.pow(1 - t, a.opPow);
      if (a.c1) mat.color.copy(a.c0).lerp(a.c1, t);
      sp.position.copy(a.pos);
      if (a.mist) mat.rotation += dt * 0.25;
    }
    // 泡沫片
    for (let i = this.foams.length - 1; i >= 0; i--) {
      const f = this.foams[i];
      f.life += dt;
      const t = f.life / f.dur;
      if (t >= 1) { f.mesh.visible = false; this.foams.splice(i, 1); this.foamPool.push(f); continue; }
      f.x += f.vx * dt; f.z += f.vz * dt;
      const g = f.ease === 1 ? 1 - (1 - t) * (1 - t) : Math.pow(t, f.ease);
      const s = f.s0 + (f.s1 - f.s0) * g;
      f.mesh.position.set(f.x, waveHeight(f.x, f.z, time) + f.yOff, f.z);
      f.mesh.scale.set(s, 1, s);
      f.mesh.rotation.y = f.rot + f.rotV * f.life;
      f.mesh.material.opacity = f.op0 * Math.min(1, f.life / 0.12) * Math.pow(1 - t, f.opPow);
    }
    // 逐舰发射
    let audio = 0;
    for (const s of ships) {
      if (!s || s.status === 'dead') continue;
      this.audioLevel = 0;
      this._emitShip(s, dt, time, camera.position, player);
      if (this.audioLevel > audio) audio = this.audioLevel;
    }
    // 平滑一点，避免破口关闭/重开时电流声突跳（由 Sfx.setFlood 再做时间常数平滑）
    this.audioLevel = audio;
  }

  dispose() {
    this.group.parent?.remove(this.group);
    this.parts.length = 0; this.foams.length = 0;
    this.pool.length = 0; this.foamPool.length = 0;
    this.group.traverse(o => {
      if (o.material) {
        if (o.material.map && o.material.map !== this.texDrop && o.material.map !== this.texMist && o.material.map !== this.texFoam && o.material.map !== this.texRing && o.material.map !== this.texStreak) o.material.map.dispose?.();
        o.material.dispose?.();
      }
    });
    this.texDrop.dispose?.(); this.texMist.dispose?.(); this.texFoam.dispose?.(); this.texRing.dispose?.(); this.texStreak.dispose?.();
  }
}

// 细长水线（沿贴图 Y 轴拉长，渲染时按屏幕速度方向旋转）
function makeStreakTexture() {
  const c = document.createElement('canvas'); c.width = 32; c.height = 64;
  const x = c.getContext('2d');
  x.save(); x.translate(16, 32); x.scale(0.46, 1);
  const g = x.createRadialGradient(0, 0, 0, 0, 0, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.4, 'rgba(255,255,255,0.9)');
  g.addColorStop(0.75, 'rgba(255,255,255,0.35)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.beginPath(); x.arc(0, 0, 32, 0, 6.283); x.fill();
  x.restore();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// ---------- 程序化贴图 ----------
// 柔和圆点：hardness 越小越“雾”，越大越像水滴
function makeSoftDotTexture(size, hardness = 0.3) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(size / 2, size / 2, size * hardness * 0.2, size / 2, size / 2, size / 2);
  if (hardness > 0.05) {
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(Math.min(0.85, hardness + 0.15), 'rgba(255,255,255,0.92)');
    g.addColorStop(Math.min(0.95, hardness + 0.42), 'rgba(255,255,255,0.42)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
  } else {
    g.addColorStop(0, 'rgba(255,255,255,0.95)');
    g.addColorStop(0.35, 'rgba(255,255,255,0.55)');
    g.addColorStop(0.7, 'rgba(255,255,255,0.18)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
  }
  x.fillStyle = g; x.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function makeFoamTexture() {
  const S = 256;
  const c = document.createElement('canvas'); c.width = c.height = S;
  const x = c.getContext('2d');
  let seed = 1337;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  // 1) 大片柔和白雾底（提高整体不透明度，远看是亮白浪花）
  for (let i = 0; i < 110; i++) {
    const a = rnd() * 6.283, r = Math.pow(rnd(), 0.7) * 90;
    const px = 128 + Math.cos(a) * r, py = 128 + Math.sin(a) * r;
    const rad = 13 + rnd() * 28, al = 0.08 + rnd() * 0.2;
    const g = x.createRadialGradient(px, py, 0, px, py, rad);
    g.addColorStop(0, `rgba(255,255,255,${al})`); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.fillRect(px - rad, py - rad, rad * 2, rad * 2);
  }
  // 2) 细密气泡（实心白点 + 柔边）
  for (let i = 0; i < 560; i++) {
    const a = rnd() * 6.283, r = Math.pow(rnd(), 0.6) * 108;
    const px = 128 + Math.cos(a) * r, py = 128 + Math.sin(a) * r;
    const rad = 1.2 + rnd() * 6.0, al = 0.3 + rnd() * 0.65;
    const g = x.createRadialGradient(px - rad * 0.3, py - rad * 0.3, 0, px, py, rad);
    g.addColorStop(0, `rgba(255,255,255,${al})`);
    g.addColorStop(0.5, `rgba(245,252,255,${al * 0.85})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.beginPath(); x.arc(px, py, rad, 0, 6.283); x.fill();
  }
  // 3) 蕾丝状空洞（保留泡沫斑驳感）
  x.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 65; i++) {
    const a = rnd() * 6.283, r = Math.pow(rnd(), 0.8) * 100;
    const px = 128 + Math.cos(a) * r, py = 128 + Math.sin(a) * r;
    const rad = 2.5 + rnd() * 10;
    const g = x.createRadialGradient(px, py, 0, px, py, rad);
    g.addColorStop(0, 'rgba(0,0,0,0.62)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = g; x.beginPath(); x.arc(px, py, rad, 0, 6.283); x.fill();
  }
  // 4) 边缘淡出（不规则：多留一点中心厚实区）
  const g2 = x.createRadialGradient(128, 128, 62, 128, 128, 127);
  g2.addColorStop(0, 'rgba(0,0,0,0)'); g2.addColorStop(0.6, 'rgba(0,0,0,0.22)'); g2.addColorStop(1, 'rgba(0,0,0,1)');
  x.fillStyle = g2; x.fillRect(0, 0, S, S);
  x.globalCompositeOperation = 'source-over';
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function makeFoamRingTexture() {
  const S = 256;
  const c = document.createElement('canvas'); c.width = c.height = S;
  const x = c.getContext('2d');
  let seed = 4241;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  // 环形泡沫带
  const g = x.createRadialGradient(128, 128, 42, 128, 128, 128);
  g.addColorStop(0, 'rgba(255,255,255,0)');
  g.addColorStop(0.4, 'rgba(255,255,255,0)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.18)');
  g.addColorStop(0.62, 'rgba(255,255,255,0.5)');
  g.addColorStop(0.72, 'rgba(255,255,255,0.82)');
  g.addColorStop(0.82, 'rgba(255,255,255,0.55)');
  g.addColorStop(0.93, 'rgba(255,255,255,0.14)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, S, S);
  // 沿环的破碎泡沫团
  for (let i = 0; i < 340; i++) {
    const a = rnd() * 6.283;
    const rr = 86 + Math.sin(a * 5 + rnd() * 2) * 9 + (rnd() - 0.5) * 26;
    const px = 128 + Math.cos(a) * rr, py = 128 + Math.sin(a) * rr;
    const rad = 2 + rnd() * 8, al = 0.22 + rnd() * 0.68;
    const gg = x.createRadialGradient(px, py, 0, px, py, rad);
    gg.addColorStop(0, `rgba(255,255,255,${al})`); gg.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = gg; x.beginPath(); x.arc(px, py, rad, 0, 6.283); x.fill();
  }
  // 打散成不规则环
  x.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 38; i++) {
    const a = rnd() * 6.283, rr = 70 + rnd() * 52;
    const px = 128 + Math.cos(a) * rr, py = 128 + Math.sin(a) * rr;
    const rad = 5 + rnd() * 13;
    const gg = x.createRadialGradient(px, py, 0, px, py, rad);
    gg.addColorStop(0, 'rgba(0,0,0,0.6)'); gg.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = gg; x.beginPath(); x.arc(px, py, rad, 0, 6.283); x.fill();
  }
  x.globalCompositeOperation = 'source-over';
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
