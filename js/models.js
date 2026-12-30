// 方块 3D 模型构建（局部原点=方块中心；x=长度 前为+，y=高，z=宽）
import * as THREE from '../lib/three.module.js';
import { TT, blockSize } from './data.js?v=0.1.3';

function mat(color, opts = {}) {
  // rough/metal 是本项目的简写参数，不能原样传给 THREE（它认的是 roughness/metalness）
  const { rough, metal, ...rest } = opts;
  return new THREE.MeshStandardMaterial({ color, roughness: rough ?? 0.78, metalness: metal ?? 0.25, ...rest });
}
const dark = () => mat(0x2a2f36, { metal: 0.6, rough: 0.5 });
const shared = new Map();
function sharedMat(key, fn) { if (!shared.has(key)) shared.set(key, fn()); return shared.get(key); }
const sharedGeoMap = new Map();
function sharedGeo(key) {
  if (!sharedGeoMap.has(key)) {
    if (key === 'cube') sharedGeoMap.set(key, new THREE.BoxGeometry(0.99, 0.99, 0.99));
    else if (key === 'edge') sharedGeoMap.set(key, new THREE.EdgesGeometry(new THREE.BoxGeometry(0.995, 0.995, 0.995)));
  }
  return sharedGeoMap.get(key);
}

function gunBarrel(cal, len, matBarrel, matMuzzle) {
  const g = new THREE.Group();
  const r = 0.075 + (cal - 76) / 406 * 0.17;
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.78, r, len, 12), matBarrel);
  barrel.rotation.z = -Math.PI / 2;
  barrel.position.x = len / 2;
  g.add(barrel);
  const brake = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.4, r * 1.4, 0.28, 12), matMuzzle);
  brake.rotation.z = -Math.PI / 2;
  brake.position.x = len - 0.1;
  g.add(brake);
  return g;
}

export function buildBlock(type, params = {}) {
  const t = TT[type];
  const s = blockSize(type);
  const W = s[0], H = s[1], D = s[2];
  const g = new THREE.Group();
  const meta = { type };
  const add = (geo, m, x = 0, y = 0, z = 0) => { const mesh = new THREE.Mesh(geo, m); mesh.position.set(x, y, z); g.add(mesh); return mesh; };
  const box = (w, h, d, m, x = 0, y = 0, z = 0) => add(new THREE.BoxGeometry(w, h, d), m, x, y, z);

  switch (type) {
    case 'armor1': case 'armor2': case 'armor3': case 'armor4': case 'armor5':
    case 'hull': case 'steel': case 'lead': case 'deck': case 'wood': case 'light': case 'glass': {
      // 共享几何与材质（大量结构方块时节省显存）
      add(sharedGeo('cube'), sharedMat('struct_' + type, () => mat(t.color, { roughness: type === 'glass' ? 0.08 : 0.8, metalness: type === 'glass' ? 0.6 : 0.28, transparent: type === 'glass', opacity: type === 'glass' ? 0.55 : 1 })));
      const edge = new THREE.LineSegments(sharedGeo('edge'), sharedMat('edge', () => new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.28 })));
      g.add(edge);
      if (type === 'deck' || type === 'wood') {
        const tm = sharedMat('lineseam', () => mat(0x000000, { transparent: true, opacity: 0.22 }));
        for (let i = -1; i <= 1; i++) box(0.86, 0.02, 0.035, tm, 0, 0.5, i * 0.28);
      } else if (type === 'lead' || type === 'steel') {
        const tm = sharedMat('rivets', () => mat(0xffffff, { transparent: true, opacity: 0.18 }));
        for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) box(0.16, 0.02, 0.16, tm, (i - 0.5) * 0.5, 0.5, (j - 0.5) * 0.5);
      } else if (type === 'armor4' || type === 'armor5') {
        const tm = sharedMat('bolt2', () => mat(0x222222, { transparent: true, opacity: 0.3 }));
        box(0.5, 0.04, 0.5, tm, 0, 0.5, 0); box(0.5, 0.04, 0.5, tm, 0, -0.5, 0);
      }
      break;
    }
    case 'frame': {
      const m = mat(t.color, { metal: 0.5, rough: 0.45 });
      for (const [dx, dz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) box(0.14, 1, 0.14, m, dx * 0.43, 0, dz * 0.43);
      for (const yy of [-0.43, 0.43]) {
        box(1, 0.14, 0.14, m, 0, yy, -0.43); box(1, 0.14, 0.14, m, 0, yy, 0.43);
        box(0.14, 0.14, 1, m, -0.43, yy, 0); box(0.14, 0.14, 1, m, 0.43, yy, 0);
      }
      break;
    }
    case 'torpedo': {
      // 2×1×1，管口朝 +X（前）
      const bodyM = mat(t.color, { metal: 0.55, rough: 0.45 });
      box(W - 0.25, 0.8, 0.96, bodyM, -0.05, 0, 0);
      const tubeM = mat(0x2c3a4a, { metal: 0.7, rough: 0.3 });
      const n = Math.min(4, params.tubes ?? 2);
      meta.tubes = [];
      for (let i = 0; i < n; i++) {
        const z = n <= 2 ? (i === 0 ? -0.24 : 0.24) : (-0.36 + i * 0.24);
        const tube = add(new THREE.CylinderGeometry(0.15, 0.15, W - 0.06, 12), tubeM, 0.02, 0.0, z);
        tube.rotation.z = Math.PI / 2;
        const cap = add(new THREE.CylinderGeometry(0.18, 0.18, 0.1, 12), mat(0x88aacc, { metal: 0.5 }), W / 2 - 0.06, 0, z);
        cap.rotation.z = Math.PI / 2;
        meta.tubes.push(new THREE.Vector3(W / 2 + 0.1, 0, z));
      }
      meta.muzzle = new THREE.Vector3(W / 2 + 0.1, 0, 0);
      break;
    }
    case 'gun': {
      // 2×2×2：底座 + 可旋转炮塔（局部 +X 为炮口方向）
      const baseM = mat(0x3d4750, { metal: 0.6, rough: 0.45 });
      add(new THREE.CylinderGeometry(0.88, 0.98, 0.45, 20), baseM, 0, -H / 2 + 0.225, 0);
      const tur = new THREE.Group();
      tur.position.set(0, -H / 2 + 0.62, 0);
      g.add(tur);
      const housingM = mat(t.color, { metal: 0.5, rough: 0.45 });
      const housing = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.72, 1.12), housingM); housing.position.y = 0.36; tur.add(housing);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.18, 0.8), mat(0x39443d, { metal: 0.5 })); roof.position.y = 0.8; tur.add(roof);
      const pivot = new THREE.Group(); pivot.position.set(0.9, 0.42, 0); tur.add(pivot);
      const cal = params.caliber ?? 127;
      const len = 0.9 + cal / 406 * 2.8;
      const barrel = gunBarrel(cal, len, mat(0x2f3a33, { metal: 0.7, rough: 0.35 }), dark());
      pivot.add(barrel);
      const mantlet = add(new THREE.CylinderGeometry(0.3, 0.3, 0.5, 12), mat(0x2f3a33, { metal: 0.6 }), 0.6, 0.42, 0);
      mantlet.rotation.x = Math.PI / 2; tur.remove(mantlet); tur.add(mantlet); mantlet.position.set(0.68, 0.42, 0);
      meta.turret = tur; meta.pivot = pivot; meta.barrelLen = len;
      meta.rotary = true; meta.traverse = 2.4; meta.elevRange = [-0.16, 1.0];
      meta.muzzle = new THREE.Vector3(0.9 + len, 0.42, 0); // turret 局部
      break;
    }
    case 'ciws': {
      // 1×2×2：近防炮（贴近现实的密集阵/1130 近防系统造型）——底座 + 旋转炮塔 + 白色雷达罩 + 侧置弹鼓 + 6 管加特林
      const white = mat(0xe9edf2, { metal: 0.25, rough: 0.32 });
      const grey = mat(0x8a96a4, { metal: 0.45, rough: 0.45 });
      const darkM = mat(0x232a31, { metal: 0.65, rough: 0.38 });
      // 固定底座（八角形基座 + 回转齿圈）
      add(new THREE.CylinderGeometry(0.56, 0.68, 0.26, 8), grey, 0, -0.87, 0);
      add(new THREE.CylinderGeometry(0.46, 0.52, 0.14, 16), darkM, 0, -0.68, 0);
      add(new THREE.CylinderGeometry(0.5, 0.5, 0.05, 20), mat(0x39434d, { metal: 0.6, rough: 0.4 }), 0, -0.78, 0);
      // 旋转炮塔
      const tur = new THREE.Group(); tur.position.set(0, -0.62, 0); g.add(tur);
      const dance = add(new THREE.CylinderGeometry(0.42, 0.44, 0.14, 16), mat(0x7b8795, { metal: 0.5, rough: 0.42 }), 0, 0.07, 0);
      tur.add(dance);
      const housing = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.44, 0.78), mat(0xb9c3cd, { metal: 0.4, rough: 0.4 })); housing.position.set(-0.06, 0.34, 0); tur.add(housing);
      const backBox = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.34, 0.62), mat(0xa3aeba, { metal: 0.4, rough: 0.4 })); backBox.position.set(-0.38, 0.32, 0); tur.add(backBox);
      // 白色雷达罩（顶置圆柱 + 半球盖）+ 正面雷达窗（开火时闪红光）
      const domeBase = new THREE.Mesh(new THREE.CylinderGeometry(0.29, 0.31, 0.3, 20), white); domeBase.position.set(-0.07, 0.72, 0); tur.add(domeBase);
      const domeTop = new THREE.Mesh(new THREE.SphereGeometry(0.29, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2), white); domeTop.position.set(-0.07, 0.87, 0); domeTop.scale.y = 0.72; tur.add(domeTop);
      const band = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.1, 20, 1, true), new THREE.MeshStandardMaterial({ color: 0xffb347, emissive: 0xff7a00, emissiveIntensity: 0.15, metalness: 0.3, roughness: 0.3 }));
      band.position.set(-0.07, 0.74, 0); tur.add(band);
      // 两侧弹鼓
      for (const sz of [-1, 1]) {
        const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 0.5, 16), white); drum.rotation.x = Math.PI / 2; drum.position.set(-0.2, 0.38, sz * 0.52); tur.add(drum);
        const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.05, 16), darkM); cap.rotation.x = Math.PI / 2; cap.position.set(-0.2, 0.38, sz * 0.77); tur.add(cap);
        const feed = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.12, 0.2), darkM); feed.position.set(-0.16, 0.36, sz * 0.3); tur.add(feed);
      }
      // 俯仰炮架 + 6 管加特林炮管
      const pivot = new THREE.Group(); pivot.position.set(0.14, 0.52, 0); tur.add(pivot);
      const cradle = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.3, 0.38), mat(0x4d5965, { metal: 0.55, rough: 0.4 })); cradle.position.set(0.06, 0.02, 0); pivot.add(cradle);
      const barrels = new THREE.Group(); barrels.position.set(0.16, 0.02, 0); pivot.add(barrels);
      for (let i = 0; i < 6; i++) {
        const a = i / 6 * Math.PI * 2;
        const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.042, 1.02, 8), darkM);
        bar.rotation.z = -Math.PI / 2; bar.position.set(0.56, Math.cos(a) * 0.085, Math.sin(a) * 0.085); barrels.add(bar);
      }
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.2, 12), mat(0x6a7683, { metal: 0.6, rough: 0.35 })); hub.rotation.z = Math.PI / 2; hub.position.set(0.28, 0, 0); barrels.add(hub);
      for (const bx of [0.72, 1.02]) {
        const clamp = new THREE.Mesh(new THREE.CylinderGeometry(0.145, 0.145, 0.07, 14), mat(0x59646f, { metal: 0.6, rough: 0.35 }));
        clamp.rotation.z = Math.PI / 2; clamp.position.set(bx, 0, 0); barrels.add(clamp);
      }
      meta.turret = tur; meta.pivot = pivot; meta.barrels = barrels; meta.radar = band;
      meta.muzzle = new THREE.Vector3(1.24, -0.08, 0);
      break;
    }
    case 'aa': {
      // 1×2×2：防空炮——高射速双联装 + 大仰角炮架 + 顶置测距雷达，炮塔可 360° 旋转
      const steel = mat(0x4a5560, { metal: 0.55, rough: 0.42 });
      const olive = mat(0x516b55, { metal: 0.35, rough: 0.5 });
      const darkM = mat(0x252c33, { metal: 0.65, rough: 0.38 });
      // 基座
      add(new THREE.CylinderGeometry(0.5, 0.64, 0.36, 10), steel, 0, -0.8, 0);
      add(new THREE.CylinderGeometry(0.36, 0.42, 0.34, 12), mat(0x5c6874, { metal: 0.5, rough: 0.45 }), 0, -0.46, 0);
      add(new THREE.CylinderGeometry(0.44, 0.44, 0.06, 16), darkM, 0, -0.27, 0);
      // 旋转部分
      const tur = new THREE.Group(); tur.position.set(0, -0.2, 0); g.add(tur);
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.42, 0.12, 16), mat(0x6b7784, { metal: 0.5, rough: 0.4 })); ring.position.y = 0.05; tur.add(ring);
      const housing = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.34, 0.72), olive); housing.position.set(-0.02, 0.26, 0); tur.add(housing);
      for (const sz of [-1, 1]) {
        const ammo = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.18), mat(0x3f5344, { metal: 0.35, rough: 0.55 })); ammo.position.set(-0.04, 0.25, sz * 0.42); tur.add(ammo);
        const latch = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.05, 0.2), darkM); latch.position.set(-0.04, 0.42, sz * 0.42); tur.add(latch);
      }
      // 测距雷达（小型，装在后上方）
      const rad = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.07, 14), mat(0xdde3ea, { metal: 0.3, rough: 0.3 })); rad.rotation.x = Math.PI / 2; rad.position.set(-0.3, 0.42, 0); tur.add(rad);
      const radMast = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.2, 6), darkM); radMast.position.set(-0.3, 0.3, 0); tur.add(radMast);
      // 俯仰炮架（枢轴位于方块中心 +0.04y，与 weaponsys.aimRotaryAt 的 aa 枢轴一致）
      const pivot = new THREE.Group(); pivot.position.set(0, 0.24, 0); tur.add(pivot);
      const cradle = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.24, 0.4), mat(0x3c4750, { metal: 0.55, rough: 0.42 })); cradle.position.set(0.02, 0.04, 0); pivot.add(cradle);
      const cal = params.caliber ?? 40; const len = 0.85 + (cal - 30) / 46 * 0.55;
      for (const sz of [-0.11, 0.11]) {
        const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.062, len, 10), darkM); barrel.rotation.z = -Math.PI / 2; barrel.position.set(0.16 + len / 2, 0.06, sz); pivot.add(barrel);
        const brake = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.16, 10), mat(0x5e6a76, { metal: 0.6, rough: 0.35 })); brake.rotation.z = -Math.PI / 2; brake.position.set(0.16 + len - 0.04, 0.06, sz); pivot.add(brake);
        const recoil = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.42, 6), mat(0x8a96a4, { metal: 0.7, rough: 0.3 })); recoil.rotation.z = -Math.PI / 2; recoil.position.set(0.34 + len / 2, 0.14, sz); pivot.add(recoil);
      }
      const sight = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.1, 0.2), mat(0x78c4e8, { metal: 0.2, rough: 0.2, emissive: 0x1c5a7a, emissiveIntensity: 0.4 })); sight.position.set(0.06, 0.26, 0); pivot.add(sight);
      meta.turret = tur; meta.pivot = pivot; meta.rotary = true; meta.traverse = 3.0; meta.elevRange = [-0.15, 1.5];
      meta.barrelLen = 0.16 + len;
      meta.muzzle = new THREE.Vector3(0.16 + len, 0.04, 0);
      break;
    }
    case 'fighter': {
      // 2×1×2：虚拟舰载机的航空弹药储备架（不是实体飞机；战机只在放飞时于升降平台生成）
      const base = mat(0x3a4654, { metal: 0.5, rough: 0.5 });
      const crate = mat(0x4f6b8a, { metal: 0.35, rough: 0.55 });
      const band = mat(0xe0b53a, { metal: 0.25, rough: 0.5 });
      add(new THREE.BoxGeometry(1.9, 0.12, 1.9), base, 0, -0.38, 0);
      for (const sz of [-0.45, 0.45]) {
        add(new THREE.BoxGeometry(1.3, 0.55, 0.72), crate, 0, -0.05, sz);
        add(new THREE.BoxGeometry(1.34, 0.1, 0.76), band, 0, 0.16, sz);
      }
      for (const sx of [-0.4, 0.4]) add(new THREE.BoxGeometry(0.1, 0.68, 1.72), dark(), sx, -0.02, 0);
      meta.virtual = true;
      break;
    }
    case 'elevator': {
      // 3×1×3：战斗机升降平台（甲板上的起降起点）
      const steel = mat(0x7f8b98, { metal: 0.55, rough: 0.42 });
      const plate = mat(0x9aa6b3, { metal: 0.5, rough: 0.4 });
      const yel = mat(0xf2c230, { metal: 0.25, rough: 0.5 });
      const blk = mat(0x262c33, { metal: 0.4, rough: 0.5 });
      // 平台主体恰好占满 1 格高（局部 y ∈ [-0.5, +0.5]），顶面与同层甲板方块齐平在 +0.5，才能衔接跑道
      add(new THREE.BoxGeometry(2.94, 0.94, 2.94), steel, 0, 0, 0);
      add(new THREE.BoxGeometry(2.84, 0.06, 2.84), plate, 0, 0.44, 0);   // 台面顶 +0.47
      // 四周黄黑警示条（顶面 +0.50，不超出 1 格）
      for (const sz of [-1, 1]) {
        for (let i = 0; i < 6; i++) add(new THREE.BoxGeometry(0.42, 0.05, 0.14), i % 2 ? yel : blk, -1.05 + i * 0.42, 0.475, sz * 1.36);
      }
      for (const sx of [-1, 1]) {
        for (let i = 0; i < 6; i++) add(new THREE.BoxGeometry(0.14, 0.05, 0.42), i % 2 ? yel : blk, sx * 1.36, 0.475, -1.05 + i * 0.42);
      }
      // 甲板标线：H 停机/起飞标志 + 中线箭头（顶面 +0.50）
      const white = mat(0xf2f6fa, { metal: 0.1, rough: 0.6 });
      add(new THREE.BoxGeometry(0.16, 0.03, 1.0), white, -0.32, 0.485, 0);
      add(new THREE.BoxGeometry(0.16, 0.03, 1.0), white, 0.32, 0.485, 0);
      add(new THREE.BoxGeometry(0.8, 0.03, 0.16), white, 0, 0.485, 0);
      // 四角剪叉升降臂 + 尾部液压杆
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        add(new THREE.CylinderGeometry(0.08, 0.08, 0.42, 8), mat(0x3c4750, { metal: 0.6, rough: 0.4 }), sx * 1.25, 0.0, sz * 1.25);
      }
      add(new THREE.BoxGeometry(0.12, 0.3, 2.5), mat(0x4a5560, { metal: 0.6, rough: 0.4 }), -1.42, 0.05, 0);
      break;
    }
    case 'arrestor': {
      // 1×1×3：阻拦索（横跨甲板的钢索 + 两端支座 + 甲板导轨）
      add(new THREE.BoxGeometry(0.64, 0.14, 2.94), mat(0x4a5560, { metal: 0.45, rough: 0.55 }), 0, -0.43, 0);
      const wire = add(new THREE.CylinderGeometry(0.055, 0.055, 2.86, 10), mat(0xd5dbe2, { metal: 0.8, rough: 0.25 }), 0, 0.1, 0);
      wire.rotation.x = Math.PI / 2;
      for (const sz of [-1, 1]) {
        add(new THREE.BoxGeometry(0.22, 0.5, 0.16), mat(0xf2c230, { metal: 0.35, rough: 0.45 }), 0, -0.12, sz * 1.38);
        const sheave = add(new THREE.CylinderGeometry(0.1, 0.1, 0.1, 12), mat(0x3a4552, { metal: 0.65, rough: 0.35 }), 0, 0.1, sz * 1.32);
        sheave.rotation.x = Math.PI / 2;
      }
      // 钢索上的红白识别环
      for (const sz of [-0.45, 0.45]) {
        const ring = add(new THREE.CylinderGeometry(0.075, 0.075, 0.12, 10), mat(0xd94a3b, { metal: 0.2, rough: 0.5 }), 0, 0.1, sz);
        ring.rotation.x = Math.PI / 2;
      }
      break;
    }
    case 'vls': {
      // 2×1×2 垂发井阵，顶面朝 +Y
      box(W - 0.08, H - 0.06, D - 0.08, mat(t.color, { metal: 0.5, rough: 0.55 }), 0, -0.02, 0);
      const cells = params.cells ?? 4;
      const n = Math.ceil(Math.sqrt(cells));
      const cellM = mat(0x1d2330, { metal: 0.7, rough: 0.4 });
      for (let i = 0; i < cells; i++) {
        const ix = i % n, iz = Math.floor(i / n);
        const cx = n === 1 ? 0 : -0.45 + ix * (0.9 / (n - 1));
        const cz = n === 1 ? 0 : -0.45 + iz * (0.9 / (n - 1));
        box(0.36, 0.05, 0.36, cellM, cx, H / 2 - 0.03, cz);
        box(0.22, 0.06, 0.05, mat(0xff4444, { emissive: 0x661111 }), cx, H / 2 - 0.02, cz);
      }
      meta.muzzle = new THREE.Vector3(0, H / 2 + 0.3, 0);
      break;
    }
    case 'radar': {
      // 1×3×1：塔 + 旋转天线
      add(new THREE.CylinderGeometry(0.15, 0.24, 2.3, 10), mat(0x8a8f96, { metal: 0.6 }), 0, -H / 2 + 1.15, 0);
      const dish = new THREE.Group(); dish.position.set(0, -H / 2 + 2.5, 0); g.add(dish);
      const panel = new THREE.Mesh(new THREE.BoxGeometry(0.99, 0.62, 0.26), mat(0xd9dde2, { metal: 0.5, rough: 0.3 })); dish.add(panel);
      const back = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.1, 12), dark()); back.rotation.x = Math.PI / 2; back.position.z = -0.18; dish.add(back);
      meta.dish = dish;
      break;
    }
    case 'sam': {
      // 2×1×2：倾斜发射架，朝向 +X 前上方
      box(W - 0.1, 0.4, D - 0.1, mat(t.color, { metal: 0.4, rough: 0.6 }), 0, -0.3, 0);
      const rack = new THREE.Group(); rack.position.set(0, -H / 2 + 0.55, 0); rack.rotation.z = 0.62; g.add(rack);
      const tubes = params.tubes ?? 2;
      for (let i = 0; i < tubes; i++) {
        const z = tubes === 1 ? 0 : -0.33 + i * (0.66 / (tubes - 1));
        const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 1.3, 10), mat(0x9a9a7a, { metal: 0.5, rough: 0.4 }));
        tube.rotation.z = -Math.PI / 2; tube.position.set(0.2, 0, z); rack.add(tube);
        const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.1, 8), mat(0xcc3333)); tip.rotation.z = -Math.PI / 2; tip.position.set(0.86, 0, z); rack.add(tip);
      }
      meta.launchAngle = 0.62;
      meta.muzzle = new THREE.Vector3(0.9, -H / 2 + 0.55 + 0.55, 0);
      meta.dir = new THREE.Vector3(Math.cos(0.62), Math.sin(0.62), 0);
      break;
    }
    case 'rocket': {
      // 2×2×2：旋转火箭发射架
      add(new THREE.CylinderGeometry(0.5, 0.62, 0.55, 14), dark(), 0, -H / 2 + 0.275, 0);
      const tur = new THREE.Group(); tur.position.set(0, -H / 2 + 0.68, 0); g.add(tur);
      const housing = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.5, 1.4), mat(t.color, { metal: 0.4, rough: 0.5 })); housing.position.y = 0.25; tur.add(housing);
      const tubes = Math.min(12, params.tubes ?? 4);
      const cols = Math.max(2, Math.ceil(tubes / 2));
      for (let i = 0; i < tubes; i++) {
        const r = i % cols, c2 = Math.floor(i / cols);
        const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 1.1, 8), mat(0x3a2f2a, { metal: 0.6 }));
        tube.rotation.z = -Math.PI / 2;
        tube.position.set(0.25, 0.6 + c2 * 0.2, (r - (cols - 1) / 2) * 0.26); tur.add(tube);
      }
      meta.turret = tur; meta.rotary = true; meta.traverse = 1.4; meta.elevRange = [-0.08, 0.8];
      meta.muzzle = new THREE.Vector3(1.05, 0.62, 0);
      break;
    }
    case 'depth': {
      // 1×1×1：投放架（朝 -X 船尾投放）
      box(0.9, 0.5, 0.9, mat(0x4a5560, { metal: 0.5, rough: 0.5 }), 0, -0.2, 0);
      const drum = add(new THREE.CylinderGeometry(0.26, 0.26, 0.7, 12), mat(0x2f3a44, { metal: 0.6 }), -0.05, 0.1, 0); drum.rotation.z = Math.PI / 2;
      const rail = box(0.5, 0.1, 0.18, dark(), -0.2, 0.3, 0);
      meta.muzzle = new THREE.Vector3(-0.4, 0.15, 0);
      break;
    }
    case 'propeller': {
      // 1×1×3：桨盘在 +X 端（模型默认朝向 +X，按 dir 旋转后桨叶朝该方向），桨叶直径 = params.blades
      const dia = params.blades ?? 1;
      const shaftM = mat(0x3a3f45, { metal: 0.7, rough: 0.4 });
      // 纵向支撑梁（沿 x），从 -x 端到 +x 端
      box(W - 0.1, 0.16, 0.3, mat(0x4a5058, { metal: 0.6 }), 0, 0, 0);
      // 横向支撑臂向船体（+z、-z）延伸，长 3 格
      box(0.2, 0.2, D, mat(0x4a5058, { metal: 0.6 }), 0.15, 0, 0);
      add(new THREE.CylinderGeometry(0.08, 0.08, W - 0.2, 10), shaftM, 0.05, 0, 0).rotation.z = Math.PI / 2;
      const hubM = mat(0xb87333, { metal: 0.7, rough: 0.35 });
      const prop = new THREE.Group(); prop.position.set(W / 2 - 0.12, 0, 0); g.add(prop);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.11, 0.5, 12), hubM); hub.rotation.z = Math.PI / 2; prop.add(hub);
      const n = 4;
      for (let i = 0; i < n; i++) {
        const bladeGeo = new THREE.BoxGeometry(0.05, dia / 2, 0.24); // 沿 y 展开：桨叶半径 = 直径 / 2（与 propUnderwater 判定一致）
        bladeGeo.translate(0, dia / 4, 0);
        const blade = new THREE.Mesh(bladeGeo, mat(0xc9843e, { metal: 0.6, rough: 0.4 }));
        blade.rotation.x = (i / n) * Math.PI * 2;
        blade.rotation.z = 0.35;
        prop.add(blade);
      }
      meta.prop = prop; meta.draftDisc = dia;
      break;
    }
    case 'turbine': {
      // 3×2×2：模型默认喷口朝 +X（按 dir 旋转后喷口朝该方向），进水口在 -X 端
      box(W - 0.1, H - 0.15, D - 0.15, mat(t.color, { metal: 0.5, rough: 0.45 }), 0, 0, 0);
      const intake = add(new THREE.CylinderGeometry(0.6, 0.78, 0.4, 16, 1, true), mat(0x2a2f36, { metal: 0.5, side: THREE.DoubleSide }), -W / 2 - 0.02, 0, 0); intake.rotation.z = Math.PI / 2;
      const noz = add(new THREE.CylinderGeometry(0.42, 0.64, 0.5, 16, 1, true), mat(0x1f2328, { metal: 0.6, side: THREE.DoubleSide }), W / 2 + 0.08, 0, 0); noz.rotation.z = -Math.PI / 2;
      for (let i = 0; i < 4; i++) box(0.1, 0.08, D - 0.4, dark(), W / 2 - 0.55 - i * 0.5, H / 2 - 0.05, 0);
      meta.muzzle = new THREE.Vector3(W / 2 + 0.25, 0, 0);
      break;
    }
    case 'boiler': {
      box(W - 0.12, H - 0.2, D - 0.12, mat(t.color, { metal: 0.5, rough: 0.5 }), 0, -0.05, 0);
      add(new THREE.CylinderGeometry(0.6, 0.6, 1.3, 16), mat(0x5e3c30, { metal: 0.6 }), 0, 0.1, 0).rotation.z = Math.PI / 2;
      add(new THREE.CylinderGeometry(0.12, 0.12, H - 0.1, 8), mat(0x8a8f96, { metal: 0.7 }), 0.5, H / 2 - 0.6, 0.5);
      box(0.36, 0.3, 0.9, mat(0xff7a22, { emissive: 0xff5500, emissiveIntensity: 0.9 }), 0, -0.1, 0);
      break;
    }
    case 'reactor': {
      box(W - 0.12, H - 0.2, D - 0.12, mat(t.color, { metal: 0.4, rough: 0.5 }), 0, -0.05, 0);
      add(new THREE.CylinderGeometry(0.55, 0.55, H - 0.3, 18), mat(0xbfffe0, { emissive: 0x2ee08a, emissiveIntensity: 0.9, transparent: true, opacity: 0.65 }), 0, 0.1, 0);
      const ring = add(new THREE.TorusGeometry(0.66, 0.06, 8, 20), dark(), 0, 0.35, 0); ring.rotation.x = Math.PI / 2;
      break;
    }
    case 'pump': {
      box(0.9, 0.75, 0.9, mat(t.color, { metal: 0.5, rough: 0.45 }), 0, 0.08, 0);
      add(new THREE.CylinderGeometry(0.28, 0.28, 0.95, 12), dark(), 0, 0.1, 0).rotation.x = Math.PI / 2;
      break;
    }
    default: box(W, H, D, mat(t.color), 0, 0, 0);
  }
  g.userData.meta = meta;
  return g;
}

export function disposeGroup(g) {
  // 共享几何体/材质在 game 中管理，这里只移除
}

// 飞行中的舰载战斗机模型（朝 +X 飞行；team 0 蓝方 / 1 红方）
export function buildPlaneMesh(team = 0) {
  const g = new THREE.Group();
  const bodyCol = team === 0 ? 0x5d7fa8 : 0xb05a52;
  const bodyM = mat(bodyCol, { metal: 0.55, rough: 0.38 });
  const darkM = mat(0x2a3138, { metal: 0.6, rough: 0.4 });
  const lightM = mat(0xd9e2ea, { metal: 0.3, rough: 0.4 });
  const add = (geo, m, x = 0, y = 0, z = 0, parent = g) => { const mesh = new THREE.Mesh(geo, m); mesh.position.set(x, y, z); parent.add(mesh); return mesh; };
  // 机身
  add(new THREE.CylinderGeometry(0.2, 0.24, 2.7, 12), bodyM, 0.05, 0, 0).rotation.z = Math.PI / 2;
  const nose = add(new THREE.ConeGeometry(0.2, 0.85, 12), bodyM, 1.8, 0, 0); nose.rotation.z = -Math.PI / 2;
  // 座舱盖
  const canopy = add(new THREE.SphereGeometry(0.24, 12, 8), new THREE.MeshStandardMaterial({ color: 0x8fd0ff, metalness: 0.4, roughness: 0.1, transparent: true, opacity: 0.72 }), 0.62, 0.2, 0);
  canopy.scale.set(1.9, 0.75, 0.9);
  // 主翼（后掠）
  const wing = new THREE.Group(); wing.position.set(0.02, -0.03, 0); g.add(wing);
  for (const sz of [-1, 1]) {
    const w = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.06, 1.62), bodyM);
    w.position.set(-0.1, 0, sz * 0.86); w.rotation.y = sz * 0.16; wing.add(w);
    // 翼尖小翼/挂架
    const tip = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.16, 0.05), lightM); tip.position.set(-0.2, 0.06, sz * 1.66); wing.add(tip);
  }
  add(new THREE.BoxGeometry(1.0, 0.08, 0.62), bodyM, -0.05, -0.02, 0);
  // 平尾 + 双垂尾（外倾）
  add(new THREE.BoxGeometry(0.52, 0.05, 1.36), bodyM, -1.22, 0.02, 0);
  for (const sz of [-1, 1]) {
    const fin = add(new THREE.BoxGeometry(0.55, 0.62, 0.06), bodyM, -1.08, 0.34, sz * 0.3);
    fin.rotation.x = sz * 0.22;
  }
  // 尾喷口 + 尾焰
  add(new THREE.CylinderGeometry(0.19, 0.22, 0.34, 12), darkM, -1.42, 0, 0).rotation.z = Math.PI / 2;
  const glowM = new THREE.MeshBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.82, depthWrite: false, toneMapped: false });
  const glow = new THREE.Mesh(new THREE.ConeGeometry(0.17, 1.25, 10), glowM);
  glow.rotation.z = Math.PI / 2; glow.position.set(-2.15, 0, 0); g.add(glow);
  // 翼下炸弹（按挂载数量显示）
  const bombs = new THREE.Group(); g.add(bombs);
  const bombSlots = [[-0.3, -0.75], [0.25, -0.75], [-0.3, 0.75], [0.25, 0.75], [-0.1, -1.05], [-0.1, 1.05]];
  for (let i = 0; i < 6; i++) {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.085, 0.72, 8), mat(0x4a525a, { metal: 0.5, rough: 0.45 }));
    b.rotation.z = Math.PI / 2; b.position.set(bombSlots[i][0], -0.2, bombSlots[i][1]); bombs.add(b);
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.2, 0.2), mat(0x30363c, { metal: 0.5 })); fin.position.set(bombSlots[i][0] - 0.34, -0.2, bombSlots[i][1]); bombs.add(fin);
  }
  g.userData.meta = { glow, bombs, bodyMat: bodyM };
  return g;
}

// ===== 结构方块合批 =====
// 把成百上千个 1×1×1 结构方块合成「每种材质一个 InstancedMesh + 一条合并描边线」，
// 绘制调用从 2×方块数 降到 ~15 次，建造与战斗都大幅提速。
const EDGE_PAIRS = [
  [0, 4], [2, 6], [1, 5], [3, 7],          // 沿 x
  [0, 2], [4, 6], [1, 3], [5, 7],          // 沿 y
  [0, 1], [4, 5], [2, 3], [6, 7],          // 沿 z
];
const CORNER = [];
for (let i = 0; i < 8; i++) CORNER.push([(i & 4) ? 0.4975 : -0.4975, (i & 2) ? 0.4975 : -0.4975, (i & 1) ? 0.4975 : -0.4975]);

export class BlockBatch {
  constructor(parent, opts = {}) {
    this.parent = parent;
    this.edgesOn = opts.edges !== false;
    this.items = new Map();   // id -> { type, x, y, z, sx, sy, sz, rot }
    this.types = new Map();   // type -> { mesh, cap }
    this.edgeLines = null;
    this.edgePos = null;
    this.dirty = true;
    this._m4 = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._yAxis = new THREE.Vector3(0, 1, 0);
  }
  _matFor(type) {
    return sharedMat('struct_' + type, () => mat(TT[type].color, {
      roughness: type === 'glass' ? 0.08 : 0.8,
      metalness: type === 'glass' ? 0.6 : 0.28,
      transparent: type === 'glass',
      opacity: type === 'glass' ? 0.55 : 1,
    }));
  }
  set(id, type, x, y, z, sx = 1, sy = 1, sz = 1, rot = 0) {
    this.items.set(id, { type, x, y, z, sx, sy, sz, rot });
    this.dirty = true;
  }
  remove(id) { if (this.items.delete(id)) this.dirty = true; }
  clear() { if (this.items.size) { this.items.clear(); this.dirty = true; } }
  has(id) { return this.items.has(id); }
  get count() { return this.items.size; }

  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    // 按类型分组
    const groups = new Map();
    for (const it of this.items.values()) {
      let a = groups.get(it.type);
      if (!a) groups.set(it.type, a = []);
      a.push(it);
    }
    // 回收不再使用的类型
    for (const [type, rec] of this.types) {
      if (!groups.has(type)) {
        this.parent.remove(rec.mesh);
        rec.mesh.dispose?.();
        this.types.delete(type);
      }
    }
    const m4 = this._m4, q = this._q, p = this._p, s = this._s, ya = this._yAxis;
    for (const [type, arr] of groups) {
      let rec = this.types.get(type);
      if (!rec || rec.cap < arr.length) {
        if (rec) { this.parent.remove(rec.mesh); rec.mesh.dispose?.(); }
        const cap = Math.max(16, Math.ceil(arr.length * 1.3));
        const mesh = new THREE.InstancedMesh(sharedGeo('cube'), this._matFor(type), cap);
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.count = 0;
        this.parent.add(mesh);
        rec = { mesh, cap };
        this.types.set(type, rec);
      }
      const mesh = rec.mesh;
      for (let i = 0; i < arr.length; i++) {
        const it = arr[i];
        p.set(it.x, it.y, it.z);
        if (it.rot) q.setFromAxisAngle(ya, it.rot); else q.identity();
        s.set(it.sx, it.sy, it.sz);
        m4.compose(p, q, s);
        mesh.setMatrixAt(i, m4);
      }
      mesh.count = arr.length;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.boundingSphere = null;
    }
    if (!this.edgesOn) return;
    // 合并描边（一条 LineSegments 画完所有结构块棱线）
    const n = this.items.size;
    const need = Math.max(24 * 3 * 64, n * 24 * 3);
    if (!this.edgeLines) {
      const geo = new THREE.BufferGeometry();
      const pos = new Float32Array(need);
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setDrawRange(0, 0);
      const lm = sharedMat('edgeMerged', () => new THREE.LineBasicMaterial({ color: 0x0d2f4a, transparent: true, opacity: 0.34 }));
      this.edgeLines = new THREE.LineSegments(geo, lm);
      this.edgeLines.frustumCulled = false;
      this.parent.add(this.edgeLines);
      this.edgePos = pos;
    } else if (this.edgePos.length < n * 24 * 3) {
      const old = this.edgePos, oldUsed = this.edgeLines.geometry.drawRange.count * 3;
      const np = new Float32Array(Math.max(n * 24 * 3, old.length * 2));
      np.set(old.subarray(0, oldUsed));
      this.edgeLines.geometry.setAttribute('position', new THREE.BufferAttribute(np, 3));
      this.edgePos = np;
    }
    const pos = this.edgePos;
    let o = 0;
    for (const it of this.items.values()) {
      if (it.rot) { // 有旋转的块用旋转后的角点（结构块目前 rot=0，这里保持通用）
        const c = Math.cos(it.rot), sn = Math.sin(it.rot);
        const cs = CORNER.map(([x, y, z]) => [x * it.sx, y * it.sy, z * it.sz, x * it.sx * c + z * it.sz * sn, x * it.sx * sn - z * it.sz * c]);
        for (const [a, b] of EDGE_PAIRS) for (const ci of [a, b]) {
          pos[o++] = it.x + cs[ci][3]; pos[o++] = it.y + cs[ci][1]; pos[o++] = it.z + cs[ci][4];
        }
      } else {
        const hx = 0.4975 * it.sx, hy = 0.4975 * it.sy, hz = 0.4975 * it.sz;
        for (const [a, b] of EDGE_PAIRS) {
          const ca = CORNER[a], cb = CORNER[b];
          pos[o++] = it.x + (ca[0] > 0 ? hx : -hx); pos[o++] = it.y + (ca[1] > 0 ? hy : -hy); pos[o++] = it.z + (ca[2] > 0 ? hz : -hz);
          pos[o++] = it.x + (cb[0] > 0 ? hx : -hx); pos[o++] = it.y + (cb[1] > 0 ? hy : -hy); pos[o++] = it.z + (cb[2] > 0 ? hz : -hz);
        }
      }
    }
    const attr = this.edgeLines.geometry.attributes.position;
    attr.needsUpdate = true;
    this.edgeLines.geometry.setDrawRange(0, n * 24);
  }
  dispose() {
    for (const [, rec] of this.types) { this.parent.remove(rec.mesh); rec.mesh.dispose?.(); }
    this.types.clear();
    if (this.edgeLines) { this.parent.remove(this.edgeLines); this.edgeLines.geometry.dispose(); this.edgeLines = null; }
    this.items.clear();
  }
}
