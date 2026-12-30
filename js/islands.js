// 岛屿地形：程序化生成若干柔和起伏的小岛（低矮小山丘 + 树木），提供地形高度查询与视线遮挡判定
import * as THREE from '../lib/three.module.js';

const clamp01 = v => Math.max(0, Math.min(1, v));

// 固定岛屿布局（世界坐标 米）。柔和起伏的小岛：主峰 20~28m，坡面宽缓，不再有突兀高山。
// 布局避开 +x 主航道（z≈0 的走廊）与出生环（半径 > 700m），测试与实战都不会和岛体重叠。
const ISLAND_DEFS = [
  { name: '东岚岛', cx: 268, cz: 452, r: 88, peaks: [[6, -4, 28, 0.56], [-28, 22, 19, 0.5], [26, 20, 16, 0.48]] },
  { name: '北屏岛', cx: -196, cz: 566, r: 78, peaks: [[0, 0, 24, 0.56], [26, 20, 16, 0.48]] },
  { name: '南礁岛', cx: 60, cz: -540, r: 84, peaks: [[0, 0, 26, 0.55], [26, -18, 18, 0.5], [-24, 14, 15, 0.46]] },
  { name: '西屿', cx: -520, cz: -330, r: 76, peaks: [[0, 0, 22, 0.55], [-20, 20, 15, 0.5]] },
  { name: '远峰岛', cx: 500, cz: -400, r: 68, peaks: [[0, 0, 20, 0.56], [16, 18, 14, 0.5]] },
];

// 确定性伪随机（岛屿、树木布局每次一致，不随刷新闪烁）
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const TREE_COLORS = [0x2f5d34, 0x3a6b3a, 0x487a40, 0x2b5233, 0x557f3f, 0x33603a];

export class IslandField {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.group = new THREE.Group();
    this.group.name = 'islands';
    this.treeCount = 0;
    this.treeMeshes = [];
    this.list = [];
    if (opts.empty) { if (scene) scene.add(this.group); return; }
    for (const d of ISLAND_DEFS) {
      const isl = {
        name: d.name, cx: d.cx, cz: d.cz, r: d.r,
        peaks: d.peaks.map(([dx, dz, h, sf]) => ({ x: d.cx + dx, z: d.cz + dz, h, s: d.r * sf })),
      };
      isl.foot = d.r * 1.14;
      this.list.push(isl);
    }
    if (scene) { this._build(); scene.add(this.group); }
  }

  // 地形高度（米，海平面为 0；<=0 表示水面/水下）
  heightAt(x, z) {
    let best = 0;
    for (const isl of this.list) {
      const dx = x - isl.cx, dz = z - isl.cz;
      const d0 = Math.hypot(dx, dz);
      if (d0 > isl.foot) continue;
      let h = 0;
      for (const p of isl.peaks) {
        const px = x - p.x, pz = z - p.z;
        const d = (px * px + pz * pz) / (p.s * p.s);
        const v = p.h * Math.exp(-d * 1.12);
        if (v > h) h = v;
      }
      // 岸线衰减：从岛心到 r*0.5 保持完整，之后平滑降到 0（山脚入海）
      const t = Math.max(0, d0 - isl.r * 0.5) / (isl.foot - isl.r * 0.5);
      const shore = clamp01(1 - Math.pow(clamp01(t), 2.4));
      h *= shore;
      if (h > 0.2) {
        // 细节起伏（确定性伪噪声）：让山脊与坡面不那么规则
        const n = Math.sin(x * 0.19 + isl.cx * 0.01) * Math.cos(z * 0.17 + isl.cz * 0.01) + 0.6 * Math.sin(x * 0.07 - z * 0.09 + isl.cz * 0.02);
        h += n * Math.min(1.1, h * 0.05);
      }
      if (h > best) best = h;
    }
    return best > 0.02 ? best : 0;
  }

  // 海床/地形高度（含水下浅滩）：>0 为陆地高度；<=0 为水深（负值）。
  // 岛屿四周有一圈向海缓降的浅滩，船只会按吃水在浅滩处搁浅（吃水越深越早触底），而不是直接穿进山体。
  seabedAt(x, z) {
    let best = -40;
    for (const isl of this.list) {
      const dx = x - isl.cx, dz = z - isl.cz;
      const d = Math.hypot(dx, dz);
      const outer = isl.foot * 1.75; // 浅滩外缘（再往外为深水）
      if (d > outer) continue;
      if (d <= isl.foot) {
        const h = this.heightAt(x, z);
        if (h > 0) { if (h > best) best = h; continue; }
      }
      const t0 = isl.foot * 0.9;
      const t = clamp01((d - t0) / Math.max(1, outer - t0));
      const depth = 0.2 + Math.pow(t, 1.25) * 40; // 岸边 0.2m 渐深到 40m（与深海外缘连续衔接）
      const y = -depth;
      if (y > best) best = y;
    }
    return best;
  }

  // 两点之间是否被山体遮挡（线段采样：地形高度 > 视线高度即遮挡）
  losBlocked(ax, ay, az, bx, by, bz) {
    if (!this.list.length) return false;
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1) return false;
    const n = Math.max(6, Math.min(72, Math.ceil(len / 9)));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      const x = ax + dx * t, y = ay + dy * t, z = az + dz * t;
      if (this.heightAt(x, z) > y) return true;
    }
    return false;
  }

  // 某点附近的岛屿（用于雷达绘制/提示）
  islandNear(x, z) { for (const isl of this.list) if (Math.hypot(x - isl.cx, z - isl.cz) <= isl.foot) return isl; return null; }

  // 坡度（中央差分，用于判断哪里适合长树）
  _slope(x, z) {
    const e = 2.2;
    const dx = (this.heightAt(x + e, z) - this.heightAt(x - e, z)) / (2 * e);
    const dz = (this.heightAt(x, z + e) - this.heightAt(x, z - e)) / (2 * e);
    return Math.hypot(dx, dz);
  }

  _build() {
    for (const isl of this.list) {
      const size = isl.foot * 2;
      const seg = 56;
      const geo = new THREE.PlaneGeometry(size, size, seg, seg);
      geo.rotateX(-Math.PI / 2);
      const pos = geo.attributes.position;
      const col = new Float32Array(pos.count * 3);
      const cSand = new THREE.Color(0xd8cc9a), cGrass = new THREE.Color(0x4d7a46), cGrass2 = new THREE.Color(0x6c9654);
      const cRock = new THREE.Color(0x8a8372), cRock2 = new THREE.Color(0x6f6a5e);
      const tmp = new THREE.Color();
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i) + isl.cx, z = pos.getZ(i) + isl.cz;
        let h = this.heightAt(x, z);
        if (h < 0.05) h = -5;
        pos.setY(i, h);
        // 顶点着色：沙滩 → 草地 → 浅色岩石（低矮小岛，无雪顶）
        const n = Math.sin(x * 0.31 + z * 0.17) * 0.5 + 0.5;
        if (h < 1.2) tmp.copy(cSand).lerp(cGrass, clamp01((h - 0.15) / 1.2));
        else if (h < 10) tmp.copy(cGrass).lerp(cGrass2, n).lerp(cRock, clamp01((h - 6) / 7));
        else if (h < 19) tmp.copy(cGrass2).lerp(cRock, clamp01((h - 10) / 9)).lerp(cRock2, n * 0.3);
        else tmp.copy(cRock).lerp(cRock2, n);
        const shade = 0.88 + n * 0.16;
        col[i * 3] = tmp.r * shade; col[i * 3 + 1] = tmp.g * shade; col[i * 3 + 2] = tmp.b * shade;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0.0 });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(isl.cx, 0, isl.cz);
      // 顶点为局部坐标（以岛心为原点，高度按世界坐标采样），网格放到岛心即可对齐地形高度查询
      pos.needsUpdate = true;
      mesh.name = isl.name;
      this.group.add(mesh);
    }
    this._buildTrees();
  }

  // 在岛上的草坡（海平面以上、避开沙滩/裸岩/陡坡）程序化种树：
  // 全部实例化合批（树干 / 下层树冠 / 上层树冠 共 3 个 InstancedMesh），draw call 固定，不影响帧率
  _buildTrees() {
    const items = []; // { x, y, z, h, r, rot, ci }
    this.list.forEach((isl, idx) => {
      const rnd = mulberry32(20261 + idx * 7919);
      const tries = 460;
      for (let i = 0; i < tries; i++) {
        const ang = rnd() * Math.PI * 2;
        const rad = Math.sqrt(rnd()) * isl.foot * 0.93;
        const x = isl.cx + Math.cos(ang) * rad, z = isl.cz + Math.sin(ang) * rad;
        const h = this.heightAt(x, z);
        if (h < 2.3 || h > 18.5) continue;          // 沙滩 / 裸岩山顶不长树
        if (this._slope(x, z) > 0.62) continue;     // 陡坡不长树
        const th = 3.1 + rnd() * 2.6;               // 树高 3.1~5.7m
        const tr = 0.95 + rnd() * 0.7;              // 树冠底半径
        items.push({ x, y: h - 0.12, z, h: th, r: tr, rot: rnd() * Math.PI * 2, ci: Math.floor(rnd() * TREE_COLORS.length), shade: 0.82 + rnd() * 0.34 });
      }
    });
    const n = items.length;
    this.treeCount = n;
    if (!n) return;
    const trunkGeo = new THREE.CylinderGeometry(0.16, 0.24, 1, 6);
    const coneGeo = new THREE.ConeGeometry(1, 1, 7);
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5b4632, roughness: 0.95, metalness: 0 });
    const leafMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0, vertexColors: false });
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, n);
    const low = new THREE.InstancedMesh(coneGeo, leafMat.clone(), n);
    const high = new THREE.InstancedMesh(coneGeo, leafMat, n);
    trunks.name = 'tree-trunks'; low.name = 'tree-canopy-low'; high.name = 'tree-canopy-high';
    const dummy = new THREE.Object3D();
    const c = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const t = items[i];
      // 树干
      dummy.position.set(t.x, t.y + t.h * 0.24, t.z);
      dummy.rotation.set(0, t.rot, 0);
      dummy.scale.set(1, t.h * 0.48, 1);
      dummy.updateMatrix(); trunks.setMatrixAt(i, dummy.matrix);
      // 下层树冠（下缘约在树高 22% 处）
      dummy.position.set(t.x, t.y + t.h * 0.48, t.z);
      dummy.scale.set(t.r, t.h * 0.56, t.r);
      dummy.updateMatrix(); low.setMatrixAt(i, dummy.matrix);
      // 上层树冠
      dummy.position.set(t.x, t.y + t.h * 0.74, t.z);
      dummy.scale.set(t.r * 0.64, t.h * 0.46, t.r * 0.64);
      dummy.updateMatrix(); high.setMatrixAt(i, dummy.matrix);
      // 颜色：不同绿色 + 明暗变化
      c.setHex(TREE_COLORS[t.ci]).multiplyScalar(t.shade);
      low.setColorAt(i, c);
      c.multiplyScalar(0.92);
      high.setColorAt(i, c);
    }
    trunks.instanceMatrix.needsUpdate = true;
    low.instanceMatrix.needsUpdate = true; high.instanceMatrix.needsUpdate = true;
    if (low.instanceColor) low.instanceColor.needsUpdate = true;
    if (high.instanceColor) high.instanceColor.needsUpdate = true;
    trunks.frustumCulled = false; low.frustumCulled = false; high.frustumCulled = false;
    this.treeMeshes = [trunks, low, high];
    for (const m of this.treeMeshes) this.group.add(m);
  }

  dispose() {
    if (this.group.parent) this.group.parent.remove(this.group);
    this.group.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (Array.isArray(o.material)) o.material.forEach(m => m.dispose()); else o.material.dispose(); } });
    if (this.treeMeshes) this.treeMeshes.forEach(m => m.dispose?.());
    this.treeMeshes = [];
  }
}
