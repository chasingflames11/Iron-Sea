// 弹药系统：炮弹、鱼雷、导弹、火箭弹、深水炸弹、拦截弹
import * as THREE from '../lib/three.module.js';
import { damageOf, blastOf, blastFalloff, ammoWeight, rangeOf, TORPEDO_SPEED, TORPEDO_AIR_SPEED, ROCKET_SPEED, gunMuzzleSpeed, specOf, interceptChance, combinedInterceptChance } from './data.js?v=0.1.4';
import { waveHeight, clamp } from './naval.js?v=0.1.4';


const G = 18;
const AA_SHIP_DMG_MUL = 0.15; // 防空炮弹对舰体伤害系数（小口径高爆弹几乎打不穿舰体装甲） // 重力加速度（游戏化）
const v3 = (x, y, z) => new THREE.Vector3(x, y, z);
// 点 p 到线段 ab 的最短距离平方（拦截弹高速飞行时的扫掠碰撞用）
function segDistSq(a, b, p) {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = len2 > 1e-9 ? (apx * abx + apy * aby + apz * abz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return dx * dx + dy * dy + dz * dz;
}

const distPointSegSq = segDistSq;
const M = {
  shell: new THREE.MeshBasicMaterial({ color: 0xffe08a }),
  aaShell: new THREE.MeshBasicMaterial({ color: 0xffd166, toneMapped: false }),
  mgTracer: new THREE.MeshBasicMaterial({ color: 0xfff2a0, toneMapped: false }),
  bomb: new THREE.MeshStandardMaterial({ color: 0x3a4048, metalness: 0.5, roughness: 0.45 }),
  bombTip: new THREE.MeshStandardMaterial({ color: 0xc9a227, metalness: 0.5, roughness: 0.4 }),
  shellEnemy: new THREE.MeshBasicMaterial({ color: 0xffa050 }),
  ciwsTracer: new THREE.MeshBasicMaterial({ color: 0xffffd0, toneMapped: false }),
  ciwsHalo: new THREE.MeshBasicMaterial({ color: 0xffa321, transparent: true, opacity: 0.4, depthWrite: false, toneMapped: false }),
  missile: new THREE.MeshStandardMaterial({ color: 0xdfe4ea, metalness: 0.4, roughness: 0.4 }),
  missileRed: new THREE.MeshStandardMaterial({ color: 0xd24040, metalness: 0.4, roughness: 0.4 }),
  torpedo: new THREE.MeshStandardMaterial({ color: 0x3b4f63, metalness: 0.5, roughness: 0.4 }),
  rocket: new THREE.MeshStandardMaterial({ color: 0xb06030, metalness: 0.3, roughness: 0.5 }),
  depth: new THREE.MeshStandardMaterial({ color: 0x2f3a44, metalness: 0.5, roughness: 0.4 }),
};
const GEO = {
  shell: new THREE.SphereGeometry(1, 6, 5),
  // 近防炮弹丸：细长曳光弹（沿 +Z 指向速度方向）
  ciwsTracer: (() => { const g = new THREE.CylinderGeometry(0.1, 0.1, 5.2, 6); g.rotateX(Math.PI / 2); return g; })(),
  rocket: (() => { const g = new THREE.CylinderGeometry(0.07, 0.07, 0.95, 6); g.rotateX(Math.PI / 2); return g; })(),
  missile: (() => { const g = new THREE.CylinderGeometry(0.14, 0.14, 1.7, 8); g.rotateZ(-Math.PI / 2); return g; })(),
  torpedo: (() => { const g = new THREE.CylinderGeometry(0.17, 0.17, 1.7, 8); g.rotateZ(-Math.PI / 2); return g; })(),
  depth: new THREE.CylinderGeometry(0.3, 0.3, 0.6, 10),
  aaTracer: (() => { const g = new THREE.CylinderGeometry(0.07, 0.07, 2.6, 5); g.rotateX(Math.PI / 2); return g; })(),
  mgTracer: (() => { const g = new THREE.CylinderGeometry(0.045, 0.045, 2.2, 4); g.rotateX(Math.PI / 2); return g; })(),
};

export class Weapons {
  constructor(game) {
    this.game = game;
    this.list = [];
    this.uid = 1;
  }

  add(o) { o.age = 0; o.id = this.uid++; this.list.push(o); return o; }

  // ================= 联机快照：武器序列化（主机） / 纯视觉重建与关键帧插值（客机） =================
  // 紧凑数组：[id, kindCode, subCode, team, x,y,z, vx,vy,vz, stateCode, aux]
  // kindCode: 0=炮弹 1=火箭弹 2=鱼雷 3=导弹 4=深弹 5=防空炮弹 6=机枪弹 7=航弹；aux：炮弹=口径，鱼雷=航向 yaw
  captureNet() {
    const out = [];
    const r2 = v => Math.round(v * 100) / 100;
    for (const w of this.list) {
      if (w.dead) continue;
      let k = -1, sub = 0, state = 0, aux = 0;
      if (w.kind === 'shell') { k = 0; sub = w.type === 'ciws' ? 2 : (w.big ? 1 : 0); aux = w.caliber || 127; state = w.type === 'ciws' ? 1 : 0; }
      else if (w.kind === 'rocket') k = 1;
      else if (w.kind === 'torpedo') { k = 2; state = w.state === 'water' ? 1 : 0; aux = Math.round((w.yaw || 0) * 1000) / 1000; }
      else if (w.kind === 'missile') { k = 3; sub = w.type === 'vls' ? 0 : 1; state = w.state === 'boost' ? 0 : 1; }
      else if (w.kind === 'depth') { k = 4; state = w.state === 'water' ? 1 : 0; }
      else if (w.kind === 'aa') k = 5;
      else if (w.kind === 'mg') k = 6;
      else if (w.kind === 'bomb') k = 7;
      else continue;
      const vx = w.vel ? w.vel.x : 0, vy = w.vel ? w.vel.y : 0, vz = w.vel ? w.vel.z : 0;
      out.push([w.id, k, sub, w.team, r2(w.pos.x), r2(w.pos.y), r2(w.pos.z), r2(vx), r2(vy), r2(vz), state, aux]);
    }
    return out;
  }
  _createNetVisual(id, k, sub, team, aux, ownTeam) {
    const friendly = team === ownTeam;
    const scene = this.game.scene;
    const o = { id: id + 1e6, net: true, age: 0, team, pos: new THREE.Vector3(), vel: new THREE.Vector3(), owner: null, netId: id };
    const attach = (mesh) => { o.mesh = mesh; scene.add(mesh); this.list.push(o); return o; };
    if (k === 0) {
      o.kind = 'shell'; o.type = sub === 2 ? 'ciws' : 'gun'; o.big = sub === 1; o.interceptor = sub === 2; o.targetable = sub === 2;
      if (sub === 2) {
        const tr = new THREE.Group();
        const core = new THREE.Mesh(GEO.ciwsTracer, M.ciwsTracer);
        const halo = new THREE.Mesh(GEO.ciwsTracer, M.ciwsHalo); halo.scale.set(2.4, 2.4, 1.05);
        tr.add(core, halo); return attach(tr);
      }
      const mesh = new THREE.Mesh(GEO.shell, friendly ? M.shell : M.shellEnemy);
      mesh.scale.setScalar(0.1 + (aux || 127) / 406 * 0.14);
      return attach(mesh);
    }
    if (k === 1) { o.kind = 'rocket'; o.type = 'rocket'; o.targetable = true; return attach(new THREE.Mesh(GEO.rocket, M.rocket)); }
    if (k === 2) { o.kind = 'torpedo'; o.type = 'torpedo'; o.targetable = true; o.state = 'air'; o.yaw = aux || 0; return attach(new THREE.Mesh(GEO.torpedo, M.torpedo)); }
    if (k === 3) {
      o.kind = 'missile'; o.type = sub === 0 ? 'vls' : 'sam'; o.targetable = true; o.state = 'boost';
      return attach(new THREE.Mesh(GEO.missile, friendly ? M.missile : M.missileRed));
    }
    if (k === 4) { o.kind = 'depth'; o.type = 'depth'; o.targetable = false; o.state = 'air'; return attach(new THREE.Mesh(GEO.depth, M.depth)); }
    if (k === 5) { o.kind = 'aa'; o.type = 'aa'; return attach(new THREE.Mesh(GEO.aaTracer, M.aaShell)); }
    if (k === 6) { o.kind = 'mg'; o.type = 'mg'; return attach(new THREE.Mesh(GEO.mgTracer, M.mgTracer)); }
    if (k === 7) {
      o.kind = 'bomb'; o.type = 'bomb'; o.targetable = true;
      const bg = new THREE.Group();
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.8, 8), M.bomb); body.rotation.x = Math.PI / 2; bg.add(body);
      const nose = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), M.bombTip); nose.position.z = 0.42; bg.add(nose);
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2;
        const fin = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.04, 0.24), M.bomb);
        fin.position.set(Math.cos(a) * 0.17, Math.sin(a) * 0.17, -0.34); fin.rotation.z = a; bg.add(fin);
      }
      return attach(bg);
    }
    return null;
  }
  // 客机：按主机快照增删/更新武器关键帧（now 为本地秒）
  netApply(list, now, ownTeam) {
    if (!this.netMap) this.netMap = new Map();
    const seen = new Set();
    for (const a of list) {
      const [id, k, sub, teamH, x, y, z, vx, vy, vz, state, aux] = a;
      const key = k + ':' + id; seen.add(key);
      const team = teamH;
      let o = this.netMap.get(key);
      const cur = { t: now, x, y, z, vx, vy, vz };
      if (!o) {
        o = this._createNetVisual(id, k, sub, team, aux, ownTeam);
        if (!o) continue;
        o.team = team; o.netKey = key; this.netMap.set(key, o);
        o._kf = { prev: { ...cur }, cur: { t: now, x, y, z, vx, vy, vz } };
        o.pos.set(x, y, z); if (o.vel) o.vel.set(vx, vy, vz);
        if (o.mesh) o.mesh.position.copy(o.pos);
      } else {
        const kf = o._kf;
        kf.prev = { ...kf.cur }; kf.cur = cur;
      }
      o.team = team;
      if (k === 0) o.state = state ? 'ciws' : 'air';
      else if (k === 2) o.state = state ? 'water' : 'air';
      else if (k === 3) o.state = state ? 'cruise' : 'boost';
      else if (k === 4) o.state = state ? 'water' : 'air';
      o.yaw = k === 2 ? aux : (vx || vz ? Math.atan2(-vz, vx) : (o.yaw || 0));
      o.vel.set(vx, vy, vz);
    }
    for (const [key, o] of this.netMap) {
      if (seen.has(key)) continue;
      this.netMap.delete(key);
      this.remove(o);
      const i = this.list.indexOf(o); if (i >= 0) this.list.splice(i, 1);
    }
  }
  // 客机：每个渲染帧按 (now - 延迟) 在关键帧之间插值，并做有限外推；鱼雷尾迹同步更新
  netRender(rt) {
    if (!this.netMap || !this.netMap.size) return;
    const zAxis = new THREE.Vector3(0, 0, 1), xAxis = new THREE.Vector3(1, 0, 0);
    const tmpDir = this._netDir || (this._netDir = new THREE.Vector3());
    for (const o of this.netMap.values()) {
      const kf = o._kf; if (!kf) continue;
      const c = kf.cur, p = kf.prev;
      let x = c.x, y = c.y, z = c.z;
      if (rt > c.t) {
        const dt = Math.min(0.16, rt - c.t);
        x += c.vx * dt; y += c.vy * dt; z += c.vz * dt;
      } else if (p && c.t > p.t + 1e-6) {
        const w = Math.max(0, Math.min(1, (rt - p.t) / (c.t - p.t)));
        x = p.x + (c.x - p.x) * w; y = p.y + (c.y - p.y) * w; z = p.z + (c.z - p.z) * w;
      }
      o.pos.set(x, y, z);
      if (!o.mesh) continue;
      o.mesh.position.copy(o.pos);
      if (o.kind === 'torpedo') {
        o.mesh.rotation.y = o.yaw || 0;
        if (o.state === 'water') { this._ensureWake(o); this._updateWake(o); }
      } else {
        tmpDir.set(c.vx, c.vy, c.vz);
        if (tmpDir.lengthSq() > 1e-6) {
          tmpDir.normalize();
          if (o.kind === 'rocket' || o.kind === 'aa' || o.kind === 'mg' || o.kind === 'bomb') o.mesh.quaternion.setFromUnitVectors(zAxis, tmpDir);
          else if (o.kind === 'missile') o.mesh.quaternion.setFromUnitVectors(xAxis, tmpDir);
          else if (o.kind === 'shell' && o.type === 'ciws') o.mesh.quaternion.setFromUnitVectors(zAxis, tmpDir);
        }
      }
    }
  }

  spawn(owner, kind, origin, dir, opts = {}) {
    const scene = this.game.scene;
    const speedMul = opts.speedMul ?? 1;
    const team = opts.team ?? owner.team;
    const ownTeam = (this.game && this.game.player) ? this.game.player.team : 0;
    switch (kind) {
      case 'gun': {
        const cal = opts.caliber ?? 127;
        const v = gunMuzzleSpeed(cal) * speedMul;
        const o = { kind: 'shell', type: 'gun', caliber: cal, team, owner, pos: origin.clone(), vel: dir.clone().normalize().multiplyScalar(v), dmg: opts.dmg ?? damageOf('gun', opts.params), blast: blastOf('gun', { caliber: cal }), falloff: blastFalloff('gun'), life: 0, maxLife: 9.0, gravity: false, targetable: false, interceptor: false, big: cal > 280, radius: 0.12, prox: 1.4 };
        o.mesh = new THREE.Mesh(GEO.shell, team === ownTeam ? M.shell : M.shellEnemy);
        o.mesh.scale.setScalar(0.1 + cal / 406 * 0.14); o.mesh.position.copy(o.pos); scene.add(o.mesh);
        return this.add(o);
      }
      case 'ciws': {
        // 继承载舰速度（世界系），并记录上一帧位置用于扫掠碰撞，避免高速拦截弹“穿过”导弹
        const spC = specOf('ciws', opts.params || null);
        const d = dir.clone().normalize();
        const vel = d.clone().multiplyScalar(340 * (spC?.speedMul ?? 1));
        if (opts.carrierVel) vel.add(opts.carrierVel);
        const o = { kind: 'shell', type: 'ciws', team, owner, pos: origin.clone(), prevPos: origin.clone(), vel, dmg: opts.dmg ?? damageOf('ciws', opts.params), life: 0, maxLife: 0.75, gravity: false, interceptor: true, targetable: true, radius: 0.06, srcId: opts.srcId ?? null, srcParams: opts.params || null, vuln: 1 };
        // 明显可见的曳光弹：亮芯 + 橙色光晕，朝向飞行方向
        const tr = new THREE.Group();
        const core = new THREE.Mesh(GEO.ciwsTracer, M.ciwsTracer);
        const halo = new THREE.Mesh(GEO.ciwsTracer, M.ciwsHalo); halo.scale.set(2.4, 2.4, 1.05);
        tr.add(core, halo);
        tr.position.copy(o.pos); tr.quaternion.setFromUnitVectors(v3(0, 0, 1), d);
        o.mesh = tr; scene.add(tr);
        return this.add(o);
      }
      case 'torpedo': {
        const o = { kind: 'torpedo', team, owner, pos: origin.clone(), vel: dir.clone().normalize().multiplyScalar(opts.speed ?? TORPEDO_AIR_SPEED), dmg: opts.dmg ?? damageOf('torpedo'), blast: 3.1, falloff: 0.55, life: 0, maxLife: 40, state: 'air', targetable: true, radius: 0.45, range: opts.range ?? rangeOf('torpedo') };
        o.yaw = Math.atan2(-o.vel.z, o.vel.x);
        o.mesh = new THREE.Mesh(GEO.torpedo, M.torpedo); o.mesh.position.copy(o.pos); o.mesh.rotation.y = o.yaw; scene.add(o.mesh);
        o.bubbleT = 0;
        return this.add(o);
      }
      case 'vls': case 'sam': {
        const t = kind;
        const P = opts.params || null;
        const spM = specOf(t, P);
        const o = { kind: 'missile', type: t, team, owner, pos: origin.clone(), vel: dir.clone().normalize().multiplyScalar(opts.speed ?? (t === 'vls' ? 14 : 30)), dmg: opts.dmg ?? damageOf(t, P), blast: opts.blast ?? blastOf(t, P), falloff: blastFalloff(t), life: 0, maxLife: 40, targetable: true, radius: 0.35, target: opts.target || null, targetPoint: opts.targetPoint || null, speed: (t === 'vls' ? 82 : 96) * speedMul * (spM?.speedMul ?? 1), turn: (t === 'vls' ? 1.5 : 2.2) * (spM?.turnMul ?? 1), cruiseAlt: opts.cruiseAlt ?? 16, boost: 0.6, state: 'boost', radar: !!opts.radar, trailT: 0, srcId: opts.srcId ?? null, srcParams: P, vuln: spM?.vuln ?? 1, spec: P?.spec || 'std' };
        if (opts.vel) { o.vel.copy(opts.vel); o.state = 'cruise'; }
        o.mesh = new THREE.Mesh(GEO.missile, team === ownTeam ? M.missile : M.missileRed); o.mesh.position.copy(o.pos); scene.add(o.mesh);
        if (t === 'vls' && !opts.vel) o.pos.y += 0.3;
        this.game.sfx.missile(o.pos);
        return this.add(o);
      }
      case 'rocket': {
        const sp = (ROCKET_SPEED - 15 + Math.random() * 30) * speedMul;
        const d = dir.clone().normalize();
        d.x += (Math.random() - 0.5) * 0.05; d.y += (Math.random() - 0.5) * 0.03; d.z += (Math.random() - 0.5) * 0.05; d.normalize();
        const o = { kind: 'rocket', team, owner, pos: origin.clone(), vel: d.multiplyScalar(sp), dmg: opts.dmg ?? damageOf('rocket'), blast: 1.15, falloff: 0.75, life: 0, maxLife: 6.0, gravity: false, targetable: true, radius: 0.25 };
        o.mesh = new THREE.Mesh(GEO.rocket, M.rocket); o.mesh.position.copy(o.pos); o.mesh.quaternion.setFromUnitVectors(v3(0, 0, 1), d); scene.add(o.mesh);
        return this.add(o);
      }
      case 'depth': {
        const o = { kind: 'depth', team, owner, pos: origin.clone(), vel: dir.clone().normalize().multiplyScalar(15), dmg: opts.dmg ?? damageOf('depth'), blast: 3.9, falloff: 0.5, life: 0, maxLife: 40, radius: 0.4, gravity: true, state: 'air', fuze: 6, targetable: false };
        o.mesh = new THREE.Mesh(GEO.depth, M.depth); o.mesh.position.copy(o.pos); scene.add(o.mesh);
        return this.add(o);
      }
      case 'aa': {
        // 防空炮弹：高初速、带重力、近炸引信（接近敌机/来袭弹药或引信到期即空爆）
        const cal = opts.caliber ?? 40;
        const spA = specOf('aa', opts.params || null);
        const v = (900 + (cal - 30) * 6) * speedMul * (spA?.speedMul ?? 1);
        const d = dir.clone().normalize();
        const o = {
          kind: 'aa', type: 'aa', team, owner, pos: origin.clone(), prevPos: origin.clone(), vel: d.clone().multiplyScalar(v),
          dmg: opts.dmg ?? damageOf('aa', opts.params), blast: opts.blast ?? blastOf('aa', opts.params), falloff: blastFalloff('aa'),
          life: 0, maxLife: 2.4, gravity: true, prox: 4.4, radius: 0.1, targetable: false, interceptor: false, big: false,
          srcId: opts.srcId ?? null, srcParams: opts.params || null, vuln: 1,
        };
        const tr = new THREE.Mesh(GEO.aaTracer, M.aaShell); tr.position.copy(o.pos);
        tr.quaternion.setFromUnitVectors(v3(0, 0, 1), d);
        o.mesh = tr; scene.add(tr);
        return this.add(o);
      }
      case 'mg': {
        // 战斗机机枪曳光弹：高速直射，小伤害，可打舰体/敌机
        const d = dir.clone().normalize();
        const vel = d.clone().multiplyScalar(opts.speed ?? 720);
        if (opts.carrierVel) vel.add(opts.carrierVel);
        const o = { kind: 'mg', type: 'mg', team, owner, pos: origin.clone(), prevPos: origin.clone(), vel, dmg: opts.dmg ?? damageOf('fighter'), blast: 0, falloff: 0.6, life: 0, maxLife: 1.1, gravity: false, targetable: false, interceptor: false, radius: 0.05 };
        const tr = new THREE.Mesh(GEO.mgTracer, M.mgTracer); tr.position.copy(o.pos);
        tr.quaternion.setFromUnitVectors(v3(0, 0, 1), d);
        o.mesh = tr; scene.add(tr);
        return this.add(o);
      }
      case 'bomb': {
        // 战斗机航弹：重力下落，命中舰船/水面大爆炸
        const d = dir.clone().normalize();
        const vel = d.clone().multiplyScalar(opts.speed ?? 18);
        if (opts.carrierVel) vel.add(opts.carrierVel);
        const o = { kind: 'bomb', type: 'bomb', team, owner, pos: origin.clone(), prevPos: origin.clone(), vel, dmg: opts.dmg ?? 260, blast: opts.blast ?? 4.2, falloff: 0.5, life: 0, maxLife: 16, gravity: true, targetable: true, interceptor: false, radius: 0.3, big: true, prox: 2.0 };
        const bg = new THREE.Group();
        const body = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.8, 8), M.bomb); body.rotation.x = Math.PI / 2; bg.add(body);
        const nose = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), M.bombTip); nose.position.z = 0.42; bg.add(nose);
        for (let i = 0; i < 4; i++) {
          const a = i * Math.PI / 2;
          const fin = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.04, 0.24), M.bomb);
          fin.position.set(Math.cos(a) * 0.17, Math.sin(a) * 0.17, -0.34); fin.rotation.z = a; bg.add(fin);
        }
        bg.position.copy(o.pos); o.mesh = bg; scene.add(bg);
        return this.add(o);
      }
    }
    return null;
  }

  // 某队可拦截的来袭弹药（近防炮/导弹拦截目标）
  incomingFor(team, fromPos, radius) {
    const out = [];
    for (const w of this.list) {
      if (w.dead || !w.targetable || w.team === team) continue;
      if (w.kind === 'torpedo' || w.kind === 'aa') continue;
      if (w.kind === 'shell' && !w.interceptor) continue;
      const d = w.pos.distanceTo(fromPos);
      if (d <= radius) out.push({ w, d });
    }
    // 敌方战机同样可被近防炮/防空炮锁定
    const air = this.game.air;
    if (air) for (const f of air.list) {
      if (f.dead || f.team === team || !f.airborne) continue;
      const d = f.pos.distanceTo(fromPos);
      if (d <= radius) out.push({ w: f, d });
    }
    return out;
  }

  // 线段扫掠命中敌方战机（机枪/近防/防空炮弹通用）
  checkAirHit(a, b, team, radius = 2.4) {
    const air = this.game.air;
    if (!air) return null;
    for (const f of air.list) {
      if (f.dead || f.team === team || !f.airborne) continue;
      if (distPointSegSq(a, b, f.pos) <= radius * radius) return f;
    }
    return null;
  }
  damageAircraft(f, dmg, killer) {
    if (!f || f.dead) return;
    const game = this.game;
    f.hp -= dmg;
    if (f.hp <= 0) {
      game.effects.explosion(f.pos.clone(), 2.2, { color: 0xffb040, core: 0xfff4d0, water: f.pos.y < 2.4 });
      game.effects.smoke(f.pos.clone(), 2.4, 0x2f2f2f, 1.8);
      game.sfx.explosion(f.pos, 2.0);
      game.shakeAt?.(f.pos, 0.25);
      game.air.destroyFighter(f, killer, 'shot');
    } else if (Math.random() < 0.5) {
      game.effects.fireball(f.pos.clone(), 0.9, 0xffcc66);
    }
  }
  // 山体阻挡：飞行中的弹药撞山。沿本帧飞行线段（prevPos→pos）分段采样，避免高速炮弹/导弹一帧跨过山脊；
  // 命中判定带少量贴地余量（弹体半径），并把落点抬到地表，让爆炸烟火出现在山坡上而不是埋进山体。
  hitsTerrain(w, margin = 0.5) {
    const g = this.game;
    if (!g || !g.islandHeightAt) return false;
    const b = w.pos, a = w.prevPos || w.pos;
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const len = Math.hypot(dx, dy, dz);
    const n = Math.max(1, Math.min(64, Math.ceil(len / 1.5)));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = a.x + dx * t, y = a.y + dy * t, z = a.z + dz * t;
      const ih = g.islandHeightAt(x, z);
      if (ih > 0.3 && y <= ih + margin) {
        const hy = Math.max(y, ih + 0.08);
        w.pos.set(x, hy, z);
        if (w.mesh) w.mesh.position.copy(w.pos);
        return true;
      }
    }
    return false;
  }

  remove(w) {
    if (w.dead) return;
    w.dead = true;
    if (w.mesh?.parent) w.mesh.parent.remove(w.mesh);
    if (w.wake) {
      if (w.wake.parent) w.wake.parent.remove(w.wake);
      w.wakeGeo?.dispose();
      w.wake = null; w.wakeGeo = null;
    }
  }

  // 鱼雷水中泡沫尾迹：贴着波浪的带状网格（每枚鱼雷独立顶点），比零散气泡更醒目
  _ensureWake(w) {
    if (w.wake) return;
    if (!wakeMat) {
      wakeMat = new THREE.MeshBasicMaterial({ map: makeWakeTexture(), transparent: true, depthWrite: false, side: THREE.DoubleSide, opacity: 1, color: 0xffffff });
      wakeMat.toneMapped = false;
    }
    w.wakeGeo = makeWakeGeo();
    w.wake = new THREE.Mesh(w.wakeGeo, wakeMat);
    w.wake.frustumCulled = false;
    w.wake.renderOrder = 3;
    this.game.scene.add(w.wake);
    this._updateWake(w);
  }
  _updateWake(w) {
    if (!w.wake) return;
    const t = this.game.time;
    const dx = Math.cos(w.yaw), dz = -Math.sin(w.yaw);
    const px = -dz, pz = dx; // 垂直航向
    const arr = w.wakeGeo.attributes.position.array;
    for (let i = 0; i <= WAKE_SEG; i++) {
      const k = i / WAKE_SEG;
      const back = WAKE_LEN * k;
      const wob = Math.sin(t * 7 + k * 11) * 0.14 * k;
      const cx = w.pos.x - dx * back + px * wob, cz = w.pos.z - dz * back + pz * wob;
      const hw = WAKE_W * (0.5 + 0.8 * k);
      for (let sd = -1; sd <= 1; sd += 2) {
        const x = cx + px * hw * sd, z = cz + pz * hw * sd;
        const j = (i * 2 + (sd > 0 ? 1 : 0)) * 3;
        arr[j] = x; arr[j + 1] = waveHeight(x, z, t) + 0.14; arr[j + 2] = z;
      }
    }
    w.wakeGeo.attributes.position.needsUpdate = true;
  }

  update(dt) {
    const game = this.game;
    while (game.spawnQueue.length) {
      const q = game.spawnQueue.shift();
      this.spawn(q.owner, q.kind, q.origin, q.dir, q);
    }
    for (let i = this.list.length - 1; i >= 0; i--) {
      const w = this.list[i];
      if (w.dead) { this.list.splice(i, 1); continue; }
      w.life += dt;
      let rem = false;
      if (w.kind === 'shell') rem = this.updShell(w, dt);
      else if (w.kind === 'rocket') rem = this.updRocket(w, dt);
      else if (w.kind === 'torpedo') rem = this.updTorpedo(w, dt);
      else if (w.kind === 'missile') rem = this.updMissile(w, dt);
      else if (w.kind === 'depth') rem = this.updDepth(w, dt);
      else if (w.kind === 'aa') rem = this.updAa(w, dt);
      else if (w.kind === 'bomb') rem = this.updBomb(w, dt);
      else if (w.kind === 'mg') rem = this.updMg(w, dt);
      if (rem || w.life > w.maxLife) { if (!w.dead) this.remove(w); this.list.splice(i, 1); }
    }
  }

  hitShips(w) {
    const game = this.game;
    if (w.intercepted) return null;
    // 防空炮是打飞机的小口径武器：炮弹对舰体几乎无效（只刮伤薄皮/轻甲），反舰交给舰炮、鱼雷与导弹
    const isAA = w.kind === 'aa';
    const dmg = isAA ? w.dmg * AA_SHIP_DMG_MUL : w.dmg;
    const blast = isAA ? Math.min(1.1, (w.blast || 0) * 0.35) : (w.blast || 0);
    for (const s of game.ships) {
      if (s.team === w.team || s.status === 'dead' || s.status === 'sinking') continue;
      const dx = s.x - w.pos.x, dz = s.z - w.pos.z;
      if (dx * dx + dz * dz > (s.L + 4) * (s.L + 4)) continue;
      const prox = (isAA || w.kind === 'mg') ? 0 : (w.prox || 0);
      const res = s.takeHit(w.pos, dmg, { segA: w.prevPos, segB: w.pos.clone(), killer: w.owner, big: w.big, prox, radius: blast, falloff: isAA ? 0.95 : w.falloff });
      if (res && res.hit) return s;
    }
    return null;
  }

  updShell(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    if (w.gravity) w.vel.y -= G * dt;
    w.pos.addScaledVector(w.vel, dt);
    w.mesh.position.copy(w.pos);
    if (w.interceptor) {
      // 拦截弹：用本帧飞行线段（prevPos→pos）做扫掠碰撞，避免一帧飞 5~6m 直接穿过导弹
      const HIT_R2 = 2.1 * 2.1;
      for (const o of this.list) {
        if (o === w || o.dead || !o.targetable || o.team === w.team) continue;
        if (o.kind === 'shell' && !o.interceptor) continue;
        if (o.kind === 'torpedo') continue;
        if (segDistSq(w.prevPos, w.pos, o.pos) < HIT_R2) {
          if (o.kind === 'fighter') { this.damageAircraft(o, w.dmg, w.owner); return true; }
          // 近防炮拦截来袭导弹/炸弹/火箭：按规格成功率判定，未拦下则继续飞行（该炮对本目标不再重掷）
          if (o.kind !== 'shell' && !this.tryIntercept(w, o, 'ciws')) continue;
          game.effects.explosion(o.pos, 1.45, { color: 0xffd27a, core: 0xffffff, water: false });
          game.effects.smoke(o.pos, 0.9, 0x6a6a6a, 0.7);
          game.sfx.hit(o.pos, 0.9);
          this.destroyIncoming(o, w.team);
          return true;
        }
      }
    }
    const s = this.hitShips(w);
    if (s) {
      const sc = w.big ? 3.1 : Math.max(1.2, 0.55 + (w.blast || 0.8) * 0.92);
      game.effects.explosion(w.pos, sc, { color: 0xffb347, core: 0xfff6d8, water: w.pos.y < 2.4 });
      // 二次爆点：让舰炮命中看起来更有冲击力（纯特效，不额外结算伤害）
      game.effects.explosion(w.pos.clone().add(new THREE.Vector3((Math.random() - 0.5) * 0.8, 0.25, (Math.random() - 0.5) * 0.8)), sc * 0.55, { color: 0xff8a2a, core: 0xffe7a8, water: false });
      game.sfx.hit(w.pos, w.big ? 1.6 : 1.05);
      if (w.big || w.blast >= 2) game.sfx.explosion(w.pos, w.big ? 1.6 : 1.1);
      game.shakeAt?.(w.pos, w.big ? 0.46 : 0.22);
      game.addRadarHit(w.pos, w.team);
      return true;
    }
    if (this.hitsTerrain(w, w.big ? 0.7 : 0.45)) {
      game.effects.explosion(w.pos, w.big ? 2.2 : 1.2, { color: 0xb8a98c, core: 0xece0c4, water: false });
      game.effects.smoke(w.pos, w.big ? 3.0 : 2.0, 0x9a8f7a, 1.6);
      game.sfx.explosion(w.pos, w.big ? 1.6 : 0.9); game.shakeAt?.(w.pos, w.big ? 0.3 : 0.1);
      return true;
    }
    const wh = waveHeight(w.pos.x, w.pos.z, game.time);
    if (w.pos.y < wh - 0.2) {
      const wp = v3(w.pos.x, wh, w.pos.z);
      if (w.big) { game.effects.waterBoom(wp, 3.0); game.effects.splash(wp, 2.3); game.sfx.explosion(w.pos, 1.5); game.shakeAt?.(wp, 0.3); }
      else { game.effects.splash(wp, 1.55); if (Math.random() < 0.5) game.effects.waterBoom(wp, 0.9); }
      game.sfx.splash(w.pos, 1, w.big ? 1.4 : 0.6);
      return true;
    }
    return false;
  }

  // ---------- 防空炮弹：近炸引信空爆 ----------
  updAa(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    if (w.gravity) w.vel.y -= G * dt;
    w.pos.addScaledVector(w.vel, dt);
    w.mesh.position.copy(w.pos);
    const vn = w.vel.lengthSq() > 1 ? w.vel.clone().normalize() : null;
    if (vn) w.mesh.quaternion.setFromUnitVectors(v3(0, 0, 1), vn);
    // 近炸引信：接近敌机 → 空爆
    const air = game.air;
    if (air) {
      for (const f of air.list) {
        if (f.dead || f.team === w.team || !f.airborne) continue;
        if (Math.abs(f.pos.x - w.pos.x) > 30 || Math.abs(f.pos.z - w.pos.z) > 30) continue;
        if (distPointSegSq(w.prevPos, w.pos, f.pos) < w.prox * w.prox) { this.aaBurst(w, w.pos.clone()); return true; }
      }
    }
    // 近炸引信：接近来袭导弹/炸弹/火箭 → 空爆拦截
    for (const o of this.list) {
      if (o === w || o.dead || o.team === w.team || !o.targetable) continue;
      if (o.kind === 'shell' || o.kind === 'aa' || o.kind === 'torpedo') continue;
      if (o.pos.distanceToSquared(w.pos) < 5.5 * 5.5) { this.aaBurst(w, w.pos.clone()); return true; }
    }
    // 命中舰船（直接命中）
    if (w.life > 0.04) {
      const s = this.hitShips(w);
      if (s) {
        this.aaFlakFx(w.pos.clone(), 0.85);
        return true;
      }
    }
    if (this.hitsTerrain(w, 0.6)) {
      game.effects.explosion(w.pos, 1.0, { color: 0xb8a98c, core: 0xece0c4, water: false });
      game.effects.smoke(w.pos, 1.8, 0x9a8f7a, 1.2);
      return true;
    }
    const wh = waveHeight(w.pos.x, w.pos.z, game.time);
    if (w.pos.y < wh) {
      game.effects.splash(v3(w.pos.x, wh, w.pos.z), 1.0);
      game.sfx.splash(w.pos, 0.8, 0.45);
      return true;
    }
    // 引信到寿 → 空爆（对空/对海破片）
    if (w.life >= w.maxLife) { this.aaBurst(w, w.pos.clone()); return true; }
    return false;
  }
  // 高射炮弹空爆/命中硝烟：中心浓烟 + 四周散开的灰黑烟团，停留 2.4~3.6s，远处也能清楚看到「空中炸开一团烟」
  aaFlakFx(p, scale = 1) {
    const game = this.game;
    game.effects.explosion(p, 1.5 * scale, { color: 0xffd27a, core: 0xffffff, water: false });
    game.effects.smoke(p, 2.5 * scale, 0x454545, 3.2, new THREE.Vector3((Math.random() - 0.5) * 1.0, 1.5 + Math.random() * 0.7, (Math.random() - 0.5) * 1.0));
    for (let i = 0; i < 5; i++) {
      const a = Math.random() * Math.PI * 2, r = (0.4 + Math.random() * 1.3) * scale;
      const c = i % 2 ? 0x5a5854 : 0x353535;
      game.effects.smoke(
        p.clone().add(new THREE.Vector3(Math.cos(a) * r, (Math.random() - 0.25) * 0.9 * scale, Math.sin(a) * r)),
        (1.6 + Math.random() * 0.9) * scale, c, 2.4 + Math.random() * 1.2,
        new THREE.Vector3(Math.cos(a) * 1.0, 0.9 + Math.random() * 0.9, Math.sin(a) * 1.0));
    }
    // 破片火星（不产生额外烟）
    for (let i = 0; i < 4; i++) {
      const a = Math.random() * Math.PI * 2, e = Math.random() * 0.9, v = 10 + Math.random() * 12;
      game.effects._emit({ pos: p.clone(), add: true, color: 0xffd27a, color2: 0xff6a20, s0: 0.34 * scale, s1: 0.05, dur: 0.45 + Math.random() * 0.3, op0: 1, opPow: 0.8, vel: new THREE.Vector3(Math.cos(a) * Math.cos(e) * v, Math.sin(e) * v + 2.0, Math.sin(a) * Math.cos(e) * v), grav: 16, drag: 0.25 });
    }
    game.sfx.explosion(p, 1.0); game.sfx.hit(p, 0.7);
  }
  aaBurst(w, p) {
    const game = this.game;
    // 空爆：闪光 + 经久不散的硝烟 + 破片范围伤害
    this.aaFlakFx(p, 1.0);
    const air = game.air;
    if (air) for (const f of air.list) {
      if (f.dead || f.team === w.team || !f.airborne) continue;
      const d = f.pos.distanceTo(p);
      if (d <= w.blast + 1.4) this.damageAircraft(f, w.dmg * Math.max(0.3, 1 - 0.5 * d / (w.blast + 1.4)), w.owner);
    }
    // 近炸破片顺带拦截附近来袭弹药（按防空炮规格的拦截成功率判定，未拦下则目标继续突防）
    for (const o of this.list) {
      if (o === w || o.dead || o.team === w.team || !o.targetable) continue;
      if (o.kind === 'shell' || o.kind === 'aa' || o.kind === 'torpedo') continue;
      if (o.pos.distanceTo(p) <= w.blast + 2.2) {
        if (!this.tryIntercept(w, o, 'aa')) continue;
        this.destroyIncoming(o, w.team);
      }
    }
    // 对舰破片（很弱）：防空炮以对空为主，破片只能刮伤舰体
    this.blast({ team: w.team, owner: w.owner, prevPos: w.prevPos }, p, w.dmg * AA_SHIP_DMG_MUL, Math.min(1.1, w.blast * 0.35), 0.95);
    game.addRadarHit(p, w.team);
  }
  // ---------- 航弹：重力下落大爆炸 ----------
  updBomb(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    w.vel.y -= G * 1.15 * dt;
    w.pos.addScaledVector(w.vel, dt);
    w.mesh.position.copy(w.pos);
    w.mesh.quaternion.setFromUnitVectors(v3(0, 0, 1), w.vel.clone().normalize());
    const s = this.hitShips(w);
    if (s) {
      game.effects.explosion(w.pos, 3.4, { color: 0xffb040, core: 0xfff6d8, water: w.pos.y < 2.6 });
      game.sfx.explosion(w.pos, 3.4); game.sfx.hit(w.pos, 1.6); game.shakeAt?.(w.pos, 0.6);
      game.addRadarHit(w.pos, w.team);
      return true;
    }
    if (this.hitsTerrain(w, 0.6)) {
      game.effects.explosion(w.pos, 3.0, { color: 0xc0b090, core: 0xf0e6cc, water: false });
      game.effects.smoke(w.pos, 3.6, 0x9a8f7a, 2.2);
      game.sfx.explosion(w.pos, 3.0); game.shakeAt?.(w.pos, 0.5);
      return true;
    }
    const wh = waveHeight(w.pos.x, w.pos.z, game.time);
    if (w.pos.y < wh) {
      const wp = v3(w.pos.x, wh + 0.1, w.pos.z);
      game.effects.explosion(wp, 3.0, { color: 0xffb040, core: 0xfff4d0, water: true });
      game.effects.waterBoom(wp, 3.6); game.effects.splash(wp, 2.8);
      game.sfx.explosion(wp, 3.4); game.sfx.splash(wp, 3, 1.4); game.shakeAt?.(wp, 0.65);
      this.blast(w, wp, w.dmg * 0.55, w.blast, w.falloff);
      game.addRadarHit(wp, w.team);
      return true;
    }
    return false;
  }
  // ---------- 机枪曳光弹：高速直射 ----------
  updMg(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    w.pos.addScaledVector(w.vel, dt);
    w.mesh.position.copy(w.pos);
    // 命中敌机
    const f = this.checkAirHit(w.prevPos, w.pos, w.team, 2.2);
    if (f) { this.damageAircraft(f, w.dmg, w.owner); game.sfx.hit(w.pos, 0.5); return true; }
    // 命中舰船
    const s = this.hitShips(w);
    if (s) {
      if (Math.random() < 0.5) game.effects.fireball(w.pos.clone(), 0.55, 0xffcc66);
      game.sfx.hit(w.pos, 0.45);
      return true;
    }
    if (this.hitsTerrain(w, 0.35)) { if (Math.random() < 0.5) game.effects.smoke(w.pos.clone(), 1.2, 0xb0a48c, 0.9); return true; }
    const wh = waveHeight(w.pos.x, w.pos.z, game.time);
    if (w.pos.y < wh) {
      if (Math.random() < 0.3) game.effects.splash(v3(w.pos.x, wh, w.pos.z), 0.5);
      return true;
    }
    return false;
  }

  // 该炮位此刻能否参与对这枚来袭弹的拦截（仅统计存活、有弹、未关闭自动、且目标在其射程内的同型炮位）
  _mountCanEngage(ship, b, pos, defType) {
    if (!pos) return true;
    const dx = pos.x - ship.x, dz = pos.z - ship.z;
    const d2 = dx * dx + dz * dz;
    let range;
    if (defType === 'ciws') range = (b.params?.radar ?? 42) + 4 + Math.max(0, (ship.L || 0) * 0.5);
    else if (defType === 'aa') range = rangeOf('aa', b.params);
    else if (defType === 'sam') range = rangeOf('sam', b.params);
    else return true;
    return d2 <= range * range;
  }

  // 计算本舰参与本次拦截的同类型炮位参数列表（用于联合拦截率）；找不到舰船/方块时退回发射源单座
  _interceptMountParams(w, target, defType) {
    const ship = w.owner;
    const out = [];
    if (ship && Array.isArray(ship.blocks)) {
      const net = !!(this.game && this.game.netMode);
      const pos = target && target.pos;
      for (const b of ship.blocks) {
        if (!b || b.type !== defType || !b.alive) continue;
        const isSrc = w.srcId != null && b.id === w.srcId;
        if (!isSrc) {
          if (!(b.ammo > 0)) continue;
          if (!net && b.autoOn === false) continue; // 单机里关掉自动的炮位不参与联合拦截（联机防御系统始终自动）
          if (!this._mountCanEngage(ship, b, pos, defType)) continue;
        }
        out.push(b.params || null);
      }
    }
    if (!out.length) out.push(w.srcParams || null);
    return out;
  }

  // 单次拦截判定：同一艘船的同类型防御武器（ciws / aa / sam）对同一枚来袭弹药共享一次“是否拦截成功”的掷骰，
  // 成功率由本舰所有正在工作的同类型炮位联合决定：1 - Π(1 - pk_i)（pk_i = 该炮位规格的 pk × 来袭弹被拦截系数 vuln）。
  // 单座近防炮对导弹只有 45%（标准弹）左右；多门近防炮/防空导弹/防空炮一起工作时拦截率会明显提高，上限 97%。
  // 失败 = 来袭弹成功突防该层防御（该船同类型武器不再重掷）；不同舰艇、不同类型防御各自独立判定。
  tryIntercept(w, target, defType) {
    const shipKey = (w.owner && w.owner.id != null) ? ('s' + w.owner.id) : (w.srcId != null ? ('b' + w.srcId) : ('p' + w.id));
    const key = defType + ':' + shipKey;
    let m = target._interceptRolls;
    if (!m) m = target._interceptRolls = new Map();
    if (m.has(key)) return m.get(key);
    const mounts = this._interceptMountParams(w, target, defType);
    const pk = combinedInterceptChance(defType, mounts, target.vuln ?? 1);
    const ok = Math.random() < pk;
    m.set(key, ok);
    if (!ok && this.game && this.game.stats) this.game.stats.evaded = (this.game.stats.evaded || 0) + 1;
    return ok;
  }

  destroyIncoming(o, byTeam) {
    if (o.dead) return;
    const game = this.game;
    if (o.kind === 'fighter') { this.damageAircraft(o, 30, null); return; }
    // 被拦截 = 在空中被打爆，绝不结算任何舰体伤害：先清零杀伤参数并打上标记
    o.intercepted = true;
    o.dmg = 0; o.blast = 0; o.falloff = 0;
    // 被拦截：按来袭弹种给不同规模的爆炸（导弹 > 火箭 > 炮弹）
    const sc = o.kind === 'missile' ? 2.4 : o.kind === 'rocket' ? 1.45 : (o.interceptor ? 0.8 : (o.big ? 1.7 : 1.15));
    const p = o.pos.clone();
    game.effects.explosion(p, sc, { color: 0xffb040, core: 0xfff4d0, water: p.y < 2.4 });
    // 少量二次爆点，让拦截看起来像真的被打炸
    for (let i = 0; i < 3; i++) {
      const q = p.clone().add(new THREE.Vector3((Math.random() - 0.5) * sc * 1.2, (Math.random() - 0.3) * sc, (Math.random() - 0.5) * sc * 1.2));
      game.effects.explosion(q, sc * 0.42, { color: 0xff8a33, core: 0xffe9b0 });
    }
    game.effects.smoke(p, sc * 1.3, 0x2c2c2c, 1.8);
    game.sfx.explosion(p, 1.3 + sc * 0.4);
    game.shakeAt?.(p, 0.3 + sc * 0.12);
    game.addRadarHit(p, o.team);
    game.onIntercepted(o, byTeam);
    this.remove(o);
  }

  updRocket(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    if (w.gravity) w.vel.y -= G * dt;
    w.pos.addScaledVector(w.vel, dt);
    w.mesh.position.copy(w.pos);
    w.mesh.quaternion.setFromUnitVectors(v3(0, 0, 1), w.vel.clone().normalize());
    if (Math.random() < 0.35) game.effects.smoke(w.pos.clone(), 0.55, 0xdddddd, 0.8);
    // 可能被拦截弹/导弹拦截
    for (const o of this.list) {
      if (o === w || o.dead || !o.interceptor || o.team === w.team) continue;
      if (o.pos.distanceToSquared(w.pos) < 3.0 * 3.0) {
        if (!this.tryIntercept(o, w, 'ciws')) continue;
        this.destroyIncoming(w, o.team); return true;
      }
    }
    const s = this.hitShips(w);
    if (s) {
      game.effects.explosion(w.pos, 1.3, { color: 0xff8a33, core: 0xfff0c8, water: w.pos.y < 2.4 });
      game.sfx.explosion(w.pos, 1.2);
      game.shakeAt?.(w.pos, 0.16);
      game.addRadarHit(w.pos, w.team);
      return true;
    }
    if (this.hitsTerrain(w, 0.5)) {
      game.effects.explosion(w.pos, 1.4, { color: 0xb8a98c, core: 0xece0c4, water: false });
      game.effects.smoke(w.pos, 2.2, 0x9a8f7a, 1.4);
      game.sfx.explosion(w.pos, 1.1);
      return true;
    }
    const wh = waveHeight(w.pos.x, w.pos.z, game.time);
    if (w.pos.y < wh - 0.2) {
      game.effects.splash(w.pos, 2.1);
      if (Math.random() < 0.6) game.effects.waterBoom(v3(w.pos.x, wh, w.pos.z), 1.0);
      game.sfx.splash(w.pos, 1, 0.85);
      return true;
    }
    return false;
  }

  updTorpedo(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    if (w.state === 'air') {
      w.vel.y -= G * dt;
      w.pos.addScaledVector(w.vel, dt);
      w.mesh.position.copy(w.pos);
      // 空中飞行的鱼雷撞上岛屿/礁石 → 当场起爆
      if (this.hitsTerrain(w, 0.4)) {
        game.effects.explosion(w.pos, 2.2, { color: 0xb8a98c, core: 0xece0c4, water: false });
        game.effects.smoke(w.pos, 2.6, 0x9a8f7a, 1.6);
        game.sfx.explosion(w.pos, 2.0);
        return true;
      }
      const wh = waveHeight(w.pos.x, w.pos.z, game.time);
      if (w.pos.y <= wh) {
        game.effects.splash(v3(w.pos.x, wh + 0.5, w.pos.z), 2.9);
        game.sfx.splash(w.pos, 2, 1.0);
        w.state = 'water'; w.yaw = Math.atan2(-w.vel.z, w.vel.x); w.depth = 1.0; w.speed = TORPEDO_SPEED;
        w.maxLife = w.life + (w.range ?? rangeOf('torpedo')) / TORPEDO_SPEED;
        w.pos.y = wh - w.depth;
        w.mesh.rotation.y = w.yaw;
        this._ensureWake(w);
      }
    } else if (w.state === 'water') {
      // 水中直线航行
      w.pos.x += Math.cos(w.yaw) * w.speed * dt;
      w.pos.z += -Math.sin(w.yaw) * w.speed * dt;
      w.pos.y = waveHeight(w.pos.x, w.pos.z, game.time) - w.depth;
      w.mesh.position.copy(w.pos);
      this._updateWake(w);
      // 鱼雷遇到岛屿浅滩（水深不足）→ 触岸起爆，不能穿岛航行
      const ihT = game.islandHeightAt ? game.islandHeightAt(w.pos.x, w.pos.z) : 0;
      if (ihT > 0.5) {
        const wyT = waveHeight(w.pos.x, w.pos.z, game.time);
        const hpT = v3(w.pos.x, Math.max(wyT + 0.4, ihT + 0.3), w.pos.z);
        game.effects.explosion(hpT, 2.4, { color: 0xffb040, core: 0xfff3d0, water: true });
        game.effects.splash(hpT, 2.2);
        game.sfx.explosion(hpT, 2.6);
        game.sfx.splash(hpT, 2, 1.0);
        return true;
      }
      w.bubbleT -= dt;
      if (w.bubbleT <= 0) {
        w.bubbleT = 0.05;
        const wy = waveHeight(w.pos.x, w.pos.z, game.time);
        // 沿航迹向后拖出的白色泡沫（短寿命，避免鱼雷高速前进时把尾迹越拖越长）
        game.effects.smoke(v3(w.pos.x - Math.cos(w.yaw) * 0.6, wy + 0.08, w.pos.z + Math.sin(w.yaw) * 0.6), 0.72, 0xf4fcff, 0.55,
          new THREE.Vector3(-Math.cos(w.yaw) * 1.0, 0.3, Math.sin(w.yaw) * 1.0));
        // 零星上浮气泡
        if (Math.random() < 0.2) game.effects.smoke(v3(w.pos.x + (Math.random() - 0.5) * 0.8, wy + 0.12, w.pos.z + (Math.random() - 0.5) * 0.8), 0.45, 0xffffff, 0.5, new THREE.Vector3(0, 1.8, 0));
      }
      for (const s of game.ships) {
        if (s.team === w.team || s.status === 'dead' || s.status === 'sinking') continue;
        const dx = w.pos.x - s.x, dz = w.pos.z - s.z;
        if (dx * dx + dz * dz > (s.L * 0.75 + 3) * (s.L * 0.75 + 3)) continue;
        const invBody = new THREE.Matrix4().copy(s.body.matrixWorld).invert();
        const lb = w.pos.clone().applyMatrix4(invBody);
        if (lb.x > s.minX - 0.8 && lb.x < s.maxX + 0.8 && lb.z > s.minZ - 0.8 && lb.z < s.maxZ + 0.8 && lb.y < s.wlRel + 1.5 && lb.y > s.minY - 1.0) {
          const wh2 = waveHeight(w.pos.x, w.pos.z, game.time);
          const hp = w.pos.clone(); hp.y = Math.max(hp.y + 0.4, wh2 + 0.3);
          // 鱼雷炸点：水面冲天水柱 + 大团火球
          game.effects.explosion(hp, 3.2, { color: 0xffb040, core: 0xfff3d0, water: true });
          game.sfx.explosion(hp, 3.6);
          game.sfx.splash(hp, 3, 1.2);
          game.shakeAt?.(hp, 0.85);
          game.addRadarHit(hp, w.team);
          s.takeHit(hp, w.dmg, { killer: w.owner, radius: w.blast, falloff: w.falloff, big: true, prox: w.blast, segA: w.prevPos, segB: w.pos.clone() });
          return true;
        }
      }
      if (w.life > w.maxLife) { game.effects.splash(v3(w.pos.x, waveHeight(w.pos.x, w.pos.z, game.time), w.pos.z), 1.5); return true; }
    }
    return false;
  }

  updMissile(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    // 目标有效性
    let tp = null;
    const t = w.target;
    if (t && !t.dead) {
      // 瞄准舰船的水线附近（海面上方约 1m），而不是重心/原点：吃水浅、上层建筑高的船重心可能远高于水面
      if (t.isWarship) { if (t.status !== 'dead' && t.status !== 'sinking') tp = v3(t.x, waveHeight(t.x, t.z, game.time) + 0.8, t.z); }
      else tp = t.pos;
    } else if (w.targetPoint) tp = w.targetPoint;
    if (!tp) {
      // 失去目标：自毁
      game.effects.explosion(w.pos, 1.3, { color: 0xffaa44, water: w.pos.y < 2.4 }); game.sfx.explosion(w.pos, 1.4); this.remove(w); return true;
    }
    const toT = tp.clone().sub(w.pos);
    const dist = toT.length();
    const dirT = toT.clone().divideScalar(Math.max(0.01, dist));
    // 巡航高度随距离自适应：近距目标不高高爬升，避免转弯半径过大而射失/落水
    const alt = Math.min(w.cruiseAlt, Math.max(12, dist * 0.24));
    // 先判定拦截弹命中：被近防炮打爆的导弹必须当场失效，绝不能在同一帧里再结算舰体伤害
    for (const o of this.list) {
      if (o === w || o.dead || o.team === w.team || !o.interceptor) continue;
      if (o.pos.distanceToSquared(w.pos) < 3.5 * 3.5 || (o.prevPos && segDistSq(o.prevPos, o.pos, w.pos) < 3.5 * 3.5)) {
        if (o.kind === 'fighter') { this.damageAircraft(o, 25, null); continue; }
        if (!this.tryIntercept(o, w, 'ciws')) continue;
        this.destroyIncoming(w, o.team); return true;
      }
    }
    if (w.state === 'boost') {
      w.boostT = (w.boostT || 0) + dt;
      // 垂直冷发射/倾斜拉升
      if (w.vel.y < 45 && w.pos.y < alt + 3) w.vel.y += 70 * dt;
      w.vel.x += dirT.x * 20 * dt; w.vel.z += dirT.z * 20 * dt;
      w.pos.addScaledVector(w.vel, dt);
      if (w.boostT > w.boost && (w.pos.y > alt || w.boostT > 0.9)) {
        w.state = 'cruise';
        w.vel.normalize().multiplyScalar(w.speed);
      }
    } else {
      const cur = w.vel.clone().normalize();
      let desired = dirT.clone();
      if (dist > 110 && tp.y < 12) {
        // 水面目标：保持巡航高度
        const flat = v3(dirT.x, 0, dirT.z);
        if (flat.lengthSq() < 1e-6) flat.set(1, 0, 0);
        flat.normalize();
        desired = v3(flat.x, clamp((alt - w.pos.y) / 30, -0.5, 0.6), flat.z).normalize();
      }
      const ang = cur.angleTo(desired);
      const maxTurn = w.turn * dt;
      let nd;
      if (ang < 1e-4) nd = desired;
      else nd = cur.lerp(desired, Math.min(1, maxTurn / ang)).normalize();
      const sp = w.speed * (dist < 70 ? 1.25 : 1);
      w.vel.copy(nd.multiplyScalar(sp));
      w.pos.addScaledVector(w.vel, dt);
      // 直接命中
      const hitR = t && t.isWarship ? 2.2 : 1.4;
      if (dist < hitR) { this.missileHit(w, t, tp.clone()); return true; }
      if (t && !t.isWarship && t.targetable && t.pos.distanceToSquared(w.pos) < 3 * 3) { this.missileHit(w, t, t.pos.clone()); return true; }
    }
    // 碰触船体（目标或其它敌对方舰船）
    for (const s of game.ships) {
      if (s.team === w.team || s.status === 'dead' || s.status === 'sinking') continue;
      if (Math.abs(s.x - w.pos.x) > s.L + 4 || Math.abs(s.z - w.pos.z) > s.L + 4) continue;
      const res = s.takeHit(w.pos, w.dmg, { segA: w.prevPos, segB: w.pos.clone(), killer: w.owner, radius: w.blast, falloff: w.falloff, big: true, prox: w.blast * 0.8 });
      if (res && res.hit) { this.missileExplodeFx(w, res.point || w.pos); game.addRadarHit(w.pos, w.team); return true; }
    }
    if (this.hitsTerrain(w, 0.9)) {
      this.missileExplodeFx(w, w.pos.clone());
      game.effects.smoke(w.pos.clone(), 3.2, 0x9a8f7a, 2.0);
      return true;
    }
    const wh = waveHeight(w.pos.x, w.pos.z, game.time);
    if (w.pos.y < wh) {
      const wp = v3(w.pos.x, Math.max(wh, 0.3), w.pos.z);
      this.missileExplodeFx(w, wp);
      game.effects.waterBoom(wp, 3.0);
      game.sfx.splash(w.pos, 3, 1.4);
      this.blast(w, w.pos.clone(), w.dmg * 0.7, w.blast, w.falloff);
      return true;
    }
    // 姿态与尾焰
    const vn = w.vel.clone().normalize();
    w.mesh.position.copy(w.pos);
    w.mesh.quaternion.setFromUnitVectors(v3(1, 0, 0), vn);
    w.trailT -= dt;
    if (w.trailT <= 0) {
      w.trailT = 0.04;
      game.effects.smoke(w.pos.clone().addScaledVector(vn, -1.8), 1.0 + Math.random() * 0.6, 0xeeeeee, 1.7);
      game.effects.fireball(w.pos.clone().addScaledVector(vn, -1.3), 1.2, 0xffaa33);
    }
    return false;
  }

  // 导弹爆炸演出：主爆 + 延迟二次爆点（让“炸出火球”的层次更明显）
  missileExplodeFx(w, point) {
    const game = this.game;
    const p = (point || w.pos).clone();
    const sc = w.type === 'vls' ? 2.8 : 2.1;
    game.effects.explosion(p, sc, { color: 0xffb040, core: 0xfff6d8, water: p.y < 2.6 });
    game.sfx.explosion(p, 3.4);
    game.shakeAt?.(p, 0.6);
    const p2 = p.clone();
    game.deferred.push({ t: 0.13, fn: () => {
      game.effects.explosion(p2.clone().add(new THREE.Vector3((Math.random() - 0.5) * 2.4, 0.6 + Math.random() * 1.2, (Math.random() - 0.5) * 2.4)), sc * 0.55, { color: 0xff8a33, core: 0xffedbe, water: p2.y < 2.2 });
      game.sfx.explosion(p2, 2.0);
    } });
  }

  // 导弹直接命中：目标舰用真实命中点结算范围伤害，冲击波再波及附近目标/弹药
  missileHit(w, t, p) {
    const game = this.game;
    if (t && t.isWarship) {
      const res = t.takeHit(w.pos, w.dmg, { segA: w.prevPos, segB: w.pos.clone(), killer: w.owner, radius: w.blast, falloff: w.falloff, big: true, prox: w.blast * 0.8 });
      const fx = (res && res.point) || w.pos;
      this.missileExplodeFx(w, fx);
      game.addRadarHit(fx, w.team);
      this.blast(w, fx, w.dmg * 0.35, 1.2, 0.7, t);
    } else {
      this.missileExplodeFx(w, w.pos);
      if (t && !t.dead && t.targetable) {
        // SAM 拦截来袭导弹：按 SAM 规格拦截成功率判定；未成功则目标继续飞行（突防）
        if (w.type !== 'sam' || this.tryIntercept(w, t, 'sam')) this.destroyIncoming(t, w.team);
      }
      this.blast(w, w.pos.clone(), w.dmg * 0.7, w.blast, w.falloff);
    }
  }

  // 导弹战斗部：半径伤害 + 波及附近弹药（skip 为已单独结算的目标舰）
  blast(w, p, dmg, radius, falloff, skip) {
    const game = this.game;
    if (!(radius > 0)) radius = 1.8;
    for (const s of game.ships) {
      if (s === skip || s.team === w.team || s.status === 'dead' || s.status === 'sinking') continue;
      if (Math.hypot(s.x - p.x, s.z - p.z) > s.L * 0.8 + radius + 3) continue;
      s.takeHit(p, dmg, { killer: w.owner, radius, falloff: falloff ?? 0.6, big: true, segA: w.prevPos, segB: p, prox: radius });
    }
    for (const o of this.list) {
      if (o === w || o.dead || !o.targetable || o.team === w.team || o.interceptor) continue;
      if (o.pos.distanceToSquared(p) < (radius + 1.5) * (radius + 1.5)) {
        // 只有防空导弹（SAM）的拦截战斗部会顺带拦截附近来袭弹药（按 SAM 规格成功率判定）；
        // 对海导弹 / 舰炮 / 炸弹 / 防空炮破片（w.kind 为空）/ 深弹的爆炸一律不再隔空清除来袭弹
        // （防空炮的拦截在 aaBurst 里按 AA 规格概率判定，不能借破片 blast 绕过）
        if (!(w.kind === 'missile' && w.type === 'sam')) continue;
        if (!this.tryIntercept(w, o, 'sam')) continue;
        this.destroyIncoming(o, w.team);
      }
    }
  }

  updDepth(w, dt) {
    const game = this.game;
    w.prevPos = w.pos.clone();
    if (w.state === 'air') {
      w.vel.y -= G * dt;
      w.pos.addScaledVector(w.vel, dt);
      const wh = waveHeight(w.pos.x, w.pos.z, game.time);
      if (w.pos.y <= wh) {
        game.effects.splash(v3(w.pos.x, wh, w.pos.z), 2.4);
        game.sfx.splash(w.pos, 2, 1.0);
        w.state = 'water'; w.fuze = 6.0; w.sinkV = w.vel.clone().multiplyScalar(0.3);
      }
    } else {
      w.vel.x *= 0.9; w.vel.z *= 0.9;
      w.pos.addScaledVector(w.vel, dt * 0.5);
      w.pos.y -= 14 * dt;
      w.fuze -= dt;
      for (const s of game.ships) {
        if (s.team === w.team || s.status === 'dead' || s.status === 'sinking') continue;
        const invBody = new THREE.Matrix4().copy(s.body.matrixWorld).invert();
        const lb = w.pos.clone().applyMatrix4(invBody);
        if (lb.x > s.minX - 1 && lb.x < s.maxX + 1 && lb.z > s.minZ - 1 && lb.z < s.maxZ + 1 && lb.y < s.wlRel + 0.5 && lb.y > s.minY - 1.5) w.fuze = Math.min(w.fuze, 0.12);
      }
      if (w.fuze <= 0) {
        const wp = w.pos.clone();
        const wy = waveHeight(wp.x, wp.z, game.time);
        const sp = v3(wp.x, wy + 0.5, wp.z);
        game.effects.explosion(sp, 3.2, { color: 0xffc27a, core: 0xfff8e0, water: true });
        game.effects.waterBoom(sp, 3.2);
        game.sfx.explosion(sp, 3.6);
        game.sfx.splash(sp, 3, 1.2);
        game.shakeAt?.(sp, 0.75);
        for (const s of game.ships) {
          if (s.team === w.team || s.status === 'dead' || s.status === 'sinking') continue;
          if (Math.hypot(s.x - wp.x, s.z - wp.z) > s.L * 0.7 + 12) continue;
          s.takeHit(wp, w.dmg, { killer: w.owner, radius: w.blast, falloff: w.falloff, big: true, prox: w.blast });
        }
        return true;
      }
    }
    w.mesh.position.copy(w.pos);
    return false;
  }

  clearAll() { for (const w of this.list) this.remove(w); this.list = []; if (this.netMap) this.netMap.clear(); }
}


// ---------- 鱼雷尾迹资源 ----------
const WAKE_LEN = 16, WAKE_SEG = 18, WAKE_W = 0.9; // 尾迹仅保留鱼雷身后 16m（38m/s 时约 0.4s），避免拖出夸张长带
let wakeMat = null;

function makeWakeGeo() {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array((WAKE_SEG + 1) * 6);
  const uv = new Float32Array((WAKE_SEG + 1) * 4);
  const idx = [];
  for (let i = 0; i <= WAKE_SEG; i++) {
    const u = 1 - i / WAKE_SEG; // head u=1, tail u=0
    uv[i * 4] = u; uv[i * 4 + 1] = 0; uv[i * 4 + 2] = u; uv[i * 4 + 3] = 1;
    if (i < WAKE_SEG) { const a = i * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(idx);
  return geo;
}

// 白色泡沫尾迹贴图：头部浓密明亮，向尾部逐渐变宽变淡
function makeWakeTexture() {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const x = c.getContext('2d');
  for (let i = 0; i < 1400; i++) {
    const u = Math.pow(Math.random(), 0.55);
    const px = u * 256;
    const spread = 6 + (1 - u) * 24;
    const py = 32 + (Math.random() - 0.5) * 2 * spread;
    const r = (1.6 + Math.random() * 4.2) * (0.55 + 0.75 * u);
    x.fillStyle = `rgba(255,255,255,${(0.30 + 0.68 * u).toFixed(3)})`;
    x.beginPath(); x.arc(px, py, r, 0, Math.PI * 2); x.fill();
  }
  // 中心亮泡沫带（翻涌的白色浪花）
  const band = x.createLinearGradient(0, 0, 256, 0);
  band.addColorStop(0, 'rgba(255,255,255,0)'); band.addColorStop(0.45, 'rgba(255,255,255,0.62)'); band.addColorStop(0.94, 'rgba(255,255,255,1)'); band.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = band; x.fillRect(0, 20, 256, 24);
  // 沿长度整体淡入淡出
  const mask = x.createLinearGradient(0, 0, 256, 0);
  mask.addColorStop(0, 'rgba(0,0,0,0)'); mask.addColorStop(0.1, 'rgba(0,0,0,0.3)'); mask.addColorStop(0.42, 'rgba(0,0,0,0.82)'); mask.addColorStop(0.8, 'rgba(0,0,0,1)'); mask.addColorStop(0.97, 'rgba(0,0,0,1)'); mask.addColorStop(1, 'rgba(0,0,0,0.1)');
  x.globalCompositeOperation = 'destination-in';
  x.fillStyle = mask; x.fillRect(0, 0, 256, 64);
  x.globalCompositeOperation = 'source-over';
  const t = new THREE.CanvasTexture(c);
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}
