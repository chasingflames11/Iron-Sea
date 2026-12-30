// 战斗中的军舰：方块级毁伤、真实浮力/进水/倾覆、动力、武器实时状态
import * as THREE from '../lib/three.module.js';
import { TT, blockSize, blockDims, blockStrength, blockWeight, ammoWeight, defaultAmmo, blockModelRotY, blockDirVec, rotDirVec } from './data.js?v=0.1.4';
import { fullStats, computeStats, computePropulsion, propWeights, propUnderwater, powerThrustCap, PROP_TURN_PER_THRUST, buildOccState } from './shipdata.js?v=0.1.4';
import { reactorPowerMW, reactorOutputFactor } from './data.js?v=0.1.4';
import { buildBlock, BlockBatch } from './models.js?v=0.1.4';
import { waveHeight, clamp, angDiff, WAVE } from './naval.js?v=0.1.4';

function lerp(a, b, t) { return a + (b - a) * clamp(t, 0, 1); }
const STEEL_D = 7.85, SEA = 1.025;

export class Warship {
  constructor(game, sd, opts = {}) {
    this.game = game;
    this.id = opts.id ?? ('s' + Math.random().toString(36).slice(2, 8));
    this.name = opts.name || '未命名';
    this.isPlayer = !!opts.isPlayer;
    this.isGuest = !!opts.isGuest; // 联机客机方战舰：由主机权威模拟，本端按快照渲染
    this.isWarship = true;
    this.team = opts.team ?? 0;
    this.gunControl = new Map(); // 旋转武器操控状态: id -> {firing:boolean}
    this.isAI = false;
    this.totalThrustW = 0; this.totalTurnW = 0;
    this.ciwsFiredThisFrame = false;
    this.aiGuns = null;
    this.baseSd = sd.clone();
    this.x = opts.x ?? 0; this.z = opts.z ?? 0; this.heading = opts.heading ?? 0;
    this.speed = 0; this.turnRate = 0;
    this.alive = true; this.status = 'ok'; // ok / sinking / dead
    this.roll = 0; this.pitch = 0; this.rollVel = 0; this.pitchVel = 0;
    this.quads = [0, 0, 0, 0]; // 进水量（等效排水体积 m³）：0 艏(+x) 1 右(+z) 2 艉(-x) 3 左(-z)
    this.extraCells = 0; // 进水体积（m³）
    this.floodRate = 0; this.floodSpeed = 0;
    this.pumpRate = 0; this.pumpLeft = 0;
    this.sunkTimer = 0;
    this.killer = null;
    this.throttle = 0; this.steer = 0;
    this.sinking = false;
    this.smokeTimer = 0;
    this.ai = null;
    this.lastHitBy = null;
    this.ctrlState = new Map();
    this.hitFlash = 0;
    this.lostCells = 0; this.lostWet = 0;
    this.inertiaX = 0.2; this.inertiaZ = 0.6;
    this.velSX = 0; this.velSZ = 0;
    this._collisionCd = 0;      // 撞击伤害冷却（避免持续接触每帧结算）
    this._integrityDirty = false; // 有方块被摧毁，待做连通性/悬空结构检查
    this._collapsing = false;
    this.grounded = false;      // 是否搁浅（龙骨触底）
    this.groundPen = 0;         // 龙骨压入海床的深度（m），用于把船体抬到海床上
    this.groundedAt = -1e9;     // 最近一次触底时间（AI 脱浅用）
    this._occ = null;           // 海面遮挡掩码（未进水的舰体格）
    this._lostList = [];        // 破损格列表 [{x,y,z,k}]（掩码/进水判定用；已修复的条目通过 lostMap.has 过滤）
    this.build();
    this.game.scene.add(this.group);
  }

  build() {
    const st = this.stats0 = fullStats(this.baseSd);
    this.group = new THREE.Group(); this.group.name = this.name;
    this.body = new THREE.Group(); this.group.add(this.body);
    this.origin = { x: st.com.x, y: st.com.y, z: st.com.z };
    this.local = new THREE.Group();
    // 注意：方块坐标在 createBlock 里已按重心 com 居中（grid - com），local 不能再整体平移 -com，
    // 否则重心偏移被减两次：整船会被额外按进水里约 com.y 米（表现为只剩桅杆/雷达露出水面），
    // 同时命中检测与武器发射点也会相对模型错位 com。local 必须保持零偏移。
    this.body.add(this.local);
    this.batch = new BlockBatch(this.local, { edges: true }); // 结构方块合批渲染
    this.minX = st.minX - st.com.x; this.maxX = st.maxX - st.com.x;
    this.minY = st.minY - st.com.y; this.maxY = st.maxY - st.com.y;
    this.minZ = st.minZ - st.com.z; this.maxZ = st.maxZ - st.com.z;
    this.L = st.maxX - st.minX; this.W = st.maxZ - st.minZ; this.H = st.maxY - st.minY;
    this.wlRel = st.waterlineY - st.com.y;
    this.wetCells = 0; this.totalCells = 0;
    this.blocks = [];
    for (const b of this.baseSd.blocks) {
      const wb = this.createBlock(b);
      this.blocks.push(wb);
    }
    this.cellMap = new Map();
    for (const wb of this.blocks) for (const c of wb.cells) this.cellMap.set(c[0] + ',' + c[1] + ',' + c[2], wb);
    // 动力来源总功率（涡轮机 + 反应堆）：全部被毁 → 失去动力（thrustRatio/turnWeightRatio 归零）
    this.engineTotalPower = 0;
    for (const wb of this.blocks) {
      if (wb.type === 'turbine') this.engineTotalPower += (wb.params.power ?? 250);
      else if (wb.type === 'reactor') this.engineTotalPower += reactorPowerMW(wb.params);
    }
    // 空心舱室运行时状态：被击穿的舱室按破口面积与水头灌水；未击穿的舱室保持气密提供浮力
    this.airComps = [];
    this.airMap = new Map();
    this.airTotal = 0;
    for (let i = 0; i < (st.airComps ? st.airComps.length : 0); i++) {
      const sc = st.airComps[i];
      const comp = {
        idx: i, vol: sc.vol, cx: sc.cx, cy: sc.cy, cz: sc.cz,
        cells: sc.cells, breached: false, openings: [], flooded: 0, rate: 0,
      };
      comp._openKeys = new Set();
      comp.cellsByY = sc.cells.slice().sort((a, b) => a[1] - b[1]); // 进水时水从底部向上灌
      this.airComps.push(comp);
      this.airTotal += sc.vol;
      for (const c of sc.cells) this.airMap.set(c[0] + ',' + c[1] + ',' + c[2], comp);
    }
    // 统计初始水线以下方块（进水体积预算）与初始总浮力
    const cap = new Map();
    for (const b of this.blocks) {
      this.totalCells += b.cells.length;
      for (const c of b.cells) if (c[1] + 0.5 < st.waterlineY + 1e-6) this.wetCells++;
      const s = b.size;
      const cTake = s[0] * s[1] * s[2] * (1 - TT[b.type].density / STEEL_D) * SEA;
      for (let dy = 0; dy < s[1]; dy++) cap.set(b.y + dy, (cap.get(b.y + dy) || 0) + cTake / s[1]);
    }
    const keys = [...cap.keys()].sort((a, b) => a - b);
    this.floodBudget = Math.min(st.weight * 1.0, st.wetCells * 0.95 + 4);
    // 静稳性几何量（设计状态）：KB / BM（横摇、纵摇）/ KG，用于由重力-浮力-推力力矩反解平衡倾角
    {
      const V = Math.max(1, st.weight / SEA);
      const wp = st.waterplane || { area: 0, Ix: 0, Iz: 0 };
      this.KB0 = st.buoy.y - st.minY;
      this.BMt = wp.Ix / V;
      this.BMl = wp.Iz / V;
      this.KG0 = st.com.y - st.minY;
      // 设计状态的重心-浮心水平偏移：作为建造基准，仅用于吸收整格量化误差（半格以内不倾船）
      this._trimBase = { z: st.com.z - st.buoy.z, x: st.com.x - st.buoy.x };
    }
    this._initOcc(st);
    this._buildKeelSamples(st);
    // 初始转弯惯性（每秒角速度）
    this.inertiaX = Math.max(0.05, st.turn); // 暂存
    this.inertiaZ = 0;
    this.tmpV = new THREE.Vector3();
    this.pos = new THREE.Vector3(this.x, 0, this.z);
    this.syncWorld(0);
  }

  // ---------- 海面遮挡掩码 ----------
  // 海面是一整块不透明水面：只把「被船体盖住的干空腔」处的海面片元丢弃，其余地方海面必须连续。
  //  * 未进水的封闭空气舱：只遮「头顶还有存活方块」的格——被炸开/敞口的格不遮，海面直接灌进去，
  //    否则船体倾斜/下沉时从洞口看进去会看到海面缺一块、露出舱内（透视）；
  //  * 甲板凹槽 / 刻意挖的洞 / 低舷缺口（occ.recess）：船完好时保持“干槽”（浪峰越过槽底也不冒海水）；
  //    一旦船体受创/进水/下沉，槽底被当前水面盖过（含横倾/纵倾与波浪起伏范围）就解除遮挡，海水灌进洞里；
  //  * 已被打掉的方块格不再遮挡（残洞处不会留下“摸不着”的遮挡格）。
  // 实心格与开放空气格一律不遮挡。
  _initOcc(st) {
    const occ = buildOccState(st, this.blocks);
    occ.orig = occ.rows.slice(); // 原始遮挡（完好状态：封闭空气舱 + 甲板凹槽），仅作参考/回归对比
    // 每个凹槽列的“波浪起伏范围”：该列与船体中心处的浪高差的最大可能值
    // （|Σ 2A sin(k d·Δ/2)| ≤ Σ 2A|sin(k|Δ|/2)|，与浪相位、浪向无关，用来判定槽底是否可能被浪盖过）
    const k1 = WAVE.k1 * Math.hypot(WAVE.d1x, WAVE.d1z), k2 = WAVE.k2 * Math.hypot(WAVE.d2x, WAVE.d2z), k3 = WAVE.k3 * Math.hypot(WAVE.d3x, WAVE.d3z);
    for (const r of (occ.recess || [])) {
      const dist = Math.hypot(r.gx - st.com.x, r.gz - st.com.z);
      r.env = 2 * WAVE.A1 * Math.abs(Math.sin(k1 * dist / 2)) + 2 * WAVE.A2 * Math.abs(Math.sin(k2 * dist / 2)) + 2 * WAVE.A3 * Math.abs(Math.sin(k3 * dist / 2));
    }
    occ.cur = new Uint8Array(occ.rows.length);
    this._occ = occ;
    this._occSync(true);
  }
  // 运行时新增方块：更新该列最高实心格（干舱格若被头顶新方块盖住，重新纳入遮挡）
  _occMark(cell) {
    const occ = this._occ; if (!occ) return;
    const ix = cell[0] - occ.minX, iy = cell[1] - occ.minY, iz = cell[2] - occ.minZ;
    if (ix < 0 || ix >= occ.Lx || iy < 0 || iy >= occ.Ly || iz < 0 || iz >= occ.Lz) return;
    if (occ.orig) occ.orig[(iy * occ.Lz + iz) * occ.Lx + ix] = 0;
    if (occ.top && iy > occ.top[iz * occ.Lx + ix]) occ.top[iz * occ.Lx + ix] = iy;
  }
  // 方块被毁/联机同步后：把每列最高实心格标记为待重算（下一次 _occSync 用 cellMap 扫描）
  _occTopDirty() { if (this._occ && this._occ.top) this._occ.topDirty = true; }
  _occRefreshTop(occ) {
    const { Lx, Ly, Lz, minX, minY, minZ, top } = occ;
    const cm = this.cellMap;
    top.fill(-1);
    if (cm) for (let iz = 0; iz < Lz; iz++) for (let ix = 0; ix < Lx; ix++) {
      let t = -1;
      const px = ix + minX, pz = iz + minZ;
      for (let iy = Ly - 1; iy >= 0; iy--) if (cm.has(px + ',' + (iy + minY) + ',' + pz)) { t = iy; break; }
      top[iz * Lx + ix] = t;
    }
    occ.topDirty = false;
  }
  _occSync(force) {
    const occ = this._occ; if (!occ) return;
    const { Lx, Ly, Lz, minX, minY, minZ, rows, top } = occ;
    if (occ.topDirty || !top) this._occRefreshTop(occ);
    if (!occ.cur) occ.cur = new Uint8Array(rows.length);
    const cur = occ.cur;
    cur.fill(0);
    const sinking = this.sinking || this.status === 'sinking';
    const guestFlood = this.isGuest ? (this._netFlood || 0) : 0;
    // 船体是否已不再完好：沉没 / 受创掉块 / 有基础进水 / 联机客机收到进水
    const damaged = sinking || this.status !== 'ok' || this.extraCells > 0.05 || guestFlood > 0.02 || this.lostCells > 0;
    // (1) 未进水的封闭空气舱：只遮头顶仍有存活方块的格（被盖住的洞看不见）；敞口格不遮，海面灌入
    for (const c of this.airComps) {
      const flooded = this.isGuest ? guestFlood : (c.flooded || 0);
      if (sinking || flooded > 0.02) continue;
      for (const cell of c.cells) {
        const ix = cell[0] - minX, iy = cell[1] - minY, iz = cell[2] - minZ;
        if (ix < 0 || ix >= Lx || iy < 0 || iy >= Ly || iz < 0 || iz >= Lz) continue;
        if (iy >= top[iz * Lx + ix]) continue; // 头顶没有存活方块：敞口，不遮挡
        cur[(iy * Lz + iz) * Lx + ix] = 255;
      }
    }
    // (2) 甲板凹槽 / 挖洞 / 低舷缺口：完好→干槽；受创→槽底被水面（含横倾/纵倾与波浪起伏范围）盖过就灌水
    const rec = occ.recess || [];
    const lost = this.lostMap;
    for (let i = 0; i < rec.length; i++) {
      const r = rec[i];
      const ix = r.ix, iy = r.iy, iz = r.iz;
      if (ix < 0 || ix >= Lx || iy < 0 || iy >= Ly || iz < 0 || iz >= Lz) continue;
      if (lost && r.key && lost.has(r.key)) continue; // 该格方块已被打掉（空出来了）：不再遮挡
      const dry = !sinking && (!damaged || !(this._localWaterY(r.gx, r.gz) + (r.env || 0) > r.floor + 0.02));
      if (dry) cur[(iy * Lz + iz) * Lx + ix] = 255;
    }
    let diff = !!force;
    if (!diff) { for (let i = 0; i < rows.length; i++) if (rows[i] !== cur[i]) { diff = true; break; } }
    if (!diff) return;
    rows.set(cur);
    let any = false;
    for (let i = 0; i < rows.length; i++) if (rows[i]) { any = true; break; }
    occ.any = any;
    occ.dirty = true;
  }

  // ---------- 质量特性：存活方块 + 舱内积水的重量与重心（网格坐标）----------
  massProps() {
    let W = 0, sx = 0, sy = 0, sz = 0;
    for (const b of this.blocks) {
      if (!b.alive) continue;
      const t = TT[b.type];
      let w = blockWeight(b.type, b.params);
      if (t.cat === 'weapon' || t.cat === 'ammo') w += (b.ammo || 0) * ammoWeight(b.type, b.params); // Warship 方块的 ammo 是剩余弹药数
      W += w;
      sx += (b.x + b.size[0] / 2) * w; sy += (b.y + b.size[1] / 2) * w; sz += (b.z + b.size[2] / 2) * w;
    }
    if (this.airComps) for (const c of this.airComps) {
      if (!(c.flooded > 1e-4)) continue;
      // 舱内积水按舱容从底部向上灌满，水体重心随液面升高
      let rem = Math.min(c.flooded, c.cells.length), wx = 0, wy = 0, wz = 0, vsum = 0;
      for (const cell of (c.cellsByY || c.cells)) {
        if (rem <= 1e-6) break;
        const take = Math.min(1, rem); rem -= take; vsum += take;
        wx += (cell[0] + 0.5) * take; wy += (cell[1] + 0.5) * take; wz += (cell[2] + 0.5) * take;
      }
      if (vsum > 0) { W += vsum * SEA; sx += wx * SEA; sy += wy * SEA; sz += wz * SEA; }
    }
    if (!(W > 1e-6)) return { W: 1e-6, cx: this.stats0.com.x, cy: this.stats0.com.y, cz: this.stats0.com.z };
    return { W, cx: sx / W, cy: sy / W, cz: sz / W };
  }

  // 螺旋桨/涡轮喷流对船体的力矩（吨力·米）：推力作用点偏离重心产生抬艏/横倾力矩；侧推器产生横倾力矩
  _propTorque(com) {
    let raw = 0;
    for (const b of this.blocks) if (b.alive && !(b.type === 'propeller' && b.wet === false)) raw += b.thrustW;
    if (!(raw > 1e-6)) return { tx: 0, tz: 0 };
    const th = clamp(this.throttle || 0, -0.45, 1);
    if (Math.abs(th) < 1e-4) return { tx: 0, tz: 0 };
    const total = Math.min(raw, powerThrustCap(this.enginePowerAlive())) * this.engineRatio();
    const FCOEF = 0.04; // 推力单位 → 吨力等效（计入船体水动阻尼，满油门抬头是有限的小角度）
    let tx = 0, tz = 0;
    for (const b of this.blocks) {
      if (!b.alive || !(b.thrustW > 0)) continue;
      if (b.type === 'propeller' && b.wet === false) continue;
      const mag = total * (b.thrustW / raw) * th * FCOEF;
      if (!(Math.abs(mag) > 1e-9)) continue;
      const dv = blockDirVec(b.dir || 0);
      const Fx = -dv[0] * mag, Fz = -dv[2] * mag; // 喷流方向的反作用力即船体所受推力
      const ry = (b.y + b.size[1] / 2) - com.cy;
      tx += ry * Fz;   // τx = ry·Fz - rz·Fy (Fy=0)
      tz += -ry * Fx;  // τz = rx·Fy - ry·Fx (Fy=0)；推力在重心下方 → 抬艏
    }
    return { tx, tz };
  }

  // 船体局部（网格）处当前水面的高度：计入进水下沉与纵倾/横倾后的倾斜水面
  _localWaterY(gx, gz) {
    const st = this.stats0;
    return st.waterlineY + this.sinkDepth() - this.pitch * (gx - st.com.x) + this.roll * (gz - st.com.z);
  }

  // ---------- 搁浅（龙骨触底）----------
  // 龙骨采样点（网格坐标）：取最底层方块的足印，9 点采样
  _buildKeelSamples(st) {
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9, n = 0;
    for (const b of this.baseSd.blocks) {
      if (b.y !== st.minY) continue;
      const s = blockDims(b.type, b.dir || 0);
      x0 = Math.min(x0, b.x); x1 = Math.max(x1, b.x + s[0]);
      z0 = Math.min(z0, b.z); z1 = Math.max(z1, b.z + s[2]); n++;
    }
    if (!n) { x0 = st.minX; x1 = st.maxX; z0 = st.minZ; z1 = st.maxZ; }
    const pad = 0.15, xa = x0 + pad, xb = x1 - pad, za = z0 + pad, zb = z1 - pad, xm = (xa + xb) / 2, zm = (za + zb) / 2;
    this._keelSamples = [[xa, za], [xa, zb], [xb, za], [xb, zb], [xm, za], [xm, zb], [xa, zm], [xb, zm], [xm, zm]];
  }
  _keelWorldY(lx, lz, wx, wz) {
    const st = this.stats0;
    const t = (this.game && this.game.time) || 0;
    return waveHeight(wx, wz, t) - st.draft - this.sinkDepth() + this.pitch * lx - this.roll * lz;
  }
  // 返回龙骨相较海床的最大压入深度（>0 表示触底；m）
  _terrainPen(px, pz, heading) {
    if (!this.game || !this.game.seabedAt || !this._keelSamples) return 0;
    const st = this.stats0;
    const c = Math.cos(heading), s = Math.sin(heading);
    let pen = 0;
    for (const [gx, gz] of this._keelSamples) {
      const lx = gx - st.com.x, lz = gz - st.com.z;
      const wx = px + lx * c + lz * s, wz = pz - lx * s + lz * c;
      const bed = this.game.seabedAt(wx, wz);
      if (!(bed > -39)) continue;
      const p1 = bed - this._keelWorldY(lx, lz, wx, wz); // 龙骨低于海床的深度
      if (p1 > pen) pen = p1;
    }
    return pen;
  }
  // 高速冲滩/触底：对触底处船底方块造成撞击损伤并溅起水花
  _runGround(v, px, pz) {
    const st = this.stats0;
    const p = Math.min(14, Math.max(0, v - 1.2));
    if (p <= 0.25 || !this.game) return;
    const c = Math.cos(this.heading), s = Math.sin(this.heading);
    let bx = px, bz = pz, best = 0;
    for (const [gx, gz] of this._keelSamples) {
      const lx = gx - st.com.x, lz = gz - st.com.z;
      const wx = px + lx * c + lz * s, wz = pz - lx * s + lz * c;
      const bed = this.game.seabedAt ? this.game.seabedAt(wx, wz) : -40;
      if (!(bed > -39)) continue;
      const pen = bed - this._keelWorldY(lx, lz, wx, wz);
      if (pen > best) { best = pen; bx = wx; bz = wz; }
    }
    if (best <= 0) return;
    const ct = this.collisionContact(bx, bz, st.minY + 0.5);
    if (ct.blocks.length) this.applyCollisionDamage(ct.blocks, Math.min(240, p * p * 3.2), {});
    const t = (this.game.time || 0);
    const wy = waveHeight(bx, bz, t) + 0.3;
    const wp = new THREE.Vector3(bx, wy, bz);
    if (this.game.effects) {
      this.game.effects.waterBoom?.(wp, 0.9 + Math.min(1.6, p * 0.12));
      this.game.effects.smoke?.(new THREE.Vector3(bx, wy + 0.4, bz), 1.2 + p * 0.08, 0xcfc8b8, 0.9);
    }
    if (this.game.sfx) this.game.sfx.explosion(wp, 0.5 + Math.min(1.0, p * 0.06));
    this.game.shakeAt?.(wp, Math.min(0.5, 0.1 + p * 0.03));
  }

  createBlock(b) {
    const dir = b.dir || 0;
    const s = blockDims(b.type, dir);
    const cx = b.x + s[0] / 2 - this.origin.x;
    const cy = b.y + s[1] / 2 - this.origin.y;
    const cz = b.z + s[2] / 2 - this.origin.z;
    let g = null, meta = {};
    if (TT[b.type].cat === 'structure') {
      // 结构方块走合批渲染：不建独立模型，只登记到 InstancedMesh
      this.batch.set(b.id, b.type, cx, cy, cz, s[0], s[1], s[2], blockModelRotY(dir));
    } else {
      g = buildBlock(b.type, b.params);
      g.position.set(cx, cy, cz);
      g.rotation.y = blockModelRotY(dir);
      this.local.add(g);
      meta = g.userData.meta;
    }
    const wb = {
      id: b.id, type: b.type, x: b.x, y: b.y, z: b.z, dir, params: { ...b.params },
      size: s, local: g, lx: cx, ly: cy, lz: cz, alive: true,
      hp: blockStrength(b.type, b.params), maxHp: blockStrength(b.type, b.params),
      meta, cd: 0,
      ammo: (TT[b.type].cat === 'weapon' || TT[b.type].cat === 'ammo') ? (b.ammo?.[b.type] ?? defaultAmmo(b.type, b.params)) : 0,
      cells: [], tubeIdx: 0, ciwsTarget: null, ciwsTimer: 0, ciwsBurst: 0, rocketIdx: 0,
      isNew: false, autoOn: true, // 玩家武器：自动射击默认开启（见 autofire.js / game.js 武器栏）
    };
    for (let dx = 0; dx < s[0]; dx++) for (let dy = 0; dy < s[1]; dy++) for (let dz = 0; dz < s[2]; dz++) wb.cells.push([wb.x + dx, wb.y + dy, wb.z + dz]);
    const pw = propWeights(wb, this.stats0);
    wb.thrustW = pw.thrust; wb.turnW = pw.turn;
    // 螺旋桨初始浸没状态：必须完全在水下才有动力（运行时每步会按实际横倾/纵倾/下沉重新判定）
    wb.wet = b.type === 'propeller' ? propUnderwater(wb, this.stats0.waterlineY) : true;
    this.totalThrustW += pw.thrust; this.totalTurnW += pw.turn;
    if (this._occ) for (const c of wb.cells) this._occMark(c); // 运行时新增方块也纳入舰体外形（头顶重新有盖子）
    return wb;
  }

  // 实时判断每个螺旋桨是否仍完全浸没在水下：考虑进水下沉与船体横倾/纵倾（水面在船体局部坐标中不再水平）
  updatePropWet() {
    const st0 = this.stats0;
    if (!st0) return;
    const wlBase = st0.waterlineY + this.sinkDepth();
    const comX = st0.com.x, comZ = st0.com.z;
    for (const b of this.blocks) {
      if (b.type !== 'propeller') continue;
      if (!b.alive) { b.wet = false; continue; }
      const s = b.size;
      const gx = b.x + s[0] / 2, gz = b.z + s[2] / 2;
      // 与破口进水使用同一近似水位：船体倾斜会把一舷/一端的螺旋桨抬出水面
      const wlAt = wlBase - this.pitch * (gx - comX) + this.roll * (gz - comZ);
      b.wet = propUnderwater(b, wlAt);
    }
  }

  // 战斗中应急添加方块（损管维修）
  addCell(type, gx, gy, gz) {
    const s = blockSize(type);
    // 检测冲突
    for (const wb of this.blocks) {
      if (!wb.alive) continue;
      for (const c of wb.cells) for (let dx = 0; dx < s[0]; dx++) for (let dy = 0; dy < s[1]; dy++) for (let dz = 0; dz < s[2]; dz++) {
        if (c[0] === gx + dx && c[1] === gy + dy && c[2] === gz + dz) return null;
      }
    }
    const params = {}; // 参数默认
    const bObj = { id: 1e6 + this.blocks.length, type, x: gx, y: gy, z: gz, params, ammo: {} };
    for (const [k, v] of Object.entries(defaultAmmo(type, {}))) bObj.ammo = { [type]: v };
    const wb = this.createBlock(bObj);
    wb.isNew = true;
    wb.origCells = wb.cells.map(c => [...c]);
    this.blocks.push(wb);
    this.totalCells += wb.cells.length;
    for (const c of wb.cells) { if (c[1] + 0.5 < this.stats0.waterlineY) this.wetCells++; }
    // 移除该位置的“进水空洞”
    this.repairCells(wb.cells);
    return wb;
  }
  repairCells(cells) {
    // 若该格之前是毁坏格（进水），把对应的进水体积去掉
    this._sealCells(cells);
    for (const c of cells) {
      const key = c[0] + ',' + c[1] + ',' + c[2];
      const lost = this.lostMap?.get(key);
      if (lost !== undefined) {
        const vol = Math.min(this.extraCells, 0.95);
        this._drainWater(vol);
        this.lostMap.delete(key);
        this.lostCells = Math.max(0, this.lostCells - 1);
        this._removedFlood ? 0 : 0;
        this.floodingAdjust?.(-vol);
      }
    }
  }

  // 损管：修复一个被毁的原始方块（返回是否成功）
  repairOne() {
    const cands = this.blocks.filter(b => !b.alive && !b.isNew);
    if (!cands.length) return false;
    // 优先修复水线以下、价值高（武器/动力）的方块
    const wetY = this.stats0.waterlineY;
    const score = b => (b.type === 'pump' ? 5 : (TT[b.type].cat !== 'structure' ? 3 : 1)) + (b.y + b.size[1] / 2 < wetY ? 2 : 0);
    cands.sort((a, b) => score(b) - score(a));
    const b = cands[0];
    if (TT[b.type].cat === 'structure') {
      this.batch.set(b.id, b.type, b.lx, b.ly, b.lz, b.size[0], b.size[1], b.size[2], blockModelRotY(b.dir || 0));
      b.local = null; b.meta = {};
    } else {
      const g = buildBlock(b.type, b.params);
      g.position.set(b.lx, b.ly, b.lz);
      g.rotation.y = blockModelRotY(b.dir || 0);
      this.local.add(g);
      b.local = g; b.meta = g.userData.meta;
    }
    b.alive = true; b.hp = b.maxHp; b.cd = 0;
    if (this.cellMap) for (const c of b.cells) this.cellMap.set(c[0] + ',' + c[1] + ',' + c[2], b);
    this._occTopDirty();
    b.ammo = (TT[b.type].cat === 'weapon' || TT[b.type].cat === 'ammo') ? Math.max(1, Math.round(defaultAmmo(b.type, b.params) * 0.6)) : 0;
    this.lostCells = Math.max(0, this.lostCells - 1);
    // 清掉该格的缺口记录
    let wet = 0;
    for (const c of b.cells) {
      if (this.lostMap) this.lostMap.delete(c[0] + ',' + c[1] + ',' + c[2]);
      if (c[1] + 0.5 < wetY) { wet++; this.lostWet = Math.max(0, this.lostWet - 1); }
    }
    // 封住这些格上的舱室破口，排出部分进水
    this._sealCells(b.cells);
    const relief = Math.min(this.extraCells, 2.0 + wet * 1.6);
    this._drainWater(relief);
    this.floodRate = Math.max(0, this.floodRate - wet * 0.62);
    this.checkSunk();
    if (this.quadW) for (let i = 0; i < 4; i++) this.quadW[i] *= 0.86;
    this.checkSunk();
    return true;
  }

  // 当前浮力/进水（用于 HUD）
  floodRatio() { if (this._netFlood != null) return clamp(this._netFlood, 0, 1); return clamp(this.extraCells / Math.max(1, this.extraMax()), 0, 1); }
  // 每秒进水量显示（净）
  netFloodRate() { return Math.max(0, Math.min(this.floodCapRate(), this.floodRate) - this.pumpPower()); }

  get radarRange() { let r = 0; for (const b of this.blocks) if (b.alive && b.type === 'radar') r = Math.max(r, b.params.range ?? 900); return r; }
  get hasRadar() { return this.blocks.some(b => b.alive && b.type === 'radar'); }
  aliveWeapons() { return this.blocks.filter(b => b.alive && TT[b.type].cat === 'weapon'); }
  damageRatio() { return this.totalCells > 0 ? this.lostCells / this.totalCells : 0; }

  // 存活动力来源（涡轮机 + 反应堆）总功率：损坏后按损失比例掉推力；全部损坏 → 0（失去动力）
  enginePowerAlive() {
    let p = 0;
    for (const b of this.blocks) {
      if (!b.alive) continue;
      if (b.type === 'turbine') p += (b.params.power ?? 250);
      else if (b.type === 'reactor') p += reactorPowerMW(b.params);
    }
    return p;
  }
  // 反应堆对导弹的加成：每座存活反应堆 +3% × (输出/100)，作用于垂发射程与导弹飞行速度
  missileBoost() {
    let b = 0;
    for (const x of this.blocks) if (x.alive && x.type === 'reactor') b += 0.03 * reactorOutputFactor(x.params);
    return 1 + b;
  }
  engineRatio() {
    if (!(this.engineTotalPower > 0)) return 1;
    return clamp(this.enginePowerAlive() / this.engineTotalPower, 0, 1);
  }
  // 当前推进 / 转向 / 速度（考虑动力块毁伤、动力来源损坏、螺旋桨出水停转，以及动力系统总功率上限）
  thrustRatio() {
    const base = this.stats0.thrust;
    if (!(base > 1e-6)) return 0;
    let rawAlive = 0;
    for (const b of this.blocks) if (b.alive && !(b.type === 'propeller' && b.wet === false)) rawAlive += b.thrustW;
    // 可用涡轮功率决定当前动力上限：涡轮损坏后，功率上限同步下降，多余螺旋桨不再能顶替
    const capNow = powerThrustCap(this.enginePowerAlive());
    const eff = Math.min(rawAlive, capNow) * this.engineRatio();
    return clamp(eff / base, 0, 1);
  }
  turnWeightRatio() {
    const base = this.stats0.turnPower;
    if (!(base > 1e-6)) return 0;
    let rawAlive = 0;
    for (const b of this.blocks) if (b.alive && !(b.type === 'propeller' && b.wet === false)) rawAlive += b.turnW;
    const capNow = powerThrustCap(this.enginePowerAlive()) * PROP_TURN_PER_THRUST;
    const eff = Math.min(rawAlive, capNow) * this.engineRatio();
    return clamp(eff / base, 0, 1);
  }
  maxSpeedNow() { return this.stats0.speed * this.thrustRatio(); }

  // 当前浮力余量（吨）：<0 表示超载将沉
  freeBuoyancy() {
    // 初始浮力 = 重量；下沉深度 d 后新增浮力 ≈ d/L_w * 排水量
    const st = this.stats0;
    const wl = st.waterlineY;
    const lwl = Math.max(2, st.subLen + (st.draft > 0 ? 1 : 0));
    // 每单位下沉新增排水量 ≈ 重量 / 水下高度（近似）
    const sub = Math.max(1, wl - st.minY);
    const reserve = (st.maxY - wl) * (st.weight / sub);
    return reserve;
  }

  extraMax() { return Math.max(20, this.stats0.weight * 0.45, this.airTotal || 0); }
  floodCapRate() { return Math.max(2, this.stats0.weight * 0.022); }
  pumpPower() { let p = 0; for (const b of this.blocks) if (b.alive && b.type === 'pump') p += (b.params.rate ?? 3); return p; }

  // 水线面面积（m²）：≈ 排水体积 / 吃水。进水量每增加 1m³，船体额外下沉 1/A 米
  waterplaneArea() {
    const st = this.stats0;
    const subVol = Math.max(1, st.weight / SEA);
    const draft = Math.max(0.4, st.draft || 0.4);
    return Math.max(6, subVol / draft);
  }
  // 当前进水导致的下沉深度（m）：空心/实心船体统一按“进水量/水线面面积”物理下沉
  sinkDepth() { return this.extraCells / Math.max(6, this.waterplaneArea()); }
  // 显示/命中共用的下沉量：正在沉没时叠加沉没动画
  displaySinkY() {
    if (this.sinking) { const t = this.sunkTimer; return (this.sunkBase || 0) + t * t * 0.5 + t * 1.0; }
    return this.sinkDepth();
  }
  // 偏侧进水 → 倾斜权重（象限：0 艏 1 右 2 艉 3 左）
  _quadAdd(x, z, amount) {
    if (!(amount > 0)) return;
    const st = this.stats0;
    if (!this.quadW) this.quadW = [0, 0, 0, 0];
    this.quadW[(x ?? st.com.x) >= st.com.x ? 0 : 2] += amount;
    this.quadW[(z ?? st.com.z) >= st.com.z ? 1 : 3] += amount;
  }
  // 排水：减少总进水量，并按比例回退各舱室进水量/倾斜权重
  _drainWater(vol) {
    if (!(vol > 0) || this.extraCells <= 0) return 0;
    const before = this.extraCells;
    const take = Math.min(before, vol);
    this.extraCells = before - take;
    const frac = take / before;
    if (this.airComps) for (const c of this.airComps) if (c.flooded > 0) c.flooded = Math.max(0, c.flooded * (1 - frac));
    if (this.quadW) { const f = Math.max(0, 1 - frac); for (let i = 0; i < 4; i++) this.quadW[i] *= f; }
    return take;
  }
  // 修补/加装方块时封住该格上的舱室破口
  _sealCells(cells) {
    if (!this.airComps || !this.airComps.length) return;
    const keys = new Set();
    for (const c of cells) keys.add(c[0] + ',' + c[1] + ',' + c[2]);
    for (const comp of this.airComps) {
      if (!comp.openings.length) continue;
      comp.openings = comp.openings.filter(o => {
        const ck = o.key.slice(0, o.key.indexOf('#'));
        if (keys.has(ck)) { comp._openKeys.delete(o.key); return false; }
        return true;
      });
      if (!comp.openings.length) { comp.breached = false; comp.rate = 0; }
    }
  }

  // 命中测试：把世界坐标（及线段）转到船体局部后，按网格单元查表
  cellAtLocal(lp) {
    const gx = Math.floor(lp.x + this.origin.x), gy = Math.floor(lp.y + this.origin.y), gz = Math.floor(lp.z + this.origin.z);
    return this.cellMap.get(gx + ',' + gy + ',' + gz) || null;
  }
  hitTest(worldPos, segA, segB) {
    const invBody = this._invM || (this._invM = new THREE.Matrix4());
    invBody.copy(this.body.matrixWorld).invert();
    const pb = this._hitB || (this._hitB = new THREE.Vector3());
    pb.copy(worldPos).applyMatrix4(invBody);
    // 粗筛：整船包围球
    const rr = Math.max(Math.abs(this.maxX), Math.abs(this.minX), Math.abs(this.maxZ), Math.abs(this.minZ)) + 3;
    const bx = pb.x, by = pb.y, bz = pb.z;
    if (segA && segB) {
      // 线段采样（沿局部坐标，步长 0.25m）
      const a = this._hitA || (this._hitA = new THREE.Vector3());
      const b = this._hitC || (this._hitC = new THREE.Vector3());
      a.copy(segA).applyMatrix4(invBody); b.copy(segB).applyMatrix4(invBody);
      const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
      const len = Math.hypot(abx, aby, abz);
      const n = Math.max(1, Math.ceil(len / 0.25));
      const q = this._hitQ || (this._hitQ = new THREE.Vector3());
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        q.set(a.x + abx * t, a.y + aby * t, a.z + abz * t);
        if (Math.abs(q.x) > rr || Math.abs(q.z) > rr || q.y > this.maxY + 2 || q.y < this.minY - 2) continue;
        const wb = this.cellAtLocal(q);
        if (wb && wb.alive) {
          return { block: wb, localPoint: q.clone(), point: q.clone().applyMatrix4(this.body.matrixWorld) };
        }
      }
      return null;
    }
    if (Math.abs(bx) > rr || Math.abs(bz) > rr || by > this.maxY + 1 || by < this.minY - 1) return null;
    // 单点：邻近 3×3×3 容差检索
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const wb = this.cellMap.get((Math.floor(pb.x + this.origin.x) + dx) + ',' + (Math.floor(pb.y + this.origin.y) + dy) + ',' + (Math.floor(pb.z + this.origin.z) + dz));
      if (wb && wb.alive) return { block: wb, localPoint: pb.clone(), point: worldPos.clone() };
    }
    return null;
  }

  takeHit(worldPos, dmg, opts = {}) {
    if (!this.alive) return { hit: false };
    if (opts.killer && this.isPlayer) this.lastHitBy = opts.killer;
    let res = opts.block ? { block: opts.block, localPoint: new THREE.Vector3(opts.block.lx, opts.block.ly, opts.block.lz) } : this.hitTest(worldPos, opts.segA, opts.segB);
    if (!res && opts.prox > 0) {
      // 近失弹：弹着点非常靠近船体时仍然造成伤害
      const inv = new THREE.Matrix4().copy(this.body.matrixWorld).invert();
      const lp0 = worldPos.clone().applyMatrix4(inv);
      let best = null, bd = 1e9;
      for (const o of this.blocks) {
        if (!o.alive) continue;
        const dx = Math.max(0, Math.abs(lp0.x - o.lx) - o.size[0] / 2);
        const dy = Math.max(0, Math.abs(lp0.y - o.ly) - o.size[1] / 2);
        const dz = Math.max(0, Math.abs(lp0.z - o.lz) - o.size[2] / 2);
        const d = Math.hypot(dx, dy, dz);
        if (d < bd) { bd = d; best = o; }
      }
      if (best && bd <= opts.prox) res = { block: best, localPoint: lp0 };
    }
    if (!res) return { hit: false };
    const lp = res.localPoint;
    const hitW = (res.point || worldPos).clone();
    this.hitFlash = 0.15;
    // 被命中时的镜头震动（玩家舰只与非玩家舰附近的爆炸都震）
    if (this.game.shakeAt) this.game.shakeAt(hitW, Math.min(0.75, (this.isPlayer ? 0.16 : 0.05) + dmg / 1400 + (opts.big ? 0.2 : 0)));
    if (opts.radius > 0) {
      // 范围伤害以被命中方块的包围盒中心为爆心：高层大块（如 1×3×1 雷达桅、2×2×2 炮塔）即便弹着在顶端/边角，
      // 爆炸冲击也应覆盖其整块结构及其下方甲板，而不是从尖端向下差一点够不到
      const bp = this._hitBP || (this._hitBP = new THREE.Vector3());
      bp.set(res.block.lx, res.block.ly, res.block.lz);
      this.blastDamage(bp, dmg, opts.radius, opts);
    } else this.damageBlock(res.block, dmg, opts);
    this.checkSunk(opts.killer);
    if (this._integrityDirty) this.collapseFloating(opts.killer);
    return { hit: true, point: hitW, block: res.block };
  }

  // 爆炸范围伤害：对爆炸点 radius（米）内所有方块按“包围盒最近距离”衰减造成伤害
  // 由近到远结算，近处先被摧毁；逐块不单独播放爆炸特效（由武器统一播一次大爆炸）
  blastDamage(lp, dmg, radius, opts = {}) {
    const fall = opts.falloff ?? 0.6;
    const o2 = { ...opts, silent: true, blast: true, prox: 0, segA: undefined, segB: undefined };
    const list = [];
    for (const o of this.blocks) {
      if (!o.alive) continue;
      const dx = Math.max(0, Math.abs(lp.x - o.lx) - o.size[0] / 2);
      const dy = Math.max(0, Math.abs(lp.y - o.ly) - o.size[1] / 2);
      const dz = Math.max(0, Math.abs(lp.z - o.lz) - o.size[2] / 2);
      const d = Math.hypot(dx, dy, dz);
      if (d <= radius) list.push([d, o]);
    }
    list.sort((a, b) => a[0] - b[0]);
    for (const [d, o] of list) {
      if (!o.alive) continue;
      const k = Math.max(0.12, 1 - fall * (d / radius));
      this.damageBlock(o, dmg * k, o2);
    }
  }

  damageBlock(b, dmg, opts = {}) {
    if (!b.alive || this.status === 'dead') return false;
    b.hp -= dmg;
    if (b.hp <= 0) { this.destroyBlock(b, opts); return true; }
    return false;
  }

  destroyBlock(b, opts = {}) {
    if (!b.alive) return;
    this._integrityDirty = true;
    b.alive = false; b.hp = 0;
    const wp = this.tmpV.set(b.lx, b.ly, b.lz).applyMatrix4(this.body.matrixWorld).clone();
    if (this.game.effects && !opts.silent) {
      this.game.effects.explosion(wp, Math.min(1.8, 0.6 + b.cells.length * 0.28), { color: opts.big ? 0xffb040 : 0xff8a2a, water: false });
      this.game.shakeAt?.(wp, opts.big ? 0.3 : 0.1);
    }
    if (this.game.sfx && !opts.silent) this.game.sfx.explosion(wp, 1 + (opts.big ? 1.3 : 0));
    if (b.local && b.local.parent) b.local.parent.remove(b.local);
    else if (!b.local) this.batch.remove(b.id);
    if (this.cellMap) for (const c of b.cells) this.cellMap.delete(c[0] + ',' + c[1] + ',' + c[2]);
    this._occTopDirty(); // 该列最高实心格可能变了 → 下一次 _occSync 重算“头顶是否有方块”
    // 被移除的块若是后来应急添加的（不计入丢失）
    if (!b.isNew) {
      this.lostCells += 1;
      if (!this.lostMap) this.lostMap = new Map();
      for (const c of b.cells) {
        const ck = c[0] + ',' + c[1] + ',' + c[2];
        if (!this.lostMap.has(ck)) { this.lostMap.set(ck, 1); if (this._lostList) this._lostList.push({ x: c[0], y: c[1], z: c[2], k: ck }); }
      }
    }
    // 进水：只有破口位于「当前局部水面」以下才会进水（计入进水下沉与横倾/纵倾）：
    // 甲板/水线以上开洞保持气密，不进水；船体倾斜或继续下沉使破口没入水中后才开始灌水
    const underCells = [];
    for (const c of b.cells) {
      const underWl = c[1] + 0.5 < this._localWaterY(c[0] + 0.5, c[2] + 0.5);
      if (underWl) underCells.push(c);
      // 空心船体：被毁格若紧贴封闭空气舱室，就在该舱室上开了破口 → 只标记舱室进水
      // （灌水速率按破口面积/水头由 step() 的舱室进水逻辑计算；水线以上的破口暂不进，随下沉/倾斜淹没后才开始灌）
      let hitAir = false;
      if (this.airMap.size) {
        const ck = c[0] + ',' + c[1] + ',' + c[2];
        for (let d = 0; d < 6; d++) {
          const nx = c[0] + (d === 0 ? 1 : d === 1 ? -1 : 0);
          const ny = c[1] + (d === 2 ? 1 : d === 3 ? -1 : 0);
          const nz = c[2] + (d === 4 ? 1 : d === 5 ? -1 : 0);
          const comp = this.airMap.get(nx + ',' + ny + ',' + nz);
          if (!comp) continue;
          hitAir = true;
          const key = ck + '#' + comp.idx;
          if (!comp._openKeys.has(key)) {
            comp._openKeys.add(key);
            // dx/dy/dz：由破口格指向相邻空气舱格的方向（= 进水射流方向），供进水动效使用
            comp.openings.push({ x: c[0] + 0.5, y: c[1] + 0.5, z: c[2] + 0.5, key, dx: nx - c[0], dy: ny - c[1], dz: nz - c[2] });
            comp.breached = true;
          }
        }
      }
      if (underWl) {
        this.lostWet += 1;
        if (hitAir) {
          // 破口直接开在舱室上：进水与倾斜由舱室灌水接管（避免基础进水与舱室进水双重计入）
          const sx = (c[0] + 0.5) - this.origin.x, sz = (c[2] + 0.5) - this.origin.z;
          if (!this.quadW) this.quadW = [0, 0, 0, 0];
          const qunit = opts.blast ? 0.018 : 0.08;
          this.quadW[sx >= 0 ? 0 : 2] += qunit * (sx >= 0 ? 0.75 : 1.15);
          this.quadW[sz >= 0 ? 1 : 3] += qunit * (sz >= 0 ? 0.75 : 1.15);
          continue;
        }
        const sx = (c[0] + 0.5) - this.origin.x, sz = (c[2] + 0.5) - this.origin.z;
        const qx = sx >= 0 ? 0 : 2, qz = sz >= 0 ? 1 : 3;
        // 爆炸撕开多个缺口时单格进水系数较低，避免一两发导弹就灌满整舰
        this.floodRate = Math.min(this.floodCapRate(), this.floodRate + (opts.blast ? 0.07 : 0.5));
        // 向破坏处的象限倾斜（爆炸范围摧毁时单格权重降低，避免一轮大爆炸把船直接按倒）
        if (!this.quadW) this.quadW = [0, 0, 0, 0];
        const qunit = opts.blast ? 0.045 : 0.24;
        this.quadW[qx] += qunit * (sx >= 0 ? 0.75 : 1.15);
        this.quadW[qz] += qunit * (sz >= 0 ? 0.75 : 1.15);
      }
    }
    // 重弹（导弹/鱼雷/深弹/大口径炮）额外进水与倾斜：一次爆炸只计一次；且只有破口在水下才进水（甲板中弹不进水）
    if (opts.big && !opts._bigDone) {
      opts._bigDone = true;
      let anyUnder = false;
      for (const c of b.cells) if (c[1] + 0.5 < this._localWaterY(c[0] + 0.5, c[2] + 0.5)) { anyUnder = true; break; }
      if (anyUnder) {
        // 空心船体的进水主要来自舱室破口，重弹只补少量冲击进水与倾斜
        const hollow = this.airTotal > 0;
        this.floodRate = Math.min(this.floodCapRate(), this.floodRate + (hollow ? 0.12 : 0.45));
        const qx = b.lx >= 0 ? 0 : 2, qz = b.lz >= 0 ? 1 : 3;
        if (!this.quadW) this.quadW = [0, 0, 0, 0];
        const qw = hollow ? 0.1 : 0.3;
        this.quadW[qx] += qw; this.quadW[qz] += qw;
      }
    }
    // 连锁
    if (!opts.chain) {
      const chain = (delay, type, dmg, r) => this.game.deferred.push({ t: delay, fn: () => {
        if (this.status === 'dead') return;
        const aliveB = this.blocks.find(x => x.alive && x.type === type) || b;
        const p = new THREE.Vector3(aliveB.lx, aliveB.ly, aliveB.lz).applyMatrix4(this.body.matrixWorld);
        if (type === 'reactor') { this.game.effects.explosion(p, 3.6, { color: 0x77ffbb, core: 0xe8fff2 }); this.game.sfx.explosion(p, 3.4); this.game.shakeAt?.(p, 0.7); }
        else { this.game.effects.explosion(p, 2.4, { color: 0xffaa44 }); this.game.sfx.explosion(p, 2.2); this.game.shakeAt?.(p, 0.4); }
        this.takeHit(p, dmg, { radius: r, chain: true, block: aliveB, big: true, killer: opts.killer || this.lastHitBy });
        if (type !== 'reactor') this.damageBlock(aliveB, dmg * 4, { chain: true, killer: opts.killer });
        if (this._integrityDirty) this.collapseFloating(opts.killer || this.lastHitBy);
      }});
      if (b.type === 'reactor') chain(0.5 + Math.random() * 0.4, 'reactor', 420, 2.2);
      else if (b.type === 'boiler') chain(0.3, 'boiler', 150, 1.8);
      else if ((b.type === 'vls' || b.type === 'sam' || b.type === 'torpedo' || b.type === 'ciws') && Math.random() < 0.28) chain(0.25 + Math.random() * 0.25, b.type, 140, 1.5);
    }
    // 进水动效：水线以下破口被击穿瞬间的喷溅/水花（音效跟随 opts.silent 节流）
    if (underCells.length && this.game && this.game.floodFX) this.game.floodFX.onBreach(this, b, underCells, opts);
  }

  // 当前仍高出水面的存活方块数（水线 = 初始水线 + 进水下沉量）
  aboveWaterBlocks() {
    const wl = this.stats0.waterlineY + this.sinkDepth();
    let n = 0;
    for (const b of this.blocks) if (b.alive && b.y + b.size[1] > wl + 0.02) n++;
    return n;
  }
  checkSunk(killer) {
    if (this.sinking || this.status === 'dead') return;
    const totalValid = this.totalCells;
    const ratio = this.lostCells / Math.max(1, totalValid);
    const wetRatio = this.wetCells > 0 ? this.lostWet / this.wetCells : 0;
    // 严格沉没判定：水线以上（含）存活方块不足 5 个即判定沉没
    if (ratio >= 0.85 || wetRatio >= 0.75 || this.aboveWaterBlocks() < 5) {
      this.sinking = true; this.status = 'sinking';
      this.killer = killer || this.lastHitBy;
      this.sunkBase = this.sinkDepth();
      this.game.onShipSinking(this);
    }
  }
  die(reason) {
    if (this.status === 'dead') return;
    this.alive = false; this.status = 'dead';
    this.game.onShipDead(this, reason);
  }

  // ---------- 结构完整性：被炸断后与主船体不连通的悬空残块必须脱落 ----------
  // 判定：按方块格子 6 邻接（共面相邻）做连通分量；面积最大的连通块视为主船体，
  // 其余连通块视为“中间被炸断后仍悬在空中”的残块，整体脱落并计入战损（不再飘在空中）。
  collapseFloating(killer) {
    if (this._collapsing || this.status === 'dead') return 0;
    this._integrityDirty = false;
    const alive = this.blocks.filter(b => b.alive);
    if (alive.length <= 1) return 0;
    this._collapsing = true;
    let removed = 0;
    try {
      const visited = new Set();
      const comps = [];
      const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
      // 格 -> 占用该格的全部存活方块（重叠加放的历史存档也能正确连通，不会被误判为悬空脱落）
      const cellBlocks = new Map();
      for (const b of alive) for (const c of b.cells) {
        const kk = c[0] + ',' + c[1] + ',' + c[2];
        let arr = cellBlocks.get(kk);
        if (!arr) cellBlocks.set(kk, arr = []);
        arr.push(b);
      }
      for (const b0 of alive) {
        if (visited.has(b0)) continue;
        const comp = [];
        const stack = [b0];
        visited.add(b0);
        let cells = 0;
        while (stack.length) {
          const cur = stack.pop();
          comp.push(cur);
          cells += cur.size[0] * cur.size[1] * cur.size[2];
          for (const c of cur.cells) {
            for (let d = 0; d < 6; d++) {
              const arr = cellBlocks.get((c[0] + DIRS[d][0]) + ',' + (c[1] + DIRS[d][1]) + ',' + (c[2] + DIRS[d][2]));
              if (!arr) continue;
              for (const nb of arr) if (nb.alive && !visited.has(nb)) { visited.add(nb); stack.push(nb); }
            }
          }
        }
        comps.push({ comp, cells });
      }
      if (comps.length <= 1) return 0;
      // 最大连通块保留为主船体（按格子数，其次方块数）
      comps.sort((a, b) => (b.cells - a.cells) || (b.comp.length - a.comp.length));
      const detached = [];
      for (let i = 1; i < comps.length; i++) for (const b of comps[i].comp) detached.push(b);
      if (!detached.length) return 0;
      // 脱落位置烟尘/水花提示（取所有脱落块质心）
      let sx = 0, sy = 0, sz = 0;
      for (const b of detached) { sx += b.lx; sy += b.ly; sz += b.lz; }
      const n = detached.length;
      const cp = this.tmpV ? this.tmpV.set(sx / n, sy / n, sz / n).applyMatrix4(this.body.matrixWorld).clone() : null;
      if (cp && this.game.effects) {
        this.game.effects.smoke(cp, 1.6 + Math.min(2.4, n * 0.12), 0x4a4a4a, 1.5);
        if (Math.abs(cp.y) < 6) { const wp = cp.clone(); wp.y = Math.max(0.2, wp.y); this.game.effects.waterBoom(wp, 1.1); }
      }
      if (cp && this.game.sfx) this.game.sfx.explosion(cp, 0.7);
      for (const b of detached) {
        if (!b.alive) continue;
        this.destroyBlock(b, { silent: true, chain: true, collapse: true, blast: true, killer });
        removed++;
      }
    } finally {
      this._collapsing = false;
      this._integrityDirty = false;
    }
    if (removed > 0) this.checkSunk(killer);
    return removed;
  }

  // ---------- 船体碰撞：接触点附近的方块与结构强度 ----------
  collisionContact(wx, wz, gy) {
    const c = Math.cos(this.heading), s = Math.sin(this.heading);
    const dx = wx - this.x, dz = wz - this.z;
    const gx = dx * c - dz * s + this.origin.x;
    const gz = dx * s + dz * c + this.origin.z;
    gy = gy ?? this.stats0.waterlineY; // 默认取水线附近（船体碰撞）；搁浅时传入船底高度取船底方块
    const cand = [];
    for (const b of this.blocks) {
      if (!b.alive) continue;
      const ddx = Math.max(b.x - gx, 0, gx - (b.x + b.size[0]));
      const ddy = Math.max(b.y - gy, 0, gy - (b.y + b.size[1]));
      const ddz = Math.max(b.z - gz, 0, gz - (b.z + b.size[2]));
      const d = Math.hypot(ddx, ddy, ddz);
      if (d <= 2.6) cand.push([d, b]);
    }
    cand.sort((a, b) => a[0] - b[0]);
    const blocks = cand.slice(0, 4).map(x => x[1]);
    let strength = 0;
    for (const b of blocks) strength += Math.max(1, blockStrength(b.type, b.params));
    return { blocks, strength };
  }
  // 碰撞伤害：直接作用在接触处方块（不触发殉爆链），随后结算悬空结构/沉没
  applyCollisionDamage(blocks, dmg, opts = {}) {
    if (!(dmg > 0) || !blocks || !blocks.length) return 0;
    const alive = blocks.filter(b => b.alive);
    if (!alive.length) return 0;
    const per = dmg / alive.length;
    let applied = 0;
    for (const b of alive) {
      if (!b.alive) continue;
      this.damageBlock(b, per, { silent: true, chain: true, collision: true, blast: true, killer: opts.killer });
      applied += per;
    }
    if (this._integrityDirty) this.collapseFloating(opts.killer);
    this.checkSunk(opts.killer);
    return applied;
  }

  // ---------- 武器 ----------
  ctrl(b) {
    let c = this.ctrlState.get(b.id);
    if (!c) { c = { yaw: 0, pitch: 0.02, wantYaw: 0, wantPitch: 0.02 }; this.ctrlState.set(b.id, c); }
    return c;
  }
  // body 局部坐标中的发射点与方向
  weaponMuzzle(b, c) {
    switch (b.type) {
      case 'gun': {
        const len = b.meta.barrelLen || 1.5, cp = Math.cos(c.pitch);
        const bx = 0.9, by = -b.size[1] / 2 + 0.62 + 0.42, bz = 0;
        const pos = new THREE.Vector3(b.lx + bx + Math.cos(c.yaw) * cp * len, b.ly + by + Math.sin(c.pitch) * len, b.lz + bz - Math.sin(c.yaw) * cp * len);
        return { pos, dir: new THREE.Vector3(Math.cos(c.yaw) * cp, Math.sin(c.pitch), -Math.sin(c.yaw) * cp).normalize() };
      }
      case 'rocket': {
        const len = 1.1, cp = Math.cos(c.pitch);
        const bx = 0, by = -b.size[1] / 2 + 0.68 + 0.62, bz = 0;
        return { pos: new THREE.Vector3(b.lx + bx + Math.cos(c.yaw) * cp * len, b.ly + by + Math.sin(c.pitch) * len, b.lz + bz - Math.sin(c.yaw) * cp * len), dir: new THREE.Vector3(Math.cos(c.yaw) * cp, Math.sin(c.pitch), -Math.sin(c.yaw) * cp).normalize() };
      }
      case 'ciws': { const m = b.meta.muzzle; return { pos: new THREE.Vector3(b.lx + m.x, b.ly + m.y, b.lz + m.z), dir: new THREE.Vector3(1, 0, 0) }; }
      case 'aa': {
        // 防空炮：枢轴位于方块中心 +0.04y（与 models.aa 的 pivot 对应）
        const len = b.meta.barrelLen || 1.1, cp = Math.cos(c.pitch);
        const by = 0.04;
        const pos = new THREE.Vector3(b.lx + Math.cos(c.yaw) * cp * len, b.ly + by + Math.sin(c.pitch) * len, b.lz - Math.sin(c.yaw) * cp * len);
        return { pos, dir: new THREE.Vector3(Math.cos(c.yaw) * cp, Math.sin(c.pitch), -Math.sin(c.yaw) * cp).normalize() };
      }
      case 'torpedo': {
        const dir = b.dir || 0;
        const tubes = b.meta.tubes; const t = tubes && tubes.length ? tubes[b.tubeIdx % tubes.length] : b.meta.muzzle;
        const rp = rotDirVec([t.x, t.y, t.z], dir), rd = blockDirVec(dir);
        return { pos: new THREE.Vector3(b.lx + rp[0], b.ly + rp[1], b.lz + rp[2]), dir: new THREE.Vector3(rd[0], rd[1], rd[2]) };
      }
      case 'sam': return { pos: new THREE.Vector3(b.lx + b.meta.muzzle.x, b.ly + b.meta.muzzle.y, b.lz + b.meta.muzzle.z), dir: b.meta.dir.clone() };
      case 'vls': return { pos: new THREE.Vector3(b.lx, b.ly + b.size[1] / 2 + 0.1, b.lz), dir: new THREE.Vector3(0, 1, 0) };
      case 'depth': return { pos: new THREE.Vector3(b.lx + b.meta.muzzle.x, b.ly + b.meta.muzzle.y, b.lz + b.meta.muzzle.z), dir: new THREE.Vector3(-0.75, 0.25, 0).normalize() };
    }
    return { pos: new THREE.Vector3(b.lx, b.ly, b.lz), dir: new THREE.Vector3(1, 0, 0) };
  }
  muzzleWorld(b, c) {
    const m = this.weaponMuzzle(b, c);
    const M = this.body.matrixWorld;
    const nm = new THREE.Matrix3().setFromMatrix4(M);
    return { pos: m.pos.applyMatrix4(M), dir: m.dir.applyMatrix3(nm).normalize(), localPos: m.pos, localDir: m.dir };
  }
  updateTurrets(dt) {
    for (const b of this.blocks) {
      if (!b.alive || !b.meta.rotary) continue;
      const c = this.ctrl(b);
      const maxT = (b.meta.traverse || 1.5) * dt;
      c.yaw += clamp(angDiff(c.yaw, c.wantYaw), -maxT, maxT);
      c.pitch += clamp(c.wantPitch - c.pitch, -maxT * 0.8, maxT * 0.8);
      c.pitch = clamp(c.pitch, b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 0.8);
      if (b.meta.turret) b.meta.turret.rotation.y = c.yaw;
      if (b.meta.pivot) b.meta.pivot.rotation.z = c.pitch;
    }
  }
  // 让旋转武器朝向 body 局部中的某点
  aimTurretAt(b, localTarget) {
    const c = this.ctrl(b);
    const bx = b.type === 'gun' ? 0.9 : 0, by = b.type === 'gun' ? 0.42 : 0.62;
    const dx = localTarget.x - (b.lx + bx), dy = localTarget.y - (b.ly + by), dz = localTarget.z - b.lz;
    c.wantYaw = Math.atan2(-dz, dx);
    c.wantPitch = clamp(Math.atan2(dy, Math.hypot(dx, dz)), b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 0.8);
  }

  // ---------- 物理 ----------
  step(dt) {
    if (this.status === 'dead') return;
    if (this._integrityDirty) this.collapseFloating();
    const st = this.stats0;
    if (this.sinking) { this.sunkTimer += dt; if (this.sunkTimer > 7.5) this.die('sunk'); return; }
    // 先按当前下沉/横倾/纵倾刷新螺旋桨是否在水下：出水的螺旋桨不产生推力/转向
    this.updatePropWet();
    const tr = this.thrustRatio();
    const maxS = st.speed * tr;
    const wanted = maxS * clamp(this.throttle, -0.45, 1);
    const m = Math.max(1, st.weight + this.extraCells * SEA);
    const acc = Math.min(6, (st.thrust * tr / Math.max(60, m)) * 1.6 + 0.25);
    const dv = wanted - this.speed;
    this.speed += Math.sign(dv) * Math.min(Math.abs(dv), acc * dt);
    // 转向
    const speedFactor = 0.3 + 0.7 * clamp(Math.abs(this.speed) / Math.max(0.5, st.speed), 0, 1);
    const turnMax = st.turn * this.turnWeightRatio() * (0.5 + 0.5 * tr) * speedFactor;
    const wantTurn = this.steer * turnMax;
    this.turnRate += (wantTurn - this.turnRate) * Math.min(1, dt * 3.0);
    this.heading += this.turnRate * dt;
    const fx = Math.cos(this.heading), fz = -Math.sin(this.heading);
    {
      let nx = this.x + fx * this.speed * dt, nz = this.z + fz * this.speed * dt;
      // 搁浅：按吃水、进水下沉与横倾/纵倾后的龙骨高度，与船底足印下方的海床高度比较；
      // 海床比当前位置更浅（船底顶住海床）则本步无法前进，高速触底造成船底撞击损伤
      const penHere = this._terrainPen(this.x, this.z, this.heading);
      const candPen = this._terrainPen(nx, nz, this.heading);
      if (candPen > Math.max(0, penHere) + 1e-3) {
        if (!this.grounded && Math.abs(this.speed) > 1.2) this._runGround(Math.abs(this.speed), nx, nz);
        nx = this.x; nz = this.z;
        this.speed *= Math.max(0, 1 - dt * 9);
        this.groundPen = Math.max(0, penHere);
        this.grounded = true;
      } else {
        this.groundPen = Math.max(0, candPen);
        this.grounded = candPen > 0.02;
      }
      if (this.grounded) this.groundedAt = (this.game.time || 0);
      this.x = nx; this.z = nz;
    }
    const ka = Math.min(1, dt * 2.5);
    this.velSX += (fx * this.speed - this.velSX) * ka;
    this.velSZ += (fz * this.speed - this.velSZ) * ka;
    // 进水：① 空心船体的封闭舱室——只有被击穿且破口低于当前水面的舱室才灌水；
    //       破口面积/水头决定流速，水线以上的破口随下沉/倾斜淹没后也会开始灌（渐进进水）。
    //       ② 其他结构破口——沿用基础 floodRate。排水泵持续排水。
    const cap = this.extraMax();
    const sinkNow = this.sinkDepth();
    const wlBase = st.waterlineY + sinkNow;
    let compIn = 0;
    if (this.airComps.length) {
      for (const c of this.airComps) {
        if (!c.breached) continue;
        const remain = c.vol - c.flooded;
        if (remain <= 1e-3) { c.rate = 0; continue; }
        let area = 0, head = 0;
        for (const o of c.openings) {
          // 破口处的当前局部水位（考虑进水下沉、船体纵倾 pitch 与横倾 roll）
          const wlAt = this._localWaterY(o.x, o.z);
          const h = wlAt - o.y;
          if (h > 0.05) { area += 1; head += h; }
        }
        if (area <= 0) { c.rate = 0; continue; }
        head /= area;
        // 孔口出流 Q ≈ 3.0 × 破口面积 × √水头（m³/s），同时受舱容与全舰进水上限约束
        c.rate = Math.min(area * 3.0 * Math.sqrt(Math.max(0.2, head)), remain / 0.4);
        compIn += c.rate;
      }
    }
    const baseIn = Math.min(this.floodRate, this.floodCapRate());
    const totalCap = Math.max(4, st.weight * 0.055); // 全舰进水速率上限 m³/s
    const inflow = Math.min(totalCap, baseIn + compIn);
    const pump = this.pumpPower();
    const netRate = inflow - pump;
    if (netRate > 1e-4) {
      const room = Math.max(0, cap - this.extraCells);
      const eff = Math.min(1, netRate / Math.max(1e-6, baseIn + compIn || inflow));
      let added = 0;
      // 舱室灌水：按各舱流速分配，水只进到该舱室容积为止（隔舱壁挡住的水不会流到别的舱）
      for (const c of this.airComps) {
        if (c.rate <= 0 || added >= room) continue;
        const remain = c.vol - c.flooded;
        const fill = Math.min(remain, c.rate * eff * dt, room - added);
        if (fill <= 0) continue;
        c.flooded += fill; added += fill;
        // 偏侧舱室进水 → 向该侧倾斜（进水越多倾斜越大）
        this._quadAdd(c.cx, c.cz, fill * 0.012);
      }
      // 基础结构进水（非舱室破口）
      const baseAdd = Math.min(Math.max(0, room - added), baseIn * eff * dt);
      if (baseAdd > 0) added += baseAdd;
      if (added > 0) this.extraCells = Math.min(cap, this.extraCells + added);
    } else if (netRate < -1e-4 && this.extraCells > 0) {
      // 排水泵大于进水量：逐步排出积水（舱室进水量同步回退）
      this._drainWater(-netRate * dt * 0.6);
    }
    // 沉没判定：① 浮力耗尽（进水到上限）② 空心船甲板边缘没入水中
    const submerged = this.floatSubmerged();
    if (submerged >= 0.97 || this.extraCells >= cap * 0.985) this.triggerSinking();
    if (!this.sinking && this.airTotal > 0) {
      const fb = st.freeboard || 0;
      if (fb > 0.5 && this.sinkDepth() >= fb * 0.92) this.triggerSinking();
    }
    if (Math.abs(this.roll) > 1.42) this.triggerSinking();
    this._occSync(false); // 舱内进水变化 → 同步海面遮挡掩码
  }
  quadSum() { const q = this.quadW || [0, 0, 0, 0]; return q[0] + q[1] + q[2] + q[3]; }
  // 当前总下沉比例 0..1（1=完全没入）
  floatSubmerged() {
    return clamp(this.extraCells / Math.max(1, this.extraMax()), 0, 1.15);
  }
  triggerSinking() {
    if (this.sinking || this.status === 'dead') return;
    this.sinking = true; this.status = 'sinking';
    this.sunkBase = this.sinkDepth();
    this.sunkRoll = this.roll === 0 ? (Math.random() < 0.5 ? 1 : -1) : Math.sign(this.roll);
    this.sunkPitch = this.pitch;
    this.game.onShipSinking(this);
  }
  // 浮力/姿态每帧视觉更新
  update(dt, time) {
    if (this.batch && this.batch.dirty) this.batch.flush();
    this._occSync(false); // 沉没阶段 step() 不再推进，但海面遮挡仍要随进水/沉没状态刷新
    if (this.status === 'dead') {
      // 沉没后继续下降
      this.group.position.y -= dt * 2;
      this.pos.y = this.group.position.y;
      return;
    }
    const wave = waveHeight(this.x, this.z, time);
    const st = this.stats0;
    let yOff = 0;
    if (this.sinking) {
      const t = this.sunkTimer;
      yOff = -(this.sunkBase || 0) - (t * t * 0.5 + t * 1.0);
      this.roll = lerp(this.roll, (this.sunkRoll ?? 1) * 1.42, dt * 1.4);
      this.pitch = lerp(this.pitch, clamp((this.sunkPitch ?? 0) + (this.sunkRoll ?? 1) * 0.35, -0.8, 0.8), dt * 1.2);
    } else if (this.isGuest && this._netFlood != null) {
      // 联机客机：姿态/进水直接采用主机快照插值结果，不做本地弹簧模拟
      yOff = -this.sinkDepth();
    } else {
      // 姿态：由「重力矩（存活方块+舱内积水）+ 浮力矩 + 推进力矩」的静稳性平衡反解倾角。
      // 重力作用在重心，浮力作用在浮心：重心偏向哪一舷/哪一端，船就向哪一侧下沉；
      // 推进器作用点偏离重心产生的力矩同样计入（螺旋桨在重心下方 → 加速时抬艏；单侧侧推 → 横倾）。
      const mp = this.massProps();
      const W = mp.W;
      // 重心相对浮心的水平偏移。建造时整格量化（2 格宽设备无法居中于偶数宽船体）会带来 ≤ 半格 的基准偏移，
      // 该部分在基准中扣除；之后由破损/进水/推力引起的偏移变化则全部按真实力矩计入
      const tb = this._trimBase || { x: 0, z: 0 };
      const dz0 = (mp.cz - st.buoy.z) - Math.sign(tb.z) * Math.min(Math.abs(tb.z), 0.25);
      const dx0 = (mp.cx - st.buoy.x) - Math.sign(tb.x) * Math.min(Math.abs(tb.x), 0.5);
      const dz = dz0, dx = dx0;
      const KG = mp.cy - st.minY;
      const GMt = Math.max(0.9, this.KB0 + this.BMt - KG); // 横稳心高（下限保证不因街机化载荷分布直接翻船）
      const GMl = Math.max(1.8, this.KB0 + this.BMl - KG); // 纵稳心高
      // 重力-浮力力矩（吨力·米）：τx 正 = +z（右舷）下沉；τz 正 = 船首抬升
      let tx = W * dz, tz = -W * dx;
      const pt = this._propTorque(mp);
      tx += pt.tx; tz += pt.tz;
      let rollT = clamp(tx / (W * GMt), -0.62, 0.62);
      let pitchT = clamp(tz / (W * GMl), -0.32, 0.32);
      // 转弯横倾：向转弯外侧倾斜（左转 → 右舷下沉 = +roll）
      const spdF = clamp((this.speed || 0) / Math.max(1, st.speed), -1, 1);
      rollT += clamp(this.turnRate * spdF * 0.2, -0.18, 0.18);
      // 波浪
      rollT += Math.sin(time * 0.9 + this.x * 0.06) * 0.017;
      pitchT += Math.sin(time * 1.1 + this.z * 0.06) * 0.011;
      // 接近临界阻尼的回正弹簧：晃动很快收敛，不会越摇越凶
      const k = 8, c = 5.4;
      this.rollVel += ((rollT - this.roll) * k - this.rollVel * c) * dt;
      this.roll += this.rollVel * dt;
      this.pitchVel += ((pitchT - this.pitch) * k - this.pitchVel * c) * dt;
      this.pitch += this.pitchVel * dt;
      // 物理下沉量：进水量 / 水线面面积（空心船体进水越多沉得越深，破口陆续没入水面）
      yOff = -this.sinkDepth();
      // 搁浅：船体被海床托起，龙骨贴在海床上
      if (this.grounded && this.groundPen > 0) yOff += this.groundPen;
    }
    // 船体轮廓以水线对齐海面：重心相对水线偏移 wlRel，需反补，否则吃水浅但重心高的船会被整艘按进水里
    this.pos.set(this.x, wave + yOff - this.wlRel, this.z);
    this.group.position.copy(this.pos);
    this.group.rotation.set(0, this.heading, 0);
    this.body.rotation.set(this.roll, 0, this.pitch, 'YXZ'); // 船体纵轴为 +X：roll 绕 X（左右横倾）、pitch 绕 Z（艏艉纵倾）
    if (this.batch && this.batch.dirty) this.batch.flush();
    // 部件动画
    for (const b of this.blocks) {
      if (!b.alive) continue;
      if (b.type === 'radar' && b.meta.dish) b.meta.dish.rotation.y += dt * 2.4;
      if (b.type === 'propeller' && b.meta.prop) {
        // 螺旋桨出水（未完全浸没）或失去动力/沉没时桨叶停转；在水下时随航速/油门转动
        const canSpin = b.wet !== false && this.alive && !this.sinking && this.engineRatio() > 0;
        if (canSpin) b.meta.prop.rotation.x += dt * (Math.abs(this.speed) * 7 + 1.5 + Math.abs(this.throttle || 0) * 5);
      }
      if (b.type === 'ciws' && b.meta.radar) {
        if (b.ciwsBurst > 0) {
          b.meta.radar.material.emissiveIntensity = 1.5 + Math.random() * 2.5;
          if (b.meta.barrels) b.meta.barrels.rotation.x += dt * 42; // 加特林炮管旋转
        } else b.meta.radar.material.emissiveIntensity *= Math.max(0, 1 - dt * 6);
      }
    }
    // 破损冒烟/起火
    if (this.hitFlash > 0) this.hitFlash -= dt;
    this.smokeTimer -= dt;
    const dr = this.damageRatio();
    if (this.smokeTimer <= 0 && dr > 0.1 && this.game.effects) {
      this.smokeTimer = Math.max(0.05, 0.3 - dr * 0.22) * (0.5 + Math.random());
      const alive = this.blocks.filter(b => b.alive);
      if (alive.length) {
        const b = alive[Math.floor(Math.random() * alive.length)];
        const p = new THREE.Vector3(b.lx, b.ly + 0.4, b.lz).applyMatrix4(this.body.matrixWorld);
        const fire = dr > 0.25 && Math.random() < 0.45;
        this.game.effects.smoke(p, 1.2 + Math.random() * 1.5 + dr * 2.6, fire ? 0xff7a22 : (dr > 0.45 ? 0x141414 : 0x333333), 1.8 + Math.random() * 1.2);
      }
    }
  }

  syncWorld(time) {
    const lift = (this.grounded && !this.sinking) ? (this.groundPen || 0) : 0;
    const y = waveHeight(this.x, this.z, time) - (this.wlRel || 0) - this.displaySinkY() + lift;
    if (this.pos) this.pos.set(this.x, y, this.z);
    this.group.position.set(this.x, y, this.z);
    this.group.rotation.set(0, this.heading, 0);
    this.body.rotation.set(this.roll, 0, this.pitch, 'YXZ'); // 船体纵轴为 +X：roll 绕 X（左右横倾）、pitch 绕 Z（艏艉纵倾）
    this.group.updateMatrixWorld(true);
  }
  // 联机客机：按主机快照切换方块存活（只改渲染/碰撞映射，不跑本地毁伤逻辑）
  setNetAlive(b, alive) {
    if (b.alive === alive) return;
    if (!alive) {
      b.alive = false; b.hp = 0;
      if (b.local && b.local.parent) b.local.parent.remove(b.local);
      else if (!b.local && this.batch) this.batch.remove(b.id);
      if (this.cellMap) for (const c of b.cells) this.cellMap.delete(c[0] + ',' + c[1] + ',' + c[2]);
      this._occTopDirty();
      // 客机同步破损格 → 海面遮挡掩码（破口进水处才显示水）
      if (!this.lostMap) this.lostMap = new Map();
      for (const c of b.cells) { const ck = c[0] + ',' + c[1] + ',' + c[2]; if (!this.lostMap.has(ck)) { this.lostMap.set(ck, 1); this._lostList.push({ x: c[0], y: c[1], z: c[2], k: ck }); } }
      return;
    }
    if (TT[b.type].cat === 'structure') {
      this.batch.set(b.id, b.type, b.lx, b.ly, b.lz, b.size[0], b.size[1], b.size[2], blockModelRotY(b.dir || 0));
      b.local = null; b.meta = {};
    } else {
      const g = buildBlock(b.type, b.params);
      g.position.set(b.lx, b.ly, b.lz);
      g.rotation.y = blockModelRotY(b.dir || 0);
      this.local.add(g);
      b.local = g; b.meta = g.userData.meta || {};
    }
    b.alive = true; b.hp = b.maxHp; b.cd = 0;
    if (this.cellMap) for (const c of b.cells) this.cellMap.set(c[0] + ',' + c[1] + ',' + c[2], b);
    if (this.lostMap) for (const c of b.cells) this.lostMap.delete(c[0] + ',' + c[1] + ',' + c[2]);
    this._occTopDirty();
  }
  dispose() { if (this.batch) this.batch.dispose(); this.group.parent?.remove(this.group); }
}

function segBox(a, b, minx, miny, minz, maxx, maxy, maxz) {
  let tmin = 0, tmax = 1;
  const d = [b.x - a.x, b.y - a.y, b.z - a.z];
  const o = [a.x, a.y, a.z];
  const mn = [minx, miny, minz], mx = [maxx, maxy, maxz];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) { if (o[i] < mn[i] || o[i] > mx[i]) return null; }
    else {
      let t1 = (mn[i] - o[i]) / d[i], t2 = (mx[i] - o[i]) / d[i];
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
      if (tmin > tmax) return null;
    }
  }
  return new THREE.Vector3(a.x + d[0] * tmin, a.y + d[1] * tmin, a.z + d[2] * tmin);
}
