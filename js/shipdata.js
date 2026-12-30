// 船只数据：方块列表 -> 网格、吃水、浮力、重心、推进等
import { TT, WATER, blockSize, blockDims, blockWeight, defaultParams, defaultAmmo, ammoWeight, normDir, defaultDir, reactorPowerMW } from './data.js?v=0.1.4';

export function k(x, y, z) { return x + ',' + y + ',' + z; }

export function cellsOf(type, x, y, z, dir = 0) {
  const s = blockDims(type, dir);
  const out = [];
  for (let dx = 0; dx < s[0]; dx++) for (let dy = 0; dy < s[1]; dy++) for (let dz = 0; dz < s[2]; dz++) out.push([x + dx, y + dy, z + dz]);
  return out;
}

export class ShipData {
  constructor() {
    this.blocks = [];
    this.nextId = 1;
    this._occ = null;
  }
  clone() {
    const d = new ShipData();
    d.blocks = this.blocks.map(b => ({ id: b.id, type: b.type, x: b.x, y: b.y, z: b.z, dir: b.dir || 0, params: { ...b.params }, ammo: { ...b.ammo } }));
    d.nextId = this.nextId;
    if (this.meta) d.meta = { ...this.meta };
    return d;
  }
  toJSON() {
    return { blocks: this.blocks.map(b => ({ type: b.type, x: b.x, y: b.y, z: b.z, dir: b.dir || 0, params: b.params, ammo: b.ammo })) };
  }
  static fromJSON(o) {
    const d = new ShipData();
    if (!o || !o.blocks) return d;
    for (const b of o.blocks) {
      if (!TT[b.type]) continue;
      d.add(b.type, b.x, b.y, b.z, b.params, b.ammo, b.dir || 0);
    }
    return d;
  }
  occupied() {
    if (!this._occ) {
      this._occ = new Map();
      for (const b of this.blocks) for (const c of cellsOf(b.type, b.x, b.y, b.z, b.dir || 0)) this._occ.set(k(c[0], c[1], c[2]), b.id);
    }
    return this._occ;
  }
  canPlace(type, x, y, z, ignoreId, dir = 0) {
    const occ = this.occupied();
    for (const c of cellsOf(type, x, y, z, dir)) {
      const id = occ.get(k(c[0], c[1], c[2]));
      if (id !== undefined && id !== ignoreId) return false;
    }
    return true;
  }
  add(type, x, y, z, params, ammo, dir) {
    const d = (dir === undefined || dir === null) ? defaultDir(type) : normDir(dir);
    const b = { id: this.nextId++, type, x, y, z, dir: d, params: { ...defaultParams(type), ...(params || {}) }, ammo: {} };
    if (TT[type].cat === 'weapon' || TT[type].cat === 'ammo') {
      if (ammo && typeof ammo === 'object') {
        const n = ammo[type];
        b.ammo[type] = Math.max(0, Math.floor(n ?? defaultAmmo(type, b.params)));
      } else if (typeof ammo === 'number') b.ammo[type] = Math.max(0, Math.floor(ammo));
      else b.ammo[type] = defaultAmmo(type, b.params);
    }
    this.blocks.push(b);
    if (this._occ) for (const c of cellsOf(type, x, y, z, b.dir)) this._occ.set(k(c[0], c[1], c[2]), b.id);
    return b;
  }
  remove(id) {
    const i = this.blocks.findIndex(b => b.id === id);
    if (i < 0) return;
    const b = this.blocks[i];
    this.blocks.splice(i, 1);
    if (this._occ) for (const c of cellsOf(b.type, b.x, b.y, b.z, b.dir || 0)) {
      if (this._occ.get(k(c[0], c[1], c[2])) === id) this._occ.delete(k(c[0], c[1], c[2]));
    }
  }
  blockById(id) { return this.blocks.find(b => b.id === id) || null; }
  at(x, y, z) {
    const id = this.occupied().get(k(x, y, z));
    return id === undefined ? null : this.blockById(id);
  }
  touch() { this._occ = null; }
}

export function blockAmmoWeight(b) {
  let aw = 0;
  for (const [t, n] of Object.entries(b.ammo || {})) aw += n * ammoWeight(t, b.params);
  return aw;
}

const clamp01 = v => Math.max(0, Math.min(1, v));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// 螺旋桨是否完全浸没在水下：桨毂中心到桨叶最高点（半径 = 桨叶直径 / 2）都不高于水面才算「在水下」。
// 桨叶只要露出水面（哪怕只露出一点）就按出水处理：没有推力、也不参与转向（允许 0.05m 的浪涌容差）。
export const PROP_WET_EPS = 0.05;
export function propUnderwater(b, wl) {
  const s = blockDims(b.type, b.dir || 0);
  const dia = b.params?.blades ?? 1;
  const cy = b.y + s[1] / 2;
  return (cy + dia / 2) <= wl + PROP_WET_EPS;
}

// 方块 3D 浮力系数：推力/转向权重
export function propWeights(b, st) {
  const s = blockDims(b.type, b.dir || 0);
  const wl = st.waterlineY;
  const L = Math.max(1, st.maxX - st.minX);
  const cx = b.x + s[0] / 2, cy = b.y + s[1] / 2;
  const aftPos = clamp((st.com.x - cx) / Math.max(0.5, st.back) * 0.85 + 0.4, 0.15, 1.25);
  // 朝向效率：喷流/桨叶朝船尾(-X, dir=2) 满效率；朝左右舷侧推只部分转化为前进推力；朝船首效率最低
  const dir = normDir(b.dir || 0);
  const dirEff = dir === 2 ? 1 : (dir === 1 || dir === 3) ? 0.45 : 0.2;
  if (b.type === 'propeller') {
    const dia = b.params.blades ?? 1;
    // 螺旋桨必须完全浸没在水下才有动力：桨叶露出水面（装在水线以上或船壳外露处）→ 推力/转向为 0
    const eff = propUnderwater(b, wl) ? 1 : 0;
    return { thrust: 320 * dia * dia * eff * dirEff * aftPos, turn: 120 * dia * dia * eff * dirEff * aftPos };
  }
  if (b.type === 'turbine') {
    const P = b.params.power ?? 250;
    const sub = clamp01((wl - (cy - s[1] / 2)) / s[1]);
    // 涡轮/进气口露出水面同样失去推力
    const eff = (sub > 0.3 ? sub : (sub > 0.02 ? sub * 0.25 : 0)) * dirEff;
    return { thrust: P * 1.7 * eff * aftPos, turn: P * 0.5 * eff * aftPos };
  }
  return { thrust: 0, turn: 0 };
}

// 计算船体性能
export function computeStats(sd) {
  const blocks = sd.blocks;
  const st = {
    count: blocks.length, weight: 0, dryWeight: 0, ammoWeight: 0, volume: 0,
    draft: 0, freeboard: 0, subLen: 0, waterlineY: 0, submergedFrac: 0, sunk: false,
    front: 0, back: 0, left: 0, right: 0, minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0,
    com: { x: 0, y: 0, z: 0 }, center: { x: 0, y: 0, z: 0 }, buoy: { x: 0, z: 0, y: 0 },
    stability: 0, trimX: 0, trimZ: 0, bbox: { w: 0, h: 0, l: 0 }, propCount: 0,
    speed: 0, turn: 0, turnDeg: 0, thrust: 0, accel: 0, maxDraft: 0,
    enginePower: 0, turbineCount: 0, reactorCount: 0, turbinePower: 0, reactorPower: 0,
  };
  if (!blocks.length) return st;
  let sx = 0, sy = 0, sz = 0, sw = 0, ammoW = 0, blockVol = 0;
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, minZ = 1e9, maxZ = -1e9;
  for (const b of blocks) {
    const s = blockDims(b.type, b.dir || 0);
    const w = blockWeight(b.type, b.params);
    const aw = blockAmmoWeight(b);
    ammoW += aw;
    const tw = w + aw;
    st.weight += tw; st.dryWeight += w;
    const cx = b.x + s[0] / 2, cy = b.y + s[1] / 2, cz = b.z + s[2] / 2;
    sx += cx * tw; sy += cy * tw; sz += cz * tw; sw += tw;
    blockVol += s[0] * s[1] * s[2];
    minX = Math.min(minX, b.x); maxX = Math.max(maxX, b.x + s[0]);
    minY = Math.min(minY, b.y); maxY = Math.max(maxY, b.y + s[1]);
    minZ = Math.min(minZ, b.z); maxZ = Math.max(maxZ, b.z + s[2]);
    if (b.type === 'propeller') st.propCount++;
    if (b.type === 'turbine') { st.turbineCount++; const pw = (b.params.power ?? 250); st.turbinePower += pw; st.enginePower += pw; }
    else if (b.type === 'reactor') { st.reactorCount++; const pw = reactorPowerMW(b.params); st.reactorPower += pw; st.enginePower += pw; }
  }
  st.ammoWeight = ammoW;
  st.com = { x: sx / sw, y: sy / sw, z: sz / sw };
  st.center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 };
  Object.assign(st, { minX, maxX, minY, maxY, minZ, maxZ });
  st.front = maxX - st.com.x; st.back = st.com.x - minX;
  st.left = st.com.z - minZ; st.right = maxZ - st.com.z;
  st.bbox = { w: maxX - minX, h: maxY - minY, l: maxZ - minZ };
  st.blockVolume = blockVol; st.volume = blockVol;

  // ===== 浮力：实心方块 + 空心船体内部封闭的空气 =====
  // 每个方块所在层提供净浮力 体积 × (WATER - 密度)（方块密度/重量保持真实不变）。
  // 船壳围起来的空格（空心船体的舱室内部）是空气：每 1m³ 提供 WATER 吨排水浮力且不增加重量。
  // 判定方法：逐层做二维连通性检查——同一层里从包围盒边界空位 4 邻接连通到船外的空格属于船外，
  // 连不到船外的空格就是被船壳围住的舱内空气（有无甲板/是否敞口都算，只要该层四周被船壳封闭）。
  const cap = new Map();
  for (const b of blocks) {
    const s = blockDims(b.type, b.dir || 0);
    const c = s[0] * s[1] * s[2] * (WATER - TT[b.type].density);
    for (let dy = 0; dy < s[1]; dy++) cap.set(b.y + dy, (cap.get(b.y + dy) || 0) + c / s[1]);
  }
  const W = Math.max(1, maxX - minX) + 2, H = Math.max(1, maxY - minY) + 2, D = Math.max(1, maxZ - minZ) + 2;
  const solid = new Uint8Array(W * H * D);
  for (const b of blocks) {
    const s = blockDims(b.type, b.dir || 0);
    for (let dx = 0; dx < s[0]; dx++) for (let dy = 0; dy < s[1]; dy++) for (let dz = 0; dz < s[2]; dz++) {
      solid[((b.x + dx - minX + 1) * H + (b.y + dy - minY + 1)) * D + (b.z + dz - minZ + 1)] = 1;
    }
  }
  const outside = new Uint8Array(W * D);
  const queue = new Int32Array(W * D);
  const airCells = []; // 舱内空气格 [ix, iy, iz]
  for (let iy = 0; iy < H; iy++) {
    outside.fill(0);
    let qh = 0, qt = 0;
    // 从该层包围盒四边（船外）注入
    for (let ix = 0; ix < W; ix++) for (let iz = 0; iz < D; iz++) {
      if (ix !== 0 && ix !== W - 1 && iz !== 0 && iz !== D - 1) continue;
      if (solid[(ix * H + iy) * D + iz]) continue;
      outside[ix * D + iz] = 1; queue[qt++] = ix * D + iz;
    }
    while (qh < qt) {
      const q = queue[qh++]; const iz = q % D, ix = (q - iz) / D;
      for (let d = 0; d < 4; d++) {
        let nx = ix, nz = iz;
        if (d === 0) nx++; else if (d === 1) nx--; else if (d === 2) nz++; else nz--;
        if (nx < 0 || nx >= W || nz < 0 || nz >= D) continue;
        const qi = nx * D + nz;
        if (outside[qi] || solid[(nx * H + iy) * D + nz]) continue;
        outside[qi] = 1; queue[qt++] = qi;
      }
    }
    let cnt = 0;
    for (let ix = 0; ix < W; ix++) for (let iz = 0; iz < D; iz++) {
      if (outside[ix * D + iz] || solid[(ix * H + iy) * D + iz]) continue;
      cnt++; airCells.push([ix, iy, iz]);
    }
    if (cnt) {
      const y = iy - 1 + minY;
      cap.set(y, (cap.get(y) || 0) + cnt * WATER);
    }
  }
  // 求解水线
  let remaining = st.weight, waterlineY = maxY;
  for (let y = minY; y < maxY; y++) {
    const c = cap.get(y);
    if (c === undefined) continue;
    if (c <= 0) { remaining -= c; waterlineY = y + 1; continue; }
    if (remaining >= c) { remaining -= c; waterlineY = y + 1; }
    else { waterlineY = y + remaining / c; remaining = 0; break; }
  }
  const airVol = airCells.length;
  st.airVolume = airVol;
  // 封闭空气舱室划分（3D 6-邻接连通）：战斗中船壳被击穿时，水只灌满与破口连通的舱室，
  // 有隔舱壁（实心方块）分隔的舱室不会一起进水。cx/cy/cz 为舱室形心（网格坐标）。
  let airComps = [];
  if (airVol > 0) {
    const idxMap = new Map();
    for (let i = 0; i < airVol; i++) { const c = airCells[i]; idxMap.set((c[0] * H + c[1]) * D + c[2], i); }
    const vis = new Uint8Array(airVol);
    const stack = [];
    for (let i = 0; i < airVol; i++) {
      if (vis[i]) continue;
      vis[i] = 1; stack.length = 0; stack.push(i);
      const cells = [];
      let sx = 0, sy = 0, sz = 0;
      while (stack.length) {
        const j = stack.pop(); const c = airCells[j];
        const gx = c[0] - 1 + minX, gy = c[1] - 1 + minY, gz = c[2] - 1 + minZ;
        cells.push([gx, gy, gz]);
        sx += gx + 0.5; sy += gy + 0.5; sz += gz + 0.5;
        // 6 邻接
        for (let d = 0; d < 6; d++) {
          let nx = c[0], ny = c[1], nz = c[2];
          if (d === 0) nx++; else if (d === 1) nx--; else if (d === 2) ny++; else if (d === 3) ny--; else if (d === 4) nz++; else nz--;
          if (nx < 0 || nx >= W || ny < 0 || ny >= H || nz < 0 || nz >= D) continue;
          const k = idxMap.get((nx * H + ny) * D + nz);
          if (k === undefined || vis[k]) continue;
          vis[k] = 1; stack.push(k);
        }
      }
      const n = cells.length;
      airComps.push({ cells, vol: n, cx: sx / n, cy: sy / n, cz: sz / n });
    }
  }
  st.airComps = airComps;
  st.airCompCount = airComps.length;
  st.volume = blockVol + airVol;
  st.displacement = WATER * st.volume;
  st.waterlineY = waterlineY;
  st.sunk = remaining > 1e-6;
  // 吃水 = 水线以下的船体高度；干舷 = 水线以上的高度（+y 向上，minY 为船底）
  st.draft = st.sunk ? (maxY - minY) : clamp(waterlineY - minY, 0, maxY - minY);
  st.subLen = clamp(waterlineY - minY, 0, maxY - minY);
  st.freeboard = st.sunk ? 0 : Math.max(0, maxY - waterlineY);
  st.submergedFrac = clamp01((waterlineY - minY) / Math.max(1, maxY - minY));
  st.relWaterline = waterlineY - st.com.y;
  st.relMinY = minY - st.com.y;

  // 浮心 = 浸没体积中心（实心方块 + 被困空气）
  let bx = 0, by = 0, bz = 0, bv = 0;
  for (const b of blocks) {
    const s = blockDims(b.type, b.dir || 0);
    const top = Math.min(b.y + s[1], waterlineY);
    if (top <= b.y) continue;
    const h = top - b.y;
    const v = h * s[0] * s[2];
    bx += (b.x + s[0] / 2) * v; bz += (b.z + s[2] / 2) * v; by += (b.y + h / 2) * v; bv += v;
  }
  for (const c of airCells) {
    const cy = c[1] - 1 + minY;
    if (cy >= waterlineY - 1e-6) continue;
    const top = Math.min(cy + 1, waterlineY);
    if (top <= cy) continue;
    const h = top - cy;
    bx += (c[0] - 1 + minX + 0.5) * h; bz += (c[2] - 1 + minZ + 0.5) * h; by += (cy + h / 2) * h; bv += h;
  }
  if (bv > 0) { bx /= bv; by /= bv; bz /= bv; }
  st.buoy = { x: bx, z: bz, y: by };
  st.trimX = st.com.x - bx; st.trimZ = st.com.z - bz;
  // 水线面几何（截面为实心方块 + 舱内空气）：提供水线面面积与绕纵轴/横轴的面积惯性矩，
  // 用于横摇/纵摇的静稳性计算（BM = I / V，恢复到正浮的力矩 = Δ·GM·sinθ）
  {
    const yWp = Math.min(maxY - 1, Math.floor(waterlineY - 1e-6));
    const ly = yWp - minY + 1;
    let n = 0, sx = 0, sz = 0;
    const cols = [];
    if (ly >= 0 && ly < H) {
      const inAir = new Set();
      for (const c of airCells) if (c[1] === ly) inAir.add(c[0] * D + c[2]);
      for (let ix = 0; ix < W; ix++) for (let iz = 0; iz < D; iz++) {
        if (solid[(ix * H + ly) * D + iz] || inAir.has(ix * D + iz)) {
          const gx = ix - 1 + minX + 0.5, gz = iz - 1 + minZ + 0.5;
          cols.push([gx, gz]); n++; sx += gx; sz += gz;
        }
      }
    }
    let Ix = 0, Iz = 0;
    if (n > 0) {
      const cx = sx / n, cz = sz / n;
      for (const [x, z] of cols) { Ix += (z - cz) ** 2; Iz += (x - cx) ** 2; }
    }
    st.waterplane = { area: n, Ix, Iz, y: yWp };
  }
  const halfW = Math.max(0.5, (maxZ - minZ) / 2), halfL = Math.max(0.5, (maxX - minX) / 2);
  const meta = (st.trimX / halfL) ** 2 * 0.8 + (st.trimZ / halfW) ** 2 * 2.0;
  st.stability = clamp01(1 - meta * 1.8);
  // 吃水比（0..1.2）用于显示：>0.85 危险
  st.draftRatio = st.draft / Math.max(1, st.waterlineY - minY + st.draft);
  return st;
}

// 动力系统上限：螺旋桨/涡轮机的总有效推力不能超过舰内动力系统的最大输出。
// 辅助动力（无涡轮机时）只够低速航行；每 1 MW 涡轮功率最多转化为 7 单位推力。
// 叠加再多螺旋桨也不能突破这个上限（只有提高涡轮总功率才能提高最高速度）。
export const PROP_AUX_THRUST = 100;
export const PROP_THRUST_PER_MW = 7;
export const PROP_TURN_PER_THRUST = 0.375;
export function powerThrustCap(enginePower) {
  return PROP_AUX_THRUST + Math.max(0, enginePower || 0) * PROP_THRUST_PER_MW;
}

// 推进性能（用 propWeights 累加，再按动力系统总功率上限封顶）
export function computePropulsion(sd, st) {
  let rawThrust = 0, rawTurn = 0, propThrust = 0, turbThrust = 0;
  for (const b of sd.blocks) {
    if (b.type !== 'propeller' && b.type !== 'turbine') continue;
    const w = propWeights(b, st);
    rawThrust += w.thrust; rawTurn += w.turn;
    if (b.type === 'propeller') propThrust += w.thrust; else turbThrust += w.thrust;
  }
  const powerCap = powerThrustCap(st.enginePower);
  const turnCap = powerCap * PROP_TURN_PER_THRUST;
  const thrust = Math.min(rawThrust, powerCap);
  const turnPower = Math.min(rawTurn, turnCap);
  st.rawThrust = rawThrust; st.rawTurn = rawTurn;
  st.turbThrust = turbThrust;
  st.powerCap = powerCap; st.turnCap = turnCap;
  st.powerSaturated = rawThrust > powerCap + 0.5;
  st.thrust = thrust; st.propThrust = propThrust; st.turnPower = turnPower;
  const weight = Math.max(5, st.weight);
  const draftR = 0.55 + 0.65 * st.submergedFrac; // 吃水越深阻力越大
  st.draftR = draftR;
  st.speed = Math.sqrt(thrust / (0.013 * weight * draftR)); // m/s
  const longR = Math.max(1.5, (st.maxX - st.minX) * 0.5);
  st.turn = clamp(turnPower * 0.12 / (longR * (1.05 - 0.35 * st.stability) * Math.sqrt(weight) * (0.75 + 0.5 * st.submergedFrac)), 0, 0.85);
  st.turnDeg = st.turn * 180 / Math.PI;
  st.accel = clamp(thrust / (weight * 0.35 + 30), 0.4, 3.2);
  return st;
}

export function fullStats(sd) {
  const st = computeStats(sd);
  computePropulsion(sd, st);
  return st;
}

// 海面遮挡掩码：给海面着色器用的「未进水空腔」图（1 = 该格丢弃海面片元，0 = 正常绘制海面）
// 设计要点（重做，避免“水下船体被海面挖洞透视”）：
//  - 只遮挡「空腔」：实心方块格从不遮挡（方块自身就会挡住海面片元；若连实心格也丢弃海面，
//    船体一旦倾斜/下沉，海面平面切过上层建筑时就会按格子被挖出锯齿状破洞，把水下残骸一片片漏出来）；
//  - 结构破损格也从不遮挡：破口处本来就应该看到水（水线处的海面自然从破口里透出来）；
//  - 封闭空气舱：未进水时遮挡（干舱里不透海面），进水后由 Warship._occSync 整舱解除遮挡；
//  - 甲板凹槽/竖井（轮廓内部、低于甲板基准高度的朝天空腔）：健康漂浮时遮挡，避免水线越过槽底时槽里冒出海水；
//    这些格单独登记在 occ.recess，船体进水/受创/沉没后由 _occSync 在槽底被水面盖过时解除遮挡（见 ship.js）。
export function buildOccState(st, blocks) {
  const Lx = Math.max(1, st.maxX - st.minX), Ly = Math.max(1, st.maxY - st.minY), Lz = Math.max(1, st.maxZ - st.minZ);
  const rows = new Uint8Array(Lx * Ly * Lz);
  const solid = new Uint8Array(Lx * Ly * Lz); // 1 = 有方块占据的实心格
  const top = new Int16Array(Lx * Lz); // 每列最高实心格顶面（格索引 + 1）
  const air = new Uint8Array(Lx * Lz); // 该列含封闭空气格
  for (const b of blocks) {
    const cells = b.cells || cellsOf(b.type, b.x, b.y, b.z, b.dir || 0);
    for (const c of cells) {
      const ix = c[0] - st.minX, iy = c[1] - st.minY, iz = c[2] - st.minZ;
      if (ix < 0 || ix >= Lx || iy < 0 || iy >= Ly || iz < 0 || iz >= Lz) continue;
      const kk = iz * Lx + ix;
      if (iy + 1 > top[kk]) top[kk] = iy + 1;
      solid[(iy * Lz + iz) * Lx + ix] = 1;
    }
  }
  const comps = st.airComps || [];
  for (const comp of comps) for (const cell of comp.cells) {
    const ix = cell[0] - st.minX, iz = cell[2] - st.minZ;
    if (ix >= 0 && ix < Lx && iz >= 0 && iz < Lz) air[iz * Lx + ix] = 1;
  }
  const N = Lx * Lz;
  // 舰体平面轮廓：有方块的列、含封闭空气格的列，以及被它们 2D 包围的空列（如挖穿船底的通孔/竖井）。
  // 空列若能在 2D 上直接连到轮廓外（侧面敞口），则不纳入轮廓。
  const foot = new Uint8Array(N);
  for (let k = 0; k < N; k++) if (top[k] > 0 || air[k] === 1) foot[k] = 1;
  {
    const reach = new Uint8Array(N);
    const q = [];
    const seed = (k) => { if (!foot[k] && !reach[k]) { reach[k] = 1; q.push(k); } };
    for (let ix = 0; ix < Lx; ix++) { seed(ix); seed((Lz - 1) * Lx + ix); }
    for (let iz = 0; iz < Lz; iz++) { seed(iz * Lx); seed(iz * Lx + Lx - 1); }
    for (let qi = 0; qi < q.length; qi++) {
      const k = q[qi], ix = k % Lx, iz = (k - ix) / Lx;
      if (ix > 0) seed(k - 1);
      if (ix < Lx - 1) seed(k + 1);
      if (iz > 0) seed(k - Lx);
      if (iz < Lz - 1) seed(k + Lx);
    }
    for (let k = 0; k < N; k++) if (!foot[k] && !reach[k]) foot[k] = 1; // 轮廓内部的空列
  }
  // 甲板基准高度：轮廓内部各列顶面高度的众数（主甲板覆盖的内部列最多；不算最外圈舷缘列，
  // 否则「舷边/某段舷墙比甲板低一格」的船众数会被拉低；内部为空才回退全体列）。
  // 甲板挖出的凹槽/竖井（轮廓内部列）一律遮到甲板基准高度，避免水线在槽底附近时槽里透出海面。
  const bnd = new Uint8Array(N);
  for (let iz = 0; iz < Lz; iz++) for (let ix = 0; ix < Lx; ix++) {
    const k = iz * Lx + ix;
    if (!foot[k] || ix === 0 || ix === Lx - 1 || iz === 0 || iz === Lz - 1 ||
      !foot[k - 1] || !foot[k + 1] || !foot[k - Lx] || !foot[k + Lx]) bnd[k] = 1;
  }
  let deckRel = 0;
  for (const inner of [true, false]) {
    const hist = new Map();
    for (let k = 0; k < N; k++) if (foot[k] && (inner ? !bnd[k] : true)) hist.set(top[k], (hist.get(top[k]) || 0) + 1);
    if (!hist.size) continue;
    let best = -1;
    for (const [t, n] of hist) if (n > best || (n === best && t > deckRel)) { best = n; deckRel = t; }
    break;
  }
  // 只遮挡「朝天空腔」：轮廓内部、甲板基准以下、从该列自身的顶面往上到甲板基准之间的空槽（甲板凹槽/竖井）。
  // 实心格不遮挡（方块自己挡海面）；列顶面以下的空腔交给空气舱规则（封闭空气舱由下方单独写入）；
  // 上层建筑/桅杆/甲板以上的架空处（列顶面以上到 rim 的空格）是开放空气，不遮挡——否则船体倾斜/下沉时
  // 海面平面切过这些格子会出现按格挖洞的“切片”痕迹。
  // 甲板凹槽/竖井（轮廓内部、低于甲板基准高度的朝天空腔）：健康漂浮时遮挡，避免浪峰越过槽底时槽里冒出海水；
  // 这些格子单独登记在 occ.recess 中，由 Warship._occSync 在船体进水/受创/下沉、水面盖过槽底后解除遮挡
  // （否则船被炸断/沉没后，原来挖的洞会一直“干”着、不被海水淹没）。
  const recess = [];
  const ckey = (ix, iy, iz) => (ix + st.minX) + ',' + (iy + st.minY) + ',' + (iz + st.minZ);
  for (let iz = 0; iz < Lz; iz++) for (let ix = 0; ix < Lx; ix++) {
    const kk = iz * Lx + ix;
    if (!foot[kk]) continue;
    if (bnd[kk]) continue; // 只有轮廓内部列才可能有凹槽/竖井
    const lim = Math.min(Ly, deckRel);
    // 槽底顶面的“设计坐标 y”：top[kk] 是网格列索引（相对 minY），比较水位必须换算回设计坐标，
    // 否则龙骨在 y<0 的船（minY<0）解除判定会整体偏移 -minY 米，进水很久了仍被当成干槽 → 透视
    const floorY = top[kk] + st.minY;
    if (top[kk] < lim && top[kk] > 0) {
      // 槽底方块格的顶面正好在水线高度时，海面片元会与方块顶面共面闪烁 → 连槽底下的那块实心格一起遮住
      rows[((top[kk] - 1) * Lz + iz) * Lx + ix] = 255;
      const iy = top[kk] - 1;
      recess.push({ ix, iz, iy, gx: ix + st.minX + 0.5, gz: iz + st.minZ + 0.5, floor: floorY, key: ckey(ix, iy, iz) });
    }
    for (let iy = top[kk]; iy < lim; iy++) {
      const k3 = (iy * Lz + iz) * Lx + ix;
      if (!solid[k3]) {
        rows[k3] = 255;
        recess.push({ ix, iz, iy, gx: ix + st.minX + 0.5, gz: iz + st.minZ + 0.5, floor: floorY, key: ckey(ix, iy, iz) });
      }
    }
  }
  // 封闭空气格始终计入（即使高于邻列的顶面；进水后由 _occSync 整舱解除遮挡）
  for (const comp of comps) for (const cell of comp.cells) {
    const ix = cell[0] - st.minX, iy = cell[1] - st.minY, iz = cell[2] - st.minZ;
    if (ix < 0 || ix >= Lx || iy < 0 || iy >= Ly || iz < 0 || iz >= Lz) continue;
    if (!solid[(iy * Lz + iz) * Lx + ix]) rows[(iy * Lz + iz) * Lx + ix] = 255;
  }
  let any = false;
  for (let i = 0; i < rows.length; i++) if (rows[i]) { any = true; break; }
  // 每列当前最高的实心格索引（-1 = 空列）：凹槽/竖井/敞口判定用，随方块被毁/修复由 Warship 维护。
  // 干空气舱格只有在“头顶还有存活方块”时才遮挡海面——被炸开的敞口格不遮挡，海面直接灌进去，
  // 否则船体倾斜/下沉时从洞口会看到海面缺一块、露出舱内（透视）。
  const topCell = new Int16Array(Lx * Lz);
  for (let k = 0; k < Lx * Lz; k++) topCell[k] = top[k] - 1;
  return {
    Lx, Ly, Lz, minX: st.minX, minY: st.minY, minZ: st.minZ,
    ox: st.com.x - st.minX, oy: st.com.y - st.minY, oz: st.com.z - st.minZ,
    rows, dirty: true, sig: '', any, slotX: -1, slotY: -1, slotW: 0, recess, top: topCell, topDirty: false,
    rx: Math.max(st.com.x - st.minX, st.maxX - st.com.x) + 1.5,
    rz: Math.max(st.com.z - st.minZ, st.maxZ - st.com.z) + 1.5,
  };
}

export function blockLabel(b) {
  const t = TT[b.type];
  let label = t.name;
  if (b.type === 'gun') label += ` ${b.params.caliber ?? 127}mm`;
  if (b.type === 'torpedo') label += ` ×${b.params.tubes ?? 2}`;
  if (b.type === 'vls') label += ` ×${b.params.cells ?? 4}`;
  if (b.type === 'radar') label += ` ${b.params.range ?? 900}m`;
  if (b.type === 'propeller') label += ` ${b.params.blades ?? 1}m`;
  if (b.type === 'turbine') label += ` ${b.params.power ?? 250}MW`;
  if (b.type === 'reactor') label += ` ${b.params.output ?? 100}%·${Math.round(reactorPowerMW(b.params))}MW`;
  return label;
}
