// 预设战舰 / AI 战舰生成器
import { ShipData, fullStats } from './shipdata.js?v=0.1.2';
import { blockSize, blockDims, defaultAmmo } from './data.js?v=0.1.2';

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

class Yard {
  constructor() { this.sd = new ShipData(); }
  add(type, x, y, z, params, ammo, dir) {
    if (!this.sd.canPlace(type, x, y, z, undefined, dir === undefined ? 0 : dir)) return null;
    return this.sd.add(type, x, y, z, params, ammo, dir);
  }
}

// 统一的舰载雷达探测距离：不随舰船等级/吨位变化（高等级战舰不会因此看得更远）
export const AI_RADAR_RANGE = 640;

// 舰船规格（按等级 1..5）
export const TIERS = {
  1: { name: '巡逻艇', L: 14, W: 5, H: 3, bridge: 3, sh: 1, turbines: [150], boilers: 0, props: 1, dia: 1.0, armor: null, radar: AI_RADAR_RANGE,
    guns: [{ cal: 76, n: 1 }], vls: [], ciws: 1, aa: 0, sam: 0, rocket: 0, torp: 1, depth: 0, pumps: 0, ammoMul: 1.0 },
  2: { name: '护卫舰', L: 18, W: 5, H: 4, bridge: 4, sh: 1, turbines: [200], boilers: 1, props: 1, dia: 1.1, armor: null, radar: AI_RADAR_RANGE,
    guns: [{ cal: 100, n: 2 }], vls: [2], ciws: 1, aa: 1, sam: 0, rocket: 0, torp: 1, depth: 0, pumps: 0, ammoMul: 1.1 },
  3: { name: '驱逐舰', L: 24, W: 7, H: 4, bridge: 5, sh: 2, turbines: [250, 250], boilers: 1, props: 2, dia: 1.3, armor: 'armor1', radar: AI_RADAR_RANGE,
    guns: [{ cal: 127, n: 2 }], vls: [4], ciws: 2, aa: 1, sam: 1, rocket: 0, torp: 2, depth: 0, pumps: 1, ammoMul: 1.15 },
  4: { name: '巡洋舰', L: 30, W: 7, H: 5, bridge: 6, sh: 2, turbines: [300, 300], boilers: 2, props: 2, dia: 1.4, armor: 'armor2', radar: AI_RADAR_RANGE,
    guns: [{ cal: 203, n: 2 }, { cal: 127, n: 1 }], vls: [4, 4], ciws: 2, aa: 2, sam: 1, rocket: 1, torp: 2, depth: 0, pumps: 2, ammoMul: 1.25 },
  5: { name: '战列舰', L: 38, W: 9, H: 5, bridge: 8, sh: 3, turbines: [360, 360, 360], boilers: 2, props: 2, dia: 1.6, armor: 'armor3', radar: AI_RADAR_RANGE,
    guns: [{ cal: 356, n: 3 }], vls: [6, 6], ciws: 3, aa: 2, sam: 2, rocket: 1, torp: 2, depth: 1, pumps: 2, ammoMul: 1.3 },
};

export const AI_NAMES = {
  1: ['灰鲨号', '海燕号', '疾风号'],
  2: ['黑鳍号', '怒涛号', '利刃号'],
  3: ['赤潮号', '雷霆号', '猎犬号'],
  4: ['铁幕号', '龙卷号', '深渊号'],
  5: ['海神号', '灭世号', '泰坦号'],
};

// 生成一艘完整战舰（sd.meta 记录名称/等级）
export function makeShip(tier, seed = 1, name) {
  const spec = TIERS[tier];
  const rng = mulberry32(seed * 9301 + tier * 49297 + 7);
  const { L, W, H } = spec;
  const c = Math.floor((W - 1) / 2);
  const z2 = Math.floor((W - 2) / 2);
  const y = new Yard();
  const addAmmo = (type, params) => {
    const d = defaultAmmo(type, params);
    return { [type]: Math.max(1, Math.round(d * spec.ammoMul)) };
  };

  // ---- 1. 内部机械 ----
  let mx = 2;
  const turbineXs = [];
  for (const P of spec.turbines) {
    const b = y.add('turbine', mx, 0, z2, { power: P }, undefined, 2);
    if (b) { turbineXs.push(mx); mx += 4; }
  }
  for (let i = 0; i < spec.boilers; i++) {
    const b = y.add('boiler', mx, 0, z2, { efficiency: 100 + Math.round(rng() * 20) });
    if (b) mx += 3;
  }
  for (let i = 0; i < spec.pumps; i++) {
    y.add('pump', 1 + i * 2, 0, c, { rate: 3 });
  }

  // ---- 2. 船体填充 ----
  for (let x = 0; x < L; x++) {
    for (let z = 0; z < W; z++) {
      const edgeZ = (z === 0 || z === W - 1);
      const bowCut = (x === L - 1 && edgeZ) || (x === 0 && edgeZ);
      for (let yy = 0; yy < H; yy++) {
        let type;
        if (yy === 0) type = 'wood';
        else if (yy === H - 1) type = edgeZ ? 'hull' : 'deck';
        else type = 'hull';
        if (edgeZ && yy >= 1 && yy <= H - 2 && spec.armor && x >= 1 && x <= L - 2) type = spec.armor;
        if (bowCut && yy >= 1) continue;
        y.add(type, x, yy, z);
      }
    }
  }
  // 舰首收窄（把最前一层两角切掉换成斜角观感）
  for (let z = 0; z < W; z++) {
    if (z === 0 || z === 1 || z === W - 1 || z === W - 2) {
      const b = y.sd.at(L - 1, H - 1, z);
      if (b) y.sd.remove(b.id);
    }
  }

  // ---- 3. 螺旋桨（船尾 -x 方向，带方向性）----
  const propZs = spec.props === 1 ? [c - 1] : (W >= 7 ? [0, W - 3] : [c - 1]);
  for (let i = 0; i < Math.min(spec.props, propZs.length); i++) {
    let ok = y.add('propeller', -1, 0, propZs[i], { blades: spec.dia }, undefined, 2);
    if (!ok) ok = y.add('propeller', -2, 0, propZs[i], { blades: spec.dia }, undefined, 2);
  }

  // ---- 4. 上层建筑 ----
  const x0 = Math.floor(L * 0.36);
  const sh = spec.sh;
  for (let x = x0; x < x0 + spec.bridge; x++) {
    for (let z = c - 1; z <= c + 1; z++) {
      for (let yy = H; yy < H + sh; yy++) {
        let type = 'light';
        if (z === c - 1 || z === c + 1) type = 'armor1';
        if (yy === H + sh - 1) type = 'deck';
        if (x === x0 + spec.bridge - 1 && yy === H) type = 'glass';
        y.add(type, x, yy, z);
      }
    }
  }

  // ---- 5. 甲板武器 ----
  const tryDeck = (type, xPref, params, zPref) => {
    const s = blockSize(type);
    const zs = zPref !== undefined ? [zPref] : [z2, c, c + 1, c - 1, 0, W - s[2]];
    for (let off = 0; off < L; off++) {
      for (const sx of (off === 0 ? [xPref] : [xPref - off, xPref + off])) {
        if (sx < 1 || sx + s[0] > L - 1) continue;
        for (const z of zs) {
          if (z < 0 || z + s[2] > W) continue;
          const b = y.add(type, sx, H, z, params, addAmmo(type, params));
          if (b) return b;
        }
      }
    }
    return null;
  };

  // 雷达（放在舰桥顶上）：所有等级统一探测距离，不随等级提升
  const radarRange = AI_RADAR_RANGE;
  y.add('radar', x0 + 1, H + sh, c, { range: radarRange });

  // 主炮：舰首、舰尾、舰中
  const gunSpots = [L - 4, 1, Math.floor(L * 0.3)];
  let gunPlaced = 0;
  for (const g of spec.guns) {
    for (let i = 0; i < g.n; i++) {
      const pref = gunSpots[gunPlaced % gunSpots.length];
      const b = tryDeck('gun', pref, { caliber: g.cal });
      if (b) gunPlaced++;
    }
  }
  // 垂发
  let vlsXs = [x0 - 3, x0 + spec.bridge + 2, Math.floor(L * 0.22)];
  let vi = 0;
  for (const cells of spec.vls) {
    let b = null;
    for (let k = 0; k < vlsXs.length; k++) { b = tryDeck('vls', vlsXs[(vi + k) % vlsXs.length], { cells }); if (b) break; }
    vi++;
  }
  // 近防炮（两舷，自动开机）
  for (let i = 0; i < spec.ciws; i++) {
    const prefX = i % 2 === 0 ? x0 - 1 : x0 + spec.bridge + 1;
    const zPref = i % 2 === 0 ? 0 : W - 2;
    const p = { radar: 44 };
    tryDeck('ciws', prefX, p, zPref);
  }
  // 防空炮（射速快、大仰角、空爆；可自动也可手动操控）
  for (let i = 0; i < (spec.aa || 0); i++) {
    const prefX = i % 2 === 0 ? x0 + 1 : x0 + spec.bridge - 2;
    const zPref = i % 2 === 0 ? Math.max(0, c - 1) : Math.min(W - 2, c + 1);
    tryDeck('aa', prefX, { caliber: 30 + tier * 4 }, zPref);
  }
  // 防空导弹
  for (let i = 0; i < spec.sam; i++) {
    const b = tryDeck('sam', Math.floor(L * (0.28 + i * 0.15)), { tubes: 2 + (tier >= 5 ? 2 : 0) });
  }
  // 火箭炮
  for (let i = 0; i < spec.rocket; i++) tryDeck('rocket', Math.floor(L * 0.22), { tubes: Math.min(12, 4 + tier * 2) });
  // 鱼雷管：两舷，朝前（+x）
  if (spec.torp >= 1) tryDeck('torpedo', Math.floor(L * 0.5), { tubes: 2 + (tier >= 4 ? 1 : 0) }, 0);
  if (spec.torp >= 2) tryDeck('torpedo', Math.floor(L * 0.5), { tubes: 2 + (tier >= 4 ? 1 : 0) }, W - 1);
  // 深水炸弹（舰尾）
  for (let i = 0; i < spec.depth; i++) tryDeck('depth', 2 + i * 2, { count: 2 }, c);

  // ---- 6. 浮力校核：不够浮就在船底加木质浮箱层 ----
  let st = fullStats(y.sd);
  let guard = 0;
  let minY = st.minY;
  while ((st.sunk || st.waterlineY > H - 1.25) && guard < 14) {
    minY--;
    for (let x = 0; x < L; x++) for (let z = 0; z < W; z++) y.add('wood', x, minY, z);
    st = fullStats(y.sd);
    guard++;
  }
  y.sd.meta = { name: name || (spec.name + '·' + tier), tier, generated: true };
  return y.sd;
}

// 玩家可用模板（也可加载后自行修改）
export const PLAYER_TEMPLATES = [
  { name: '训练艇', tier: 1, desc: '小船起步，1 门舰炮 + 1 具鱼雷管 + 近防炮' },
  { name: '护卫舰', tier: 2, desc: '2 门主炮 + 垂发导弹 + 鱼雷 + 近防炮' },
  { name: '驱逐舰', tier: 3, desc: '双主炮、垂发、防空导弹、双鱼雷管、双螺旋桨' },
  { name: '巡洋舰', tier: 4, desc: '重炮 + 多单元垂发 + 火箭炮，装甲更厚' },
  { name: '战列舰', tier: 5, desc: '356mm 重炮、厚装甲、三涡轮，重型战舰' },
];

export function makeTemplate(tier) {
  const sd = makeShip(tier, tier * 13 + 5, PLAYER_TEMPLATES[tier - 1].name);
  sd.meta = { name: PLAYER_TEMPLATES[tier - 1].name, tier, generated: true };
  return sd;
}

// 随机 AI 战舰
export function makeAIShip(tier, seed, name) {
  const names = AI_NAMES[tier];
  return makeShip(tier, seed, name || names[Math.floor(Math.random() * names.length)]);
}

// ================= AI 自主设计船坞 =================
// AI 不再套用固定模板，而是像玩家一样从零“想”出一艘船：
//   1) 按等级与随机种子选出设计取向（均衡 / 重炮 / 导弹 / 防空 / 突击 / 雷击），决定主尺度；
//   2) 铺设龙骨与船壳线型（首尾收窄）、装甲带、水密隔舱壁、空心舱室与上层建筑；
//   3) 自行布置动力（涡轮/锅炉/反应堆/排水泵/螺旋桨）与武器（主炮/垂发/防空/近防/鱼雷/火箭/深弹）；
//   4) 用与船坞相同的物理模型自检浮力、干舷、稳性、航速，自动加压载、加宽浮力底、调推进参数直到合格。
export const DESIGN_ARCHETYPES = {
  balanced: { name: '均衡型', desc: '火力、防护、航速均衡' },
  artillery: { name: '重炮型', desc: '大口径主炮，远距离炮战' },
  missile: { name: '导弹型', desc: '多单元垂发，远程饱和打击' },
  aa: { name: '防空型', desc: '近防炮与防空导弹密布' },
  brawler: { name: '突击型', desc: '火箭炮 + 鱼雷，抵近压制' },
  torpedo: { name: '雷击型', desc: '多鱼雷管，高航速雷击' },
};

const AI_ARCH_BY_TIER = {
  1: ['balanced', 'brawler', 'torpedo', 'aa', 'missile'],
  2: ['balanced', 'artillery', 'aa', 'torpedo', 'brawler', 'missile'],
  3: ['balanced', 'artillery', 'missile', 'aa', 'torpedo', 'brawler'],
  4: ['balanced', 'artillery', 'missile', 'aa', 'brawler', 'torpedo'],
  5: ['balanced', 'artillery', 'missile', 'aa', 'brawler'],
};

const AI_SIZE_RANGE = {
  1: { L: [12, 15], W: [4, 6], H: [4, 5] },
  2: { L: [16, 20], W: [5, 6], H: [5, 6] },
  3: { L: [22, 27], W: [6, 8], H: [5, 6] },
  4: { L: [28, 33], W: [7, 9], H: [6, 7] },
  5: { L: [34, 40], W: [8, 10], H: [6, 7] },
};

// 各等级的基础配置：AI 会以此为基准按自己的设计取向增删
const AI_BASE_LOADOUT = {
  1: { guns: [[76, 1]], vls: [], ciws: 1, aa: 0, sam: 0, rockets: 0, torps: 1, tubes: 2, depth: 0, pumps: 0, boilers: 0, reactors: 0, turbines: [150], props: 1, dia: 1.0, radar: AI_RADAR_RANGE, ammoMul: 1.0 },
  2: { guns: [[100, 2]], vls: [2], ciws: 1, aa: 1, sam: 0, rockets: 0, torps: 1, tubes: 2, depth: 0, pumps: 0, boilers: 1, reactors: 0, turbines: [200], props: 1, dia: 1.1, radar: AI_RADAR_RANGE, ammoMul: 1.08 },
  3: { guns: [[127, 2]], vls: [4], ciws: 2, aa: 1, sam: 1, rockets: 0, torps: 2, tubes: 2, depth: 0, pumps: 1, boilers: 1, reactors: 0, turbines: [250, 250], props: 2, dia: 1.3, radar: AI_RADAR_RANGE, ammoMul: 1.15 },
  4: { guns: [[203, 2], [127, 1]], vls: [4, 4], ciws: 2, aa: 2, sam: 1, rockets: 1, torps: 2, tubes: 3, depth: 0, pumps: 2, boilers: 2, reactors: 0, turbines: [300, 300], props: 2, dia: 1.4, radar: AI_RADAR_RANGE, ammoMul: 1.22 },
  5: { guns: [[356, 3]], vls: [6, 6], ciws: 3, aa: 2, sam: 2, rockets: 1, torps: 2, tubes: 3, depth: 1, pumps: 2, boilers: 2, reactors: 1, turbines: [360, 360, 360], props: 2, dia: 1.6, radar: AI_RADAR_RANGE, ammoMul: 1.28 },
};

function aiLoadout(tier, arch, rnd, ri) {
  const B = AI_BASE_LOADOUT[tier];
  const L = {
    guns: B.guns.map(([c, n]) => ({ cal: c, n })),
    vls: B.vls.slice(), ciws: B.ciws, aa: B.aa, sam: B.sam, rockets: B.rockets, torps: B.torps, tubes: B.tubes,
    depth: B.depth, pumps: B.pumps, boilers: B.boilers, reactors: B.reactors,
    turbines: B.turbines.slice(), props: B.props, dia: B.dia, radar: B.radar, ammoMul: B.ammoMul,
  };
  switch (arch) {
    case 'artillery':
      // 重炮型：主炮更大、更少副炮，删减垂发，航速偏慢
      L.guns = tier === 1 ? [{ cal: 100, n: 1 }]
        : tier === 2 ? [{ cal: 127, n: 2 }]
        : tier === 3 ? [{ cal: 152, n: 2 }, { cal: 100, n: 1 }]
        : tier === 4 ? [{ cal: 254, n: 2 }, { cal: 127, n: 1 }]
        : [{ cal: 406, n: 3 }];
      L.vls = L.vls.slice(0, 1).map(c => Math.min(c, 4));
      L.sam = Math.min(L.sam, 1); L.rockets = Math.min(L.rockets, 1);
      L.ciws = Math.max(1, L.ciws - 1);
      break;
    case 'missile':
      // 导弹型：削减主炮，扩充垂发与反应堆
      L.guns = tier <= 2 ? [{ cal: tier === 1 ? 76 : 100, n: 1 }] : tier === 3 ? [{ cal: 127, n: 1 }] : tier === 4 ? [{ cal: 152, n: 1 }, { cal: 127, n: 1 }] : [{ cal: 203, n: 1 }, { cal: 127, n: 1 }];
      L.vls = tier === 1 ? [2] : tier === 2 ? [3, 3] : tier === 3 ? [4, 6] : tier === 4 ? [6, 6, 4] : [8, 6, 6];
      L.sam = Math.min(4, L.sam + 1);
      L.reactors = Math.max(L.reactors, tier >= 3 ? 1 : 0);
      L.torps = Math.min(L.torps, 1);
      break;
    case 'aa':
      // 防空型：近防炮 / 防空导弹增多，主炮减少
      L.guns = tier <= 2 ? [{ cal: tier === 1 ? 76 : 100, n: 1 }] : tier === 3 ? [{ cal: 127, n: 1 }] : tier === 4 ? [{ cal: 152, n: 1 }] : [{ cal: 152, n: 2 }];
      L.ciws = Math.min(4, L.ciws + (tier >= 3 ? 1 : 1));
      L.sam = Math.min(4, L.sam + (tier >= 2 ? 1 : 1));
      L.vls = L.vls.slice(0, 1);
      L.rockets = 0;
      L.torps = Math.min(L.torps, 1);
      L.pumps = Math.max(L.pumps, 1);
      L.aa = Math.min(4, L.aa + 2);
      break;
    case 'brawler':
      // 突击型：火箭炮 + 鱼雷，装甲更厚，航速略高
      L.guns = tier <= 2 ? [{ cal: tier === 1 ? 76 : 100, n: 1 }] : tier === 3 ? [{ cal: 127, n: 2 }] : tier === 4 ? [{ cal: 203, n: 2 }] : [{ cal: 356, n: 2 }, { cal: 203, n: 1 }];
      L.rockets = Math.max(1, L.rockets + (tier >= 4 ? 1 : 1));
      L.torps = Math.min(3, L.torps + 1);
      L.vls = L.vls.slice(0, 1);
      L.sam = Math.min(L.sam, 1);
      break;
    case 'torpedo':
      // 雷击型：鱼雷管与火箭炮，航速最高，装甲较薄
      L.guns = tier <= 2 ? [{ cal: tier === 1 ? 76 : 100, n: 1 }] : [{ cal: tier === 3 || tier === 4 ? 127 : 152, n: 1 }];
      L.torps = Math.min(3, L.torps + 1);
      L.rockets = tier >= 3 ? Math.max(1, L.rockets + 1) : 0;
      L.vls = L.vls.slice(0, 1);
      L.sam = 0;
      L.ciws = Math.max(1, L.ciws - 1);
      break;
    default: // balanced
      if (rnd() < 0.5) L.tubes = Math.min(4, L.tubes + 1);
  }
  // 少量随机扰动：同一取向也有不同侧重
  if (rnd() < 0.35 && L.vls.length) L.vls[L.vls.length - 1] = Math.max(1, Math.min(8, L.vls[L.vls.length - 1] + (rnd() < 0.5 ? 2 : -1) * 2));
  if (rnd() < 0.3 && L.rockets === 0 && tier >= 2 && tier <= 3) L.rockets = 1;
  // 雷达射程统一（不随等级提高，也不做随机浮动）
  L.radar = AI_RADAR_RANGE;
  L.ammoMul = L.ammoMul * (0.94 + rnd() * 0.12);
  return L;
}

export function autoDesignShip(tier, seed = 1, name) {
  tier = Math.max(1, Math.min(5, Math.round(tier || 1)));
  seed = Math.abs(Math.floor(seed || 1)) % 1000000 + 1;
  const spec = TIERS[tier];
  const rnd = mulberry32((seed * 7919 + tier * 104729 + 31) | 0);
  const rr = (a, b) => a + (b - a) * rnd();
  const ri = (a, b) => Math.floor(a + (b - a + 1 - 1e-9) * rnd());
  const pick = arr => arr[Math.min(arr.length - 1, Math.floor(rnd() * arr.length))];
  const arch = pick(AI_ARCH_BY_TIER[tier]);
  const load = aiLoadout(tier, arch, rnd, ri);

  // ---- 1. 主尺度 ----
  const R = AI_SIZE_RANGE[tier];
  let L = ri(R.L[0], R.L[1]);
  let W = ri(R.W[0], R.W[1]);
  let H = ri(R.H[0], R.H[1]);
  if (arch === 'torpedo' || arch === 'brawler' || arch === 'missile') L = Math.min(R.L[1] + 2, L + 1);
  if (arch === 'artillery' || arch === 'brawler') { if (rnd() < 0.8) W = Math.min(10, W + 1); else H += 1; }
  if (arch === 'aa') W = Math.max(W, R.W[0] + 1);
  if (arch === 'balanced' && rnd() < 0.5) L += 1;
  W = Math.min(10, Math.max(4, W)); L = Math.max(10, L);

  // ---- 2. 舰体线型（逐列宽度：舰艏收窄更长、舰艉略收）----
  const zLo = new Array(L), zHi = new Array(L);
  const bowLen = ri(2, Math.max(2, Math.min(5, Math.floor(L / 4))));
  const sternLen = ri(0, 2);
  const bowDepth = ri(1, Math.max(1, Math.floor((W - 1) / 2)));
  for (let x = 0; x < L; x++) {
    let cut = 0;
    const db = (L - 1) - x;
    if (db < bowLen) cut = Math.ceil(bowDepth * (bowLen - db) / bowLen);
    if (x < sternLen) cut = Math.max(cut, Math.floor(bowDepth * 0.5 * (sternLen - x) / sternLen));
    cut = Math.min(cut, Math.floor((W - 1) / 2));
    zLo[x] = cut; zHi[x] = W - 1 - cut;
  }
  const hullArea = (() => { let n = 0; for (let x = 0; x < L; x++) n += zHi[x] - zLo[x] + 1; return n; })();

  const yd = new Yard();
  const sd = yd.sd;
  const hasCell = (x, y, z) => sd.occupied().has(x + ',' + y + ',' + z);
  const c = Math.floor((W - 1) / 2);
  const zM = Math.floor((W - 2) / 2);

  // ---- 3. 动力机械（先布内部机械，船壳填充时自动避让）----
  const turbineXs = [];
  for (const P of load.turbines) {
    for (let tx = 2; tx + 3 <= L - 2; tx++) {
      if (turbineXs.some(x0 => Math.abs(x0 - tx) < 4)) continue;
      if (yd.add('turbine', tx, 0, zM, { power: P }, undefined, 2)) { turbineXs.push(tx); break; }
    }
  }
  // 锅炉 / 反应堆（为舰炮与导弹提供加成）
  const placeInternal = (type, params) => {
    for (let bx = 2; bx + 2 <= L - 2; bx++) {
      let ok = true;
      for (let dx = 0; dx < 2 && ok; dx++) for (let dz = 0; dz < 2 && ok; dz++) for (let dy = 0; dy < 2 && ok; dy++) {
        if (hasCell(bx + dx, dy, zM + dz)) ok = false;
        if (zM + dz >= W) ok = false;
      }
      if (!ok) continue;
      // 尽量放在两座涡轮之间/之后的空位
      if (yd.add(type, bx, 0, zM, params)) return true;
    }
    return false;
  };
  for (let i = 0; i < load.boilers; i++) placeInternal('boiler', { efficiency: 100 + Math.round(rnd() * 25) });
  for (let i = 0; i < load.reactors; i++) placeInternal('reactor', { output: 100 + Math.round(rnd() * 20) });

  // 排水泵（船底）
  let pumpsPlaced = 0;
  for (let px = 1; px < L - 1 && pumpsPlaced < load.pumps; px++) {
    const pz = (pumpsPlaced % 2 === 0) ? c : (W - 1 - c);
    if (yd.add('pump', px, 0, pz, { rate: 3 })) pumpsPlaced++;
  }

  // 螺旋桨（船尾，朝船尾方向）
  const propZs = load.props === 1 ? [Math.max(0, c - 1)] : (W >= 7 ? [0, W - 3] : [Math.max(0, c - 1), Math.min(W - 3, c + 1)]);
  let propsPlaced = 0;
  const propBlocks = [];
  for (let i = 0; i < Math.min(load.props, propZs.length); i++) {
    let b = yd.add('propeller', -1, 0, propZs[i], { blades: load.dia }, undefined, 2);
    if (!b) b = yd.add('propeller', -2, 0, propZs[i], { blades: load.dia }, undefined, 2);
    if (b) { propsPlaced++; propBlocks.push(b); }
  }

  // ---- 4. 船壳、装甲带、隔舱壁、甲板（内部留空形成水密空气舱）----
  const walls = [];
  {
    let bx = ri(4, 6);
    while (bx < L - 3 && walls.length < Math.max(2, Math.floor(L / 6))) { walls.push(bx); bx += ri(4, 7); }
  }
  const midZ = Math.floor(W / 2);
  const centerBulkhead = W >= 6 && rnd() < 0.5;
  const armorBelt = tier >= 5 ? (rnd() < 0.5 ? 'armor3' : 'armor2') : tier === 4 ? 'armor2' : tier === 3 ? 'armor1' : tier === 2 && rnd() < 0.6 ? 'armor1' : null;
  const armorRows = tier >= 5 ? 2 : tier >= 4 ? 2 : 1;

  for (let x = 0; x < L; x++) {
    const lo = zLo[x], hi = zHi[x];
    for (let z = lo; z <= hi; z++) {
      const edgeX = x === 0 || x === L - 1;
      const edgeZ = z === lo || z === hi;
      // 船底
      yd.add((edgeX || edgeZ) ? 'hull' : 'wood', x, 0, z);
      for (let y = 1; y < H; y++) {
        let t = null;
        if (y === H - 1) {
          t = (edgeX || edgeZ) ? 'hull' : 'deck';
        } else if (edgeZ) {
          t = (armorBelt && !edgeX && y <= armorRows) ? armorBelt : 'hull';
        } else if (edgeX) {
          t = 'hull';
        } else if (walls.includes(x)) {
          t = tier >= 4 ? 'armor1' : 'hull';
        } else if (centerBulkhead && z === midZ) {
          t = 'hull';
        }
        if (t) yd.add(t, x, y, z);
      }
    }
  }

  // ---- 5. 上层建筑（逐层内收的舰桥，顶面装雷达）----
  const sh = tier <= 1 ? ri(1, 2) : tier === 2 ? ri(1, 2) : tier === 3 ? 2 : ri(2, 3);
  const bridgeLen = Math.max(3, Math.min(L - 8, ri(3 + Math.floor(tier / 2), 4 + tier)));
  const bridgeX = Math.max(2, Math.min(L - 5 - bridgeLen, Math.floor(L * rr(0.30, 0.48))));
  const bridgeW = Math.max(2, Math.min(W - 2, ri(3, Math.min(5, W - 1))));
  const bridgeZ = Math.floor((W - bridgeW) / 2);
  let topX0 = bridgeX, topX1 = bridgeX + bridgeLen, topZ0 = bridgeZ, topZ1 = bridgeZ + bridgeW;
  for (let k = 0; k < sh; k++) {
    const inset = Math.min(k, Math.floor((bridgeLen - 2) / 2), Math.floor((bridgeW - 2) / 2));
    const x0 = bridgeX + inset, x1 = bridgeX + bridgeLen - inset;
    const z0 = bridgeZ + Math.min(inset, Math.floor((bridgeW - 2) / 2));
    const z1 = bridgeZ + bridgeW - Math.min(inset, Math.floor((bridgeW - 2) / 2));
    const yy = H + k;
    topX0 = x0; topX1 = x1; topZ0 = z0; topZ1 = z1;
    for (let x = x0; x < x1; x++) for (let z = z0; z < z1; z++) {
      if (!hasCell(x, yy - 1, z)) continue; // 必须有甲板/下层支撑
      const edgeZ = z === z0 || z === z1 - 1;
      let t = edgeZ ? 'armor1' : 'light';
      if (k === sh - 1) {
        // 顶层：屋顶甲板 + 正面观测窗
        t = edgeZ ? 'armor1' : 'deck';
        if (x === x1 - 1 && z > z0 && z < z1 - 1) t = 'glass';
      }
      yd.add(t, x, yy, z);
    }
  }
  // 雷达（舰桥顶）
  let radarB = yd.add('radar', Math.max(topX0, Math.min(topX1 - 1, Math.floor((topX0 + topX1) / 2) - 1)), H + sh, Math.max(topZ0, Math.min(topZ1 - 1, Math.floor((topZ0 + topZ1 - 1) / 2))), { range: load.radar });
  if (!radarB) radarB = yd.add('radar', Math.floor((topX0 + topX1) / 2), H + sh, Math.floor((topZ0 + topZ1) / 2), { range: load.radar });
  if (!radarB) for (let x = 2; x < L - 2 && !radarB; x++) for (let z = 1; z < W - 1 && !radarB; z++) if (hasCell(x, H - 1, z)) radarB = yd.add('radar', x, H, z, { range: load.radar });

  // ---- 6. 武器布置（必须坐落在甲板上、互不重叠）----
  const ammoFor = (type, params) => ({ [type]: Math.max(1, Math.round(defaultAmmo(type, params) * load.ammoMul)) });
  const zOrder = (width) => {
    const zc = Math.floor((W - width) / 2);
    const arr = [];
    for (let i = 0; i < W; i++) { const a = zc + i, b = zc - i; if (a + width <= W && !arr.includes(a)) arr.push(a); if (b >= 0 && !arr.includes(b)) arr.push(b); }
    return arr;
  };
  const tryDeck = (type, xPref, params, zPref, dir = 0) => {
    const s = blockDims(type, dir);
    const zs = zPref !== undefined ? [zPref].concat(zOrder(s[2])) : zOrder(s[2]);
    const xp = Math.max(1, Math.min(L - 1 - s[0], xPref));
    for (let off = 0; off < L; off++) {
      for (const sx of (off === 0 ? [xp] : [xp - off, xp + off])) {
        if (sx < 1 || sx + s[0] > L - 1) continue;
        for (const z of zs) {
          if (z < 0 || z + s[2] > W) continue;
          let support = true;
          for (let dx = 0; dx < s[0] && support; dx++) for (let dz = 0; dz < s[2] && support; dz++) if (!hasCell(sx + dx, H - 1, z + dz)) support = false;
          if (!support) continue;
          if (!sd.canPlace(type, sx, H, z, undefined, dir)) continue;
          const b = yd.add(type, sx, H, z, params, ammoFor(type, params), dir);
          if (b) return b;
        }
      }
    }
    return null;
  };
  const gunPrefs = [L - 3 - 2, 1, Math.floor(L * 0.24), Math.floor(L * 0.72), Math.floor(L * 0.42), Math.floor(L * 0.56)];
  let gi = 0;
  for (const g of load.guns) {
    for (let i = 0; i < g.n; i++) {
      const p = { caliber: g.cal };
      tryDeck('gun', gunPrefs[gi % gunPrefs.length], p, Math.floor((W - 2) / 2));
      gi++;
    }
  }
  for (let i = 0; i < load.vls.length; i++) {
    const cells = load.vls[i];
    const prefs = [bridgeX - 3, bridgeX + bridgeLen + 1, Math.floor(L * 0.2), Math.floor(L * 0.78), Math.floor(L * 0.6)];
    tryDeck('vls', prefs[i % prefs.length], { cells }, Math.floor((W - 2) / 2));
  }
  for (let i = 0; i < load.rockets; i++) {
    const prefs = [Math.floor(L * 0.2), Math.floor(L * 0.8), 2, L - 4];
    tryDeck('rocket', prefs[i % prefs.length], { tubes: Math.min(12, 4 + tier * 2) }, Math.floor((W - 2) / 2));
  }
  for (let i = 0; i < load.sam; i++) {
    const prefs = [Math.floor(L * 0.3), Math.floor(L * 0.72), Math.floor(L * 0.52), 3];
    tryDeck('sam', prefs[i % prefs.length], { tubes: 2 + (tier >= 5 ? 2 : tier >= 3 ? 1 : 0) }, Math.floor((W - 2) / 2));
  }
  const torpPorZ = [0, W - 1, 1, W - 2];
  let torpDone = 0;
  for (let i = 0; i < load.torps; i++) {
    const tp = { tubes: load.tubes };
    const b = tryDeck('torpedo', Math.floor(L * (0.42 + 0.1 * (i % 3))), tp, torpPorZ[torpDone % torpPorZ.length], 0);
    if (b) torpDone++;
  }
  const ciwsXs = [bridgeX - 1, bridgeX + bridgeLen + 1, Math.floor(L * 0.2), Math.floor(L * 0.82), 2, L - 4];
  const ciwsZs = [0, W - 2, 1, W - 3];
  for (let i = 0; i < load.ciws; i++) {
    const p = { radar: 44 };
    tryDeck('ciws', ciwsXs[i % ciwsXs.length], p, ciwsZs[i % ciwsZs.length]);
  }
  // 防空炮（射速快、大仰角、近炸空爆）：布置在舯部/舰桥两侧，避开主航线
  const aaXs = [bridgeX - 2, bridgeX + bridgeLen + 2, Math.floor(L * 0.16), Math.floor(L * 0.84), 2, L - 4];
  const aaZs = [1, W - 3, 0, W - 2, Math.floor((W - 2) / 2)];
  for (let i = 0; i < (load.aa || 0); i++) {
    tryDeck('aa', aaXs[i % aaXs.length], { caliber: 30 + tier * 4 + (arch === 'aa' ? 6 : 0) }, aaZs[i % aaZs.length]);
  }
  for (let i = 0; i < load.depth; i++) tryDeck('depth', 2 + i * 3, { count: 2 }, c);

  // ---- 7. 自检：浮力 / 干舷 / 稳性 —— 自动加压载、加宽浮力底 ----
  let st = fullStats(sd);
  let extraBottom = 0;
  const addBottomLayer = () => {
    const yb = st.minY - 1;
    for (let x = 0; x < L; x++) for (let z = zLo[x]; z <= zHi[x]; z++) yd.add('wood', x, yb, z);
    extraBottom++;
  };
  const addBallast = (n, x0) => {
    let placed = 0;
    const yb = st.minY;
    const zs = [Math.floor(W / 2), Math.floor(W / 2) - 1, Math.floor(W / 2) + 1];
    for (let r = 0; r < 8 && placed < n; r++) {
      for (const sx of r === 0 ? [0] : [-r, r]) {
        const x = x0 + sx;
        if (x < 1 || x > L - 2) continue;
        for (const z of zs) {
          if (z < 0 || z >= W) continue;
          const id = sd.occupied().get(x + ',' + yb + ',' + z);
          if (id === undefined) continue;
          const b = sd.blockById(id);
          if (!b || b.type !== 'wood') continue;
          sd.remove(b.id);
          if (yd.add('lead', x, yb, z)) { placed++; if (placed >= n) return placed; }
          else yd.add('wood', x, yb, z);
        }
      }
    }
    return placed;
  };
  // 浮力不足时，AI 先加一层浮力底；仍不够就减薄装甲带（重型→标准→轻型→船壳）；实在不行再加浮力底
  const softenArmor = () => {
    const down = { armor5: 'armor4', armor4: 'armor3', armor3: 'armor2', armor2: 'armor1', armor1: 'hull' };
    let changed = 0;
    for (const b of sd.blocks) {
      if (b.y <= H - 1 && down[b.type]) { b.type = down[b.type]; changed++; }
    }
    return changed;
  };
  for (let it = 0; it < 14; it++) {
    st = fullStats(sd);
    if (st.sunk || st.waterlineY > H - 1.2) {
      if (extraBottom < 2) { addBottomLayer(); continue; }
      if (softenArmor() > 0) continue;
      if (extraBottom < 5) { addBottomLayer(); continue; }
    }
    if (st.stability < 0.55 && st.waterlineY < H - 1.55) { if (addBallast(4, Math.floor(L / 2)) > 0) continue; }
    if (st.waterlineY < Math.min(2.05, H - 1.5)) { if (addBallast(2, Math.floor(L / 2)) > 0) continue; }
    break;
  }

  // ---- 8. 自检：航速 —— 调整涡轮功率与桨叶直径 ----
  const speedRange = { 1: [13.5, 17], 2: [13, 16.5], 3: [13, 16.5], 4: [11.5, 15], 5: [10, 13] };
  const archSpeedMul = { balanced: 1.0, artillery: 0.9, missile: 0.96, aa: 0.95, brawler: 1.06, torpedo: 1.1 };
  const targetSpeed = rr(speedRange[tier][0], speedRange[tier][1]) * archSpeedMul[arch];
  const minDia = Math.max(0.9, Math.round((load.dia - 0.2) * 10) / 10); // 收桨叶时的下限：保留足够的转向推力
  const tuneSpeed = () => {
    for (let it = 0; it < 6; it++) {
      st = fullStats(sd);
      if (!(st.speed > 0.5)) break;
      const ratio = targetSpeed / st.speed;
      if (ratio > 0.94 && ratio < 1.06) break;
      let changed = false;
      if (ratio > 1.06) {
        // 偏慢：先加涡轮功率，不够再加大桨叶
        for (const b of sd.blocks) {
          if (b.type !== 'turbine') continue;
          const p0 = b.params.power ?? 250;
          const p1 = Math.max(100, Math.min(600, Math.round(Math.min(600, p0 * ratio * ratio) / 5) * 5));
          if (p1 !== p0) { b.params.power = p1; changed = true; }
        }
        if (st.speed * 1.15 < targetSpeed) {
          for (const b of propBlocks) {
            const d0 = b.params.blades ?? 1;
            const d1 = Math.max(0.6, Math.min(2.0, Math.round(Math.min(2.0, d0 * Math.min(1.25, ratio)) * 10) / 10));
            if (d1 !== d0) { b.params.blades = d1; changed = true; }
          }
        }
      } else {
        // 偏快：优先降涡轮功率（保留桨叶以维持转向能力），仍偏快才收桨叶
        for (const b of sd.blocks) {
          if (b.type !== 'turbine') continue;
          const p0 = b.params.power ?? 250;
          const p1 = Math.max(100, Math.min(600, Math.round(Math.max(100, p0 * ratio * ratio) / 5) * 5));
          if (p1 !== p0) { b.params.power = p1; changed = true; }
        }
        if (!changed) {
          for (const b of propBlocks) {
            const d0 = b.params.blades ?? 1;
            const d1 = Math.max(minDia, Math.min(2.0, Math.round(Math.max(minDia, d0 * Math.max(0.75, ratio)) * 10) / 10));
            if (d1 !== d0) { b.params.blades = d1; changed = true; }
          }
        }
      }
      if (!changed) break;
    }
  };
  const addExtraProp = () => {
    // 转向不足：在船尾加装辅助螺旋桨
    const zs = [Math.floor((W - 3) / 2), 1, W - 4, 0, W - 3];
    for (const z of zs) {
      if (z < 0 || z + 3 > W) continue;
      for (const px of [-1, -2]) {
        const b = yd.add('propeller', px, 0, z, { blades: Math.round(load.dia * 10) / 10 }, undefined, 2);
        if (b) { propBlocks.push(b); return true; }
      }
    }
    return false;
  };
  tuneSpeed();
  for (let it = 0; it < 3; it++) {
    st = fullStats(sd);
    if (st.turnDeg >= 7.2) break;
    if (!addExtraProp()) break;
    tuneSpeed();
  }
  // 调完推进参数（重量略变）后再校核一次浮力
  st = fullStats(sd);
  for (let it = 0; it < 3; it++) {
    if ((st.sunk || st.waterlineY > H - 1.15) && extraBottom < 5) { addBottomLayer(); st = fullStats(sd); }
    else break;
  }

  const archName = DESIGN_ARCHETYPES[arch].name;
  sd.meta = {
    name: name || `${archName}${spec.name}`,
    tier, generated: true, aiDesigned: true, archetype: archName, archetypeId: arch, seed,
    hull: { L, W, H }, extraBottom, aa: load.aa || 0,
  };
  return sd;
}
