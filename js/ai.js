// AI 舰长：感知（受雷达范围限制）、机动、炮击、鱼雷、导弹、损管
import * as THREE from '../lib/three.module.js';
import { rangeOf, damageOf, TT, TORPEDO_SPEED, ROCKET_SPEED } from './data.js?v=0.1.2';
import { clamp, angDiff, waveHeight } from './naval.js?v=0.1.2';
import { aimRotaryAt, launchMissile, muzzleSpeedOf, predictAimPoint, rollAimBias, rollTorpLead, torpJitter, updateAAAuto } from './weaponsys.js?v=0.1.2';

const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
// 所有 AI 战舰统一火控水平：不再随舰船等级提升（战列舰不会因为等级高而打得更准）
export const AI_SKILL = 2;

export function initAI(ship, opts = {}) {
  ship.isAI = true;
  ship.ai = {
    skill: opts.skill ?? AI_SKILL,
    phase: Math.random() * Math.PI * 2,
    vlsTimer: 2 + Math.random() * 3,
    samTimer: 1,
    torpTimer: 2,
    depthTimer: 1,
    repairTimer: 4,
    launched: 0,
    wantTurn: 0,
    lastTargetId: null,
    evadeTimer: 0,
    fighterT: 6 + Math.random() * 8,
  };
}

export function updateAI(game, ship, dt) {
  const ai = ship.ai;
  if (!ai || !ship.alive || ship.sinking) return;
  const skill = ai.skill;

  // ---- 感知：最大探测距离 = max(雷达, 450)（不随技能/等级放大） ----
  const detect = Math.max(ship.radarRange, 450);
  const enemies = [];
  for (const s of game.ships) {
    if (s === ship || s.team === ship.team || s.status === 'dead' || s.status === 'sinking') continue;
    const d = Math.hypot(s.x - ship.x, s.z - ship.z);
    if (d > detect) continue;
    // 山脉/岛屿遮挡视线：看不见的目标不进入索敌
    if (game.losBlocked && game.losBlocked(ship.pos, s.pos)) continue;
    enemies.push({ s, d });
  }
  enemies.sort((a, b) => a.d - b.d);
  // 目标选择：最近的敌人（低技能有随机切换）
  let target = enemies.length ? enemies[0].s : null;
  if (target && ai.lastTargetId !== target.id) { ai.lastTargetId = target.id; ai.vlsTimer = Math.max(ai.vlsTimer, 1.5); }

  // ---- 机动 ----
  let desiredHeading = ship.heading;
  let throttle = 1;
  if (target) {
    const dx = target.x - ship.x, dz = target.z - ship.z;
    const dist = Math.hypot(dx, dz);
    const bearing = Math.atan2(-dz, dx);
    // 主炮最大射程
    let gunRange = 0;
    for (const b of ship.blocks) if (b.alive && b.type === 'gun') gunRange = Math.max(gunRange, rangeOf('gun', b.params));
    const pref = Math.max(140, gunRange * 0.62);
    if (dist > pref * 1.15) desiredHeading = bearing;
    else if (dist < pref * 0.5) desiredHeading = bearing + Math.PI * 0.82; // 拉开
    else desiredHeading = bearing + Math.PI * 0.5 * (Math.sin(ai.phase + game.time * 0.12) > 0 ? 1 : -1) * 0.9; // 绕行
    // 高技能：侧舷对敌，保持机动
    // 低血量保守
    const dmgR = ship.damageRatio();
    if (dmgR > 0.45 && skill <= 2) { desiredHeading = bearing + Math.PI; throttle = 0.8; }
    ai.wantTurn = clamp(angDiff(ship.heading, desiredHeading) * 1.6, -1, 1);
  } else {
    // 无目标：朝地图中心/敌人大致方向巡航
    const cx = -ship.x, cz = -ship.z;
    if (Math.hypot(cx, cz) > 120) ai.wantTurn = clamp(angDiff(ship.heading, Math.atan2(-cz, cx)) * 1.2, -1, 1);
    else ai.wantTurn *= 0.95;
  }
  // 避免撞船：与近处其它船保持距离
  for (const o of game.ships) {
    if (o === ship || o.status === 'dead' || o.status === 'sinking') continue;
    const dx = o.x - ship.x, dz = o.z - ship.z; const d = Math.hypot(dx, dz);
    const minD = (ship.L + o.L) * 0.5 + 22;
    if (d < minD) {
      const bearing = Math.atan2(-dz, dx);
      const away = bearing + Math.PI;
      const w = 1 - d / minD;
      // 若船头朝向对方，则转开
      const diff = angDiff(ship.heading, away);
      ai.wantTurn = clamp(ai.wantTurn + (diff > 0 ? 1 : -1) * w * 1.8, -1, 1);
      throttle = Math.min(throttle, 0.75);
    }
  }
  // 岛屿避碰：前方有山体/浅滩（或已搁浅）时立刻转向背离岛屿；已搁浅则倒车脱浅
  if (game.islandHeightAt && game.islandNear) {
    const fh = ship.heading;
    const ahead = game.islandHeightAt(ship.x + Math.cos(fh) * 36, ship.z - Math.sin(fh) * 36);
    const probe2 = game.islandHeightAt(ship.x + Math.cos(fh) * 18, ship.z - Math.sin(fh) * 18);
    // 水深检查：吃水较深的船在浅滩外缘就会触底，提前转向
    const draft = (ship.stats0 && ship.stats0.draft) || 2;
    const bed = game.seabedAt ? game.seabedAt(ship.x + Math.cos(fh) * Math.min(40, 18 + draft * 4), ship.z - Math.sin(fh) * Math.min(40, 18 + draft * 4)) : -40;
    const shallow = bed > -(draft + 1.2);
    if (ship.grounded || ahead > 0.3 || probe2 > 0.3 || shallow) {
      let isl = game.islandNear(ship.x + Math.cos(fh) * 30, ship.z - Math.sin(fh) * 30) || game.islandNear(ship.x, ship.z);
      if (!isl && game.islands && game.islands.list.length) {
        let bd = 1e9;
        for (const it of game.islands.list) { const d = Math.hypot(it.cx - ship.x, it.cz - ship.z); if (d < bd) { bd = d; isl = it; } }
      }
      if (isl) {
        const away = Math.atan2(-(ship.z - isl.cz), ship.x - isl.cx);
        ai.wantTurn = clamp(angDiff(ship.heading, away) * 2.2, -1, 1);
        // 已触底：倒车并打舵离开浅滩，而不是继续顶着海床前进
        throttle = ship.grounded && game.time - (ship.groundedAt ?? -1e9) > 0.35 ? -0.7 : Math.min(throttle, 0.6);
      }
    }
  }
  ship.steer = clamp(ai.wantTurn, -1, 1);
  ship.throttle = throttle;

  // ---- 武器 ----
  const tgtPos = target ? V3(target.x, 1.2, target.z) : null;
  const tv = target ? V3(target.velSX || 0, 0, target.velSZ || 0) : null;

  for (const b of ship.blocks) {
    if (!b.alive) continue;
    let gc = ship.gunControl.get(b.id);
    if (!gc) { gc = { firing: false }; ship.gunControl.set(b.id, gc); }
    if (b.type === 'aa') continue; // 防空炮统一在下方自动火控
    if (!target) { gc.firing = false; continue; }
    const dist = Math.hypot(target.x - ship.x, target.z - ship.z);
    if (b.type === 'gun') {
      const boiler = 1 + 0.05 * countAlive(ship, 'boiler');
      const sp = muzzleSpeedOf(b) * boiler;
      const range = rangeOf('gun', b.params) * boiler;
      if (dist > range || b.ammo <= 0) { gc.firing = false; continue; }
      // 火控误差（见 weaponsys.rollAimBias）：技能越低、距离越远落点越散，不再百发百中；
      // 每隔几秒重新装订诸元，因此每次齐射的落点都不一样
      if (!b.aiBias || b.aiBias.t < game.time) b.aiBias = rollAimBias('gun', skill, game.time);
      const lead = predictAimPoint(ship, b, target, sp);
      lead.x = target.x + (lead.x - target.x) * b.aiBias.lf;
      lead.z = target.z + (lead.z - target.z) * b.aiBias.lf;
      aimRotaryAt(ship, b, lead, sp);
      const c = ship.ctrl(b);
      c.wantYaw += b.aiBias.y;
      c.wantPitch = clamp(c.wantPitch + b.aiBias.p, b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 1.0);
      gc.firing = Math.abs(angDiff(c.yaw, c.wantYaw)) < 0.1 && Math.abs(c.pitch - c.wantPitch) < 0.08;
    } else if (b.type === 'rocket') {
      const range = rangeOf('rocket', b.params) * 0.62;
      if (dist > range || b.ammo <= 0) { gc.firing = false; continue; }
      // 火箭弹无制导：同样叠加瞄准误差（比舰炮略大），一轮齐射不再全部砸在同一点
      if (!b.aiBias || b.aiBias.t < game.time) b.aiBias = rollAimBias('rocket', skill, game.time);
      const lead = predictAimPoint(ship, b, target, ROCKET_SPEED);
      aimRotaryAt(ship, b, lead, ROCKET_SPEED);
      const c = ship.ctrl(b);
      c.wantYaw += b.aiBias.y;
      c.wantPitch = clamp(c.wantPitch + b.aiBias.p, b.meta.elevRange?.[0] ?? -0.1, b.meta.elevRange?.[1] ?? 1.0);
      gc.firing = Math.abs(angDiff(c.yaw, c.wantYaw)) < 0.14;
    } else {
      gc.firing = false;
    }
  }

  // ---- 防空炮自动火控（对空/拦截/对海） ----
  for (const b of ship.blocks) {
    if (b.alive && b.type === 'aa') updateAAAuto(game, ship, b, dt, { skill, shipTarget: target });
  }
  // ---- 舰载战斗机：AI 航母在发现敌人后放飞一架（从升降平台刷新起飞，目标 = 当前锁定的敌舰） ----
  if (game.air && target) {
    ai.fighterT -= dt;
    if (ai.fighterT <= 0) {
      let launched = false;
      for (const b of ship.blocks) {
        if (!b.alive || b.type !== 'fighter') continue;
        const f = game.air.fighterForBlock(b);
        if (!f || f.state !== 'ready') continue;
        if (f.bombs <= 0) continue;
        const r = game.air.launch(f, target);
        if (r.ok) { ai.fighterT = 14; launched = true; break; }
      }
      if (!launched && ai.fighterT <= 0) ai.fighterT = 3;
    }
  }
  // ---- 导弹 / 鱼雷 / 深弹 / 防空 ----
  // 1) 反舰导弹（VLS）：冷却由技能与反应堆决定
  ai.vlsTimer -= dt;
  if (target && ai.vlsTimer <= 0) {
    const vlsList = ship.blocks.filter(b => b.alive && b.type === 'vls' && b.ammo > 0);
    if (vlsList.length) {
      const b = vlsList[0];
      const range = rangeOf('vls', b.params) * (ship.missileBoost ? ship.missileBoost() : 1);
      const dist = Math.hypot(target.x - ship.x, target.z - ship.z);
      if (dist <= range * 0.95) {
        if (launchMissile(game, ship, b, target, { cruiseAlt: 14 })) {
          ai.vlsTimer = (13 - skill * 1.6) * (0.8 + Math.random() * 0.5);
        }
      } else ai.vlsTimer = 1.5;
    } else ai.vlsTimer = 3;
  }
  // 2) 防空导弹：拦截来袭反舰导弹（需雷达探测）
  ai.samTimer -= dt;
  if (ai.samTimer <= 0) {
    const samList = ship.blocks.filter(b => b.alive && b.type === 'sam' && b.ammo > 0);
    if (samList.length && ship.hasRadar) {
      const rr = ship.radarRange;
      const incoming = game.weapons.incomingFor(ship.team, ship.pos, rr).filter(o => o.w.kind === 'missile' && o.d < Math.min(rr, 550));
      if (incoming.length) {
        // 优先最近的
        incoming.sort((a, b2) => a.d - b2.d);
        const b = samList[0];
        const ok = launchMissile(game, ship, b, incoming[0].w, { cruiseAlt: 36 });
        if (ok) ai.samTimer = (4.5 - skill * 0.5) * (0.85 + Math.random() * 0.3);
      }
    }
  }
  // 3) 鱼雷：按每个鱼雷管的安装朝向判断目标是否在其射界内
  ai.torpTimer -= dt;
  if (target && ai.torpTimer <= 0) {
    const torps = ship.blocks.filter(b => b.alive && b.type === 'torpedo' && b.ammo > 0);
    if (torps.length) {
      const dist = Math.hypot(target.x - ship.x, target.z - ship.z);
      let launched = false;
      if (dist < 380 && dist > 25) {
        // 鱼雷射击误差：航速估计偏差（提前量按比例偏大/偏小）+ 每个发射管的出管角度随机抖动（见 weaponsys）
        const lf = rollTorpLead(skill);
        const jitAmp = torpJitter(skill);
        for (const b of torps) {
          if (b.ammo <= 0) continue;
          const c = ship.ctrl(b);
          const mz = ship.muzzleWorld(b, c);
          const dirYaw = Math.atan2(-mz.dir.z, mz.dir.x); // 该鱼雷管的固定发射方向
          // 按鱼雷水中航速 TORPEDO_SPEED 估算提前量
          const lead = V3(target.x, 2, target.z).addScaledVector(tv, dist / TORPEDO_SPEED * 0.75 * lf);
          const ab = Math.atan2(-(lead.z - ship.z), lead.x - ship.x);
          const d2 = angDiff(dirYaw, ab);
          if (Math.abs(d2) > 0.42) continue; // 目标不在这个管子的射界内
          const dir = mz.dir.clone();
          dir.applyAxisAngle(V3(0, 1, 0), clamp(d2, -0.35, 0.35) + (Math.random() - 0.5) * 2 * jitAmp).normalize();
          game.weapons.spawn(ship, 'torpedo', mz.pos, dir, { range: rangeOf('torpedo', b.params), team: ship.team });
          b.ammo--;
          launched = true;
          game.effects.muzzle(mz.pos, 1.4, 0x99ddff);
          game.sfx.torpedo(mz.pos);
          game.effects.smoke(mz.pos, 1.8, 0xeeeeee, 1.0);
        }
      }
      ai.torpTimer = launched ? (9 - skill) * (0.8 + Math.random() * 0.5) : 1.0;
    } else ai.torpTimer = 4;
  }
  // 4) 深水炸弹：近距离投放
  ai.depthTimer -= dt;
  if (target && ai.depthTimer <= 0) {
    const dep = ship.blocks.filter(b => b.alive && b.type === 'depth' && b.ammo > 0);
    const dist = Math.hypot(target.x - ship.x, target.z - ship.z);
    if (dep.length && dist < 95) {
      const b = dep[0];
      const c = ship.ctrl(b);
      const mz = ship.muzzleWorld(b, c);
      game.weapons.spawn(ship, 'depth', mz.pos, mz.dir, { team: ship.team });
      b.ammo--; ai.depthTimer = 2.2;
    }
  }
  // 5) 损管：所有 AI 统一具备同样的损管能力（与等级/技能无关）
  ai.repairTimer -= dt;
  if (ai.repairTimer <= 0) {
    ai.repairTimer = 5.5 - skill * 0.5;
    if (ship.lostCells > 6) game.repairShipCells(ship, 2);
  }
}

function countAlive(ship, type) { let n = 0; for (const b of ship.blocks) if (b.alive && b.type === type) n++; return n; }
