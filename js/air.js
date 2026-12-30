// 舰载战斗机系统（虚拟舰载机 = “弹药”）：战斗机方块只是虚拟储备（每块 1 架次，不占甲板、不显示实体），
// 只有使用时（玩家登机 / AI 放飞）才在「战斗机升降平台」上生成一架并滑跑起飞；
// 操控时第三人称追尾视角驾驶（W/S 油门：按住 W 加速起飞，松开滑停，无需额外按键），
// 支持自动任务（投弹 / 机枪扫射）、返航着舰（阻拦索钩停后回收为储备）、被击落后补充倒计时。
import * as THREE from '../lib/three.module.js';
import { buildPlaneMesh } from './models.js?v=0.1.3';
import { defaultParams, defaultAmmo } from './data.js?v=0.1.3';
import { waveHeight, clamp, angDiff } from './naval.js?v=0.1.3';

const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
const TAKEOFF_SPEED = 18;         // 离地速度 m/s（满油门约 17m 滑跑）
const TAKEOFF_ACCEL = 10;         // 起飞滑跑加速度（随油门）
const CRUISE_SPEED = 42, MAX_SPEED = 66, MIN_SPEED = 24; // 降速后最高约 128 节
const TURN_RATE = 1.05;           // rad/s
const MG_RANGE = 430;
const G_BOMB = 20.7;              // 与 weapons.updBomb 的重力加速度一致（G*1.15）
const BOMB_EJECT = 16;            // 炸弹离机初速（与 dropBomb 一致）
const FUEL_MAX = 150;
const REARM_TIME = 16;            // 被击落/坠毁后的补充时间

// 计算起降设施状态（不缓存、不预算甲板净空）：只有升降平台/阻拦索两个设施是否存在。
// 真实性交给物理：甲板不够长/被挡，滑跑时自然冲出甲板坠海或撞上障碍物；平台高度不齐平，也会在离台时失去甲板支撑而坠毁。
export function computeDeck(ship) {
  const blocks = ship.blocks;
  let elevator = null, arrestor = null;
  for (const b of blocks) {
    if (!b.alive) continue;
    if (b.type === 'elevator' && !elevator) elevator = b;
    if (b.type === 'arrestor' && !arrestor) arrestor = b;
  }
  return {
    elevator, arrestor,
    canLaunch: !!elevator, reason: elevator ? '' : '未安装战斗机升降平台',
    canLand: !!arrestor, landReason: arrestor ? '' : '未安装阻拦索',
  };
}

export class Fighter {
  constructor(air, ship, block) {
    this.air = air; this.game = air.game; this.ship = ship; this.b = block; this.team = ship.team;
    this.maxHp = 90; this.hp = this.maxHp;
    // ready 虚拟储备待命（隐藏、不占甲板）| takeoff 在升降平台生成并滑跑 | fly 飞行 | rtb 返航 | rollout 着舰滑跑 | crashed 补充中
    this.state = 'ready';
    this.auto = true; this.target = null; this.sub = 'toBase';
    this.pos = new THREE.Vector3(ship.x, 10, ship.z); this.vel = new THREE.Vector3();
    this.heading = ship.heading; this.pitch = 0; this.roll = 0; this.speed = 0;
    this.cmd = { yaw: 0, pitch: 0, thr: 0.7, mg: false };
    this.thr = 0.7;
    this.bombs = 0; this.mg = 0; this.maxMg = 1; this.fuel = FUEL_MAX;
    this.cd = 0; this.mgCd = 0; this.bombCd = 0; this.rollDist = 0; this.rollX = 0;
    this.respawnT = 0; this.cannotLandWarnT = 0; this.dead = false; this.firingMG = false;
    this.phase = 'approach'; this.runT = 0; this.strafeRuns = 0;
    this.mesh = buildPlaneMesh(ship.team === 0 ? 0 : 1);
    this.mesh.visible = false;
    this.game.scene.add(this.mesh);
    this.rearm(true);
    // 虚拟舰载机：待命时不显示实体模型，只有使用时才在升降平台生成
  }
  // 是否在空中执行任务（可被防空/战机/雷达接触）
  get airborne() {
    const s = this.state;
    return s === 'takeoff' || s === 'fly' || s === 'rtb' || s === 'rollout';
  }
  // 虚拟储备是否可用（可登机/放飞）
  get readyToLaunch() { return this.state === 'ready'; }
  get P() { return this.b.params || defaultParams('fighter'); }
  rearm() {
    const P = this.P;
    this.bombs = P.bombs ?? 3;
    this.mg = defaultAmmo('fighter', P); this.maxMg = Math.max(1, this.mg);
    this.hp = this.maxHp; this.fuel = FUEL_MAX; this.firingMG = false; this.roll = 0;
    if (this.b) this.b.ammo = this.mg;
  }
  // 世界坐标下的船体甲板点（block 坐标，含船体摇摆/倾斜）
  deckWorld(ship, bx, by, bz) {
    return V3(bx - ship.origin.x, by - ship.origin.y, bz - ship.origin.z).applyMatrix4(ship.body.matrixWorld);
  }
}

export class AirSystem {
  constructor(game) {
    this.game = game;
    this.list = [];
  }

  // 甲板状态：方块增删/受损后重算
  shipDeck(ship) {
    const d = ship.flightDeck;
    if (!d || d.lost !== ship.lostCells || d.n !== ship.blocks.length || d.ver !== ship._deckVer) {
      const info = computeDeck(ship);
      info.lost = ship.lostCells; info.n = ship.blocks.length; info.ver = ship._deckVer;
      ship.flightDeck = info;
    }
    return ship.flightDeck;
  }
  fighterForBlock(b) { return this.list.find(f => f.b === b && !f.dead) || null; }
  fightersOf(ship) { return this.list.filter(f => f.ship === ship && !f.dead); }
  // 甲板上是否有其他战机正占用起降跑道（滑跑起飞 / 着舰滑跑中）
  _platformBusy(ship, except) {
    for (const f of this.list) if (f !== except && !f.dead && f.ship === ship && (f.state === 'takeoff' || f.state === 'rollout')) return true;
    return false;
  }
  nearestEnemyShip(team, fromPos) {
    let best = null, bd = 1e18;
    for (const s of this.game.ships) {
      if (s.team === team || s.status !== 'ok' || s.sinking) continue;
      const d = Math.hypot(s.x - fromPos.x, s.z - fromPos.z);
      if (d < bd) { bd = d; best = s; }
    }
    return best;
  }

  // 甲板平面位姿：舰载机在甲板上滑跑/停驻时严格贴合甲板平面（跟随甲板纵倾/横倾），
  // 机头沿甲板纵轴、机腹沿甲板法线；世界位置由船体矩阵变换得到，甲板倾斜时不再水平悬浮/水平运动。
  _deckPose(ship, gx, gz, gridY) {
    const M = ship.body.matrixWorld;
    const lp = V3(gx - ship.origin.x, gridY - ship.origin.y, gz - ship.origin.z).applyMatrix4(M);
    const fwd = V3(1, 0, 0).transformDirection(M);
    const up = V3(0, 1, 0).transformDirection(M);
    const right = V3(0, 0, 1).transformDirection(M);
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(fwd, up, right));
    const e = new THREE.Euler().setFromQuaternion(q, 'YXZ');
    return { pos: lp, heading: e.y, pitch: e.z, roll: -e.x, fwd, up };
  }

  // 使用时在升降平台上生成一架虚拟舰载机（重置位置/姿态/挂弹），返回是否成功
  _spawnOnPlatform(f, reset, throttle = 0.7) {
    const ship = f.ship;
    if (!f.b || !f.b.alive || !ship.alive || ship.status === 'dead' || ship.sinking) return false;
    const deck = this.shipDeck(ship);
    const el = deck.elevator;
    if (!el || !el.alive) return false;
    if (this._platformBusy(ship, f)) return false;
    const cx = el.x + el.size[0] * 0.5, cz = el.z + el.size[2] * 0.5;
    f.deckGX = cx; f.deckGZ = cz;
    // 先复位挂弹/血量/姿态（rearm 会把 roll 清零），再套用甲板贴合姿态，顺序不能反
    if (reset) { f.rearm(); f.target = null; }
    const pose = this._deckPose(ship, cx, cz, el.y + 1 + 0.62);
    f.pos.copy(pose.pos);
    f.heading = pose.heading; f.pitch = pose.pitch; f.roll = pose.roll; f.speed = 0; f.vel.set(0, 0, 0);
    f.rollDist = 0; f.rollX = 0; f.firingMG = false;
    f.phase = 'approach'; f.runT = 0; f.strafeRuns = 0; f.sub = 'toBase';
    f.state = 'takeoff';
    f.cmd.yaw = 0; f.cmd.pitch = 0; f.cmd.thr = throttle; f.cmd.mg = false;
    f.mesh.visible = true;
    f.mesh.position.copy(f.pos);
    this._syncMesh(f, 0);
    return true;
  }
  // 玩家在平台上未起飞就退出：收回为虚拟储备（隐藏模型）
  recover(f) {
    if (!f || f.state !== 'takeoff') return;
    f.state = 'ready'; f.mesh.visible = false; f.speed = 0; f.cmd.thr = 0; f.cmd.mg = false;
    f.rollDist = 0; f.rollX = 0; f.firingMG = false; f.roll = 0; f.pitch = 0;
    f.vel.set(0, 0, 0); f.phase = 'approach'; f.runT = 0; f.strafeRuns = 0; f.sub = 'toBase';
  }
  // 玩家登机：若战机在虚拟储备状态，立即在升降平台生成（油门 0，不按 W 不会动）
  prepareForPlayer(f, target) {
    if (!f || f.dead || f.state !== 'ready') return { ok: false, reason: '' };
    const deck = this.shipDeck(f.ship);
    if (!deck.elevator) return { ok: false, reason: '未安装战斗机升降平台' };
    if (this._platformBusy(f.ship, f)) return { ok: false, reason: '起降平台被占用' };
    if (!this._spawnOnPlatform(f, true, 0)) return { ok: false, reason: '无法在升降平台生成战机' };
    f.auto = false;
    f.target = (target && target.status === 'ok' && !target.sinking) ? target : this.nearestEnemyShip(f.ship.team, f.pos);
    return { ok: true };
  }

  // 维护每个战斗机方块对应的战机（新建/清理）
  sync() {
    // 清理已损毁/母舰已沉的战机
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      if (f.dead || !f.b.alive || !f.ship.alive || f.ship.status === 'dead') {
        if (f.airborne) this.crash(f, 'destroyed', true);
        f.dead = true; this._dispose(f); this.list.splice(i, 1);
      }
    }
    for (const s of this.game.ships) {
      if (s.status === 'dead' || !s.alive || s.sinking) continue;
      for (const b of s.blocks) {
        if (b.type !== 'fighter' || !b.alive) continue;
        if (!this.list.some(f => f.b === b && !f.dead)) this.list.push(new Fighter(this, s, b));
      }
    }
  }
  _dispose(f) {
    if (f.mesh.parent) f.mesh.parent.remove(f.mesh);
  }
  dispose() {
    for (const f of this.list) this._dispose(f);
    this.list = [];
  }

  // 下达放飞命令：在升降平台上生成战机并开始滑跑（AI / 自动任务）；返回 {ok, reason}
  //  opts.manual = true：玩家亲自驾驶（油门 0，需按住 W 加速起飞）
  launch(f, target, opts) {
    const ship = f.ship, game = this.game;
    if (!f || f.dead) return { ok: false, reason: '战机不可用' };
    // 联机对局禁用自动进攻：舰载机只能由玩家手动登机放飞
    if (game && game.netMode && !(opts && opts.manual)) return { ok: false, reason: '联机对局仅可手动操控放飞' };
    if (!f.b.alive) return { ok: false, reason: '航空弹药方块已被摧毁' };
    if (f.state === 'crashed') return { ok: false, reason: `战斗机正在补充（${Math.max(0, Math.ceil(f.respawnT))}s）` };
    if (f.state !== 'ready') return { ok: false, reason: '战斗机正在执行任务' };
    const deck = computeDeck(ship);
    deck.lost = ship.lostCells; deck.n = ship.blocks.length; deck.ver = ship._deckVer;
    ship.flightDeck = deck;
    if (!deck.elevator) return { ok: false, reason: '未安装「战斗机升降平台」，无法起飞' };
    const manual = !!(opts && opts.manual);
    if (!this._spawnOnPlatform(f, true, manual ? 0 : 0.7)) return { ok: false, reason: '起降平台被占用（正在起降另一架战机）' };
    f.target = target || f.target || this.nearestEnemyShip(ship.team, f.pos);
    f.msgT = 0; f.mgCd = 0; f.bombCd = 0;
    f.auto = manual ? false : (f.b.autoOn !== false);
    game.effects.muzzle(f.pos.clone(), 1.2, 0xffcc66);
    game.sfx.gun(f.pos.clone(), 0.8);
    return { ok: true };
  }

  // 玩家/AI 切换战机空袭目标
  setTarget(f, target) { if (f) { f.target = target; f.sub = 'toBase'; } }

  // 击落/坠毁：隐藏机体并进入补充倒计时（补充完成重新在升降平台刷新）
  destroyFighter(f, killer, reason) {
    if (!f || f.dead || f.state === 'crashed') return;
    this.crash(f, reason || 'shot');
  }
  crash(f, reason = 'crash', silent = false) {
    if (f.state === 'crashed') return;
    const game = this.game;
    const p = f.pos.clone();
    const wasIdle = f.state === 'ready';
    if (!silent && !wasIdle) {
      if (f.pos.y < waveHeight(p.x, p.z, game.time) + 2.5) {
        game.effects.waterBoom(V3(p.x, waveHeight(p.x, p.z, game.time) + 0.1, p.z), 2.2);
        game.effects.splash(V3(p.x, waveHeight(p.x, p.z, game.time) + 0.2, p.z), 2.0);
        game.sfx.splash(p, 2, 1.1);
      }
      game.effects.explosion(p, 2.0, { color: 0xffb040, core: 0xfff4d0, water: p.y < 2.4 });
      game.sfx.explosion(p, 2.2);
      game.shakeAt?.(p, 0.3);
    }
    f.state = 'crashed'; f.respawnT = REARM_TIME; f.firingMG = false; f.mesh.visible = false;
    f.roll = 0; f.pitch = 0; f.speed = 0; f.phase = 'approach'; f.runT = 0;
    if (f.ship.isPlayer && !silent && reason !== 'destroyed') {
      const msg = reason === 'kamikaze' ? '战斗机撞上敌舰，与目标同归于尽！'
        : reason === 'shot' ? '我方战斗机被击落！'
          : reason === 'fuel' ? '战斗机燃油耗尽坠毁！'
            : reason === 'terrain' ? '战斗机撞山坠毁！'
              : reason === 'deck' ? '战斗机撞上甲板障碍物坠毁！'
              : reason === 'overrun' ? '起飞/着舰滑跑冲出甲板坠海！'
                : '我方战斗机坠毁！';
      game.toast(`${msg}（${REARM_TIME}s 后补充完毕）`, 'warn', 2400);
    }
  }
  // 着舰成功：滑跑到停稳 → 回收为虚拟储备（模型消失，挂弹重置），下次使用时再在升降平台生成
  _landed(f) {
    const ship = f.ship;
    const p = f.pos.clone(); p.y += 0.8;
    this.game.effects.smoke(p, 1.0, 0xdddddd, 0.6);
    f.state = 'ready'; f.mesh.visible = false; f.firingMG = false; f.speed = 0; f.vel.set(0, 0, 0);
    f.roll = 0; f.pitch = 0; f.rollDist = 0; f.rollX = 0; f.fuel = FUEL_MAX;
    f.phase = 'approach'; f.runT = 0; f.strafeRuns = 0; f.sub = 'toBase'; f.target = null;
    f.rearm();
    if (ship.isPlayer) game_toast(this.game, `着舰成功！舰载机已回收整备（下次使用时在升降平台生成 · 炸弹 ×${f.bombs}）`, 'good', 2400);
  }

  // ================= 主更新 =================
  update(dt) {
    this.sync();
    for (const f of this.list) this._updateOne(f, dt);
  }

  _updateOne(f, dt) {
    const ship = f.ship, game = this.game;
    f.mgCd = Math.max(0, f.mgCd - dt); f.bombCd = Math.max(0, f.bombCd - dt);
    if (f.cannotLandWarnT > 0) f.cannotLandWarnT -= dt;
    if (f.state === 'ready') { f.mesh.visible = false; return; }
    if (f.state === 'crashed') {
      f.mesh.visible = false; f.firingMG = false; f.speed = 0;
      f.respawnT -= dt;
      if (f.respawnT <= 0 && f.b.alive && ship.alive && !ship.sinking && ship.status !== 'dead') {
        f.state = 'ready'; f.rearm(); f.target = null; f.sub = 'toBase'; f.phase = 'approach'; f.runT = 0;
        if (ship.isPlayer) game.toast('舰载机补充完毕，可再次使用（将在升降平台生成）', 'good', 1900);
      }
      return;
    }
    if (!ship.alive || ship.status === 'dead') { this.crash(f, 'shipLost', true); return; }
    if (f.state === 'takeoff') this._takeoff(f, dt);
    else if (f.state === 'fly') {
      f.fuel -= dt; if (f.fuel <= 0) { this.crash(f, 'fuel'); return; }
      if (f.auto) this._autoFly(f, dt);
      else if (!this._manualLandingAssist(f)) this._manualFly(f, dt);
    }
    else if (f.state === 'rtb') { f.fuel -= dt; if (f.fuel <= 0) { this.crash(f, 'fuel'); return; } this._rtbFly(f, dt); }
    else if (f.state === 'rollout') { this._rollout(f, dt); return; }
    if (f.airborne) {
      this._postMove(f, dt);
      this._syncMesh(f, dt);
    }
  }

  // 滑跑/着舰滑行时的真实甲板判定（在船体甲板局部格坐标中判定，甲板倾斜时仍正确）：
  // 脚下没有同层甲板 → 冲出甲板坠海；机头前方有高方块 → 撞上障碍
  _deckRollCheck(f, el, checkNose) {
    const game = this.game, ship = f.ship;
    const gx = Math.floor(f.deckGX ?? (f.pos.x + ship.origin.x));
    const gz = Math.floor(f.deckGZ ?? (f.pos.z + ship.origin.z));
    const cell = (x, z, layer) => {
      if (!ship.cellMap) return null;
      const b = ship.cellMap.get(x + ',' + layer + ',' + z);
      return b && b.alive ? b : null;
    };
    if (!cell(gx, gz, el.y)) {
      const wh = waveHeight(f.pos.x, f.pos.z, game.time);
      f.pos.y = wh + 0.2;
      game.effects.waterBoom(V3(f.pos.x, wh + 0.1, f.pos.z), 2.2);
      game.effects.splash(V3(f.pos.x, wh + 0.2, f.pos.z), 2.0);
      this.crash(f, 'overrun');
      return false;
    }
    if (checkNose) {
      const nx = Math.floor((f.deckGX ?? 0) + 1.6);
      if (cell(nx, gz, el.y + 1) || cell(nx, gz, el.y + 2) || cell(gx, gz, el.y + 1)) {
        this.crash(f, 'deck');
        return false;
      }
    }
    return true;
  }

  // ---------- 起飞滑跑（从升降平台中心出发；油门由 cmd.thr 决定：按住 W 加速；不预算净空，甲板不够/被挡就自然坠机） ----------
  _takeoff(f, dt) {
    const ship = f.ship, game = this.game, deck = this.shipDeck(ship);
    if (!deck.elevator) { this.crash(f, 'overrun'); return; }
    const thr = clamp(f.cmd.thr, 0, 1);
    // 有油门才加速；松油门则在甲板上减速滑停（不会自己起飞）
    if (thr > 0.04) f.speed = Math.min(MAX_SPEED, f.speed + TAKEOFF_ACCEL * thr * dt);
    else f.speed = Math.max(0, f.speed - 9 * dt);
    const el = deck.elevator;
    // 在船体甲板局部坐标中沿甲板纵轴滑跑：甲板倾斜时沿斜面运动并贴合甲板姿态
    f.deckGZ = f.deckGZ ?? (el.z + el.size[2] * 0.5);
    f.deckGX = (f.deckGX ?? (el.x + el.size[0] * 0.5)) + f.speed * dt;
    f.rollDist += f.speed * dt;
    const pose = this._deckPose(ship, f.deckGX, f.deckGZ, el.y + 1 + 0.62);
    f.pos.copy(pose.pos);
    f.heading = pose.heading; f.pitch = pose.pitch; f.roll = pose.roll;
    f.vel.copy(pose.fwd).multiplyScalar(f.speed);
    f.vel.x += (ship.velSX || 0); f.vel.z += (ship.velSZ || 0);
    f.firingMG = false; f.mgCd = Math.max(0, f.mgCd - dt); f.bombCd = Math.max(0, f.bombCd - dt);
    // 尚未离地：逐帧检查脚下是否还有齐平甲板 / 前方是否撞上障碍物（速度很低时停在原地不算坠机）
    if (f.speed > 0.5 && !this._deckRollCheck(f, el, true)) return;
    if (f.speed >= TAKEOFF_SPEED) {
      f.state = 'fly'; f.pitch = clamp(f.pitch + 0.12, 0.08, 0.42); f.roll *= 0.5; f.phase = 'approach'; f.runT = 0;
      if (f.auto) f.auto = (f.b.autoOn !== false) || !!(this.game && this.game.netMode);
      if (ship.isPlayer) game.toast('起飞成功！', 'good', 1400);
      this._syncMesh(f, dt);
      return;
    }
    f.mesh.visible = true; this._syncMesh(f, dt);
  }

  // ---------- 手动驾驶（第三人称追尾视角） ----------
  _manualFly(f, dt) {
    const cm = f.cmd;
    const yawIn = clamp(cm.yaw, -1, 1);
    f.heading -= yawIn * 1.0 * dt; // 鼠标/按键向右 → 右转
    const pT = clamp(cm.pitch, -0.55, 0.55);
    f.pitch += (pT - f.pitch) * Math.min(1, dt * 3.6);
    f.roll += ((-yawIn * 0.85) - f.roll) * Math.min(1, dt * 4);
    const spT = MIN_SPEED + clamp(cm.thr, 0, 1) * (MAX_SPEED - MIN_SPEED);
    f.speed += clamp(spT - f.speed, -18 * dt, 11 * dt);
    this._advance(f, dt);
    f.firingMG = !!cm.mg && f.mg > 0;
    if (cm.bombDrop) { cm.bombDrop = false; this.dropBomb(f); }
    if (f.mgCd <= 0 && f.firingMG) this._fireMG(f);
  }
  // 玩家手动降落辅助：不用额外按键 —— 只要把飞机飞回航母舰尾、对准跑道并降低高度，
  // 就自动接管下滑道，由阻拦索钩停回收（Esc 退出 / F 切换自动也会自动返航着舰）。
  _manualLandingAssist(f) {
    const ship = f.ship, deck = this.shipDeck(ship), game = this.game;
    if (!deck.canLand) return false;
    const h = ship.heading;
    const dx = f.pos.x - ship.x, dz = f.pos.z - ship.z;
    const lx = dx * Math.cos(h) - dz * Math.sin(h), lz = dx * Math.sin(h) + dz * Math.cos(h);
    const el = deck.elevator, zc = el.z + el.size[2] * 0.5 - ship.origin.z;
    const deckTop = V3(el.x + el.size[0] * 0.5 - ship.origin.x, el.y + 1 - ship.origin.y, zc).applyMatrix4(ship.body.matrixWorld).y;
    const behind = lx > -(ship.L * 0.5 + 160) && lx < -(ship.L * 0.5 - 4);
    if (!behind) return false;
    if (Math.abs(lz - zc) > 16) return false;
    if (Math.abs(angDiff(f.heading, h)) > 0.38) return false;
    const alt = f.pos.y - deckTop;
    if (alt < -2 || alt > 30) return false;
    if (f.speed > 52) return false;
    // 进入着舰航线：交给自动飞控走标准下滑道 + 阻拦索钩停
    f.auto = true; f.state = 'rtb'; f.sub = 'approach'; f.fuel = Math.max(f.fuel, 20); f.cmd.mg = false; f.firingMG = false;
    if (ship.isPlayer) game.toast('已对准航母跑道：自动下滑着舰（阻拦索钩停）', 'good', 1600);
    return true;
  }
  _advance(f, dt) {
    const h = f.heading, cp = Math.cos(f.pitch), sp = Math.sin(f.pitch);
    const vx = Math.cos(h) * cp * f.speed, vz = -Math.sin(h) * cp * f.speed, vy = sp * f.speed;
    f.pos.x += vx * dt; f.pos.y += vy * dt; f.pos.z += vz * dt;
    f.vel.set(vx, vy, vz);
  }

  // ---------- 自动任务：接近 → 攻击航路（投弹/扫射）→ 脱离，循环 ----------
  _autoFly(f, dt) {
    // 联机对局禁用自动进攻：自动飞控只负责返航着舰（不投弹、不扫射、不自动寻敌）
    if (this.game && this.game.netMode) {
      f.state = 'rtb'; f.sub = 'toBase'; f.firingMG = false; f.phase = 'approach'; f.runT = 0;
      this._rtbFly(f, dt);
      return;
    }
    const T0 = f.target;
    if (!T0 || T0.status !== 'ok' || T0.sinking) f.target = this.nearestEnemyShip(f.team, f.pos);
    const T = f.target;
    // 弹药打光 / 油量不足 / 没有敌人 → 返航
    const outOfOrdnance = f.bombs <= 0 && (f.mg <= 4 || (f.strafeRuns || 0) >= 3);
    if (!T || outOfOrdnance || f.fuel < 45) { f.state = 'rtb'; f.sub = 'toBase'; f.firingMG = false; f.phase = 'approach'; f.runT = 0; return; }
    const dx = T.x - f.pos.x, dz = T.z - f.pos.z, dist = Math.hypot(dx, dz);
    const wantH = Math.atan2(-dz, dx);
    const diff = angDiff(f.heading, wantH);
    let wantPitch = 0, turn = 0, hSpd = CRUISE_SPEED + 2, firing = false;
    const phase = f.phase || 'approach';

    if (phase === 'approach') {
      // 接近：对准目标方向，爬升/保持 45m 攻击高度
      turn = clamp(diff * 2.0, -1, 1);
      hSpd = dist < 300 ? 38 : CRUISE_SPEED + 4;
      wantPitch = clamp(Math.atan2(45 - f.pos.y, 130) * 1.2, -0.34, 0.42);
      if (f.pos.y > 28 && dist < 250 && Math.abs(diff) > 0.38) {
        // 太近又没对准：先脱离拉开距离再进入
        f.phase = 'extend'; f.runT = 0;
      } else if (f.pos.y > 28 && dist < 470 && Math.abs(diff) < 0.16) {
        f.phase = 'attack'; f.runT = 0; f.strafeCounted = false;
      }
    } else if (phase === 'attack') {
      f.runT += dt;
      turn = clamp(diff * 0.7, -0.45, 0.45);
      hSpd = 44;
      if (f.bombs > 0) {
        // 投弹航路：保持 46m 高度；按炸弹弹道反推落点，落入敌舰轮廓即投弹
        wantPitch = clamp(Math.atan2(46 - f.pos.y, Math.max(70, dist)) * 1.1, -0.28, 0.3);
        if (f.bombCd <= 0 && dist < 250 && dist > 10 && f.pos.y > 10) {
          if (this._bombLandsOn(f, T)) this.dropBomb(f);
        }
        const passed = dist > 90 && Math.cos(diff) < 0;
        if (passed || dist < 45 || f.runT > 12) { f.phase = 'extend'; f.runT = 0; }
      } else {
        // 扫射航路：俯冲把机头对准敌舰，对准后机枪扫射；过低拉起
        const wy = (T.pos ? T.pos.y : 0) + (T.wlRel || 1.5) + 2.2;
        const aimPitch = clamp(-Math.atan2(Math.max(0.5, f.pos.y - wy), Math.max(45, dist)), -0.42, 0.06);
        wantPitch = f.pos.y < 12 ? 0.32 : aimPitch;
        firing = f.mg > 0 && f.pos.y >= 12 && dist < MG_RANGE && dist > 55 && Math.abs(diff) < 0.14 && Math.abs(f.pitch - aimPitch) < 0.07;
        const passed = dist > 80 && Math.cos(diff) < 0;
        if (passed || dist < 50 || f.runT > 10 || f.pos.y < 8) { f.phase = 'extend'; f.runT = 0; }
      }
    } else { // extend：朝远离目标的方向直线脱离并爬升，拉开距离后重新进入
      f.runT += dt;
      const awayH = Math.atan2(-(f.pos.z - T.z), f.pos.x - T.x);
      const dAway = angDiff(f.heading, awayH);
      turn = clamp(dAway * 1.4, -0.9, 0.9);
      hSpd = 42;
      wantPitch = clamp(Math.atan2(58 - f.pos.y, 100) * 1.0, -0.26, 0.3);
      if ((f.runT > 4.5 && dist > 260) || f.runT > 9) { f.phase = 'approach'; f.runT = 0; }
    }

    f.firingMG = firing;
    if (firing && f.mgCd <= 0) {
      if (!f.strafeCounted) { f.strafeRuns = (f.strafeRuns || 0) + 1; f.strafeCounted = true; }
      this._fireMG(f);
    }
    f.heading += turn * TURN_RATE * dt;
    f.roll += ((turn * 0.85) - f.roll) * Math.min(1, dt * 3.2);
    f.pitch += (wantPitch - f.pitch) * Math.min(1, dt * 2.8);
    f.speed += clamp(hSpd - f.speed, -16 * dt, 10 * dt);
    this._advance(f, dt);
  }

  // 按当前战机的位置/速度/姿态，计算航弹自由落体的落点是否落在目标舰轮廓内
  _bombLandsOn(f, T) {
    const h = f.heading, cp = Math.cos(f.pitch), sp = Math.sin(f.pitch);
    let dx = Math.cos(h) * cp, dy = -0.06, dz = -Math.sin(h) * cp;
    const dl = Math.hypot(dx, dy, dz); dx /= dl; dy /= dl; dz /= dl;
    const x0 = f.pos.x + dx * 0.6, y0 = f.pos.y + dy * 0.6 - 0.35, z0 = f.pos.z + dz * 0.6;
    const vx = f.vel.x + dx * BOMB_EJECT, vy = f.vel.y + dy * BOMB_EJECT, vz = f.vel.z + dz * BOMB_EJECT;
    const yT = (T.pos ? T.pos.y : 0) + (T.wlRel || 1.5) + 1.0;
    const disc = vy * vy + 2 * G_BOMB * (y0 - yT);
    if (disc < 0) return false;
    const t = (vy + Math.sqrt(disc)) / G_BOMB;
    if (t < 0.4 || t > 8) return false;
    const rx = x0 + vx * t - T.x, rz = z0 + vz * t - T.z;
    const th = T.heading || 0;
    const lx = rx * Math.cos(th) - rz * Math.sin(th), lz = rx * Math.sin(th) + rz * Math.cos(th);
    return Math.abs(lx) <= T.L * 0.45 + 2 && Math.abs(lz) <= T.W * 0.5 + 3.5;
  }

  // ---------- 返航 / 着舰 ----------
  _rtbFly(f, dt) {
    const ship = f.ship, game = this.game;
    const deck = this.shipDeck(ship);
    // 不能降落（没有升降平台/甲板 / 没有阻拦索）→ 盘旋等待，燃油耗尽后坠毁
    if (!deck.canLand) {
      if (ship.isPlayer && f.cannotLandWarnT <= 0) {
        f.cannotLandWarnT = 10;
        game.toast(`战斗机无法降落：${deck.landReason || '缺少起降甲板'}（正在盘旋，燃油 ${Math.max(0, Math.round(f.fuel))}s）`, 'warn', 3000);
      }
      this._loiter(f, dt, ship);
      return;
    }
    const h = ship.heading, fwdx = Math.cos(h), fwdz = -Math.sin(h);
    const el = deck.elevator, ar = deck.arrestor;
    const dx = f.pos.x - ship.x, dz = f.pos.z - ship.z;
    const lx = dx * Math.cos(h) - dz * Math.sin(h), lz = dx * Math.sin(h) + dz * Math.cos(h);
    const zc = el.z + el.size[2] * 0.5 - ship.origin.z;
    const hookX = ar.x + 0.5 - ship.origin.x;
    const deckTop = V3(hookX, el.y + 1 - ship.origin.y, zc).applyMatrix4(ship.body.matrixWorld).y;
    if (f.sub !== 'approach') {
      // 切入下滑道：飞机在舰尾后方 120m 之外且大致朝船首方向飞行时，直接开始进近
      const inbound = Math.cos(angDiff(f.heading, h)) > 0.2;
      if (lx < -(ship.L * 0.5 + 120) && inbound) { f.sub = 'approach'; f.fuel = Math.max(f.fuel, 20); return; }
      // 否则飞向舰尾后 220m 的中心线点；若未对正会在点附近盘旋，转到朝船首方向且位于舰尾后方时自动切入进近
      const gx = ship.x - fwdx * (ship.L * 0.5 + 220), gz = ship.z - fwdz * (ship.L * 0.5 + 220);
      const wantH = Math.atan2(-(gz - f.pos.z), gx - f.pos.x);
      this._steerTo(f, dt, wantH, 44, 30);
      return;
    }
    // 下滑道：航向对准甲板中线，7.5° 下滑（俯仰角直接跟踪滑翔角 + 高度误差修正）
    const wantH = h - clamp((zc - lz) * 0.045, -0.5, 0.5);
    const diff = angDiff(f.heading, wantH);
    f.heading += clamp(diff * 2.8, -1, 1) * TURN_RATE * dt;
    f.roll += ((clamp(diff * 2.2, -1, 1) * 0.65) - f.roll) * Math.min(1, dt * 3.4);
    const toHook = hookX - lx;
    const desiredY = deckTop + clamp(toHook * 0.132, 0.5, 34);
    const wantPitch = clamp(-0.132 + clamp((desiredY - f.pos.y) * 0.06, -0.26, 0.26), -0.46, 0.26);
    f.pitch += (wantPitch - f.pitch) * Math.min(1, dt * 3.4);
    f.speed += clamp(28 - f.speed, -18 * dt, 9 * dt);
    this._advance(f, dt);
    // 挂钩判定：越过阻拦索、横向在着舰甲板中线附近、高度贴近甲板
    const lateral = Math.abs(lz - zc), maxLat = el.size[2] * 0.5 + 1.6;
    if (lx >= hookX - 1.0) {
      if (lx <= hookX + 16 && lateral <= maxLat && f.pos.y <= deckTop + 2.0) {
        // 钩住阻拦索：进入滑跑减速（rollX 使用甲板局部格坐标；贴合甲板倾斜姿态）
        f.state = 'rollout'; f.speed = Math.max(24, Math.min(f.speed, 30));
        const lp = ship.body.worldToLocal(f.pos.clone());
        f.rollX = lp.x + ship.origin.x;
        f.rollGZ = el.z + el.size[2] * 0.5;
        f.deckGX = f.rollX; f.deckGZ = f.rollGZ;
        const pose = this._deckPose(ship, f.rollX, f.rollGZ, el.y + 1 + 0.62);
        f.pos.copy(pose.pos);
        f.pitch = pose.pitch; f.roll = pose.roll; f.heading = pose.heading;
        game.effects.muzzle(f.pos.clone(), 0.8, 0xffe08a);
        game.effects.smoke(f.pos.clone(), 1.2, 0xdddddd, 0.7);
        if (ship.isPlayer) game.toast('着舰成功！阻拦索已钩住战机，正在减速停稳', 'good', 1600);
        return;
      }
      // 没钩住（偏高/偏横/错过）→ 复飞重新进近
      f.sub = 'toBase';
    }
  }
  _loiter(f, dt, ship) {
    // 绕舰盘旋等待（避免一直绕圈撞山/撞舰）
    const ang = this.game.time * 0.42 + (f.ship.id.length * 1.7);
    const R = 140;
    const px = ship.x + Math.cos(ang) * R, pz = ship.z + Math.sin(ang) * R;
    const wantH = Math.atan2(-(pz - f.pos.z), px - f.pos.x);
    this._steerTo(f, dt, wantH, 62, 30);
  }
  _steerTo(f, dt, wantH, alt, spd) {
    const diff = angDiff(f.heading, wantH);
    const turn = clamp(diff * 2.2, -1, 1);
    f.heading += turn * TURN_RATE * dt;
    f.roll += ((turn * 0.7) - f.roll) * Math.min(1, dt * 3);
    const wantPitch = Math.abs(diff) > 0.95 ? 0 : clamp(Math.atan2(alt - f.pos.y, 110) * 1.1, -0.4, 0.4);
    f.pitch += (wantPitch - f.pitch) * Math.min(1, dt * 2.4);
    f.speed += clamp(spd - f.speed, -14 * dt, 10 * dt);
    this._advance(f, dt);
    f.firingMG = false;
  }
  _rollout(f, dt) {
    const ship = f.ship, deck = this.shipDeck(ship);
    if (!deck.elevator) { this.crash(f, 'overrun'); return; }
    const el = deck.elevator;
    f.speed = Math.max(0, f.speed - 38 * dt);
    f.rollX += f.speed * dt;
    const gz = f.rollGZ ?? (el.z + el.size[2] * 0.5); // 甲板中线格坐标
    f.deckGX = f.rollX; f.deckGZ = gz;
    const pose = this._deckPose(ship, f.rollX, gz, el.y + 1 + 0.62);
    f.pos.copy(pose.pos);
    f.heading = pose.heading; f.pitch = pose.pitch; f.roll = pose.roll;
    f.vel.set(ship.velSX || 0, 0, ship.velSZ || 0);
    // 着舰滑行：刹车停下前冲出甲板（脚下没有同层甲板）→ 自然坠海
    if (f.speed > 2.2 && !this._deckRollCheck(f, el, false)) return;
    this._syncMesh(f, dt);
    if (f.speed < 2.2) {
      // 停稳：回收战机并在升降平台重新刷新一架（重新挂弹）
      this._landed(f);
    }
  }

  // ---------- 武器 ----------
  dropBomb(f) {
    if (f.bombs <= 0 || f.bombCd > 0 || !f.airborne) return false;
    f.bombs--; f.bombCd = 0.4;
    const h = f.heading, cp = Math.cos(f.pitch);
    const fwdx = Math.cos(h) * cp, fwdz = -Math.sin(h) * cp;
    const origin = f.pos.clone().addScaledVector(V3(fwdx, Math.sin(f.pitch), fwdz), 0.6); origin.y -= 0.35;
    f.game.spawnQueue.push({ owner: f.ship, team: f.team, kind: 'bomb', origin, dir: V3(fwdx, -0.06, fwdz).normalize(), speed: BOMB_EJECT, carrierVel: f.vel.clone() });
    f.game.effects.smoke(origin.clone(), 0.8, 0xcccccc, 0.6);
    return true;
  }
  _fireMG(f) {
    if (f.mg <= 0) return;
    const h = f.heading, cp = Math.cos(f.pitch), sp = Math.sin(f.pitch);
    const dir = V3(Math.cos(h) * cp, sp, -Math.sin(h) * cp);
    const origin = f.pos.clone().addScaledVector(dir, 2.4); origin.y -= 0.25;
    dir.x += (Math.random() - 0.5) * 0.008; dir.y += (Math.random() - 0.5) * 0.008; dir.z += (Math.random() - 0.5) * 0.008; dir.normalize();
    f.game.spawnQueue.push({ owner: f.ship, team: f.team, kind: 'mg', origin, dir, carrierVel: f.vel.clone(), dmg: 22 });
    f.mg--; f.mgCd = 1 / 14; // 约 840 发/分
    if (f.b) f.b.ammo = f.mg;
    if (Math.random() < 0.25) { f.game.effects.muzzle(origin.clone(), 0.5, 0xffe08a); }
  }

  // ---------- 撞舰 / 撞海 / 撞山 等运动后判定 ----------
  _postMove(f, dt) {
    const game = this.game;
    const wh = waveHeight(f.pos.x, f.pos.z, game.time);
    // 撞山
    if (game.islandHeightAt && f.pos.y < game.islandHeightAt(f.pos.x, f.pos.z) + 0.5) {
      game.effects.explosion(f.pos.clone(), 2.0, { color: 0xffb040, core: 0xfff4d0, water: false });
      game.effects.smoke(f.pos.clone(), 2.6, 0x9a8f7a, 1.6);
      this.crash(f, 'terrain', true);
      game.sfx.explosion(f.pos, 2.0);
      return;
    }
    // 撞海
    if (f.pos.y < wh + 0.3) {
      const wp = V3(f.pos.x, wh + 0.1, f.pos.z);
      game.effects.waterBoom(wp, 2.4); game.effects.splash(wp, 2.2);
      this.crash(f, 'sea');
      return;
    }
    // 撞敌舰（自杀式撞击也有伤害）
    for (const s of game.ships) {
      if (s.team === f.team || s.status === 'dead' || s.status === 'sinking') continue;
      const dx = f.pos.x - s.x, dz = f.pos.z - s.z;
      if (dx * dx + dz * dz > (s.L * 0.6 + 6) * (s.L * 0.6 + 6)) continue;
      const h = s.heading;
      const lx = dx * Math.cos(h) - dz * Math.sin(h), lz = dx * Math.sin(h) + dz * Math.cos(h);
      const wy = s.pos.y + s.wlRel;
      const dy = f.pos.y - wy;
      if (Math.abs(lx) > s.L * 0.5 + 1.4 || Math.abs(lz) > s.W * 0.5 + 1.4) continue;
      if (dy < -3 || dy > s.maxY + 3) continue;
      // 撞上敌舰：对敌舰造成一次大伤害 + 战机坠毁
      s.takeHit(f.pos.clone(), 300, { killer: f.ship, radius: 1.8, falloff: 0.55, big: true, prox: 2.2, segA: f.pos.clone().addScaledVector(f.vel, -dt), segB: f.pos.clone() });
      game.addRadarHit(f.pos, f.team);
      this.crash(f, 'kamikaze');
      return;
    }
  }
  _syncMesh(f, dt) {
    const m = f.mesh;
    if (!m.visible) return;
    m.position.copy(f.pos);
    m.rotation.set(-f.roll, f.heading, f.pitch, 'YXZ');
    const meta = m.userData.meta;
    if (meta?.bombs) { for (let i = 0; i < meta.bombs.children.length; i++) meta.bombs.children[i].visible = (i >> 1) < f.bombs; }
    if (meta?.glow) { meta.glow.visible = f.speed > 14; const gl = 0.7 + 0.9 * clamp(f.speed / MAX_SPEED, 0, 1); meta.glow.scale.set(gl, gl, gl); }
  }
}

function game_toast(game, msg, type, dur) { if (game.toast) game.toast(msg, type, dur); }
