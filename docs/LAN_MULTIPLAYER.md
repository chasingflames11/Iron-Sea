# 《钢铁怒海》（Iron Sea）联机对战原理：服务器权威模式

> 当前版本默认联机拓扑。**战斗模拟运行在部署联机网关的机器上（`authority.mjs`），与房主浏览器无关**：
> 房主只是普通客户端之一；所有玩家（包括房主）都只发送输入、接收快照并做插值渲染。
>
> 旧版「房主浏览器权威 + WebRTC P2P」兼容模式（`python server.py --no-authority`）的协议分析见
> [LEGACY_WEBRTC.md](LEGACY_WEBRTC.md)。

---

## 1. 总览

```
              大厅阶段（房间管理，仍是房主浏览器负责）
   房主浏览器 ◄──── WebRTC DataChannel ────► 客机 A / B / C …
        │  hello / room / pick / rdy / ship / back，选边、准备、换船、再来一局
        │
        │  房主点「开始战斗」：
        │   1) POST http://<网关IP>:8766/api/battles { roster + 每个玩家的完整战舰数据 }
        │   2) 经 DataChannel 下发 { t:'go', roster, auth:{ battleId, port } } + { t:'sd', ... }
        ▼
   ┌────────────────────────────────────────────────────────────────┐
   │  所有玩家浏览器（含房主）：只有渲染，没有权威模拟               │
   │  NetGuest + WsSession   ←── 快照 {t:'s', ts, s, w, air?, fx?}  │
   │  输入 {t:'in', …} / 指令 {t:'c', …} / ping / pong ─────────────►│
   └────────────────────────────────────────────────────────────────┘
                            │ WebSocket  ws://<网关IP>:8766/ws?battle=…&player=…
                            ▼
   ┌────────────────────────────────────────────────────────────────┐
   │  authority.mjs（Node.js，运行在 server.py 所在机器）              │
   │  Battle(headless:true, net.role='server') —— 与浏览器同一份 JS │
   │  setInterval 60 Hz → Battle.fixedUpdate(1/60)                  │
   │  NetHost：controlGuest 驱动每艘玩家舰；20 Hz 快照 / fx / 结算  │
   │  玩家 WebSocket 会话 = ServerPeer（接口与旧 NetChannel 相同）    │
   └────────────────────────────────────────────────────────────────┘

   server.py（Python 标准库，默认 8765）：
     静态文件 + 房间列表 / 4 位房间码 / 长轮询 / WebRTC 握手信令
     + 启动并守护 authority.mjs（默认 8766；/api/ping 报告权威服务状态）
```

| 角色 | 运行在哪 | 负责 |
| --- | --- | --- |
| 联机网关 `server.py` | 部署的服务器（也可以是房主电脑） | 静态页面；房间/信令 HTTP 长轮询；**自动拉起并守护权威战斗服务**；`/api/ping` 返回 `authority:{ok,port,url}` |
| 权威战斗服务 `authority.mjs` | **同一台网关机器**（Node.js 进程） | 接收 `POST /api/battles` 创建对局；WebSocket `/ws` 玩家会话；60 Hz 完整战斗模拟；20 Hz 快照广播；判定胜负并 `sendEnd`；掉线处理 |
| 玩家浏览器（含房主） | 各玩家自己的设备 | 输入采集 → 发权威服务；接收快照 → 插值渲染、HUD、本地音效/特效重放。**不再运行 `fixedUpdate`** |
| 房主浏览器（大厅角色） | 房主的设备 | 仅大厅：选边/准备/换船/开局的 DataChannel 房间状态机；开局时把 roster + 舰船数据提交给权威服务。**不参与战斗计算** |

---

## 2. 网关启动与发现

`server.py`（默认端口 8765）启动时会：

1. 尝试在 `--authority-port`（默认 = 主端口 + 1 = **8766**；环境变量 `AUTHORITY_PORT`）启动 `node authority.mjs --port … --host …`；若该端口已有 `iron-sea-authority` 在运行则复用。
2. `authority.mjs` 启动后提供：
   - `GET /api/health` → `{ok:true, service:"iron-sea-authority", version:1, battles:n}`
   - `POST /api/battles`（见 §3）
   - WebSocket `/ws?battle=<battleId>&player=<玩家id>`
3. `/api/ping` 的响应新增：

```json
{ "ok": true, "app": "iron-sea-signal", "version": 1, "rooms": 0,
  "authority": { "ok": true, "port": 8766, "url": null } }
```

`url` 默认 `null`：客户端用自己的联机服务器基地址（`Signal.base`）或页面地址 + `authority.port` 推导 `http://<host>:<port>` / `ws://<host>:<port>`。公网/反代时可用环境变量 `AUTHORITY_PUBLIC_URL` 指定外部可访问地址（例如 `https://battle.example.com`）。

**依赖**：网关机器需要 Node.js 18+，项目根目录执行一次 `npm install`（安装唯一的服务端依赖 `ws`）。缺 Node 或 `node_modules/ws` 时 `server.py` 打印警告并把 `authority.ok` 置 false；客户端会**回退旧版 WebRTC 房主权威模式**（`--no-authority` 可强制该模式）。

`authority.mjs` 带父进程看门狗：`server.py` 被强杀后 5 秒内自退；无连接超过 2 分钟 / 运行超 4 小时的战斗会被清理。

---

## 3. 从大厅到服务器权威对局

### 3.1 大厅（保持原流程）

`server.py` 的内存房间 / 长轮询信令（`/api/rooms`、`/join`、`/leave`、`/signal`、`/poll`）与旧版相同。房主浏览器与客机之间优先用 WebRTC DataChannel 走 `hello` / `room` / `pick` / `rdy` / `ship` / `back` 等大厅消息（当前版本支持 STUN/TURN 与强制/自动回退服务器 WebSocket 中继 `/ws/relay`；两种通道都只是大厅消息，均不影响战斗权威）。这部分源码与协议详见 [LEGACY_WEBRTC.md](LEGACY_WEBRTC.md) 的 §1~§2（该文基于 v0.1.4；中继/ICE 配置见 `server.py` 与 `js/main.js` 的 `hostStartRelay` / `guestStartRelay`）。

### 3.2 开局：房主浏览器只提交数据，不跑模拟

`hostStartBattle(room)`（`js/main.js`）变为异步：

1. `await lanApi.probe()`；若 `authority.ok` 为真，用 `authorityBaseFrom(pr)` 得到权威服务 HTTP 基地址。
2. `POST <authBase>/api/battles`：

```jsonc
{
  "round": 3, "teamCount": 2,
  "players": [
    { "id": "c…", "name": "房主甲", "team": 0,
      "sd": { "meta": {...}, "nextId": 1234,
              "blocks": [ { "id": 1, "type": "hull", "x": 0, "y": 0, "z": 0, "dir": 0, "params": {}, "ammo": {} }, … ] } },
    …
  ]
}
```

   权威服务用与浏览器端 `hydrateSd` 相同的规则还原 `ShipData`（**保留原方块 id 与顺序**，快照下标才对得上），校验 2~8 人、至少 2 支队伍、方块类型合法。成功后返回 `{ok:true, battleId}`。
3. 房主浏览器照旧经 DataChannel 给每位客机发 `go` 与 `sd`：

```js
{ t:'go', round, teamCount, roster:[{id,name,team}], auth:{ battleId, port, url? } }
{ t:'sd', id, name, sd }   // 发给该客机以外的每位玩家
```

4. **所有端（包括房主）** 调 `beginNetBattle(room, role, players, authority)`：若 `authority` 非空，则
   - `cfg.net.role = 'guest'`、`serverAuth = true`、`authority = {battleId,port,url}`
   - `cfg.net.session = new WsSession(wsUrl)`，`wsUrl = ws(s)://<网关host>:<port>/ws?battle=<battleId>&player=<我的id>`
   - `new Battle` → `NetGuest` 渲染端（**没有任何本地 NetHost / fixedUpdate**）。
5. 权威服务侧：`createBattle` 在 Node 中 `new Battle({headless:true, net:{role:'server', players}})`，然后 `new NetHost(game, peerDefs)`，为每位玩家预建一个 `ServerPeer` 会话占位；收到匹配 `battle`/`player` 的 WebSocket 升级请求时 `session.attach(ws)` 并置 `host._last = []`（使下一份快照向所有人重发一次完整数组）。2 人局以上，全部连接到齐前未连接的舰只收不到输入（`stale` 视为空输入，舰静止），连接后立即恢复。

### 3.3 权威服务端循环（`authority.mjs`）

```js
record.timer = setInterval(() => {
  const now = performance.now();
  const dt = Math.min(0.06, (now - last) / 1000); last = now; acc += dt;
  let n = 0;
  while (acc >= 1/60 && n < 5) { game.fixedUpdate(1/60); acc -= 1/60; n++; if (game.ended) break; }
  if (n === 5) acc = 0;
  host.tick(dt, now);              // 20 Hz 快照 + 每 0.8s ping
}, 1000 / 60);
```

- `Battle.fixedUpdate` 与单机/旧联机完全同一份代码：延时事件 → 每艘舰（`updateAI` / `updatePlayerAim` / **`NetHost.controlGuest`** → 炮塔 → `updateWeaponSystems` → `ship.step` → `syncWorld`）→ `weapons.update` → `air.update` → 结束判定。
- 差异只在于 `Battle` 以 `headless: true` 构造：不创建 WebGLRenderer / HUD / 相机 / 输入监听；`effects`、`sfx` 用空实现（NetHost 仍然回放记录到 `fx` 队列）；`scene` 只用作 Three.js 对象容器；`weapons._ensureWake` 跳过尾迹贴图（不依赖 canvas）。
- `Battle` 的 `netMode === 'server'`：`buildShips` 里所有玩家舰都是 `isGuest: true, isPlayer: false`，`player = null`；无本地输入/AI。`refreshContacts` 等仅供界面/玩家的逻辑空实现。
- **结束**：`fixedUpdate` 按剩余存活队伍判胜负；`finish()` 在 headless 下不碰 DOM，调 `onHeadlessFinish(winTeam, st)` → `record.host.sendEnd(winTeam, st.time)` 给每个在线会话发 `{t:'end', win, reason, stats}`；清掉 interval；1.2 s 后关闭所有 WebSocket 并清理记录。
- **有玩家离开/掉线**：WebSocket `close` → `ServerPeer._gone()` → `NetHost._peerClosed` → `game.handleGuestLeft(peer)`：把该舰标记 `_netLeft`、`status='dead'`、隐藏并让舰载机销毁；然后权威服务包裹过的 `handleGuestLeft` 向其余在线会话发 `{t:'ev', k:'left', id:<cid>}`。
  - 若离开的是**房主**：其他玩家客户端的 `NetGuest.onMsg` 收到 `ev:left` → `app.onBattlePeerLeft(id)` → 若 `id === room.hostCid` 则 `markLobbyLost(room, '房主已离开战斗，房间大厅已关闭；当前对局由权威服务器继续，结束后请返回主菜单。')`：只把大厅标记关闭（关闭/解绑 DataChannel、停轮询），**不影响权威服上的当前对局**；剩余玩家继续打，最后照常收到 `end` 进入结算。
  - 若离开的是普通客机：其他客机从本地 `room.players` 移除该玩家；房主端则由原有 DataChannel `onclose` 回调（`roomHostPeerGone` → `battle.handleGuestLeft`）处理名单。
  - 非房主离开后，对局是否结束仍由权威服务按「只剩一支存活队伍」判定（例如 2 人局房主离开 → 只剩客机所在队存活 → 2.2 s 后 `finish`）。
- 房主浏览器的其他断线（DataChannel / 轮询 closed）在服务器权威模式下只要当前 `battle.config.net.authority` 存在，就只触发 `markLobbyLost`，**不会**再调用旧的 `hostGoneDuringBattle`（旧版会判胜并结束）。

### 3.4 同步的数据（与旧版一致）

客户端 ↔ 权威服务在 WebSocket 上发的 JSON 与旧版 `NetChannel` 上的消息**同名同结构**，只是无需分片：

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 客→主（权威） | `{t:'in', k, f, u, v, fire, fy?, fpi?, ft?, fmg?}` | 输入：按键集合、手动武器方块 id、瞄准角、开火、舰载机操纵。签名变化立即发；否则瞄准中 30 Hz / 其它 ~11 Hz（`NetGuest.sendInput` 未改） |
| 客→主（权威） | `{t:'c', c:'repair'|'torp'|'depth'|'vls'|'sam'|'air'|'airrec'|'bomb'|'ftgt'|'auto'|'bye', …}` | 一次性指令；`NetHost.onCmd` 同旧版校验（只作用于 `ships[peer.idx]`） |
| 双向 | `{t:'ping',ts}` / `{t:'pong',ts}` / `{t:'bye'}` | 保活、RTT、离开 |
| 主（权威）→客 | `{t:'s', ts, s:[…], w:[…], air?:[…], fx?:[…]}` | **20 Hz** 整场快照。`s` 舰船（`p` 姿态 19 标量 + `r` 炮塔角 + 变化时才带的 `al/am/hp/cd`）；`w` 所有在飞弹药；`air` 舰载机；`fx` 特效/音效录制 |
| 主（权威）→客 | `{t:'ev', k:'repair'|'int'|'air'|'left', …}` | 损管结果 / 拦截提示 / 舰载机起飞许可 / 玩家离开通知 |
| 主（权威）→客 | `{t:'end', win, reason, stats}` | 按每位玩家所在队伍分别发结算 |

> 快照字段级含义、`w` 的类型编码、`air`/`fx` 编码、`NetGuest` 的 90 ms 插值与外推规则见 [LEGACY_WEBRTC.md](LEGACY_WEBRTC.md) 的 §3.3~§4（那些实现 `NetHost`/`NetGuest`/`Weapons.captureNet` 完全未变）。

每个快照仍然发给**每个在线会话**一份完整世界状态：

- 正常状态（无变化）每舰只带 `p` + `r`；血量/弹药/存活/冷却增量只在变化时发送；首份快照（或新人接入触发 `_last=[]` 后）全量一次。
- 实测参考（JSON 大小，20 Hz）：2 人局交火平均 ~7 KB/快照 → 每客机 ~136 KB/s（1.1 Mbps）；8 人局交火平均 ~25 KB/快照 → 每客机 ~488 KB/s（4.0 Mbps）、权威服务上行 ~28 Mbps；8 人局首帧全量 218 KB（每客机）。权威服务需要按参会人数×快照大小预留上传带宽（8 人重战建议 ≥50–100 Mbps 上行）。

---

## 4. 计算与渲染在哪执行

| 环节 | 位置 |
| --- | --- |
| 静态页面、房间/信令、长轮询 | 网关机器 `server.py`（Python，标准库；CPU 几乎空载） |
| **战斗权威模拟**（浮力/进水/推进、武器弹道/鱼雷/导弹/近防、方块级毁伤、舰载机、胜负） | **网关机器的 Node.js 进程 `authority.mjs`**（同一份 `game.js`/`ship.js`/`weapons.js` 等模块，`headless:true`，60 Hz） |
| 房间大厅状态机（选边、准备、换船、再来一局） | 房主浏览器（WebRTC DataChannel，仍非权威战斗） |
| 输入采集（按键、瞄准、开火） | 每个玩家浏览器，经 WebSocket 发往权威服务 |
| 3D 渲染（Three.js/WebGL：海面、天空、舰船、弹药、爆炸） | **每个玩家自己的浏览器本地 GPU**（含房主）；使用快照插值状态渲染全场 |
| HUD、雷达、相机、本地音效/特效重放 | 各自浏览器本地（Canvas/DOM/WebAudio） |
| 存档 | 各玩家浏览器 `localStorage` |

单机模式保持原样：全部模拟（含 AI）+ 渲染都在本机浏览器，不需要 Node 权威服务（但仍需通过静态服务器访问 ES Module；可 `python server.py --no-authority` 或任意静态服务器）。

---

## 5. 兼容模式与测试

- `python server.py --no-authority`：不启动 `authority.mjs`，`/api/ping` 的 `authority.ok=false`；`hostStartBattle` 回退旧版「房主浏览器 `NetHost` 权威 + WebRTC DataChannel / 服务器 WS 中继」流程。当前版本的旧模式支持默认 STUN/TURN 与 `/ws/relay`，因此已可用于公网（房主即服务器）。
- 服务器权威模式默认：`python server.py` 便自动启动 `authority.mjs`。若未 `npm install` 或没有 Node，控制台有警告并同样回退旧模式。
- 自动化测试：
  - `test/e2e_authority.mjs`：双浏览器（房主 + 客机）经真实大厅进入对局 → 验证双方均为 `netMode:'guest'`、`serverAuth:true`、无 `NetHost`；房主与客机按 W 后另一端能看到对应舰前进；**关闭房主页面后，客机仍收到权威服务的继续模拟并最终显示胜利结算**，结算提示房间大厅已关闭。
      - 旧联机回归脚本（`e2e_lan.mjs`、`e2e_net_rules.mjs`、`e2e_bigship.mjs`、`e2e_saves_origin.mjs`、`e2e_public.mjs`、`e2e_server_addr.mjs`、`e2e_propeller_tonnage.mjs`、`e2e_power_collision.mjs`）针对旧房主权威 / WebRTC / 中继路径，需用 `python server.py --no-authority` 启动。
      - 内容回归 `e2e_weapons_specs.mjs`：武器规格、概率拦截、反应堆推进与建造器 UI（实测 32 项通过）。
  - 单机冒烟 `e2e.mjs` / `e2e_battle.mjs` 仍通过（ERRORS: 0）。

---

## 6. 部署提示（公网）

1. 服务器装 Python 3、Node.js 18+；在项目根 `npm install`。
2. `python server.py`（`--port`、`--authority-port` 可改；以环境变量 `AUTHORITY_PORT`、`AUTHORITY_HOST`、`AUTHORITY_PUBLIC_URL` 也可配置）。
3. 安全组/防火墙放行 **8765/tcp（页面 + 房间/信令）** 与 **8766/tcp（权威战斗 WebSocket）**。
4. 当前 `authority.mjs` 监听明文 HTTP/WS；如经 Nginx/Caddy 终止 TLS，请反代 `/api/battles`、`/api/health` 与 WebSocket `/ws` 到权威端口，并把 `AUTHORITY_PUBLIC_URL` 设为外部的 `https://…` 地址（客户端会自动换成 `wss://…/ws`）。`/api/ping` 由 `server.py` 提供，同样需要在反代里配置。
5. 权威服务当前没有认证/限流（与旧版 LAN 娱乐定位一致）：公网暴露前请至少用反代限制来源 / 加鉴权或防火墙白名单；单场 2~8 人、方块总数上限 12 万。
