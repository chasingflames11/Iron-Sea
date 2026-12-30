// 船坞：方块搭建、实时性能预测、模板/模板参数、保存
import * as THREE from '../lib/three.module.js';
import { TT, TYPE_KEYS, STRUCTURE_KEYS, WEAPON_KEYS, POWER_KEYS, AVIATION_KEYS, AMMO_KEYS, blockSize, blockDims, blockWeight, blockStrength, defaultParams, defaultAmmo, ammoWeight, ammoName, paramExtraWeight, blockFacing, rangeOf, fireRate, damageOf, blastOf, blockBaseWeight, isOrientable, normDir, defaultDir, blockModelRotY, DIR_NAMES, DIR_SHORT, hasSpec, specOf, specLabel, interceptChance, SPEC_LABELS, reactorPowerMW, reactorOutputFactor } from './data.js?v=0.1.4';
import { ShipData, fullStats, computePropulsion, blockAmmoWeight, cellsOf, propWeights, PROP_THRUST_PER_MW, PROP_AUX_THRUST, buildOccState } from './shipdata.js?v=0.1.4';
import { buildBlock, BlockBatch } from './models.js?v=0.1.4';
import { createOcean, createSky } from './naval.js?v=0.1.4';
import { PLAYER_TEMPLATES, makeTemplate, autoDesignShip, AI_NAMES, TIERS } from './designs.js?v=0.1.4';

const $ = id => document.getElementById(id);
const hex = c => '#' + c.toString(16).padStart(6, '0');

// ===== 规格选择 UI（导弹/防空武器：轻型/标准/重型）=====
function specPickHtml(type, cur, idPrefix) {
  if (!hasSpec(type)) return '';
  cur = SPEC_LABELS[cur] ? cur : 'std';
  let h = `<div class="pd-dir pd-spec"><div class="pd-dir-head"><span>规格</span><b id="${idPrefix}-spec-val">${SPEC_LABELS[cur]}</b></div><div class="pd-dir-btns pd-spec-btns">`;
  for (const k of ['light', 'std', 'heavy']) h += `<button type="button" class="btn btn-sm dir-btn${k === cur ? ' active' : ''}" data-spec-pick="${k}">${SPEC_LABELS[k]}</button>`;
  h += `</div><div class="pd-tip">轻型：弹药更轻、射速/弹速更高，但威力或拦截成功率较低；重型：弹药更重、威力或拦截成功率更高，但更笨重、更容易被拦截。</div></div>`;
  return h;
}
function specInfoHtml(type, P, idPrefix) {
  if (!hasSpec(type)) return '';
  const sp = specOf(type, P) || {};
  const pct = v => Math.round(v * 100) + '%';
  let h = '';
  if (sp.pk != null) h += `<div class="pd-row"><span>单座拦截成功率（对标准来袭弹）</span><b id="${idPrefix}-pk">${pct(interceptChance(type, P, 1))}</b></div>`;
  if (type === 'ciws' || type === 'aa' || type === 'sam') h += `<div class="pd-tip">同舰多座同类防空武器一起工作（存活、有弹、未关自动且在射程内）时拦截率叠加：综合成功率 = 1-∏(1-单座率)，上限 97%。</div>`;
  if (type === 'vls' || type === 'sam') {
    const vuln = sp.vuln ?? 1;
    h += `<div class="pd-row"><span>突防率（对单座标准近防炮）</span><b id="${idPrefix}-pen">${pct(1 - interceptChance('ciws', { spec: 'std' }, vuln))}</b></div>`;
    h += `<div class="pd-row"><span>被拦截系数</span><b id="${idPrefix}-vuln">×${vuln.toFixed(2)}</b></div>`;
  }
  return h;
}
function setSpecInfo(type, P, idPrefix) {
  const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  const sp = specOf(type, P);
  if (!sp) return;
  if (sp.pk != null) set(idPrefix + '-pk', Math.round(interceptChance(type, P, 1) * 100) + '%');
  if (type === 'vls' || type === 'sam') {
    const vuln = sp.vuln ?? 1;
    set(idPrefix + '-pen', Math.round((1 - interceptChance('ciws', { spec: 'std' }, vuln)) * 100) + '%');
    set(idPrefix + '-vuln', '×' + vuln.toFixed(2));
  }
}
function reactorRowsHtml(P, idPrefix) {
  return `<div class="pd-row"><span>推进功率（计入动力上限）</span><b id="${idPrefix}-rpow">${reactorPowerMW(P).toFixed(0)} MW</b></div>`
    + `<div class="pd-row"><span>导弹加成（每座）</span><b id="${idPrefix}-rbonus">+${(3 * reactorOutputFactor(P)).toFixed(1)}% 速度 / 垂发射程</b></div>`;
}
function setReactorRows(P, idPrefix) {
  const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  set(idPrefix + '-rpow', reactorPowerMW(P).toFixed(0) + ' MW');
  set(idPrefix + '-rbonus', `+${(3 * reactorOutputFactor(P)).toFixed(1)}% 速度 / 垂发射程`);
}
const Y_MIN = -14, Y_MAX = 24, XZ_LIM = 56;

export class Builder {
  constructor(app) {
    this.app = app;
    this.canvas = $('builder-canvas');
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0xcfe6f3, 0.0009);
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 5000);
    this.scene.add(new THREE.HemisphereLight(0xcfe8ff, 0x28425a, 1.05));
    const sun = new THREE.DirectionalLight(0xfff2dc, 2.1);
    sun.position.set(40, 70, 30);
    this.scene.add(sun);
    this.sky = createSky(this.scene);
    this.ocean = createOcean(this.scene);
    // 建造参考网格
    this.grid = new THREE.Group();
    const gh = new THREE.GridHelper(96, 96, 0xffffff, 0x1f6690);
    gh.material.transparent = true; gh.material.opacity = 0.38; gh.position.y = 0.03;
    this.grid.add(gh);
    this.scene.add(this.grid);
    // 甲板放置层指示
    this.grid2 = new THREE.GridHelper(96, 96, 0xffb04d, 0xffb04d);
    this.grid2.material.transparent = true; this.grid2.material.opacity = 0.0; this.grid2.position.y = 0.04;
    this.scene.add(this.grid2);

    this.sd = new ShipData();
    this.models = new Map();          // 非结构方块（武器/动力）的独立模型
    this.shipRoot = new THREE.Group();
    this.scene.add(this.shipRoot);
    this.batch = new BlockBatch(this.shipRoot, { edges: true }); // 结构方块合批渲染
    this.ghostRoot = new THREE.Group();
    this.scene.add(this.ghostRoot);
    this.footprint = new THREE.Group();
    this.scene.add(this.footprint);
    this.fpMat = new THREE.MeshBasicMaterial({ color: 0x37d6ff, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false });

    // 视角
    this.cam = { theta: 0.65, phi: 0.92, dist: 30, target: new THREE.Vector3(0, 2, 0) };
    this.dragging = false; this.dragBtn = 0; this.moved = 0; this.lastX = 0; this.lastY = 0;
    this.dragMode = null;       // 'paint' 拖拽连续放置 | 'orbit' 旋转视角
    this.spaceDown = false;     // 空格+左键 = 旋转视角
    this.stroke = null;         // 当前连续放置/拖拽状态
    this._dirty = false; this._dirtyAt = 0; // 拖拽中延迟结算统计（节流）
    this.mouse = new THREE.Vector2(-9, -9);
    this.raycaster = new THREE.Raycaster();
    this.hoverBlock = null; this.target = null; this.valid = false;
    this.layer = 0;
    this.undoStack = [];
    this.pending = { type: 'armor2', params: defaultParams('armor2'), ammo: null, ammoAuto: true, dir: 0 };
    this.editBlockId = null; // 正在调整弹药/参数的已放置方块
    // 落点足印（复用网格，避免鼠标移动时反复创建几何体造成卡顿）
    this.fpPool = [];
    for (let i = 0; i < 24; i++) {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(0.94, 0.94), this.fpMat);
      m.rotation.x = -Math.PI / 2; m.visible = false;
      this.footprint.add(m); this.fpPool.push(m);
    }
    this._hoverHtml = '';
    this.active = false; this.time = 0;
    this.stats = null;
    this.buildUI();
    this.bindEvents();
    this.selectType('armor2');
    this.setShip(app.shipData || makeTemplate(1));
  }

  // ---------- 循环 ----------
  start() { this.active = true; this.resize(); this.lastT = performance.now(); requestAnimationFrame(this.loop); }
  stop() { this.active = false; }
  loop = (now) => {
    if (!this.active) return;
    const dt = Math.min(0.05, (now - this.lastT) / 1000); this.lastT = now; this.time += dt;
    // 拖拽连续放置时，统计/图表节流更新（约 14 次/秒），避免每格都做全量重算造成卡顿
    if (this._dirty && now - this._dirtyAt > 70) { this._dirty = false; this.afterChange(true, true); }
    this.updateCamera(dt);
    this.batch.flush();
    this.ocean.update(this.camera.position, this.time, this._oceanShips);
    this.sky.position.copy(this.camera.position);
    this.renderer.render(this.scene, this.camera);
    requestAnimationFrame(this.loop);
  };

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
  }

  updateCamera(dt) {
    const c = this.cam;
    const ct = this.camTarget || c.target;
    const sp = Math.sin(c.phi), cp = Math.cos(c.phi);
    const pos = new THREE.Vector3(ct.x + c.dist * sp * Math.sin(c.theta), ct.y + c.dist * cp, ct.z + c.dist * sp * Math.cos(c.theta));
    this.camera.position.lerp(pos, Math.min(1, dt * 12));
    this.camera.lookAt(ct);
  }

  // ---------- 船只 3D 同步 ----------
  setShip(sd) {
    this.sd = sd.clone();
    this.sd.touch();
    this.clearModels();
    for (const b of this.sd.blocks) this.addModel(b);
    this.undoStack = [];
    this.editBlockId = null;
    this.afterChange(true);
    if (this.pending) this.renderDetail();
  }

  addModel(b) {
    const s = blockDims(b.type, b.dir || 0);
    const cx = b.x + s[0] / 2, cy = b.y + s[1] / 2, cz = b.z + s[2] / 2;
    if (TT[b.type].cat === 'structure') {
      // 结构方块走合批渲染（InstancedMesh + 合并棱线）
      this.batch.set(b.id, b.type, cx, cy, cz, s[0], s[1], s[2], blockModelRotY(b.dir || 0));
      return;
    }
    const g = buildBlock(b.type, b.params);
    g.position.set(cx, cy, cz);
    g.rotation.y = blockModelRotY(b.dir || 0);
    g.userData.blockId = b.id;
    this.shipRoot.add(g);
    this.models.set(b.id, g);
  }
  removeModel(id) {
    const g = this.models.get(id);
    if (g) { this.shipRoot.remove(g); this.models.delete(id); }
    this.batch.remove(id);
  }
  clearModels() {
    this.models.forEach(g => this.shipRoot.remove(g));
    this.models.clear();
    this.batch.clear();
  }

  pushUndo() {
    const snap = this.sd.toJSON();
    this.undoStack.push(snap);
    if (this.undoStack.length > 40) this.undoStack.shift();
  }
  undo() {
    const snap = this.undoStack.pop();
    if (!snap) { this.toast('没有可撤销的操作'); return; }
    this.sd = ShipData.fromJSON(snap);
    this.sd.meta = { ...this.sd.meta };
    this.clearModels();
    for (const b of this.sd.blocks) this.addModel(b);
    this.editBlockId = null;
    this.afterChange(true);
    this.renderDetail();
    this.toast('已撤销');
  }

  afterChange(silent, keepGhost) {
    this.sd.touch();
    const st = fullStats(this.sd);
    this.stats = st;
    // 船坞预览也要挡住船体内/凹槽里的海面：用与战斗一致的海面遮挡掩码
    if (this.ocean) {
      if (st.count > 0) {
        const occ = buildOccState(st, this.sd.blocks);
        occ.ox = -st.minX; occ.oy = -st.minY; occ.oz = -st.minZ; // 船坞里方块直接用网格坐标摆在 shipRoot 下 → 局部坐标即网格坐标
        this._oceanShips = [{ _occ: occ, body: this.shipRoot, x: (st.minX + st.maxX) / 2, z: (st.minZ + st.maxZ) / 2 }];
      } else this._oceanShips = [];
    }
    this.updateStatsUI(st);
    this.drawDiagrams(st);
    if (!keepGhost) this.updateGhost();
    this.refreshGhostModel();
    this.batch.flush();
    // 相机目标跟随船体中心（拖拽连续放置过程中保持镜头不动，避免边放边漂）
    if (this.stroke) { /* 松手后再更新镜头目标 */ }
    else if (st.count > 0) {
      this.camTarget = new THREE.Vector3((st.minX + st.maxX) / 2, (st.minY + st.maxY) / 2, (st.minZ + st.maxZ) / 2);
    } else this.camTarget = new THREE.Vector3(0, 2, 0);
    this.notifyChanged();
  }

  // 通知应用：内存里立即同步；localStorage 写入合并防抖（每次放置都整船序列化会卡顿）
  notifyChanged() {
    this.app.shipData = this.sd;
    if (this._saveT) clearTimeout(this._saveT);
    this._saveT = setTimeout(() => {
      this._saveT = 0;
      this.app.onShipChanged(this.sd);
    }, 400);
  }
  flushChanged() {
    if (this._saveT) { clearTimeout(this._saveT); this._saveT = 0; }
    this.app.onShipChanged(this.sd);
  }

  // ---------- 幽灵预览 ----------
  refreshGhostModel() {
    // 当类型、参数或朝向变化时重建幽灵模型
    const dir = normDir(this.pending.dir);
    const key = this.pending.type + JSON.stringify(this.pending.params) + '|' + dir;
    if (this.ghostKey === key) return;
    this.ghostKey = key;
    this.ghostRoot.clear();
    const g = buildBlock(this.pending.type, this.pending.params);
    g.traverse(o => {
      if (o.isMesh) {
        // 共享材质不能直接改（会影响已放置的结构方块），需要克隆后再改透明度
        o.material = o.material.clone();
        o.material.transparent = true; o.material.opacity = 0.62; o.material.depthWrite = false;
      }
      if (o.isLineSegments) o.visible = false;
    });
    g.rotation.y = blockModelRotY(dir);
    this.ghost = g;
    this.ghostRoot.add(g);
  }

  // cell 可显式传入放置格（拖拽连续放置时锁定在同一平面上取格）；不传则按当前鼠标拾取
  updateGhost(cell) {
    const type = this.pending.type;
    const dir = isOrientable(type) ? normDir(this.pending.dir) : 0;
    const s = blockDims(type, dir);
    let x, y, z;
    if (cell) {
      [x, y, z] = cell;
      if (!this.ghost) { this.ghostRoot.visible = false; this.setFootprintCells(null); return; }
    } else {
      const t = this.target;
      if (!t || !this.ghost) { this.ghostRoot.visible = false; this.setFootprintCells(null); return; }
      [x, y, z] = t.cell;
      if (t.hit === 'block') { x += t.normal[0]; y += t.normal[1]; z += t.normal[2]; }
    }
    // 原始目标格（tryPlace / 拖拽由 resolvePlace 再解析）；升降平台/阻拦索点在甲板顶面时自动下沉一层嵌入甲板层
    this.placeCell = [x, y, z];
    const adj = this.resolvePlace(type, x, y, z, dir);
    const gy = adj ? adj.y : y;
    this.embed = !!(adj && adj.y !== y);
    this.ghostRoot.visible = true;
    this.ghostRoot.position.set(x + s[0] / 2, gy + s[1] / 2, z + s[2] / 2);
    const ok = !!adj && x >= -XZ_LIM && x + s[0] <= XZ_LIM && z >= -XZ_LIM && z + s[2] <= XZ_LIM && gy >= Y_MIN && gy + s[1] <= Y_MAX;
    this.valid = ok;
    const col = ok ? 0x4fe0a0 : 0xff5a5a;
    if (this._ghostCol !== col) {
      this._ghostCol = col;
      this.ghost.traverse(o => { if (o.isMesh) o.material.color.setHex(col); });
      this.fpMat.color.setHex(col);
    }
    // 落点足印（复用池化平面）
    this.setFootprintCells(cellsOf(type, x, gy, z, dir));
  }

  // 解析实际落点：升降平台/阻拦索等甲板设施点在甲板顶面（下方整片是 1×1×1 的甲板结构方块）时，
  // 自动下沉一层嵌入甲板层 —— 设施与甲板处在同一层、顶面与甲板齐平，战机在平台上方生成后即可沿甲板滑跑。
  // 被替换的原甲板方块记录在 replace 里（由 _paintCell 移除，撤销可恢复）。不可放置返回 null。
  resolvePlace(type, x, y, z, dir = 0, ignoreId) {
    if (!this.sd.canPlace(type, x, y, z, ignoreId, dir)) return null;
    if (type !== 'elevator' && type !== 'arrestor') return { y, replace: [] };
    if (y <= Y_MIN) return { y, replace: [] };
    const ids = [];
    for (const c of cellsOf(type, x, y - 1, z, dir)) {
      const b = this.sd.at(c[0], c[1], c[2]);
      if (!b || b.id === ignoreId || TT[b.type].cat !== 'structure') return { y, replace: [] };
      const bs = blockDims(b.type, b.dir || 0);
      if (bs[0] !== 1 || bs[1] !== 1 || bs[2] !== 1) return { y, replace: [] }; // 只替换 1×1×1 甲板方块，避免拆掉多格结构
      ids.push(b.id);
    }
    if (!ids.length) return { y, replace: [] };
    return { y: y - 1, replace: [...new Set(ids)] };
  }

  // 用池化的 24 个平面显示落点足印，不再每次鼠标移动都新建几何体
  setFootprintCells(cells) {
    const pool = this.fpPool;
    if (!cells) {
      if (this._fpOn !== 0) { for (const m of pool) m.visible = false; this._fpOn = 0; }
      this.footprint.visible = false;
      return;
    }
    this.footprint.visible = true;
    const n = Math.min(cells.length, pool.length);
    for (let i = 0; i < pool.length; i++) {
      const m = pool[i];
      if (i < n) {
        const c = cells[i];
        m.visible = true;
        m.position.set(c[0] + 0.5, 0.08, c[2] + 0.5);
      } else if (m.visible) m.visible = false;
    }
    this.fpMat.opacity = 0.35;
  }

  // ---------- 射线拾取（体素步进） ----------
  pickTarget() {
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const ray = this.raycaster.ray;
    const o = ray.origin, d = ray.direction;
    // 地面（放置层 baseY = layer）
    const baseY = this.layer;
    let tg = Infinity;
    if (d.y < -1e-5) { const tt = (baseY - o.y) / d.y; if (tt > 0.05) tg = tt; }
    const maxT = Math.min(tg, 300);
    let t = 0.05, prev = null;
    let hit = null;
    let guard = 0;
    while (t < maxT && guard++ < 4000) {
      const px = o.x + d.x * t, py = o.y + d.y * t, pz = o.z + d.z * t;
      const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz);
      if (prev === null || prev[0] !== cx || prev[1] !== cy || prev[2] !== cz) {
        const b = this.sd.at(cx, cy, cz);
        if (b) {
          let n;
          if (prev) n = [prev[0] - cx, prev[1] - cy, prev[2] - cz];
          else {
            const ax = Math.abs(d.x), ay = Math.abs(d.y), az = Math.abs(d.z);
            if (ax >= ay && ax >= az) n = [-Math.sign(d.x), 0, 0];
            else if (ay >= az) n = [0, -Math.sign(d.y), 0];
            else n = [0, 0, -Math.sign(d.z)];
          }
          hit = { hit: 'block', cell: [cx, cy, cz], normal: n, block: b };
          break;
        }
        prev = [cx, cy, cz];
      }
      // 走到下一个网格面
      let nt = Infinity;
      if (Math.abs(d.x) > 1e-7) { const bx = d.x > 0 ? cx + 1 : cx; const tt = (bx - o.x) / d.x; if (tt > t + 1e-5) nt = Math.min(nt, tt); }
      if (Math.abs(d.y) > 1e-7) { const by = d.y > 0 ? cy + 1 : cy; const tt = (by - o.y) / d.y; if (tt > t + 1e-5) nt = Math.min(nt, tt); }
      if (Math.abs(d.z) > 1e-7) { const bz = d.z > 0 ? cz + 1 : cz; const tt = (bz - o.z) / d.z; if (tt > t + 1e-5) nt = Math.min(nt, tt); }
      if (!isFinite(nt) || nt <= t) nt = t + 0.05;
      t = nt + 1e-4;
    }
    if (hit) return hit;
    if (isFinite(tg) && tg < 300) {
      const px = o.x + d.x * tg, pz = o.z + d.z * tg;
      return { hit: 'ground', cell: [Math.floor(px), baseY, Math.floor(pz)], normal: [0, 1, 0], block: null };
    }
    return null;
  }

  setMouse(e) {
    const r = this.canvas.getBoundingClientRect();
    this.mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }

  onPointerMove(e) {
    this.setMouse(e);
    if (this.dragging) {
      const dx = e.clientX - this.lastX, dy = e.clientY - this.lastY;
      this.moved += Math.abs(dx) + Math.abs(dy);
      this.lastX = e.clientX; this.lastY = e.clientY;
      if (this.dragMode === 'orbit') {
        if (this.moved > 4) {
          this.cam.theta -= dx * 0.0065;
          // 俯仰范围放宽到水面以下，可从低处/船底仰视，方便放置船底与舷侧下方方块
          this.cam.phi = Math.max(0.06, Math.min(1.92, this.cam.phi - dy * 0.005));
        }
        return;
      }
      if (this.dragMode === 'paint') { this._paintMove(); return; }
      return;
    }
    this.target = this.pickTarget();
    this.updateGhost();
    this.updateHoverInfo();
  }

  updateHoverInfo() {
    const el = $('b-hover');
    const t = this.target;
    let html;
    if (!t) html = '把鼠标移到海面或舰体上开始搭建';
    else if (t.hit === 'block') {
      const b = t.block; const tt = TT[b.type];
      const s = blockDims(b.type, b.dir || 0);
      const stW = blockStrength(b.type, b.params);
      const flood = b.y + s[1] / 2 < (this.stats?.waterlineY ?? 0);
      const isW = tt.cat === 'weapon' && this._hasAmmo(b.type);
      const dirTxt = isOrientable(b.type) ? ` · 朝向 ${DIR_SHORT[normDir(b.dir || 0)]}` : '';
      html = `<b>${tt.name}</b> · ${s[0]}×${s[1]}×${s[2]} 格${dirTxt} · 重量 ${blockWeight(b.type, b.params).toFixed(2)}t（含弹药 ${(blockWeight(b.type, b.params) + blockAmmoWeight(b)).toFixed(2)}t） · 强度 ${Math.round(stW)} · ${flood ? '位于水线以下（受损会进水）' : '位于水线以上'}${isW ? ` · 弹药 <b>${b.ammo?.[b.type] ?? 0}</b>（按 <b>F</b> 调整）` : ''} · 右键删除`;
    } else {
      const [x, y, z] = t.cell;
      const type = this.pending.type;
      const dirTxt = isOrientable(type) ? ` · 朝向 ${DIR_SHORT[normDir(this.pending.dir)]}` : '';
      const embedTxt = this.embed ? ' · 自动嵌入甲板层（与甲板同层、顶面齐平）' : '';
      html = `放置层 Y=${y + 1}（Q/E 调整） · 目标格 (${x}, ${y}, ${z})${dirTxt}${embedTxt} · ${this.valid ? '左键放置（按住拖动可连续放置） ' + TT[type].name : '此处无法放置'}`;
    }
    if (html !== this._hoverHtml) { this._hoverHtml = html; el.innerHTML = html; }
  }

  // ---------- 事件 ----------
  bindEvents() {
    const cv = this.canvas;
    cv.addEventListener('contextmenu', e => e.preventDefault());
    cv.addEventListener('pointerdown', e => {
      cv.setPointerCapture?.(e.pointerId);
      this.setMouse(e);
      this.dragging = true; this.dragBtn = e.button; this.moved = 0; this.lastX = e.clientX; this.lastY = e.clientY;
      this.stroke = null; this.dragMode = null;
      if (e.button === 1 || (e.button === 0 && (e.altKey || this.spaceDown))) {
        // 中键 / Alt+左键 / 空格+左键：旋转视角
        this.dragMode = 'orbit'; e.preventDefault();
      } else if (e.button === 0) {
        // 左键：按下即放置，并可按住拖拽连续放置（锁定在同一平面）
        this.dragMode = 'paint';
        this.target = this.pickTarget();
        this.updateGhost();
        if (this.target && this.target.cell) this._beginStroke();
        this.updateHoverInfo();
      } else if (e.button === 2) {
        // 右键：拖动旋转视角；原地点击在抬起时删除方块
        this.dragMode = 'orbit';
      }
    });
    cv.addEventListener('pointermove', e => this.onPointerMove(e));
    cv.addEventListener('pointerup', e => {
      const mode = this.dragMode, wasDrag = this.moved > 4, btn = this.dragBtn;
      this.dragging = false; this.dragMode = null;
      if (mode === 'paint') { this._endStroke(e); return; }
      if (wasDrag) return;
      if (mode === 'orbit' && btn === 0) return; // Alt/中键旋转未拖动，不放置
      // 重新拾取一次，确保精确
      this.setMouse(e);
      this.target = this.pickTarget(); this.updateGhost();
      if (btn === 0) this.tryPlace();
      else if (btn === 2) this.tryRemove();
      this.updateHoverInfo();
    });
    cv.addEventListener('pointercancel', () => { this.dragging = false; this.dragMode = null; this.stroke = null; this._endPending(); });
    cv.addEventListener('wheel', e => {
      e.preventDefault();
      this.cam.dist = Math.max(5, Math.min(95, this.cam.dist * Math.exp(e.deltaY * 0.0011)));
    }, { passive: false });
    window.addEventListener('keydown', e => {
      if (!this.active) return;
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
      if (e.code === 'Space') { e.preventDefault(); this.spaceDown = true; return; }
      if (e.key === 'q' || e.key === 'Q' || e.key === 'PageDown') { this.layer = Math.max(-4, this.layer - 1); this.updateLayerUI(); }
      else if (e.key === 'e' || e.key === 'E' || e.key === 'PageUp') { this.layer = Math.min(20, this.layer + 1); this.updateLayerUI(); }
      else if ((e.ctrlKey && e.code === 'KeyZ') || e.key === 'z' || e.key === 'Z') { e.preventDefault(); this.undo(); }
      else if (e.key === 'r' || e.key === 'R') { e.preventDefault(); this.rotatePending(e.shiftKey ? -1 : 1); }
      else if (e.key === 'f' || e.key === 'F') {
        if (this.target && this.target.hit === 'block' && this._hasAmmo(this.target.block.type)) {
          e.preventDefault(); this.openBlockEditor(this.target.block.id); return;
        }
      }
      else if (e.key === 'Escape') { if (this.editBlockId !== null) { this.closeBlockEditor(); return; } }
      if (this.target) { this.onPointerMoveVirtual(); }
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space') this.spaceDown = false; });
    window.addEventListener('blur', () => { this.spaceDown = false; this.dragging = false; this.dragMode = null; this.stroke = null; });
    window.addEventListener('resize', () => { if (this.active) this.resize(); });
  }
  onPointerMoveVirtual() { this.target = this.pickTarget(); this.updateGhost(); this.updateHoverInfo(); }

  // ---------- 拖拽连续放置 ----------
  // 把首次落点所在的面锁成放置平面：地面 = 放置层平面；方块表面 = 命中面的平面。
  // 拖动时鼠标射线只与这个平面求交，所以能沿同一平面/同一排连续涂放，不会爬到已放好的方块顶上。
  planeOf(target) {
    const type = this.pending.type;
    const dir = isOrientable(type) ? normDir(this.pending.dir) : 0;
    const s = blockDims(type, dir);
    let axis = 1, sign = 1, faceCoord;
    const cell = [target.cell[0], target.cell[1], target.cell[2]];
    if (target.hit === 'ground') { faceCoord = target.cell[1]; }
    else {
      const n = target.normal;
      axis = Math.abs(n[0]) ? 0 : Math.abs(n[1]) ? 1 : 2;
      sign = n[axis] > 0 ? 1 : -1;
      faceCoord = target.cell[axis] + (sign > 0 ? 1 : 0);
      for (let k = 0; k < 3; k++) cell[k] += n[k];
    }
    cell[axis] = faceCoord - (sign < 0 ? s[axis] : 0);
    return { axis, sign, faceCoord, sizes: s, cell };
  }

  // 鼠标射线与放置平面求交，返回平面上的放置格（方块最小角坐标）
  cellOnPlane(axis, faceCoord, sign, sizes) {
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const ro = this.raycaster.ray.origin, rd = this.raycaster.ray.direction;
    const o = [ro.x, ro.y, ro.z], d = [rd.x, rd.y, rd.z];
    if (Math.abs(d[axis]) < 1e-6) return null;
    const t = (faceCoord - o[axis]) / d[axis];
    if (t <= 0.01) return null;
    const c = [0, 0, 0];
    for (let k = 0; k < 3; k++) c[k] = k === axis ? faceCoord - (sign < 0 ? sizes[k] : 0) : Math.floor(o[k] + d[k] * t);
    return c;
  }

  _beginStroke() {
    const plane = this.planeOf(this.target);
    this.stroke = { ...plane, snap: this.sd.toJSON(), placed: 0, lastCell: plane.cell.slice() };
    this._paintCell(plane.cell);
  }

  // 在指定格放置当前方块；拖拽中不立即做全量统计（节流到 loop / 松手时结算）
  _paintCell(cell) {
    const [x, y0, z] = cell;
    const type = this.pending.type;
    const dir = isOrientable(type) ? normDir(this.pending.dir) : 0;
    const s = blockDims(type, dir);
    const adj = this.resolvePlace(type, x, y0, z, dir);
    if (!adj) return false;
    const y = adj.y;
    if (x < -XZ_LIM || x + s[0] > XZ_LIM || z < -XZ_LIM || z + s[2] > XZ_LIM || y < Y_MIN || y + s[1] > Y_MAX) return false;
    const st = this.stroke;
    if (st) {
      // 整次拖拽只占一个撤销步骤（记录按下前的快照）
      if (st.placed === 0) { this.undoStack.push(st.snap); if (this.undoStack.length > 40) this.undoStack.shift(); }
    } else this.pushUndo();
    // 嵌入甲板层的设施：移除该格原有甲板结构方块（快照已记录，撤销可恢复）
    for (const id of adj.replace) { this.removeModel(id); this.sd.remove(id); }
    const ammo = this.pending.ammoAuto ? defaultAmmo(type, this.pending.params) : this.pending.ammo;
    this.sd.add(type, x, y, z, { ...this.pending.params }, ammo, dir);
    if (this.editBlockId !== null) { this.editBlockId = null; this.renderDetail(); }
    this.addModel(this.sd.blocks[this.sd.blocks.length - 1]);
    this.app.sfx.click();
    if (st) { st.placed++; this._dirty = true; this._dirtyAt = performance.now(); }
    else this.afterChange();
    return true;
  }

  _paintMove() {
    const st = this.stroke; if (!st) return;
    const c = this.cellOnPlane(st.axis, st.faceCoord, st.sign, st.sizes);
    if (!c) return;
    const prev = st.lastCell;
    if (prev[0] !== c[0] || prev[1] !== c[1] || prev[2] !== c[2]) {
      // 在格坐标上插值，鼠标划得很快也不会漏格
      const dx = c[0] - prev[0], dy = c[1] - prev[1], dz = c[2] - prev[2];
      const n = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
      for (let i = 1; i <= n; i++) {
        this._paintCell([Math.round(prev[0] + dx * i / n), Math.round(prev[1] + dy * i / n), Math.round(prev[2] + dz * i / n)]);
      }
      st.lastCell = c;
    }
    this.updateGhost(c);
    const html = `连续放置中 · 已放置 <b>${st.placed}</b> 块 · 松开左键结束`;
    if (html !== this._hoverHtml) { this._hoverHtml = html; $('b-hover').innerHTML = html; }
  }

  _endStroke(e) {
    const st = this.stroke; this.stroke = null;
    if (!st) return;
    if (st.placed === 0) {
      // 一格都没放成：原地点击时给普通放置的失败提示
      if (this.moved <= 4) {
        this.setMouse(e); this.target = this.pickTarget(); this.updateGhost();
        this.tryPlace(); this.updateHoverInfo();
      }
      return;
    }
    if (this._dirty) this._dirty = false;
    this.afterChange(); // 整次拖拽结束后统一结算统计 / 图表 / 存档
    this.setMouse(e); this.target = this.pickTarget(); this.updateGhost(); this.updateHoverInfo();
  }
  _endPending() { if (this._dirty) { this._dirty = false; this.afterChange(); } }
  updateLayerUI() {
    this.grid2.position.y = this.layer + 0.02;
    this.grid2.material.opacity = this.layer === 0 ? 0 : 0.45;
    if (this.target) this.onPointerMoveVirtual();
  }

  tryPlace() {
    const t = this.target;
    if (!t || !this.placeCell) return;
    const [x, y, z] = this.placeCell;
    const type = this.pending.type;
    const dir = isOrientable(type) ? normDir(this.pending.dir) : 0;
    const s = blockDims(type, dir);
    const adj = this.resolvePlace(type, x, y, z, dir);
    if (!adj) { this.toast('这里被占用了'); return; }
    const gy = adj.y;
    if (x < -XZ_LIM || x + s[0] > XZ_LIM || z < -XZ_LIM || z + s[2] > XZ_LIM || gy < Y_MIN || gy + s[1] > Y_MAX) { this.toast('超出建造范围'); return; }
    this.stroke = null;
    this._paintCell([x, y, z]);
    this.updateHoverInfo();
  }

  // 建造前旋转待放置方块的安装朝向（仅鱼雷管等可定向方块）；装好之后战斗中不可再转
  rotatePending(delta) {
    const type = this.pending.type;
    if (!isOrientable(type)) { this.toast(TT[type].name + ' 的朝向不可调整'); return; }
    this.pending.dir = normDir((this.pending.dir || 0) + delta);
    this.ghostKey = null; this._ghostCol = null;
    this.refreshGhostModel();
    this.updateGhost();
    this._refreshDirUI();
    this.updateHoverInfo();
    this.app.sfx.click?.();
  }

  // 调整已安装方块的朝向（编辑面板中）
  rotateBlock(b, dir) {
    dir = normDir(dir);
    if (!isOrientable(b.type) || (b.dir || 0) === dir) return;
    const s = blockDims(b.type, dir);
    if (b.x < -XZ_LIM || b.x + s[0] > XZ_LIM || b.z < -XZ_LIM || b.z + s[2] > XZ_LIM) { this.toast('旋转后会超出建造范围'); return; }
    if (!this.sd.canPlace(b.type, b.x, b.y, b.z, b.id, dir)) { this.toast('旋转后会与其它方块重叠，先腾出空间'); return; }
    this.pushUndo();
    this.removeModel(b.id);
    b.dir = dir;
    this.sd.touch();
    this.addModel(b);
    this.afterChange();
    this.renderBlockEditor();
    this.app.sfx.click?.();
  }

  // 仅更新朝向按钮的高亮与文字，不重建整个参数面板
  _refreshDirUI() {
    const cur = normDir(this.pending.dir || 0);
    document.querySelectorAll('[data-dir-pick]').forEach(btn => btn.classList.toggle('active', +btn.dataset.dirPick === cur));
    const lab = document.getElementById('pd-dir-val');
    if (lab) lab.textContent = DIR_NAMES[cur];
  }

  tryRemove() {
    const t = this.target;
    if (!t || t.hit !== 'block') return;
    this.pushUndo();
    if (this.editBlockId === t.block.id) { this.editBlockId = null; this.renderDetail(); }
    this.sd.remove(t.block.id);
    this.removeModel(t.block.id);
    this.app.sfx.hit?.();
    this.afterChange();
  }

  // ---------- 调色板 UI ----------
  buildUI() {
    // 模板下拉
    const sel = $('b-template');
    PLAYER_TEMPLATES.forEach((t, i) => {
      const o = document.createElement('option'); o.value = String(t.tier); o.textContent = `${t.tier} 级 · ${t.name}`;
      sel.appendChild(o);
    });
    // AI 自主设计：每次选择都会让 AI 现场设计一艘新船（舰型/线型/隔舱/武器/动力都由 AI 自己决定）
    const grp = document.createElement('optgroup'); grp.label = '🤖 AI 自主设计（每次不同）';
    for (let t = 1; t <= 5; t++) {
      const o = document.createElement('option'); o.value = 'ai-' + t; o.textContent = `${t} 级 · ${TIERS[t].name}（AI 自主设计）`;
      grp.appendChild(o);
    }
    sel.appendChild(grp);
    sel.addEventListener('change', () => {
      if (!sel.value) return;
      const val = sel.value; sel.value = '';
      this.pushUndo();
      let sd;
      if (val.startsWith('ai-')) {
        const tier = parseInt(val.slice(3), 10);
        const seed = Math.floor(Math.random() * 999999) + 1;
        const names = AI_NAMES[tier];
        sd = autoDesignShip(tier, seed, names[Math.floor(Math.random() * names.length)]);
        const st = fullStats(sd);
        this.toast(`🤖 AI 自主设计了「${sd.meta.name}」（${sd.meta.archetype}）：${st.count} 方块 · ${Math.round(st.weight)}t · 吃水 ${st.draft.toFixed(1)}m`);
      } else {
        const tier = parseInt(val, 10);
        sd = makeTemplate(tier);
        this.toast(`已载入模板：${sd.meta.name}（可继续修改）`);
      }
      this.sd = sd;
      $('b-name').value = sd.meta.name;
      this.clearModels();
      for (const b of this.sd.blocks) this.addModel(b);
      this.afterChange(true);
      this.app.sfx.click();
    });
    // 分类标签
    document.querySelectorAll('.ptab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.ptab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        this.buildPalette(tab.dataset.cat);
      });
    });
    this.buildPalette('structure');
    // 顶部按钮
    $('btn-b-undo').addEventListener('click', () => this.undo());
    $('btn-b-clear').addEventListener('click', () => {
      if (!this.sd.blocks.length) return;
      this.pushUndo();
      this.sd = new ShipData(); this.sd.meta = { name: this.sd.meta?.name || $('b-name').value };
      this.clearModels();
      this.afterChange(true);
    });
    $('btn-b-save').addEventListener('click', () => {
      this.sd.meta = { ...(this.sd.meta || {}), name: $('b-name').value.trim() || this.sd.meta?.name || '我的战舰' };
      this.flushChanged();
      this.app.saveCurrentShip($('b-save-name').value.trim() || $('b-name').value.trim() || '未命名战舰');
    });
    $('b-name').addEventListener('change', () => { this.sd.meta = { ...(this.sd.meta || {}), name: $('b-name').value.trim() || '我的战舰' }; this.notifyChanged(); });
    $('btn-b-menu').addEventListener('click', () => {
      if (!this.sd.blocks.length) { this.toast('船坞是空的，无法保存当前战舰'); }
      this.flushChanged();
      this.stop();
      this.app.updateMenu();
      this.app.showScreen('menu');
      this.app.sfx.click();
    });
    $('btn-b-setup').addEventListener('click', () => {
      $('b-name').dispatchEvent(new Event('change'));
      this.flushChanged();
      this.app.gotoSetup();
      this.app.sfx.click();
    });
  }

  buildPalette(cat) {
    const keys = cat === 'structure' ? STRUCTURE_KEYS : cat === 'weapon' ? WEAPON_KEYS : cat === 'aviation' ? AVIATION_KEYS : POWER_KEYS;
    const grid = $('palette-grid');
    grid.innerHTML = '';
    for (const type of keys) {
      const t = TT[type];
      const s = blockSize(type);
      const btn = document.createElement('button');
      btn.className = 'pal-item' + (this.pending.type === type ? ' active' : '');
      btn.dataset.type = type;
      const w = blockBaseWeight(type, defaultParams(type));
      btn.innerHTML = `<span class="pal-swatch" style="background:${hex(t.color)}"></span><span class="pal-name">${t.name}<div class="pal-sub">${s[0]}×${s[1]}×${s[2]} · ${w.toFixed(1)}t · 强${Math.round(blockStrength(type, defaultParams(type)))}</div></span>`;
      btn.addEventListener('click', () => { this.selectType(type); });
      grid.appendChild(btn);
    }
  }

  selectType(type) {
    this.editBlockId = null;
    this.pending.type = type;
    this.pending.dir = defaultDir(type);
    this._ghostCol = null;
    this.pending.params = defaultParams(type);
    this.pending.ammoAuto = true;
    this.pending.ammo = (TT[type].cat === 'weapon' || TT[type].cat === 'ammo') ? defaultAmmo(type, this.pending.params) : null;
    document.querySelectorAll('.pal-item').forEach(el => el.classList.toggle('active', el.dataset.type === type));
    this.refreshGhostModel();
    this.renderDetail();
    this.updateGhost();
  }

  // 朝向选择（仅可定向方块：鱼雷管）
  _dirPickHtml(cur) {
    cur = normDir(cur);
    let h = `<div class="pd-dir"><div class="pd-dir-head"><span>安装朝向</span><b id="pd-dir-val">${DIR_NAMES[cur]}</b></div><div class="pd-dir-btns">`;
    for (let d = 0; d < 4; d++) h += `<button type="button" class="btn btn-sm dir-btn${d === cur ? ' active' : ''}" data-dir-pick="${d}">${DIR_SHORT[d]}</button>`;
    h += `</div><div class="pd-tip">按 <b>R</b> 或点按钮在建造时旋转 90°；装好后朝向固定，战斗中不能转动。</div></div>`;
    return h;
  }
  _bindDirPick(box, onPick) {
    box.querySelectorAll('[data-dir-pick]').forEach(btn => btn.addEventListener('click', () => onPick(parseInt(btn.dataset.dirPick, 10))));
  }

  // 弹药快捷按钮（清空 / −10 / +10 / 默认）
  _ammoQuickHtml(def) {
    return `<div class="pd-quick">
      <button type="button" class="btn btn-sm" data-ammo-set="0">清空</button>
      <button type="button" class="btn btn-sm" data-ammo-add="-10">−10</button>
      <button type="button" class="btn btn-sm" data-ammo-add="10">+10</button>
      <button type="button" class="btn btn-sm" data-ammo-set="${def}">默认 ${def}</button>
    </div>`;
  }

  renderDetail() {
    const type = this.pending.type, t = TT[type], p = this.pending;
    const s = blockSize(type);
    const box = $('palette-detail');
    const w = blockWeight(type, p.params);
    const ammoW = (p.ammo || 0) * ammoWeight(type, p.params);
    const hasAmmo = t.cat === 'weapon' && this._hasAmmo(type);
    const defAmmo = hasAmmo ? defaultAmmo(type, p.params) : 0;
    let html = `<div class="pd-name">${t.name}</div><div class="pd-desc">${t.desc}</div>`;
    html += `<div class="pd-row"><span>尺寸</span><b>${s[0]} × ${s[1]} × ${s[2]} 格</b></div>`;
    html += `<div class="pd-row"><span>本体重量</span><b id="pd-bw">${w.toFixed(2)} t</b></div>`;
    html += `<div class="pd-row"><span>结构强度</span><b id="pd-str">${Math.round(blockStrength(type, p.params))}</b></div>`;
    if (t.cat === 'weapon') {
      html += `<div class="pd-row"><span>射程</span><b id="pd-range">${Math.round(rangeOf(type, p.params))} m</b></div>`;
      html += `<div class="pd-row"><span>射速</span><b id="pd-rate">${fireRate(type, p.params)} 发/分</b></div>`;
      html += `<div class="pd-row"><span>单发伤害</span><b id="pd-dmg">${Math.round(damageOf(type, p.params))}</b></div>`;
      if (blastOf(type, p.params) > 0) html += `<div class="pd-row"><span>爆炸杀伤半径</span><b id="pd-blast">${blastOf(type, p.params).toFixed(1)} m</b></div>`;
      const f = blockFacing(type);
      if (f !== 'fixed') html += `<div class="pd-row"><span>朝向</span><b>${f === 'front' ? '固定朝船首 (+X)' : f === 'back' ? '固定朝船尾 (-X)' : f === 'rotary' ? '可 360° 旋转' : '无方向限制'}</b></div>`;
    }
    if (t.cat === 'ammo') {
      html += `<div class="pd-row"><span>类型</span><b>虚拟舰载机（航空弹药，不占甲板）</b></div>`;
      html += `<div class="pd-row"><span>单块储量</span><b>1 架次</b></div>`;
      html += `<div class="pd-row"><span>放飞条件</span><b>升降平台（与甲板齐平同层放置），按住 W 加速滑跑（甲板不足会冲出坠海）</b></div>`;
      html += `<div class="pd-row"><span>着舰条件</span><b>阻拦索（与甲板同层齐平）</b></div>`;
    }
    if (t.cat === 'power') {
      if (isOrientable(type)) html += `<div class="pd-row"><span>朝向</span><b>安装时可选（装好后固定，朝船尾推进效率最高）</b></div>`;
      else html += `<div class="pd-row"><span>朝向</span><b>无方向限制</b></div>`;
      if (type === 'reactor') html += reactorRowsHtml(p.params, 'pd');
      if (type === 'turbine') html += `<div class="pd-row"><span>推进功率（计入动力上限）</span><b id="pd-tpow">${p.params.power ?? 250} MW</b></div>`;
    }
    if (t.cat === 'weapon') html += specInfoHtml(type, p.params, 'pd');
    if (hasSpec(type)) html += specPickHtml(type, p.params.spec || 'std', 'pd');
    if (isOrientable(type)) html += this._dirPickHtml(p.dir || 0);
    if (t.params) {
      for (const pr of t.params) {
        if (pr.type === 'choice') continue;
        const v = p.params[pr.key] ?? pr.def;
        html += `<div class="pd-param"><label><span>${pr.label}</span><b id="pv-${pr.key}">${v}${pr.unit}</b></label><input type="range" data-key="${pr.key}" min="${pr.min}" max="${pr.max}" step="${pr.step || 1}" value="${v}"></div>`;
      }
    }
    if (hasAmmo) {
      html += `<div class="pd-ammo"><span>弹药数量（${ammoName(type)}）</span><input class="input" id="pd-ammo-input" type="number" min="0" max="999" step="1" value="${p.ammo ?? 0}"></div>`;
      html += this._ammoQuickHtml(defAmmo);
      html += `<div class="pd-row"><span>弹药重量</span><b id="pd-aw">${ammoW.toFixed(2)} t</b></div>`;
      html += `<div class="pd-row"><span>单发弹药重</span><b id="pd-unit">${ammoWeight(type, p.params).toFixed(3)} t</b></div>`;
      html += `<div class="pd-row"><span>单块总重</span><b id="pd-tw">${(w + ammoW).toFixed(2)} t</b></div>`;
      html += `<div class="pd-tip">放置后仍可把鼠标移到舰上的武器方块按 <b>F</b> 单独调整弹药。</div>`;
    }
    box.innerHTML = html;
    box.querySelectorAll('input[type=range]').forEach(inp => {
      inp.addEventListener('input', () => {
        const key = inp.dataset.key;
        p.params[key] = parseFloat(inp.value);
        const pr = t.params.find(x => x.key === key);
        const lab = document.getElementById('pv-' + key);
        if (lab) lab.textContent = `${inp.value}${pr.unit}`;
        if (p.ammoAuto) p.ammo = defaultAmmo(type, p.params);
        this.ghostKey = null; this.refreshGhostModel();
        this._refreshDetailValues();
        this.updateGhost();
      });
    });
    const ai = document.getElementById('pd-ammo-input');
    const setAmmo = (v) => {
      p.ammoAuto = false;
      p.ammo = Math.max(0, Math.min(999, Math.floor(Number.isFinite(v) ? v : 0)));
      if (document.activeElement !== ai) ai.value = p.ammo;
      this._refreshDetailValues();
    };
    if (ai) {
      ai.addEventListener('input', () => setAmmo(parseFloat(ai.value)));
      ai.addEventListener('change', () => setAmmo(parseFloat(ai.value)));
    }
    box.querySelectorAll('[data-ammo-set]').forEach(b => b.addEventListener('click', () => setAmmo(parseInt(b.dataset.ammoSet, 10))));
    box.querySelectorAll('[data-ammo-add]').forEach(b => b.addEventListener('click', () => setAmmo((p.ammo || 0) + parseInt(b.dataset.ammoAdd, 10))));
    this._bindSpecPick(box, 'pd', (v) => {
      p.params.spec = v;
      this.ghostKey = null; this.refreshGhostModel();
      this._refreshDetailValues();
      this.updateGhost();
    });
    this._bindDirPick(box, (d) => { this.pending.dir = d; this.ghostKey = null; this._ghostCol = null; this.refreshGhostModel(); this.updateGhost(); this._refreshDirUI(); this.updateHoverInfo(); });
  }

  _bindSpecPick(box, idPrefix, onPick) {
    box.querySelectorAll('[data-spec-pick]').forEach(btn => btn.addEventListener('click', () => {
      const v = btn.dataset.specPick;
      box.querySelectorAll('[data-spec-pick]').forEach(b2 => b2.classList.toggle('active', b2 === btn));
      const lab = document.getElementById(idPrefix + '-spec-val');
      if (lab) lab.textContent = SPEC_LABELS[v] || '标准';
      onPick(v);
    }));
  }

  // 该方块是否有可由玩家设定的弹药（雷达等没有弹药）
  _hasAmmo(type) { return TT[type].cat === 'weapon' && ammoWeight(type, defaultParams(type)) > 0; }

  _refreshDetailValues() {
    const type = this.pending.type, p = this.pending, t = TT[type];
    const w = blockWeight(type, p.params), uw = ammoWeight(type, p.params), aw = (p.ammo || 0) * uw;
    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    set('pd-bw', `${w.toFixed(2)} t`);
    set('pd-str', `${Math.round(blockStrength(type, p.params))}`);
    setSpecInfo(type, p.params, 'pd');
    if (type === 'reactor') setReactorRows(p.params, 'pd');
    if (type === 'turbine') set('pd-tpow', `${p.params.power ?? 250} MW`);
    if (t.cat === 'weapon') {
      set('pd-range', `${Math.round(rangeOf(type, p.params))} m`);
      set('pd-rate', `${fireRate(type, p.params)} 发/分`);
      set('pd-dmg', `${Math.round(damageOf(type, p.params))}`);
      if (blastOf(type, p.params) > 0) set('pd-blast', `${blastOf(type, p.params).toFixed(1)} m`);
      set('pd-unit', `${uw.toFixed(3)} t`);
      set('pd-aw', `${aw.toFixed(2)} t`);
      set('pd-tw', `${(w + aw).toFixed(2)} t`);
      const ai = document.getElementById('pd-ammo-input');
      if (ai && document.activeElement !== ai) ai.value = p.ammo ?? 0;
    }
  }

  // ---------- 已放置方块编辑器（按 F） ----------
  openBlockEditor(id) {
    const b = this.sd.blockById(id);
    if (!b) return;
    this.editBlockId = id;
    this.renderBlockEditor();
    const el = document.querySelector('.pd-editing');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }
  closeBlockEditor() { this.editBlockId = null; this.renderDetail(); }

  renderBlockEditor() {
    const b = this.editBlockId !== null ? this.sd.blockById(this.editBlockId) : null;
    if (!b) { this.editBlockId = null; this.renderDetail(); return; }
    const type = b.type, t = TT[type], p = b.params, s = blockSize(type);
    const box = $('palette-detail');
    const def = defaultAmmo(type, p);
    const cur = Math.max(0, Math.round(b.ammo[type] ?? 0));
    let html = `<div class="pd-editing"><div class="pd-name">⚙ 调整舰上方块：${t.name}</div>
      <div class="pd-desc">该方块已安装在舰上 (${b.x}, ${b.y}, ${b.z})。修改弹药数量或口径参数会立即改变整舰重量、吃水与性能。</div></div>`;
    html += `<div class="pd-row"><span>尺寸</span><b>${s[0]} × ${s[1]} × ${s[2]} 格</b></div>`;
    html += `<div class="pd-row"><span>本体重量</span><b id="ed-bw">${blockWeight(type, p).toFixed(2)} t</b></div>`;
    html += `<div class="pd-row"><span>结构强度</span><b id="ed-str">${Math.round(blockStrength(type, p))}</b></div>`;
    html += `<div class="pd-row"><span>射程</span><b id="ed-range">${Math.round(rangeOf(type, p))} m</b></div>`;
    html += `<div class="pd-row"><span>射速</span><b id="ed-rate">${fireRate(type, p)} 发/分</b></div>`;
    html += `<div class="pd-row"><span>单发伤害</span><b id="ed-dmg">${Math.round(damageOf(type, p))}</b></div>`;
    if (blastOf(type, p) > 0) html += `<div class="pd-row"><span>爆炸杀伤半径</span><b id="ed-blast">${blastOf(type, p).toFixed(1)} m</b></div>`;
    const f = blockFacing(type);
    if (isOrientable(type)) html += this._dirPickHtml(b.dir || 0);
    else html += `<div class="pd-row"><span>朝向</span><b>${f === 'front' ? '固定朝船首 (+X)' : f === 'back' ? '固定朝船尾 (-X)' : f === 'rotary' ? '可 360° 旋转' : '无方向限制'}</b></div>`;
    if (hasSpec(type)) html += specInfoHtml(type, p, 'ed');
    if (hasSpec(type)) html += specPickHtml(type, p.spec || 'std', 'ed');
    if (type === 'reactor') html += reactorRowsHtml(p, 'ed');
    if (type === 'turbine') html += `<div class="pd-row"><span>推进功率（计入动力上限）</span><b id="ed-tpow">${p.power ?? 250} MW</b></div>`;
    if (t.params) {
      for (const pr of t.params) {
        if (pr.type === 'choice') continue;
        const v = p[pr.key] ?? pr.def;
        html += `<div class="pd-param"><label><span>${pr.label}</span><b id="ev-${pr.key}">${v}${pr.unit}</b></label><input type="range" data-key="${pr.key}" min="${pr.min}" max="${pr.max}" step="${pr.step || 1}" value="${v}"></div>`;
      }
    }
    html += `<div class="pd-ammo"><span>弹药数量（${ammoName(type)}）</span><input class="input" id="ed-ammo-input" type="number" min="0" max="999" step="1" value="${cur}"></div>`;
    html += this._ammoQuickHtml(def);
    html += `<div class="pd-row"><span>弹药重量</span><b id="ed-aw">${(cur * ammoWeight(type, p)).toFixed(2)} t</b></div>`;
    html += `<div class="pd-row"><span>单发弹药重</span><b id="ed-unit">${ammoWeight(type, p).toFixed(3)} t</b></div>`;
    html += `<div class="pd-row"><span>单块总重</span><b id="ed-tw">${(blockWeight(type, p) + cur * ammoWeight(type, p)).toFixed(2)} t</b></div>`;
    html += `<div class="pd-editor-foot"><button type="button" class="btn btn-sm btn-primary" id="ed-done">✓ 完成（Esc）</button></div>`;
    box.innerHTML = html;

    const refresh = () => {
      const w = blockWeight(type, p), uw = ammoWeight(type, p), aw = (b.ammo[type] || 0) * uw;
      const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
      set('ed-bw', `${w.toFixed(2)} t`); set('ed-str', `${Math.round(blockStrength(type, p))}`);
      set('ed-range', `${Math.round(rangeOf(type, p))} m`); set('ed-rate', `${fireRate(type, p)} 发/分`);
      set('ed-dmg', `${Math.round(damageOf(type, p))}`);
      if (blastOf(type, p) > 0) set('ed-blast', `${blastOf(type, p).toFixed(1)} m`);
      set('ed-unit', `${uw.toFixed(3)} t`); set('ed-aw', `${aw.toFixed(2)} t`); set('ed-tw', `${(w + aw).toFixed(2)} t`);
      setSpecInfo(type, p, 'ed');
      if (type === 'reactor') setReactorRows(p, 'ed');
      if (type === 'turbine') set('ed-tpow', `${p.power ?? 250} MW`);
    };
    const applyAmmo = (v) => {
      v = Math.max(0, Math.min(999, Math.floor(Number.isFinite(v) ? v : 0)));
      b.ammo[type] = v;
      const ai = document.getElementById('ed-ammo-input');
      if (ai && document.activeElement !== ai) ai.value = v;
      refresh();
      this.afterChange();
    };
    box.querySelectorAll('input[type=range]').forEach(inp => inp.addEventListener('input', () => {
      const key = inp.dataset.key;
      p[key] = parseFloat(inp.value);
      const pr = t.params.find(x => x.key === key);
      const lab = document.getElementById('ev-' + key);
      if (lab) lab.textContent = `${inp.value}${pr.unit}`;
      this.removeModel(b.id); this.addModel(b);
      refresh();
      this.afterChange();
    }));
    const ai = document.getElementById('ed-ammo-input');
    ai.addEventListener('input', () => applyAmmo(parseFloat(ai.value)));
    ai.addEventListener('change', () => applyAmmo(parseFloat(ai.value)));
    box.querySelectorAll('[data-ammo-set]').forEach(btn => btn.addEventListener('click', () => applyAmmo(parseInt(btn.dataset.ammoSet, 10))));
    box.querySelectorAll('[data-ammo-add]').forEach(btn => btn.addEventListener('click', () => applyAmmo((b.ammo[type] || 0) + parseInt(btn.dataset.ammoAdd, 10))));
    this._bindSpecPick(box, 'ed', (v) => { p.spec = v; this.removeModel(b.id); this.addModel(b); refresh(); this.afterChange(); });
    this._bindDirPick(box, (d) => this.rotateBlock(b, d));
    $('ed-done').addEventListener('click', () => this.closeBlockEditor());
  }

  // ---------- 实时性能面板 ----------
  updateStatsUI(st) {
    const body = $('stats-body');
    const warn = $('stats-warn');
    if (!st.count) {
      body.innerHTML = `<div class="empty-tip">船坞是空的。从左侧选择方块开始搭建，或在顶部载入模板。</div>`;
      warn.innerHTML = '';
      return;
    }
    const knots = st.speed * 1.944;
    const turnDeg = st.turnDeg;
    const draftPct = Math.min(100, st.submergedFrac * 100);
    const draftSafe = Math.max(0, 100 - draftPct);
    const flexScore = Math.round(Math.min(100, turnDeg / 0.65));
    let powerScore = 100;
    // 稳定性
    const stab = Math.round(st.stability * 100);
    let html = `
      <div class="stat-big">
        <div><div class="k">预测吃水</div><div class="v">${st.draft.toFixed(1)}<small>m</small></div></div>
        <div><div class="k">最高速度</div><div class="v">${knots.toFixed(0)}<small>节</small></div></div>
      </div>
      <div class="stat-row"><span>吃水深度（占船高）</span><b class="${draftPct > 82 ? 'bad' : draftPct > 68 ? 'warn' : 'good'}">${draftPct.toFixed(0)}%</b></div>
      <div class="meter"><i class="${draftPct > 82 ? 'danger' : draftPct > 68 ? 'warn' : ''}" style="width:${draftPct}%"></i></div>
      <div class="stat-row" style="margin-top:6px"><span>灵活度（转向 ${turnDeg.toFixed(1)}°/s）</span><b class="${turnDeg < 6 ? 'bad' : turnDeg < 12 ? 'warn' : 'good'}">${flexScore}</b></div>
      <div class="meter"><i class="${turnDeg < 6 ? 'danger' : turnDeg < 12 ? 'warn' : ''}" style="width:${flexScore}%"></i></div>
      <div class="stat-row" style="margin-top:8px"><span>总重量</span><b>${st.weight.toFixed(1)} t</b></div>
      <div class="stat-row"><span>其中弹药</span><b>${st.ammoWeight.toFixed(1)} t</b></div>
      <div class="stat-row"><span>推力 / 推进器</span><b>${st.thrust.toFixed(0)} ${st.propCount ? '(' + st.propCount + ' 桨)' : ''}</b></div>
      <div class="stat-row"><span>动力上限（${st.reactorCount ? `涡轮 ${(st.turbinePower || 0).toFixed(0)} + 反应堆 ${(st.reactorPower || 0).toFixed(0)}` : '涡轮 ' + (st.enginePower || 0)} MW）</span><b class="${st.powerSaturated ? 'warn' : ''}">${st.thrust.toFixed(0)} / ${(st.powerCap || 0).toFixed(0)}${st.powerSaturated ? ' · 已饱和' : ''}</b></div>
      <div class="stat-row"><span>稳定性（重心-浮心）</span><b class="${stab < 35 ? 'bad' : stab < 60 ? 'warn' : 'good'}">${stab}%</b></div>
      <div class="stat-row"><span>干舷高度（水线到船顶）</span><b>${st.freeboard.toFixed(1)} m</b></div>
      <div class="stat-row"><span>空心浮力（船内封闭空气）</span><b>${st.airVolume ?? 0} m³</b></div>
      ${st.airVolume > 0 ? `<div class="stat-row"><span>封闭舱室（隔舱壁分隔）</span><b>${st.airCompCount || 1} 个</b></div>` : ''}
      <div class="stat-row"><span>方块数量</span><b>${st.count}</b></div>
      <div class="stat-row"><span>船体尺寸</span><b>${st.bbox.l} × ${st.bbox.w} × ${st.bbox.h} m</b></div>
      <div class="stat-row"><span>承重比（最大浮力/重量）</span><b>${st.sunk ? '不足' : ((st.displacement ?? st.volume * 1.025) / Math.max(1, st.weight)).toFixed(2) + '×'}</b></div>
    `;
    body.innerHTML = html;
    // 警告
    const w = [];
    if (st.sunk) w.push(['bad', '⚓ 浮力不足：这艘船会直接沉没！减轻重量，或用船底+船壳围出空心舱室（内部空气也提供浮力）']);
    else if (st.waterlineY > st.maxY - 1.3) w.push(['warn', '⚠ 甲板几乎贴到水面，稍微受损就可能进水沉没']);
    if (st.thrust <= 1) w.push(['bad', st.propCount > 0 && this.sd.blocks.some(b => b.type === 'propeller' && propWeights(b, st).thrust <= 0) ? '没有推进力：螺旋桨未完全浸没在水下（被水线淹没/在船壳外露处不出力），请装到水线以下；涡轮机也需浸没' : '没有推进力：请安装螺旋桨（船尾水下）或涡轮机（水线下）']);
    else {
      const propOk = st.thrust > 0;
      const dryProps = st.propCount > 0 ? this.sd.blocks.filter(b => b.type === 'propeller' && propWeights(b, st).thrust <= 0).length : 0;
      if (dryProps > 0) w.push(['warn', `有 ${dryProps} 个螺旋桨没有完全浸没在水下（桨叶露出水面），不会产生推力：请把它装到水线以下（吃水线以下且桨叶不露出水面）`]);
      if (st.propCount === 0 && st.turbineCount === 0) w.push(['bad', '没有动力方块']);
      if (st.powerSaturated) w.push(['warn', `动力系统已达上限：推进器总需求 ${st.rawThrust.toFixed(0)} 超过上限 ${st.powerCap.toFixed(0)}（辅助 ${PROP_AUX_THRUST} + 动力总功率 ${(st.enginePower || 0).toFixed(0)} MW × ${PROP_THRUST_PER_MW}，其中涡轮 ${(st.turbinePower || 0).toFixed(0)} MW、反应堆 ${(st.reactorPower || 0).toFixed(0)} MW），再堆螺旋桨也不会提高最高速度；请增加涡轮机/反应堆功率或减少螺旋桨`]);
      const misDir = this.sd.blocks.filter(b => (b.type === 'propeller' || b.type === 'turbine') && (b.dir ?? 2) !== 2).length;
      if (misDir > 0) w.push(['warn', `有 ${misDir} 个螺旋桨/涡轮机未朝船尾，推进效率会明显下降（朝船尾最高）`]);
    }
    if (!this.sd.blocks.some(b => TT[b.type].cat === 'weapon')) w.push(['warn', '未安装任何武器']);
    if (!this.sd.blocks.some(b => b.type === 'radar')) w.push(['warn', '没有雷达：战场上只能目视发现 450m 内的敌人']);
    if (st.speed > 0 && st.speed < 4) w.push(['warn', '航速过慢（' + knots.toFixed(0) + ' 节），容易被集火']);
    if (st.stability < 0.4) w.push(['warn', '重心偏离浮心，船体不稳定，易倾覆；可加宽船体或降低重心']);
    if (this.sd.blocks.some(b => b.type === 'torpedo')) w.push(['tip', '鱼雷管安装时可选择朝向（按 R 旋转），装好后固定不可转动；舷侧鱼雷管也能向侧面发射']);
    if (!(st.airVolume > 0)) w.push(['tip', '提示：用船壳围出中空的舱室（内部不必填满），里面的空气也能排水提供浮力（每 1m³ 约多托 1 吨）']);
    else w.push(['tip', `提示：空心船被击穿时水只灌满破口所在的舱室（当前 ${st.airCompCount || 1} 个）；用船壳/装甲做隔舱壁分隔，可避免一个破口整舰进水`]);
    if (!w.length) w.push(['ok', '✓ 各项指标正常，可以下水试航']);
    warn.innerHTML = w.map(([cls, text]) => `<div class="warn-item ${cls}">${text}</div>`).join('');
  }

  // ---------- 俯视图与侧视图 ----------
  drawDiagrams(st) {
    // 俯视图
    const cv = $('b-diagram'); const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    drawTopView(ctx, cv.width, cv.height, this.sd.blocks.map(b => ({ ...b, alive: true })), st, null);
    // 侧视图（吃水）
    const sv = $('b-side'); const sctx = sv.getContext('2d');
    sctx.clearRect(0, 0, sv.width, sv.height);
    drawSideView(sctx, sv.width, sv.height, this.sd.blocks, st);
  }

  toast(msg) { this.app.builderToast(msg); }
}

// 共享绘制函数（船坞与战斗的舰体情况图）
export function drawTopView(ctx, W, H, blocks, st, hpMap) {
  ctx.clearRect(0, 0, W, H);
  if (!blocks.length) return;
  const pad = 10;
  const bw = Math.max(1, st.maxX - st.minX), bd = Math.max(1, st.maxZ - st.minZ);
  const sc = Math.min((W - pad * 2) / bw, (H - pad * 2) / bd);
  const ox = W / 2 - (st.minX + bw / 2) * sc, oz = H / 2 - (st.minZ + bd / 2) * sc;
  // 背景网格
  ctx.strokeStyle = 'rgba(20, 100, 150, .10)'; ctx.lineWidth = 1;
  for (let gx = 0; gx < W; gx += 16) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
  for (let gy = 0; gy < H; gy += 16) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }
  // 船体：按填充色分组一次性绘制（方块上千时比逐块 fillRect 快很多）
  const byColor = new Map();
  for (const b of blocks) {
    const s = blockDims(b.type, b.dir || 0);
    let key;
    if (b.alive === false) key = 'dead';
    else {
      const col = TT[b.type].color;
      const r = (col >> 16) & 255, g = (col >> 8) & 255, bl = col & 255;
      const hp = hpMap ? hpMap.get(b.id) : 1;
      const f = hp === undefined ? 1 : hp;
      const k = 0.8 + 0.2 * f;
      key = `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(bl * k)})`;
    }
    let arr = byColor.get(key);
    if (!arr) byColor.set(key, arr = []);
    arr.push(ox + b.x * sc, oz + b.z * sc, s[0] * sc - 0.5, s[2] * sc - 0.5);
  }
  for (const [key, arr] of byColor) {
    ctx.fillStyle = key === 'dead' ? 'rgba(220,60,50,.22)' : key;
    ctx.beginPath();
    for (let i = 0; i < arr.length; i += 4) ctx.rect(arr[i], arr[i + 1], arr[i + 2], arr[i + 3]);
    ctx.fill();
  }
  // 方块描边（浅色背景下增强对比；方块很多时合并为一条路径）
  ctx.save();
  ctx.strokeStyle = 'rgba(18, 58, 90, .30)'; ctx.lineWidth = 0.6;
  ctx.beginPath();
  for (const b of blocks) {
    if (b.alive === false) continue;
    const s = blockDims(b.type, b.dir || 0);
    ctx.rect(ox + b.x * sc + 0.3, oz + b.z * sc + 0.3, s[0] * sc - 0.8, s[2] * sc - 0.8);
  }
  ctx.stroke();
  ctx.restore();
  // 损毁标记
  if (hpMap) {
    for (const b of blocks) {
      if (b.alive === false) {
        const s = blockSize(b.type);
        const x = ox + b.x * sc, z = oz + b.z * sc, w = s[0] * sc, h = s[2] * sc;
        ctx.strokeStyle = 'rgba(205, 50, 42, .85)'; ctx.lineWidth = 1.3;
        ctx.beginPath(); ctx.moveTo(x + 1, z + 1); ctx.lineTo(x + w - 1, z + h - 1); ctx.moveTo(x + w - 1, z + 1); ctx.lineTo(x + 1, z + h - 1); ctx.stroke();
      }
    }
  }
  // 航向箭头（船首）
  ctx.fillStyle = '#1a7ab8';
  ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
  ctx.fillText('船首 ▲', W / 2, 11);
  ctx.strokeStyle = 'rgba(20, 90, 140, .25)'; ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
}

export function drawSideView(ctx, W, H, blocks, st) {
  ctx.clearRect(0, 0, W, H);
  if (!blocks.length) return;
  const pad = 10;
  const bw = Math.max(1, st.maxX - st.minX), bh = Math.max(1, st.maxY - st.minY);
  const sc = Math.min((W - pad * 2) / bw, (H - pad * 2 - 10) / (bh + 1.5));
  const ox = W / 2 - (st.minX + bw / 2) * sc;
  const oy = H - 12 + st.minY * sc; // y 轴：向上为 -
  // 水体
  const wy = oy - st.waterlineY * sc;
  ctx.fillStyle = 'rgba(48, 142, 198, .28)';
  ctx.fillRect(0, wy, W, H - wy);
  // 水线以下的封闭空气舱并未进水：把舱内空气格从水体里挖掉，避免干舱显示成有水
  if (st.airComps && st.airComps.length) {
    for (const comp of st.airComps) for (const c of comp.cells) {
      const top = oy - (c[1] + 1) * sc, bot = oy - c[1] * sc;
      const y0 = Math.max(top, wy);
      if (bot <= y0 + 0.01) continue;
      ctx.clearRect(ox + c[0] * sc, y0, sc, bot - y0);
    }
  }
  for (const b of blocks) {
    const s = blockDims(b.type, b.dir || 0);
    const col = TT[b.type].color;
    ctx.fillStyle = `rgb(${(col >> 16) & 255},${(col >> 8) & 255},${col & 255})`;
    ctx.fillRect(ox + b.x * sc, oy - (b.y + s[1]) * sc, s[0] * sc - 0.4, s[1] * sc - 0.4);
    ctx.strokeStyle = 'rgba(18, 58, 90, .28)'; ctx.lineWidth = 0.5;
    ctx.strokeRect(ox + b.x * sc + 0.2, oy - (b.y + s[1]) * sc + 0.2, s[0] * sc - 0.8, s[1] * sc - 0.8);
  }
  // 水线
  ctx.strokeStyle = 'rgba(14, 128, 190, .95)'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(0, wy); ctx.lineTo(W, wy); ctx.stroke();
  ctx.fillStyle = 'rgba(10, 100, 155, .95)'; ctx.font = '10px sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(`水线 吃水 ${st.draft.toFixed(1)}m`, 6, Math.min(H - 3, wy + 12));
  ctx.strokeStyle = 'rgba(20, 90, 140, .25)'; ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
}
