// 方块 / 武器 / 动力 / 船体性能数据

export const STEEL = 7.85; // t/m³
export const WATER = 1.025; // t/m³
export const TORPEDO_SPEED = 38; // 鱼雷水中航速 m/s（约 2.5 倍于主力舰航速）
export const TORPEDO_AIR_SPEED = 30; // 鱼雷管发射出膛速度（空中的水平初速）m/s
export const ROCKET_SPEED = 330; // 火箭弹初速 m/s（弹道平直，不需重力补偿，只需提前量）
// 舰炮初速 (m/s)：高初速平直弹道（76mm≈1022、127mm≈1103、203mm≈1225、406mm≈1550），无需重力补偿
// 注：弹道平直不补偿下坠；玩家自行预估提前量，AI 由火控解算提前量
export function gunMuzzleSpeed(cal) { return 900 + (cal ?? 127) * 1.6; }

// ===== 武器规格系统：导弹（垂发/防空导弹）与防空武器（防空炮/近防炮）各有轻型/标准/重型三种规格 =====
// ammoMul  单发弹药重量系数（据此计算弹药重量）
// dmgMul   单发伤害系数；blastMul 爆炸杀伤半径系数；speedMul 弹速系数（防空炮为炮口初速）；rateMul 射速系数
// turnMul  导弹转向系数；rangeMul 射程系数
// vuln     被拦截系数：敌方拦截判定的概率倍率（<1 更难被拦截 → 突防率更高；>1 更易被拦截）
// pk       单座该武器对一枚“标准来袭弹”的一次拦截判定成功率（0~1；同座武器对同一目标只判定一次）
export const SPEC_KEYS = ['light', 'std', 'heavy'];
export const SPEC_LABELS = { light: '轻型', std: '标准', heavy: '重型' };
export const SPEC_TABLE = {
  vls: {
    light: { ammoMul: 0.62, dmgMul: 0.78, blastMul: 0.82, speedMul: 1.15, turnMul: 1.20, rangeMul: 0.92, vuln: 0.88 },
    std:   { ammoMul: 1.00, dmgMul: 1.00, blastMul: 1.00, speedMul: 1.00, turnMul: 1.00, rangeMul: 1.00, vuln: 1.00 },
    heavy: { ammoMul: 1.55, dmgMul: 1.40, blastMul: 1.20, speedMul: 0.88, turnMul: 0.82, rangeMul: 1.05, vuln: 1.12 },
  },
  sam: {
    light: { ammoMul: 0.62, dmgMul: 0.80, blastMul: 0.86, speedMul: 1.12, turnMul: 1.15, rangeMul: 0.90, vuln: 0.88, pk: 0.62 },
    std:   { ammoMul: 1.00, dmgMul: 1.00, blastMul: 1.00, speedMul: 1.00, turnMul: 1.00, rangeMul: 1.00, vuln: 1.00, pk: 0.76 },
    heavy: { ammoMul: 1.55, dmgMul: 1.30, blastMul: 1.15, speedMul: 0.90, turnMul: 0.85, rangeMul: 1.05, vuln: 1.12, pk: 0.86 },
  },
  aa: {
    light: { ammoMul: 0.70, dmgMul: 0.85, blastMul: 0.92, speedMul: 1.06, rateMul: 1.12, rangeMul: 0.94, pk: 0.60 },
    std:   { ammoMul: 1.00, dmgMul: 1.00, blastMul: 1.00, speedMul: 1.00, rateMul: 1.00, rangeMul: 1.00, pk: 0.74 },
    heavy: { ammoMul: 1.50, dmgMul: 1.20, blastMul: 1.10, speedMul: 0.95, rateMul: 0.90, rangeMul: 1.06, pk: 0.84 },
  },
  ciws: {
    // 单座近防炮对来袭导弹的拦截率已下调（标准 45%，原 80%），要靠多座同型/多层防空一起工作才堆得起来
    light: { ammoMul: 0.70, dmgMul: 0.85, speedMul: 1.05, rateMul: 1.10, pk: 0.34 },
    std:   { ammoMul: 1.00, dmgMul: 1.00, speedMul: 1.00, rateMul: 1.00, pk: 0.45 },
    heavy: { ammoMul: 1.50, dmgMul: 1.18, speedMul: 0.96, rateMul: 0.92, pk: 0.56 },
  },
};
export function hasSpec(type) { return !!SPEC_TABLE[type]; }
export function specOf(type, P) {
  const tb = SPEC_TABLE[type];
  if (!tb) return null;
  return tb[P && P.spec] || tb.std;
}
export function specLabel(type, P) {
  const tb = SPEC_TABLE[type];
  if (!tb) return '';
  return SPEC_LABELS[P && tb[P.spec] ? P.spec : 'std'];
}
// 单座实际拦截成功率 = 该防空武器规格的 pk × 来袭弹的被拦截系数 vuln（限制在 2%~97%）
export function interceptChance(type, P, incomingVuln = 1) {
  const sp = specOf(type, P);
  if (!sp || sp.pk == null) return 0;
  return Math.max(0.02, Math.min(0.97, sp.pk * (incomingVuln || 1)));
}
// 多座同类型防空系统联合拦截：各座都是一次独立的拦截机会，
// 综合成功率 = 1 - Π(1 - pk_i)（多门近防炮 / 防空导弹 / 防空炮一起工作会明显增强，整体限制在 2%~97%）
export function combinedInterceptChance(type, paramsList, incomingVuln = 1) {
  if (!paramsList || !paramsList.length) return 0;
  let miss = 1, any = false;
  for (const P of paramsList) {
    const sp = specOf(type, P);
    if (!sp || sp.pk == null) continue;
    any = true;
    const p = Math.max(0.02, Math.min(0.97, sp.pk * (incomingVuln || 1)));
    miss *= (1 - p);
  }
  if (!any) return 0;
  return Math.max(0.02, Math.min(0.97, 1 - miss));
}

// 反应堆：100% 输出时的推进功率（MW），输出 % 线性缩放（60%→96MW，100%→160MW，160%→256MW）
export const REACTOR_BASE_MW = 160;
export function reactorOutputFactor(P) {
  const o = P?.output ?? 100;
  return Math.max(0.2, Math.min(2, o / 100));
}
export function reactorPowerMW(P) { return REACTOR_BASE_MW * reactorOutputFactor(P); }

// 规格选择参数的统一定义（写入 TT[type].params）
function specParam(label) {
  return { key: 'spec', label, type: 'choice', def: 'std', choices: [{ value: 'light', label: '轻型' }, { value: 'std', label: '标准' }, { value: 'heavy', label: '重型' }] };
}

// 方块类别: structure 结构, weapon 武器, power 动力
export const TT = {
  // ===== 结构（1×1×1）=====
  armor1: { name: '轻型装甲板', cat: 'structure', color: 0x9fb0c0, density: 0.9, strength: 50, desc: '重量轻，适合上层建筑' },
  armor2: { name: '标准装甲板', cat: 'structure', color: 0x7f8c9a, density: 1.4, strength: 120, desc: '均衡防护' },
  armor3: { name: '重型装甲板', cat: 'structure', color: 0x5f6b78, density: 2.1, strength: 230, desc: '重而耐打，压低吃水' },
  armor4: { name: '复合装甲板', cat: 'structure', color: 0x4d5c73, density: 2.9, strength: 340, desc: '超高强度，非常重' },
  armor5: { name: '反应装甲板', cat: 'structure', color: 0x8a7a44, density: 3.4, strength: 380, desc: '最强防护，抗爆优秀' },
  hull: { name: '船壳板', cat: 'structure', color: 0x74808f, density: 0.4, strength: 90, desc: '低密度船壳，承担浮力' },
  wood: { name: '木质结构', cat: 'structure', color: 0xb08d60, density: 0.3, strength: 40, desc: '最轻的结构块' },
  light: { name: '轻质舱室', cat: 'structure', color: 0xe2e6ea, density: 0.1, strength: 35, desc: '超轻，适合压舱' },
  steel: { name: '钢构块', cat: 'structure', color: 0x6a737d, density: 4.5, strength: 180, desc: '实心钢块，可作压舱' },
  lead: { name: '压舱配重', cat: 'structure', color: 0x3f3f46, density: 11.36, strength: 100, desc: '铅块，重心极低' },
  deck: { name: '甲板块', cat: 'structure', color: 0xc9b88a, density: 0.35, strength: 60, desc: '轻质甲板' },
  glass: { name: '装甲玻璃', cat: 'structure', color: 0x9fd8ff, density: 0.5, strength: 28, desc: '观测窗' },
  frame: { name: '框架格', cat: 'structure', color: 0xe8b400, density: 0.3, strength: 55, desc: '黄色桁架' },

  // ===== 武器 =====
  torpedo: { name: '鱼雷管', cat: 'weapon', color: 0x3a6ea5, density: 1.4, strength: 70, size: [2, 1, 1], desc: '安装时可选朝向（船首/船尾/左舷/右舷），装好后固定不可转动；鱼雷入水后以 38 m/s 直线高速航行', fixed: true, orientable: true,
    params: [{ key: 'tubes', label: '管数', min: 1, max: 4, def: 2, weight: 2.2, unit: '管' }] },
  gun: { name: '舰炮', cat: 'weapon', color: 0x4a5a4a, density: 1.6, strength: 110, size: [2, 2, 2], rotary: true, desc: '炮塔可360°旋转，沿鼠标瞄准',
    params: [{ key: 'caliber', label: '口径 mm', min: 76, max: 406, step: 1, def: 127, weight: 0, unit: 'mm' }] },
  ciws: { name: '近防炮', cat: 'weapon', color: 0x476a8c, density: 1.4, strength: 80, size: [1, 2, 2], desc: '自动开机拦截近距来袭弹药，弹药极少。单座对导弹拦截率有限（标准约 45%），多座近防炮一起工作会叠加提高拦截率（1-∏(1-pk)）；可选轻型/标准/重型三种弹药规格：轻型弹轻、射速高但单座拦截成功率较低；重型弹重、射速略低但拦截成功率与伤害更高（拦截并非必中，未拦下的来袭弹会突防命中）', fixed: true,
    params: [specParam('弹药规格'), { key: 'radar', label: '拦截锁定半径', min: 20, max: 80, def: 42, weight: 0, unit: 'm' }] },
  vls: { name: '导弹垂发井阵', cat: 'weapon', color: 0x5a4a6a, density: 1.2, strength: 75, size: [2, 1, 2], desc: '垂直发射，可攻击雷达上任意目标。可选轻型/标准/重型三种导弹规格：轻型弹轻、飞得快且更难被拦截（突防率高）但战斗部小；重型弹重、战斗部大但更慢且更容易被拦截，弹药重量随规格变化',
    params: [specParam('导弹规格'), { key: 'cells', label: '垂发单元', min: 1, max: 8, def: 4, weight: 0.8, unit: '格' }] },
  radar: { name: '雷达', cat: 'weapon', color: 0xc05a3a, density: 0.6, strength: 45, size: [1, 3, 1], desc: '探测范围内的敌船与弹药（不参与操控）',
    params: [{ key: 'range', label: '探测半径', min: 150, max: 1800, step: 10, def: 900, weight: 0.002, unit: 'm' }] },
  sam: { name: '防空导弹架', cat: 'weapon', color: 0x7aa35e, density: 1.0, strength: 60, size: [2, 1, 2], desc: '倾斜发射，可锁定空中与水面目标，也可自动拦截来袭导弹；多座防空导弹架一起工作会叠加提高拦截率（1-∏(1-pk)）。可选轻型/标准/重型三种导弹规格：轻型弹轻、弹速快、拦截射程近且单发拦截率较低；重型弹重、战斗部大、单发拦截率更高但更慢更易被敌方拦截，弹药重量随规格变化', fixed: true,
    params: [specParam('导弹规格'), { key: 'tubes', label: '发射管', min: 1, max: 4, def: 2, weight: 1.5, unit: '管' }] },
  rocket: { name: '火箭炮塔', cat: 'weapon', color: 0x9a4a2a, density: 1.1, strength: 65, size: [2, 2, 2], rotary: true, desc: '旋转发射架，无制导火箭弹，适合近战洗甲板',
    params: [{ key: 'tubes', label: '管数', min: 2, max: 12, step: 2, def: 4, weight: 1.0, unit: '管' }] },
  depth: { name: '深水炸弹投掷器', cat: 'weapon', color: 0x54606e, density: 1.2, strength: 70, size: [1, 1, 1], desc: '向船尾/侧面投掷，入水后延时爆炸',
    params: [{ key: 'count', label: '载弹', min: 1, max: 8, def: 2, weight: 2.5, unit: '枚' }] },
  aa: { name: '防空炮', cat: 'weapon', color: 0x4f7a5c, density: 1.3, strength: 85, size: [1, 2, 2], rotary: true, desc: '射速快、仰角大（可打到天顶），发射近炸引信炮弹在目标附近空爆并留下浓密硝烟；多座防空炮一起工作会叠加提高拦截率（1-∏(1-pk)）；专职对空/反导，对舰体只能刮伤轻甲（反舰请用舰炮/鱼雷/导弹），自动火控只在近距离自卫时对海开火；可自动对空/对海，也可由玩家手动操控。可选轻型/标准/重型三种弹药规格：轻型弹轻、初速与射速高但单发拦截成功率较低；重型弹重、单发拦截成功率与爆炸威力更高但射速略低',
    params: [specParam('弹药规格'), { key: 'caliber', label: '口径 mm', min: 30, max: 76, step: 1, def: 40, weight: 0.017, unit: 'mm' }] },
  // ===== 航空弹药（舰载机视为“弹药”：每块=1架次储备，每次放飞都会在升降平台上刷新一架）=====
  fighter: { name: '舰载战斗机', cat: 'ammo', color: 0x6f8fb0, density: 2.2, strength: 55, size: [2, 1, 2], desc: '虚拟舰载机（航空弹药）：方块只是弹药储备，每块储备 1 架次，不占甲板、不显示实体战机。使用时（玩家登机/AI 放飞）才在「战斗机升降平台」上生成并按住 W 加速滑跑；不预算甲板净空——甲板够长就自然起飞，不够长或被挡住就冲出甲板/撞毁。降落到甲板需「阻拦索」钩停，回收后重新变为储备；被击落/坠毁后等待补充。可自动执行任务，也可玩家第三人称追尾视角手动驾驶；能投弹、机枪扫射，撞上敌舰也会造成伤害',
    params: [
      { key: 'bombs', label: '炸弹挂载', min: 0, max: 6, def: 3, weight: 0.32, unit: '枚' },
      { key: 'belt', label: '机枪备弹', min: 100, max: 800, step: 50, def: 400, weight: 0, unit: '发' },
    ] },

  // ===== 航空（航母设备）=====
  elevator: { name: '战斗机升降平台', cat: 'aviation', color: 0x7c8794, density: 1.6, strength: 130, size: [3, 1, 3], desc: '起飞起点，高度恰好 1 格：必须与甲板同处一层、顶面与甲板齐平。在船坞里点到甲板顶面时会自动下沉嵌入甲板层（替换该格甲板方块）。战机在平台上方生成后按住 W 加速滑跑：甲板够长就自然起飞，不够长或被挡住就直接冲出甲板/撞上障碍；无需事先计算净空', fixed: true },
  arrestor: { name: '阻拦索', cat: 'aviation', color: 0x3a4552, density: 1.2, strength: 90, size: [1, 1, 3], desc: '横跨飞行甲板的阻拦索：降落的战斗机钩住后减速停下。与甲板同层齐平安装（点到甲板顶面时自动嵌入甲板层），装在平台侧后方；没有阻拦索战机无法降落', fixed: true },

  // ===== 动力 =====
  propeller: { name: '螺旋桨', cat: 'power', color: 0xb87333, density: 2.4, strength: 90, size: [1, 1, 3], desc: '安装时可选朝向（默认朝船尾），装好后固定不可转；必须完全浸没在水下才有动力（桨叶露出水面即停转、无推力，船体倾斜把它抬出水面也会失效）；朝船尾推进效率最高，越靠近船尾推力越大；螺旋桨由涡轮机驱动：所有推进器的有效推力总和受舰内动力系统上限约束（辅助动力 + 涡轮总功率 × 7），堆叠超过上限的螺旋桨不会提高最高速度', fixed: true, orientable: true,
    params: [{ key: 'blades', label: '桨叶直径', min: 0.6, max: 2.0, step: 0.1, def: 1.0, weight: 7.5, unit: 'm' }] },
  turbine: { name: '涡轮机', cat: 'power', color: 0x6b4a3a, density: 1.6, strength: 80, size: [3, 2, 2], desc: '安装时可选朝向（默认朝船尾喷水），装好后固定不可转；需要浸没在水中；为全舰推进系统提供功率上限（每 1 MW 最多支持 7 单位推力）：螺旋桨再多也受总功率封顶，提升功率才能提升最高速度', fixed: true, orientable: true,
    params: [{ key: 'power', label: '功率', min: 100, max: 600, step: 10, def: 250, weight: 0.009, unit: 'MW' }] },
  boiler: { name: '蒸汽锅炉', cat: 'power', color: 0x8a5a4a, density: 1.8, strength: 65, size: [2, 2, 2], desc: '为舰炮提供射程加成（每座锅炉 +5%）',
    params: [{ key: 'efficiency', label: '效率', min: 80, max: 140, step: 5, def: 100, weight: 0.03, unit: '%' }] },
  reactor: { name: '反应堆', cat: 'power', color: 0x3aa66b, density: 2.2, strength: 55, size: [2, 2, 2], desc: '核反应堆：为全舰推进系统提供功率（100% 输出 = 160 MW 动力上限，随输出 % 线性变化，与涡轮机功率一起决定螺旋桨推力上限），同时为每座 +3%（按输出 % 计）导弹飞行速度与垂发导弹射程加成；被击毁时会殉爆并失去这部分功率与加成',
    params: [{ key: 'output', label: '输出', min: 60, max: 160, step: 5, def: 100, weight: 0.02, unit: '%' }] },
  pump: { name: '排水泵', cat: 'power', color: 0x4a8ab0, density: 0.9, strength: 40, size: [1, 1, 1], desc: '持续排出进入的积水，减少进水增重',
    params: [{ key: 'rate', label: '排水量', min: 1, max: 8, def: 3, weight: 0.6, unit: 't/s' }] },
};

export const TYPE_KEYS = Object.keys(TT);
export const STRUCTURE_KEYS = TYPE_KEYS.filter(k => TT[k].cat === 'structure');
export const WEAPON_KEYS = TYPE_KEYS.filter(k => TT[k].cat === 'weapon');
export const POWER_KEYS = TYPE_KEYS.filter(k => TT[k].cat === 'power');
// 航空分页：升降平台/阻拦索 + 舰载机（虚拟舰载机按弹药逻辑参与自动开火/武器栏，但不单独设分页）
export const AVIATION_KEYS = TYPE_KEYS.filter(k => TT[k].cat === 'aviation' || TT[k].cat === 'ammo');
export const AMMO_KEYS = TYPE_KEYS.filter(k => TT[k].cat === 'ammo');
// 武器类（含航空弹药）：需要初始化弹药量、参与武器栏/设计/统计的方块
export function isWeaponLike(type) { const c = TT[type] && TT[type].cat; return c === 'weapon' || c === 'ammo'; }

export function defaultParams(type) {
  const t = TT[type];
  if (!t.params) return {};
  const o = {};
  for (const p of t.params) o[p.key] = p.def;
  return o;
}

// 方块的附加重量（由参数决定，例如炮管口径、桨叶直径）
export function paramExtraWeight(type, P, W) {
  const t = TT[type];
  if (!t.params) return 0;
  let w = 0;
  for (const p of t.params) {
    if (!p.weight) continue;
    const v = P ? (P[p.key] ?? p.def) : p.def;
    w += (v - p.min) * p.weight;
  }
  if (type === 'gun') {
    // 口径立方关系：大口径重得多
    const c = (P ? P.caliber : 127) / 100;
    w += c * c * c * 0.9;
  }
  if (type === 'torpedo') {
    // 发射管每管配 2 枚后向备用鱼雷，单枚 1.2t
    // 重量在 params 已包含基础，额外的是备用雷
    w += 0;
  }
  return Math.max(0, w);
}

// 各类型武器单发弹药重量 (吨)
export function ammoWeight(type, P) {
  let w;
  switch (type) {
    case 'torpedo': w = 1.25; break;
    case 'gun': w = 0.025 + Math.pow((P?.caliber ?? 127) / 100, 3) * 0.025; break;
    case 'ciws': w = 0.004; break;
    case 'vls': w = 1.5; break;
    case 'sam': w = 0.6; break;
    case 'rocket': w = 0.05; break;
    case 'depth': w = 0.35; break;
    case 'aa': w = 0.012; break;
    case 'fighter': w = 0.004; break;
    default: return 0;
  }
  const sp = specOf(type, P);
  if (sp && sp.ammoMul) w *= sp.ammoMul;
  return w;
}

export function ammoName(type) {
  switch (type) {
    case 'torpedo': return '鱼雷';
    case 'gun': return '炮弹';
    case 'ciws': return '拦截弹';
    case 'vls': return '导弹';
    case 'sam': return '防空弹';
    case 'rocket': return '火箭弹';
    case 'depth': return '深弹';
    case 'aa': return '防空弹';
    case 'fighter': return '机枪弹';
    default: return '弹药';
  }
}

export function blockSize(type) {
  return TT[type].size || [1, 1, 1];
}

// ===== 安装朝向 =====
// dir: 0 = 船首 (+X)，1 = 右舷 (+Z)，2 = 船尾 (-X)，3 = 左舷 (-Z)
// 朝向只表示方块“装好后的固定方向”，战斗中被击中也不会改变；
// 只有 orientable 的方块（鱼雷管、螺旋桨、涡轮机）可以在建造时由玩家选择朝向，装好后不能在战场上转动。
export const DIR_NAMES = ['船首 (+X)', '右舷 (+Z)', '船尾 (-X)', '左舷 (-Z)'];
export const DIR_SHORT = ['船首', '右舷', '船尾', '左舷'];
export function normDir(dir) { return ((Math.round(dir || 0) % 4) + 4) % 4; }
export function isOrientable(type) { const t = TT[type]; return !!(t && t.orientable); }
// 新放置方块的默认安装朝向：螺旋桨/涡轮机默认喷口/桨叶朝船尾(-X)
export function defaultDir(type) { return (type === 'propeller' || type === 'turbine') ? 2 : 0; }
// 方块按朝向旋转后的占地尺寸 [长x, 高y, 宽z]
export function blockDims(type, dir = 0) {
  const s = blockSize(type);
  if (!isOrientable(type)) return [s[0], s[1], s[2]];
  return (normDir(dir) & 1) ? [s[2], s[1], s[0]] : [s[0], s[1], s[2]];
}
// 方块朝向在世界/船体局部坐标中的单位向量
export function blockDirVec(dir) {
  const d = normDir(dir);
  return d === 0 ? [1, 0, 0] : d === 1 ? [0, 0, 1] : d === 2 ? [-1, 0, 0] : [0, 0, -1];
}
// 模型绕 Y 轴的旋转角（模型默认朝 +X）
export function blockModelRotY(dir) { return -normDir(dir) * Math.PI / 2; }
// 把模型局部向量按方块朝向旋转（与 rotation.y = blockModelRotY 一致）
export function rotDirVec(v, dir) {
  switch (normDir(dir)) {
    case 1: return [v[2], v[1], -v[0]];
    case 2: return [-v[0], v[1], -v[2]];
    case 3: return [-v[2], v[1], v[0]];
    default: return [v[0], v[1], v[2]];
  }
}

export function blockBaseWeight(type, P) {
  const t = TT[type];
  const s = blockSize(type);
  return s[0] * s[1] * s[2] * t.density + paramExtraWeight(type, P);
}

export function blockWeight(type, P) {
  return blockBaseWeight(type, P);
}

// 方块颜色（按类型与参数可以微调）
export function blockColor(type) {
  return TT[type].color;
}

// 各武器默认弹药容量（按方块参数）
export function defaultAmmo(type, P) {
  switch (type) {
    case 'torpedo': return (P?.tubes ?? 2) * 2;
    case 'gun': return 60;
    case 'ciws': return 40;
    case 'vls': return (P?.cells ?? 4) * 3;
    case 'sam': return (P?.tubes ?? 2) * 3;
    case 'rocket': return (P?.tubes ?? 4) * 12;
    case 'depth': return (P?.count ?? 2) * 3;
    case 'aa': return 240;
    case 'fighter': return P?.belt ?? 400;
    default: return 0;
  }
}

// 武器发射方向类型
// 'fixed'   = 安装时确定朝向（鱼雷管：建造时可旋转，装好后固定，战斗中不可转动）
// 'front'/'back' = 固定朝船首/船尾（不可选）；'rotary' = 炮塔可 360° 旋转；'none' = 无方向
export function blockFacing(type) {
  if (type === 'propeller' || type === 'turbine') return 'back';
  if (type === 'torpedo') return 'fixed';
  if (type === 'sam') return 'front';
  if (type === 'gun' || type === 'rocket' || type === 'aa') return 'rotary'; // 360 旋转
  if (type === 'ciws') return 'rotary';
  if (type === 'depth') return 'back';
  if (type === 'fighter') return 'none';
  return 'none';
}

// 武器射速 (发/分钟)
export function fireRate(type, P) {
  switch (type) {
    case 'gun': return Math.max(8, 46 - (P?.caliber ?? 127) / 8);
    case 'ciws': return Math.round(1500 * (specOf('ciws', P)?.rateMul ?? 1));
    case 'rocket': return 60; // 全架齐射循环
    case 'torpedo': return 12;
    case 'vls': return 5;
    case 'sam': return 20;
    case 'depth': return 8;
    case 'aa': return Math.round(320 * (specOf('aa', P)?.rateMul ?? 1));
    case 'fighter': return 900;
    default: return 0;
  }
}

// 方块强度：按参数微调
export function blockStrength(type, P) {
  const t = TT[type];
  let s = t.strength;
  if (type === 'gun') s += ((P?.caliber ?? 127) - 76) * 0.6;
  if (type === 'propeller') s += ((P?.blades ?? 1) - 0.6) * 60;
  if (type === 'turbine') s += ((P?.power ?? 250) - 100) * 0.12;
  if (type === 'aa') s += ((P?.caliber ?? 40) - 30) * 0.5;
  return s;
}

export function blockDesc(type, P, W) {
  const t = TT[type];
  const s = blockSize(type);
  return `${s[0]}×${s[1]}×${s[2]} 格 · 重量 ${W.toFixed(2)} t · 强度 ${Math.round(blockStrength(type, P))}`;
}

export function sizeOf(type) { return blockSize(type); }

// 方块在世界中的半尺寸（1 格 = 1 单位）
export function halfSize(type) {
  const s = blockSize(type);
  return [s[0] / 2, s[1] / 2, s[2] / 2];
}

// 方块受击时的破坏阈值（单发弹药伤害与方块强度比较）
export function damageOf(type, P) {
  let d;
  switch (type) {
    case 'gun': {
      // 舰炮：单发即可击穿标准装甲（120 强度），大口径可一炮打穿重型装甲并连带毁伤周边
      const c = (P?.caliber ?? 127);
      d = 135 + (c - 76) * 1.8; break;
    }
    case 'torpedo': d = 1600; break;
    case 'vls': d = 1150; break;
    case 'sam': d = 520; break;
    case 'rocket': d = 62; break;
    case 'depth': d = 1300; break;
    case 'ciws': d = 8; break;
    case 'aa': d = 26 + ((P?.caliber ?? 40) - 30) * 0.55; break;
    case 'fighter': d = 16; break;
    default: d = 10;
  }
  const sp = specOf(type, P);
  return (sp && sp.dmgMul) ? d * sp.dmgMul : d;
}

// 弹药命中后的爆炸杀伤半径（米，1 格 = 1 米）；0 表示只损伤命中点单个方块
export function blastOf(type, P) {
  let r;
  switch (type) {
    case 'gun': r = Math.min(3.4, 1.1 + (P?.caliber ?? 127) / 180); break;
    case 'torpedo': r = 3.1; break;
    case 'vls': r = 2.7; break;
    case 'sam': r = 2.0; break;
    case 'rocket': r = 1.15; break;
    case 'depth': r = 3.9; break;
    case 'aa': r = 2.6 + ((P?.caliber ?? 40) - 30) * 0.02; break;
    case 'fighter': r = 0; break;
    default: r = 0;
  }
  const sp = specOf(type, P);
  return (sp && sp.blastMul) ? r * sp.blastMul : r;
}

// 爆炸伤害随距离的衰减比例：边缘处仍保留 (1 - k) 的伤害
export function blastFalloff(type) {
  switch (type) {
    case 'gun': return 0.5;
    case 'torpedo': return 0.55;
    case 'vls': return 0.55;
    case 'sam': return 0.6;
    case 'rocket': return 0.75;
    case 'depth': return 0.5;
    case 'aa': return 0.6;
    default: return 0.7;
  }
}

// 武器射程（米）
export function rangeOf(type, P) {
  let r;
  switch (type) {
    case 'gun': r = 1500 + ((P?.caliber ?? 127) - 76) * 5.0; break;
    case 'torpedo': r = 850; break;
    case 'vls': r = 2000; break;
    case 'sam': r = 1100; break;
    case 'rocket': r = 760; break;
    case 'depth': r = 0; break;
    case 'ciws': r = P?.radar ?? 42; break;
    case 'aa': r = 720 + ((P?.caliber ?? 40) - 30) * 4.0; break;
    case 'fighter': r = 1600; break;
    default: return 0;
  }
  const sp = specOf(type, P);
  if (sp && sp.rangeMul) r *= sp.rangeMul;
  return r;
}

// 速度、转向、射速等用于展示
export function weaponInfo(type, P) {
  const t = TT[type];
  const out = {
    name: t.name,
    desc: t.desc,
    range: rangeOf(type, P),
    rate: fireRate(type, P),
    damage: damageOf(type, P),
    ammo: defaultAmmo(type, P),
    ammoName: ammoName(type),
    facing: blockFacing(type),
  };
  return out;
}
