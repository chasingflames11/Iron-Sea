# 《钢铁怒海》（Iron Sea）旧版联机模式：房主权威 + WebRTC / 服务器中继（兼容模式）

> ⚠️ **这是旧版兼容模式（`python server.py --no-authority`）的协议分析。**
> 当前默认模式是**服务器权威**：战斗模拟运行在部署联机网关的机器上（`authority.mjs`，WebSocket 快照），
> 房主浏览器不再参与计算，详见 **[LAN_MULTIPLAYER.md](LAN_MULTIPLAYER.md)**。
> 旧模式仍可通过 `--no-authority` 使用。本文的直连协议基于 v1.29（当时 `iceServers: []`，仅局域网）；
> 上游 v1.34 起旧模式新增了默认 STUN/TURN、`/api/ice` 与服务器 WebSocket 中继 `/ws/relay`（打洞失败自动中继，也可强制中继），
> 因此 `--no-authority` 兼容模式也能公网联机。中继相关实现见 `server.py`（`WSConn` / `Hub.relay_*`）与 `js/main.js` 的 `hostStartRelay` / `guestStartRelay`。

本文基于 v0.1.1 源码逐段阅读 `server.py`、`js/signal.js`、`js/net.js`、`js/main.js`、`js/game.js`、`js/weapons.js`、`js/autofire.js` 后整理，说明：

1. 多个玩家是怎么被凑到一个房间、并建立直连的；
2. 所有人的行动（驾驶、瞄准、开火、损管、舰载机……）是怎么同步给其他人的；
3. 网络上具体传了哪些数据、频率如何、字段含义是什么。

---

## 0. 一句话总览

> **服务器只负责「牵线」：房间列表、4 位房间码、WebRTC 握手的 SDP 中转。
> 连上之后是「房主权威的星型拓扑」：房主浏览器跑整场海战的物理模拟，客机只上报输入、接收快照并插值渲染。**

```
                     ┌──────────────────────────────────────────┐
                     │            房主浏览器（权威）              │
                     │  fixedUpdate: 物理/武器/毁伤/舰载机/结算     │
                     │  NetHost：收输入 → 驱动客机战舰 → 20Hz 快照  │
                     └───────▲───────────────┬──────────────────┘
        DataChannel（直连） │ {t:'in'}      │ {t:'s'} 快照（整场世界）
                            │               ▼
                 ┌──────────┴───┐   ┌──────────┐   ┌──────────┐
                 │    客机 A     │   │  客机 B   │   │  客机 C   │  … 最多 8 人
                 │ 只发输入，做快 │   │          │   │          │
                 │ 照插值渲染（无 │   │          │   │          │
                 │ 权威物理）    │   └────┬─────┘   └────┬─────┘
                 └──────┬───────┘        │              │
                        │  HTTP 长轮询（房间事件 / 信令）    │
                        ▼                ▼              ▼
                 ┌──────────────────────────────────────────┐
                 │      server.py（Python 标准库，无依赖）      │
                 │  /api/ping /api/rooms /join /leave         │
                 │  /signal（SDP 中转） /poll（长轮询）         │
                 │  ★ 不转发任何对局数据，只是信令 + 静态文件    │
                 └──────────────────────────────────────────┘
```

| 角色 | 谁在跑 | 负责什么 |
| --- | --- | --- |
| 联机服务器 | 房主电脑上的 `python server.py` | 提供静态页面；内存房间表；房间列表 / 创建 / 加入 / 离开；SDP 信令转发；长轮询事件队列。**不参与战斗模拟**。 |
| 房主（host） | 创建房间的玩家浏览器 | 唯一权威模拟：固定 60 Hz 物理、武器飞行与命中、方块级毁伤、进水、舰载机、胜负判定；用客机上报的输入驱动客机那艘船；20 Hz 广播整场快照。 |
| 客机（guest） | 其他玩家浏览器 | 不跑物理/武器/毁伤；本地只做：采集按键与操控 → 发输入；接收快照 → 关键帧插值渲染、HUD、音效/特效重放。 |

涉及的核心文件：

| 文件 | 角色 |
| --- | --- |
| `server.py` | `Hub` 房间/事件中心 + `Handler` HTTP 接口 + 静态文件服务 |
| `js/signal.js` | `Signal` 类：`fetch` 调用房间 API、`startPoll` 长轮询循环 |
| `js/net.js` | `NetChannel`（DataChannel 收发 + 大消息分片）、`createOfferPeer/acceptOfferPeer`、`NetHost`、`NetGuest` |
| `js/main.js` | 大厅/房间状态机：`lanCreateRoom`、`lanJoinRoom`、`hostPeerJoined`、`roomHostMsg`、`roomGuestMsg`、`hostStartBattle`、`beginNetBattle`、`showResult` 等 |
| `js/game.js` | `Battle` 主循环：房主跑 `fixedUpdate`；客机走独立分支只插值；`applyPilotInput`、`aimShipWeapon`、`finish`、`handleGuestLeft` 等 |
| `js/weapons.js` | `captureNet`（房主序列化所有弹药）/ `netApply` + `netRender`（客机重建视觉并插值） |

---

## 1. 多人怎么联机：从打开页面到进入战斗

整个流程分五个阶段：**① 发现/建房/加入 → ② WebRTC 握手 → ③ DataChannel 上交换大厅信息 → ④ 开局同步名单与舰船 → ⑤ 对局**。

### 1.1 联机服务器（`server.py`）

`python server.py` 用 `ThreadingHTTPServer` 监听 `0.0.0.0:8765`（`--port` / `--host` 可改），同一个进程做两件事：

1. **静态站点**：以 `server.py` 所在目录为根提供 `index.html`、`js/`、`css/`、`lib/`、`vendor/`。显式覆盖 MIME（Windows 注册表可能把 `.js` 当 `text/plain`），并统一 `Cache-Control: no-store`。
2. **房间信令 API**（全部返回 JSON，带 `Access-Control-Allow-Origin: *`）：

| 方法 & 路径 | 请求体 / 参数 | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `GET /api/ping` | — | `{ok:true, app:"iron-sea-signal", version:1, rooms:n}` | 客户端探活并校验「确实是我们这个联机服务器」 |
| `GET /api/rooms` | — | `{ok:true, rooms:[{code, host, count, max, created}]}` | 房间列表（按创建时间倒序） |
| `POST /api/rooms` | `{cid, name}` | `{ok:true, code, seq, host:{id,name}}` | 创建房间 → 4 位房间码（房主自己成为第一个成员） |
| `POST /api/rooms/<code>/join` | `{cid, name}` | `{ok:true, code, seq, host, count, max}` | 加入房间（满 8 人拒绝；房主无需加入自己） |
| `POST /api/rooms/<code>/leave` | `{cid}` | `{ok:true, removed}` | 离开；**房主离开 → 整个房间关闭**（`host_left`） |
| `POST /api/rooms/<code>/signal` | `{from, to, data}` | `{ok:true}` | 把 `data` 作为 `sig` 事件投递给 `to` 一个人；校验双方都在房间 |
| `GET /api/rooms/<code>/poll?cid=&since=&timeout=` | — | `{ok:true, events:[...], seq}` 或 `{ok:true, closed:true}` | 长轮询拉取 `seq > since` 的事件 |

**Hub（内存房间表）要点**（`server.py` 的 `Hub` 类）：

- `rooms[code] = { code, host, created, events: [], closed, members: { cid: { id, name, host, last } } }`，全部受同一把 `RLock` + `Condition` 保护。
- 全局事件序号 `self.seq` 单调递增；每个事件带 `seq`。`events` 最多 400 条，超过后只保留最近 240 条。
- 事件类型：`join`（带 `peer:{id,name}`，`to` 指向房主）、`leave`（带 `id`，广播）、`sig`（带 `from`,`to`,`data`，定向）、`closed`（带 `reason`，广播）。
- **长轮询**：`poll(code, cid, since, timeout)` 在有新事件或超时（`POLL_MAX = 15 s`，客户端传 `timeout=12`）时返回；等待期间每 ≤1 s 醒一次刷新心跳。`members[cid].last` 就是靠长轮询刷新的——**长轮询本身充当心跳**。
- **超时清理** `_sweep_locked`：每次操作前执行；客机超过 `PEER_TTL = 28 s` 没有心跳 → 被移除并广播 `leave`；房主超过 `ROOM_TTL = 24 s` 没心跳 → 房间 `closed`（`host_timeout`）。
- **房间码**：4 位，字符集 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（去掉了易混的 `I/O/0/1`），最多重试 200 次避免撞码。
- 常量：`MAX_MEMBERS = 8`、`POLL_MAX = 15.0`、`PEER_TTL = 28.0`、`ROOM_TTL = 24.0`。
- 客户端 `cid` 由 `lanCid()` 生成：`'c' + 随机 base36(8位) + Date.now().toString(36).slice(-3)`，只存在当前页面的 `room` 对象里。

### 1.2 信令客户端（`js/signal.js`）

`Signal` 类（`this.base` 为空 = 与页面同源；或用户在弹窗里填的 `boat-lan-server`）封装了以上 API：

- `probe()`：请求 `/api/ping`，校验 `j.ok && j.app === 'iron-sea-signal'`，失败时给出具体原因（网络错误 / HTTP 404 / 不是本服务器）供界面提示。
- `listRooms() / createRoom() / joinRoom() / signal()`：普通 `fetch`。
- `leaveRoom(code,cid)`：用 `navigator.sendBeacon` 发 `leave`——页面 `beforeunload` 时也能送达。
- `startPoll(code,cid,since,{onEvent,onClosed})`：`while` 循环 `fetch(.../poll?timeout=12)`（`AbortController` 可中断）；用 `seq` 记录已读游标；网络错误等 1 s 重试；`j.closed / notFound / not_in_room` → `onClosed`；否则把 `j.events` 逐个交给 `onEvent`，并把 `seq` 推进到 `j.seq`。
- 房间列表：打开联机弹窗时 `openLan()` 里起 `setInterval(…, 2500)` 自动刷新房间列表；非联机界面（大厅）就停止。

### 1.3 主流程时序

```mermaid
sequenceDiagram
    autonumber
    participant H as 房主浏览器 (main.js / Signal)
    participant S as server.py (Hub)
    participant G as 客机浏览器 (main.js / Signal)

    Note over H: 房主点「创建房间」
    H->>S: POST /api/rooms {cid: H, name}
    S-->>H: {ok, code:"K7QM", seq}
    H->>S: GET /api/rooms/K7QM/poll?cid=H&since=0&timeout=12 (循环长轮询)
    Note over G: 客机在同一服务器打开页面，弹窗里看到房间列表或输入房间码
    G->>S: POST /api/rooms/K7QM/join {cid: G, name}
    S-->>G: {ok, code, seq, host:{id,name}}
    S-->>H: poll 返回 event {type:"join", peer:{id:G, name}}
    G->>S: GET /api/rooms/K7QM/poll?cid=G&since=... (循环长轮询)

    Note over H: hostPeerJoined(): 为这位客机建 RTCPeerConnection
    H->>H: createOfferPeer(): createDataChannel("naval",{ordered:true}) → offer
    H->>S: POST /signal {from:H, to:G, data:{kind:"offer", sdp}}
    S-->>G: poll 返回 event {type:"sig", from:H, data:{kind:"offer", sdp}}
    G->>G: acceptOfferPeer(sdp): setRemoteDescription → createAnswer → setLocalDescription
    G->>S: POST /signal {from:G, to:H, data:{kind:"answer", sdp}}
    S-->>H: poll 返回 event {type:"sig", from:G, data:{kind:"answer", sdp}}
    H->>H: hostOnSignal(): peer.pc.setRemoteDescription(answer)

    rect rgb(235,245,255)
    Note over H,G: ★ WebRTC DataChannel 直连建立（同一局域网内主机候选直连，不经过 server.py）
    end

    G->>H: DataChannel {t:"hello", name, sd: 战舰序列化数据}
    H->>H: 校验战舰 → 加入 room.players（自动分配到人最少的队）
    H-->>G: DataChannel {t:"room", phase:"lobby", players:[…全部成员…]}
    Note over H,G: 大厅阶段：客机发 pick/rdy/ship/back，房主广播 room
    H->>H: hostStartBattle(): 条件满足
    H-->>G: DataChannel {t:"go", round, teamCount, roster:[{id,name,team}]}
    H-->>G: DataChannel {t:"sd", id, name, sd} × 其他每位玩家
    Note over H,G: 双端按同一 roster 顺序 new Battle() → beginNetBattle() 生成同样的 ships 数组
    H-->>G: 此后 20 Hz：{t:"s", ts, s, w, air?, fx?}
    G-->>H: 输入：{t:"in", k, f, u, v, fire, …}（以及 {t:"c"} 指令）
```

### 1.4 WebRTC 直连细节（`js/net.js`）

- `createOfferPeer()`（房主对每位客机调用一次，`main.js: hostPeerJoined`）：
  - `new RTCPeerConnection({ iceServers: [] })` —— **没有 STUN/TURN**，只用本机局域网主机候选（host candidates）直连；
  - `pc.createDataChannel('naval', { ordered: true })` —— 可靠、有序的数据通道；
  - `pc.createOffer()` → `setLocalDescription` → `await waitIce(pc)`（等 ICE 收集完成，最多 2400 ms）→ 把 `pc.localDescription.sdp` 通过 `/signal` 的 `{kind:'offer', sdp}` 发给客机。
- `acceptOfferPeer(offerSdp)`（客机在 `guestOnSignal` 里调用）：
  - `new RTCPeerConnection({ iceServers: [] })`；`pc.ondatachannel` 上挂载 `NetChannel`；
  - `setRemoteDescription(offer)` → `createAnswer()` → `setLocalDescription` → `waitIce` → 把 `{kind:'answer', sdp}` 经 `/signal` 回给房主；
  - 房主在 `hostOnSignal` 里 `setRemoteDescription({type:'answer', sdp})`，连接建立。
- 由于不收集远端 ICE candidate 的 trickle（`waitIce` 等 gather 完成后再把带候选的 SDP 整体发过去），一次 Offer/Answer 就完成握手。
- 房主为每个客机分别维护一条 `RTCPeerConnection` + `NetChannel`（星型：客机之间没有连接）。
- 若房间已满（或握手/校验失败），房主通过 `{kind:'reject', reason}` 或 `{t:'reject', reason}` 拒绝。

### 1.5 DataChannel 传输层：`NetChannel`

`NetChannel(pc, dc)` 包在 WebRTC DataChannel 上：

- **消息都是 JSON 文本**（`send(obj)` → `JSON.stringify`）；`sendText(text, bytes)` 允许房主把同一份已序列化文本 / UTF-8 字节复用到多个客机。
- **大消息自动分片**（WebRTC 数据通道单条消息上限约 256 KB，且超限时 Chrome 会直接关通道；大船几千方块的 `hello` / `sd` / 快照会超过）：
  - 文本长度 ≤ `SMALL_CHARS = 4000` 字符：直接 `dc.send(text)`；
  - 否则先 UTF-8 编码，字节数 ≤ `CHUNK_BYTES = 12000` 仍直接发文本；
  - 再大：先发控制消息 `{t:'_p', id, n}`，再连续 `dc.send(ArrayBuffer)` 发 `n` 个 ≤12000 字节的二进制分片；
  - 接收端用单个 `this._rx` 状态：收到 `_p` 开始累积，二进制分片 push；`got === n` 时拼成 `Uint8Array` → `TextDecoder` → `JSON.parse` → `_dispatch`。**依赖 DataChannel 的有序性**（`ordered: true`），所以不需要按 `id` 重排/多路并发。
- `_dispatch(msg)`：有 `onmessage` 直接回调；没有则最多缓存 3000 条 `queued`，等设置 `onmessage` 时冲刷（房主在开局前就把 `session.onmessage` 从大厅处理器换成 NetHost 的处理器，反之亦然）。
- 断线检测：`pc.onconnectionstatechange`（failed/closed）与 `dc.onclose` → `_remoteGone()` → 调 `onclose` 一次。

---

## 2. 房间与大厅：由房主裁决的状态机（`js/main.js`）

连上 DataChannel 后，**全部房间消息也都走这条 DataChannel**（不再走 HTTP）。

### 2.1 房间对象

`makeRoom(role, code, cid, nick, hostCid)` 在房主和客机两端各建一个本地 `room` 对象，关键字段：

```js
{ role: 'host'|'guest', code, myId, nick, hostCid,
  teamCount: 2,                 // 2~6 队（MIN_TEAMS/MAX_TEAMS 来自 teams.js）
  players: [...],               // 房间名单
  phase: 'lobby'|'battle'|'result', round: 0, starting: false,
  peers: Map<cid,{cid,name,session,pc,connected,gone,idx}> , // 仅房主
  session: NetChannel,          // 仅客机（对房主的通道）
  sdMap: Map<pid, ShipData>,    // 客机收齐的「其他人战舰」
  pendingGo: {...}, mySd, goneMsg, closed }
```

### 2.2 大厅消息（DataChannel，JSON 文本）

| 方向 | 消息 | 含义 |
| --- | --- | --- |
| 客→主 | `{t:'hello', name, sd:{meta,nextId,blocks:[…]}}` | 连上后第一件事：昵称 + **完整序列化战舰**（`serializeSd`，`main.js`）。大船会自动分片 |
| 主→客（广播） | `{t:'room', code, teamCount, phase, round, players:[{id,name,team,ready,host,connected,ship:{name,count,weight,sunk,ok}}]}` | 房间状态全量快照；每次名单 / 队伍 / 准备 / 阶段变化后 `broadcastRoom()` 重发 |
| 客→主 | `{t:'pick', team}` | 客机请求换队；房主校验后修改并广播 |
| 客→主 | `{t:'rdy', v:bool}` | 客机准备 / 取消准备 |
| 客→主 | `{t:'ship', sd}` | 客机更换出战战舰（房主 `hydrateSd` 校验后更新 `pl.sd`、取消准备并广播） |
| 客→主 | `{t:'back'}` | 结算后请求回到大厅（房主把 `phase` 设回 `lobby`，清空准备并广播） |
| 客→主 / 主→客 | `{t:'bye'}` | 离开 / 关闭通道 |
| 主→客 | `{t:'reject', reason}` | 拒绝加入（房间满、战舰无效、战斗进行中、握手超时等） |
| 主→客 | `{t:'go', round, teamCount, roster:[{id,name,team}]}` | 开局令：局号、队伍数、**玩家顺序表**（顺序决定后面 `ships` 下标） |
| 主→客 | `{t:'sd', id, name, sd}` | 开局时给每位客机发送**其他玩家**的战舰数据（自己的本机已有 `mySd`） |

房主自己的操作（换队、改队伍数量 `hostSetTeamCount`、`hostAutoBalance` 自动分队、准备）直接在本地改 `room.players` 再 `broadcastRoom`。客机的选边 / 准备只在本地先改 UI，同时发 `pick`/`rdy` 给房主，以房主广播的 `room` 为准。

**加入时房主做的校验**（`roomHostMsg` 的 `hello` 分支）：`hydrateSd` 解析 → `fullStats(sd)` → 非空且 `!st.sunk` → 房间未满（`MAX_PLAYERS = 8`）→ 通过后 `pickJoinTeam` 分配到当前人数最少的队。

**准备与开局条件**（`canHostStart`）：至少 2 人；至少 2 支不同队伍；每艘战舰有效（`ship.ok`）；所有客机 `ready` 且 `connected`；`result` 阶段房主也需要点准备。`hostPeerJoined` 里有 20 s 的握手超时（`hsTimer`），超时未收到 `hello` 就 `rejectPeer`。

### 2.3 开局同步：保证各端造出「同一场战斗」

`hostStartBattle(room)`（仅房主）：

1. 克隆所有玩家的 `sd`（`sd.clone()`）；
2. 对每位客机：先发 `go`（`round`、`teamCount`、`roster`：只含 `{id,name,team}`），再逐个发该客机**自己以外**的每位玩家的 `{t:'sd', id, name, sd}`；
3. 立即在本端 `beginNetBattle(room, 'host', players)`。

客机侧 `guestTryStartBattle(room)`：收到 `go` 先记 `pendingGo`；每收到一条 `sd` 写入 `sdMap`；当 `roster.every(p => 自己 ? mySd : sdMap.has(p.id))` 全部收齐 → `beginNetBattle(room, 'guest', players)`。`_startingRound` 保证同一局只启动一次。

`beginNetBattle(app, role, players)`（两端共用）：

- 构造 `cfg.net = { role, room, myId, players:[{id,name,team,sd}] }`，房主侧再附 `peers: [{cid,name,idx,session}]`（`idx` = 该玩家在 `players` 中的下标），客机侧附 `session`；
- `new Battle(app, cfg)` → `buildShips()`：**联机模式下双端都不生成 AI**，而是按 `net.players` 的顺序逐一 `new Warship(...)`；`ships[i]` 与 `roster[i]` 一一对应，`selfIndex` 是「我」的下标，`isPlayer` 只给本端那艘，其余为 `isGuest`；
- **出生位置是 roster 的纯函数**（无随机）：
  - `R = 430`，`GAP = 110`；把出现过的队伍编号排序后均分圆周（`base = π + ti·2π/T`），同队玩家在各自弧段上按 `(k − (n−1)/2)·(GAP/R)` 排开；
  - `x = cos(ang)·R, z = sin(ang)·R, heading = atan2(z, −x)`（船头朝向圆心）。
  两端 roster、team、下标完全一致 → 生成完全相同的舰船数组与初始阵位。
- `new Battle` 之后：房主构造 `NetHost(this, peers)`（把各 peer 的 `idx` 绑到 `ships[idx]`），客机构造 `NetGuest(this, session, selfIndex)`。

---

## 3. 对局中：行动是怎么被同步的

### 3.1 两端主循环的不同分支（`js/game.js: loop`）

```js
// 房主 / 单机：正常模拟
if (!this.paused && !this.ended) {
  while (this.acc >= STEP && n < 5) { this.fixedUpdate(STEP); … }   // STEP = 1/60 s
  this.playerControls(dt);
}
if (this.netHost) this.netHost.tick(dt, now);                        // 20Hz 快照 + ping
render()/HUD…

// 客机：if (this.netGuest) 分支，提前 return
this.time += dt;
if (!this.netMenuOpen) { this.playerControls(dt); this.netGuest.sendInput(now, dt); }
this.netGuest.frame(now, dt);      // 位置/姿态/弹药插值 + 武器插值 + 雷达接触
this.updateVisual(dt); this.updateCamera(dt); ocean…; render()/HUD;
```

- **客机完全不调用 `fixedUpdate`、`weapons.update`、`air.update`、`ship.step`**。所有战斗结果（谁被命中、掉多少血、沉没、弹药消耗）只来自房主快照。
- 房主的 `fixedUpdate` 里多了一个分支（`game.js`）：

```js
if (s.ai) updateAI(this, s, dt);
else if (s.isPlayer) { this.updatePlayerAim(dt); updateAutoFire(this, s, dt, this.fp ? this.fp.b.id : null); }
else if (s.isGuest && this.netHost) this.netHost.controlGuest(s, dt, this.netHost.peerByShip.get(s));
```

  → **房主自己的船**走正常的玩家路径；**客机的船**走 `NetHost.controlGuest`，但内部同样是 `applyPilotInput` / `aimShipWeapon` / `updateAutoFire`，和本地玩家共用同一套物理与武器逻辑。

### 3.2 客机 → 房主：输入（`{t:'in'}`）

**采集**：客机 `playerControls(dt)` 在本地把键盘状态写进 `game.keys`、把自己正在操控的武器放进 `game.fp`、把 `gunControl` 的 `firing` 等状态更新好（客机只是把自己的输入当数据采集，不驱动舰船运动）。`_buildInput()` 组装：

```js
{ t:'in',
  k: ['KeyW', 'KeyA', …],   // 当前按下的按键 code 列表（只列=true 的）
  f: 0 | blockId,           // 正在手动操控的武器方块 id（game.fp.b.id），没在操控为 0
  u: rawYaw,                // 旋转类武器（舰炮/火箭/防空炮）水平瞄准角（rad，3 位小数）
  v: rawPitch,              // 俯仰角（rad，3 位小数）
  fire: 0|1,                // 正在开火：gunControl.get(f.b.id).firing
  // 仅当 f 指向的是舰载机方块时附加：
  fy, fpi, ft, fmg          // 机头偏航 / 俯仰 / 油门 / 机枪开关
}
```

**发送节奏**（`NetGuest.sendInput(now, dt)`）：

- 签名 `sig = k.join(',') + '|' + f + '|' + fire`。**签名一变（按键集合 / 操控的武器 / 开火态变化）立即发送**（每帧最多一次）。
- 签名不变时按周期发：正在瞄准/操控（`fp.type` 为 `gun`/`rocket`/`aa`/`fighter`）→ 每 **33 ms（≈30 Hz）**；否则每 **90 ms（≈11 Hz）**。`u/v` 这种连续瞄准量的变化只体现在周期发送里（不单独触发即时发送）。
- 客机打开暂停遮罩（`togglePause`）时 `keys` 清空并立即 `flushInput()` 发送空输入，避免船继续满舵前进。

**房主接收与应用**（`NetHost.onMsg` → `controlGuest(s, dt, peer)`）：

```js
onMsg: if (m.t === 'in') { peer.input = m; peer.inputT = now;
         peer.inputKeys 全清空; for (const c of m.k) peer.inputKeys[c] = true; }

controlGuest(s, dt, peer) {
  const stale = (now - peer.inputT) > 0.8;            // 0.8 s 没输入 → 视为无操作
  const inp = peer.input;
  applyPilotInput(s, stale ? {} : peer.inputKeys, !stale && !!inp.f, dt);
  //  ↑ W/S 油门 ±0.85/s（钳制 [-0.4,1]）、空格油门→0、A/D 转向平滑；fpOn 时锁定油门
  const b = (!stale && inp.f) ? s.blocks.find(x => x.id === inp.f) : null;
  if (b && b.type === 'fighter') {                    // 客机在飞舰载机
     f.cmd.yaw/pitch/thr/mg = inp.fy / inp.fpi / inp.ft / inp.fmg;  // 主机里的战机按输入飞
     …
  }
  const manual = b && b.alive && (b.type==='gun'||b.type==='rocket'||b.type==='aa');
  if (manual) {
     gf.rawYaw = inp.u; gf.rawPitch = clamp(inp.v, -0.35, 0.6);
     g.aimShipWeapon(s, gf);                          // 与本地玩家同一套瞄准
     gunControl.get(b.id).firing = !!inp.fire && b.ammo > 0;
     peer.guestFpId = b.id;
  }
  updateAutoFire(g, s, dt, fpOn ? inp.f : null);      // 联机仅防御自动化
}
```

- 房主对每艘客机舰**先按自己的固定步长物理**去模拟（每 1/60 s 调一次 `controlGuest`），所以船的运动是权威的。
- 由于输入是针对「自己的船」，`s = g.ships[peer.idx]` 固定，客机不能驱动别人的船。
- `stale > 0.8 s`（客机切后台、断网卡住）→ 按键按空处理，火力停止，但**油门保持上一次的值**（船会继续按原速前进/惯性漂），待新输入到来恢复。

**需要「一次性动作」的操作走指令通道 `{t:'c', c:'…'}`**（`NetGuest.cmd()`，`NetHost.onCmd()` 处理）：

| `c` 值 | 附带字段 | 房主执行 | 备注 |
| --- | --- | --- | --- |
| `repair` | — | `repairShipCells(s, 1)` 修 1 个方块并排水；回 `{t:'ev',k:'repair',ok}` | 房主侧限频 2.0 s（`peer.repairT`） |
| `torp` | `b`（鱼雷管方块 id）, `yaw` | `spawnTorpedo(s, b, clamp(yaw, −0.42, 0.42))` | 校验 `b.type==='torpedo'` |
| `depth` | `b` | `spawnDepth(s, b)` | 校验类型 |
| `vls` / `sam` | `b`, `kind:'ship'|'弹'`, `id`（目标舰 id 或 弹药 id，弹药 id 需 `−1e6` 还原） | `launchMissile(g, s, b, target, {cruiseAlt})` | 校验目标存在、存活、非友军；弹药目标必须非炮弹 |
| `air` | `b`（舰载机方块 id） | `g.air.prepareForPlayer(f)`：在升降平台生成一架供手动驾驶；回 `{t:'ev',k:'air',ok,reason,b}` | 客机本地生成同名 `Fighter` 幽灵只是显示 |
| `airrec` | `b` | 结束手动：未起飞则回收；飞行中则交给自动返航（`sub='toBase'`） | |
| `bomb` | `b` | `g.air.dropBomb(f)`（仅 `state==='fly'`） | |
| `ftgt` | `b`, `id`（敌舰 id） | `g.air.setTarget(f, t)` | |
| `auto` | — | **直接 return**：联机禁用自动攻击开关 | |
| `bye` | — | 对端离开 | 与房间层共用 |

`onCmd` 先 `const s = g.ships[peer.idx]`、`const b = s.blocks.find(x => x.id === m.b)`，所有操作都限定在自己的船上并校验方块类型与存活。

### 3.3 房主 → 全体客机：世界快照（`{t:'s'}`）

`NetHost.tick(dt, now)` 每帧被调用：每 0.8 s 给所有客机发 `{t:'ping', ts}`；`acc += dt`，每满 `SNAP_DT = 0.05 s` 调一次 `sendSnapshot()`（一帧最多补发 2 次）。**频率 ≈ 20 Hz**。

`sendSnapshot()` 构造一份**所有客机共用**的完整世界快照（`JSON.stringify` 只做一次，`ENC.encode` 只做一次，逐客机 `sendText(text, bytes)`；大消息分片由各自 `NetChannel` 处理）：

```js
{
  t: 's',
  ts: <房主 game.time，3 位小数>,
  s: [ 每艘舰的舰船快照, … ],          // 全部玩家舰，顺序 = ships/roster
  w: [ 所有在飞弹药, … ],              // Weapons.captureNet()
  air?: [ 所有活着的舰载机, … ],        // 有飞机 或 本快照前有过(_hadAir) 时才带，空数组用于清除幽灵
  fx?: [ 自上次发送以来记录的特效/音效调用, … ]
}
```

#### 3.3.1 舰船快照 `s[i]` 与增量压缩（`_shipSnap`）

```js
{
  p: [ 19 个数 ],
  r: [ [blockIndex, yaw, pitch], … ],   // 所有存活且 meta.rotary 的炮塔角度（每份快照都带）
  al?: "1101…",                          // 存活位图字符串（'1'=alive），仅当存活哈希变化时带
  am?: [每方块弹药数],                    // 仅当弹药哈希变化时带
  hp?: [每方块 0~100 整数],               // 仅当血量哈希变化时带
  cd?: [每方块冷却秒数]，                 // 仅当变化时带（量化到 1/50 s）
}
```

**`p` 数组各下标含义**（多数 `r2` 四舍五入到 0.01，角度/比例 `r3` 到 0.001）：

| 下标 | 字段 | 说明 |
| ---: | --- | --- |
| 0 | `x` | 世界 X（米） |
| 1 | `z` | 世界 Z（米） |
| 2 | `heading` | 航向角（rad） |
| 3 | `speed` | 当前航速（m/s） |
| 4 | `turnRate` | 当前转向角速度 |
| 5 | `throttle` | 油门 −0.4~1 |
| 6 | `steer` | 舵角 |
| 7 | `roll` | 横倾（rad） |
| 8 | `pitch` | 纵倾（rad） |
| 9 | `extraCells` | 进水量（等效排水体积 m³） |
| 10 | `code` | 状态：0=正常，1=sinking（正在沉没），2=dead（已沉没/已离场） |
| 11 | `sunkTimer` | 沉没动画计时 |
| 12 | `sunkBase` | 沉没基线 |
| 13 | `Math.sign(sunkRoll)` | 沉没横倾方向（±1） |
| 14 | `sunkPitch` | 沉没纵倾 |
| 15 | `floatSubmerged()` | 浮体浸没比例 |
| 16 | `floodRatio()` | 进水比例 |
| 17 | `left` | 1 = 该玩家中途离场（整舰隐藏、全员阵亡） |

**增量（脏检查）做法**：对每艘舰按方块数 `n` 维护上一份的 `{am,hp,cd,sig}`；每帧扫一遍所有方块计算 4 个序列的「滚动哈希 + 求和」共 8 个数（`h = imul(h,31)+v`），与上次 `sig` 比较：

- 只有对应序列的哈希变了才把该数组放进快照：`al`（存活位图）、`am`（弹药）、`hp`（血量百分比整数）、`cd`（冷却）；
- 没变就不发 —— 所以空闲时每艘舰每快照主要只有船位 `p` 和炮塔角 `r`；
- 第一次快照（`prev == null`）四组都发全量；
- 只有本次至少成功发给一个客机（`anySent`）才 `commit()` 更新 `sig`，否则下一份快照会重发差异；
- `_last[idx]` 在方块数 `n` 改变时重建。

> 注意：**位置/姿态每帧全量发**（无增量），血量/弹药这种「缓慢变化或不变」的量才增量。`fx` 队列在成功发出后清空；若没发出去且队列 >56 就只留最近 56 条。

#### 3.3.2 弹药快照 `w`（`Weapons.captureNet()`）

每个未死亡弹药一个 12 元数组：

```
[id, kindCode, subCode, team, x, y, z, vx, vy, vz, stateCode, aux]
```

| 字段 | 含义 |
| --- | --- |
| `id` | 房主 `Weapons` 的弹药自增 id |
| `kindCode` | 0=炮弹 shell、1=火箭 rocket、2=鱼雷 torpedo、3=导弹 missile、4=深弹 depth、5=防空炮弹 aa、6=机枪弹 mg、7=航弹 bomb |
| `subCode` | shell：0=普通舰炮、1=大口径（>280 mm）、2=CIWS 拦截弹；missile：0=VLS、1=SAM；其余 0 |
| `team` | 发射方队伍（客机用来区分敌我弹道颜色 / 雷达接触） |
| `x,y,z` | 位置（r2） |
| `vx,vy,vz` | 速度（r2） |
| `stateCode` | 按类型：shell 1=CIWS；torpedo 或 depth：1=已入水；missile：0=boost 1=cruise；其余 0 |
| `aux` | shell = 口径（决定视觉尺寸）；torpedo = 航向 yaw（r3）；其余 0 |

客机收到后 `weapons.netApply(list, now, ownTeam)`：以 `kind+':'+id` 为键（本地对象 id = 原 id + 1e6 避免与本地 id 冲突）在 `netMap` 里创建/更新/删除**纯视觉对象**（`net:true`，不参与任何模拟），并在每一帧 `netRender(rt)` 做关键帧插值/外推（见 3.4）。

#### 3.3.3 舰载机快照 `air`

每个仍存活（未 `dead`）的舰载机一个 11 元数组：

```
[shipIndex, blockId, stateCode, x, y, z, heading, pitch, roll, speed, bombs]
```

`stateCode`：0 ready、1 takeoff、2 fly、3 rtb（返航）、4 rollout、5 crashed。`bombs` 为剩余航弹数。客机 `applyAir(list)` 只维护「幽灵」战机（找不到就 `new Fighter(...)` 本地建一个可见模型），同步状态/位置/姿态/速度/炸弹数量，`ready` 或 `crashed` 不可见。若某快照 `air: []`，所有幽灵会被归位隐藏。

#### 3.3.4 特效与音效事件 `fx`

房主在 `NetHost` 构造时**包装** `game.effects` 与 `game.sfx` 上的一组方法：调用时把参数编码后压进 `fxQ`（最多 56 条），再正常执行原函数（`this._fxBusy` 防止重入重复记录）：

- 特效（`kind='e'`）：`fireball, smoke, splash, shellSplash, muzzle, explosion, waterBoom`
- 音效（`kind='s'`）：`gun, ciws, explosion, splash, missile, torpedo, hit`
- 参数编码：`Vector3 → [x,y,z]`（r2）、number → r3、对象只取 `color/core/water` 三个键、布尔/字符串原样、其余 null。
- 形如 `[ ['e','fireball',[x,y,z,1.2]], ['s','gun',[x,y,z,0.7]] , …]`；随下一份快照以 `fx` 发出，成功发给任一客机就清空队列。
- 客机 `_replayFx(list)` 直接以还原后的参数调用本地 `g.effects[name]` / `g.sfx[name]`（纯表现，不影响状态）。

**因此**：爆炸、炮口焰、水花、音效不是靠客机本地推断的——房主在什么时候产生了特效/声音，就录下来随快照让客机重放。

### 3.4 客机侧：接收到快照之后做什么

`NetGuest.onMsg(m)` → `m.t==='s'` → `applySnap(m, performance.now()/1000)`：

1. **首次快照**：`this._synced = true; g.time = m.ts`（之后 `g.time` 随本地 `dt` 自增，只作 UI 时间用）。
2. **每艘舰 `_applyShip(s, d, idx, t)`**：
   - 把 `{t, x, z, heading, speed, turnRate, roll, pitch, extraCells}` 压入该舰的**关键帧历史** `kf[idx] = {prev, cur}`（旧 `cur` 变 `prev`）；
   - 从 `p[10]/p[17]` 推导 `status/alive/sinking`；写入 `speed/turnRate/throttle/steer/extraCells/sunk*` 等标量；
   - `d.al` 存在 → 逐块 `setNetAlive(blocks[i], alive)` 并统计 `lostCells`；`d.am / d.hp / d.cd` → 写弹药、`hp = maxHp*hp%/100`、冷却；
   - `d.r` → 对所有旋转炮塔设 `ctrl.yaw = wantYaw = yaw`、`pitch = wantPitch = pitch`，同时转炮塔/炮管模型；
   - 状态变化时弹提示（「你的战舰正在沉没」「XX 已被击沉」…）；本舰沉没且队友仍在 → `enterSpectate()` 观战。
3. **武器**：`g.weapons.netApply(m.w, t, g.player.team)` 增删改视觉弹药对象；**舰载机**：`applyAir(m.air)`；**特效/音效**：`_replayFx(m.fx)`。

随后**每个渲染帧** `NetGuest.frame(now, dt)`（`game.loop` 里调用）做平滑：

```js
const rt = t - this.delay;            // delay = 0.09 s（90 ms 缓冲）
for (每艘舰) {
  const c = kf.cur, p = kf.prev;
  let w = clamp((rt - p.t) / (c.t - p.t), 0, 1.3);
  x = p.x + (c.x-p.x)*w; … heading = p.heading + angDiff(p.heading, c.heading)*w; roll/pitch/extraCells 同理
  // 只有一个关键帧且 rt 超过它 → 用 speed/turnRate 外推最多 0.12 s
  s.x = x; s.z = z; s.heading = heading; …
}
g.air.sync();                         // 幽灵战机随方块存活状态维护
g.weapons.netRender(rt);              // 弹药：rt > c.t 时用记录的速度外推 ≤0.16 s；否则 prev→cur 线性插值
if (contactT <= 0) { contactT = 0.12; g.refreshContacts(); }  // 雷达接触每 0.12 s 刷新
```

- **舰船**：插值权重 `w` 允许到 1.3（略超出 1），即轻微领先到最后一个关键帧之后；仍不够时用 `speed`/`turnRate` 外推 ≤0.12 s。
- **弹药**：`netRender(rt)` 中 `rt > c.t` 则按记录的 `vx,vy,vz` 外推 ≤0.16 s，否则在 `prev→cur` 之间插值；朝向由速度向量或 `yaw` 决定；鱼雷在水下时同步尾迹。快照里消失的弹药对象被移除。
- **统一的 90 ms 延迟**让所有舰船/弹药都停留在两个已收到关键帧之间平滑过渡，避免「收到一跳」。代价是操作反馈多 ~90 ms 的显示延迟。
- 客机 HUD 上显示的「延迟 X ms」来自 `netGuest.rtt`（ping/pong 往返）：

  - 房主每 0.8 s 发 `{t:'ping', ts}`，客机原样回 `{t:'pong', ts}`，房主计算 RTT；
  - 客机每 1.0 s 发 `{t:'ping', ts}`，房主回 `{t:'pong', ts}`，客机算 RTT。

### 3.5 没有客户端预测：玩家的「手感」到底是什么

- 客机自己的船**和别人的船一样**：位置/姿态/血量来自房主快照插值；没有本地预测、没有回滚。按键 → 发往房主 → 房主下一物理步生效 → 快照回来 → 客机 90 ms 缓冲后显示。所以本舰的油门/转向响应约等于 `RTT/2 × 2 + 90 ms` 的视觉滞后。
- 瞄准角 `u/v` 以 30 Hz 上报，房主用 `aimShipWeapon` 转炮塔，炮塔角度又随快照 20 Hz 回来 —— 客机看到的炮塔转动是房主权威值。
- **开火/命中判定全在房主**：客机本地 `stats.shots` 自己累加、`stats.intercepted/repairs` 靠房主 `ev` 通知；击沉数/胜负由房主 `end` 给出。
- 但客机的**镜头、第一人称视角、鼠标输入、HUD 布局、自己的开火冷却计时**等纯本地表现都在客机本地计算。
- 客机的舰载机：本地是幽灵（仅显示），客机把自己操纵量（`fy/fpi/ft/fmg`）随输入发房主，飞控物理在房主的 `air.update` 里算，算完的快照回来渲染。

### 3.6 联机下的自动化与规则差异

- `autofire.js` 的 `isAutoActive()` 在 `game.netMode` 存在时**一律返回 false**；`updateAutoFire` 的 `pvp = !!game.netMode` 分支：

  - SAM 只做**防御性反导**（有雷达且探测到来袭导弹时自动拦截，绝不自动对海）；
  - 防空炮只自动对空/反导（`updateAAAuto(..., shipTarget: null)`），玩家手动接管时归手动；
  - 其余进攻武器（舰炮/火箭/VLS/鱼雷/深弹/战斗机自动任务）**不自动**：`if (!manual) gc.firing = false`；
  - 近防炮 CIWS 仍在 `weaponsys` 中自动拦截（不受自动攻击禁用影响）。
- `toggleWeaponAuto()` 在 `netMode` 下只弹提示不生效。
- 玩家 `game.paused` 对客机无意义：`togglePause(force)` 在 `netMode` 下只显示/隐藏本端遮罩（`netMenuOpen`），**不会暂停模拟**，避免一端暂停另一端还在挨打；打开时发空输入。
- 结束条件（`fixedUpdate` 的 `netMode` 分支）：开局后只要**曾有人掉血/沉没**且存活队伍数 ≤1 → 2.2 s 后 `finish()`；所有队伍都死光 → 平局（`winTeam=-1`）。
- `finish()` 在房主端：`netHost.sendEnd(winTeam, time)` 给**每位客机按各自队伍**发：

```js
{ t:'end', win: <该客机所在队伍是否获胜>, reason: '你的队伍（蓝方）获胜' | '红方获胜 · 你的队伍已被击沉' | '所有战舰均已沉没',
  stats: { kills: win?0:1, lost: win?1:0, time } }
```

  客机 `finishFromNet(win, reason, stats)` 合并本地统计（shots/intercepted/repairs）并显示结算；房主本地照常 `showResult`。

### 3.7 掉线、离开、再来一局

| 情形 | 处理 |
| --- | --- |
| 客机主动离开 / 关页面 | 关页面触发 `beforeunload → Signal.leaveRoom`（sendBeacon）；服务器发 `leave` 事件 → 房主 `hostServerPeerLeft → roomHostPeerGone`；对局中走 `battle.handleGuestLeft(peer)`：标记 `_netLeft`、`status='dead'`、隐藏模型、杀死其舰载机；房间层把该玩家移出 `players`、`broadcastRoom`。之后房主按剩余队伍判定胜负 |
| 客机 DataChannel 断开 / 发 `bye` | `NetHost.onMsg` 的 `bye` → `handleGuestLeft(peer, true)`；或 `session.onclose` → `_peerClosed → handleGuestLeft` 同上 |
| 房主在战斗中断线 / 离开 | 客机 `session.onclose → game.handlePeerLeft()` → `finishFromNet(true, '房主已断开连接，判定获胜')`；或服务器 `closed` 事件 → `hostGoneDuringBattle`（同样判胜并结束房间、禁用「再来一局」） |
| 客机在战斗中断线但服务器还没感知 | 房主对该客机输入 `stale > 0.8 s` 后视作空输入；战舰仍在（由房主模拟），直到 `leave`/通道关闭事件到达才退出战斗 |
| 客机进房后迟迟没发 `hello` | 房主 20 s `hsTimer` 超时 → `rejectPeer` + 服务器 `leave` |
| 房主掉线但客机仍在轮询 | 服务器 `ROOM_TTL=24 s` 后清理房间 → 客机的 poll 返回 `closed` → `onSignalClosed` 处理 |

**结算后续局**（`showResult` → `updateRoomResultUI` → `afterRoomChange`）：

- `showResult` 里对 `isNet` 的局，`battle.dispose({keepSession:true})`：只解绑 `NetHost/NetGuest` 的回调，**保留 RTCPeerConnection / DataChannel**；`showResult` 再把 `peer.session.onmessage`（房主）/ `room.session.onmessage`（客机）重新挂回 `roomHostMsg` / `roomGuestMsg`，房主把 `room.phase='result'` 并 `broadcastRoom`。
- 结算屏「再来一局」：客机发 `{t:'rdy', v:true}`，房主点准备后；`afterRoomChange` 发现 `phase==='result' && canHostStart(room,false)` 全满足 → `hostStartBattle(room)` 再次走 `go` + `sd` + `beginNetBattle`，**沿用同一批连接与各自的战舰**（`round++`）。
- 「返回房间大厅」：房主直接 `phase='lobby'` 并广播；客机发 `{t:'back'}` 请房主改阶段；回到大厅可重新选边 / 换船。

---

## 4. 全部网络消息一览

### 4.1 HTTP（`server.py`，仅信令与静态文件）

| 路径 | 方向 | 内容 |
| --- | --- | --- |
| `GET /api/ping` | 客户端→服务器 | 探活 |
| `GET /api/rooms` | 客户端→服务器 | 房间列表 |
| `POST /api/rooms` | 房主→服务器 | 建房 |
| `POST /api/rooms/<code>/join` `leave` | 客户端→服务器 | 加入 / 离开 |
| `POST /api/rooms/<code>/signal` | 房主↔客机（经服务器转发） | `{from,to,data:{kind:'offer'|'answer'|'reject', sdp?, reason?}}` |
| `GET /api/rooms/<code>/poll` | 所有成员→服务器 | 长轮询事件：`join` / `leave` / `sig` / `closed` |

### 4.2 WebRTC DataChannel 上层消息（`net.js` / `main.js`）

| 方向 | `t` | 字段 | 频率 / 时机 |
| --- | --- | --- | --- |
| 主→客 | `_p` | `id, n` | 仅大消息分片前的控制头（随后 n 个二进制分片） |
| 主→客 | `s` | `ts, s[], w[], air?, fx?` | ≈20 Hz（`SNAP_DT=0.05`） |
| 主→客 | `ping` | `ts` | 0.8 s |
| 主→客 | `ev` | `k:'repair'\|'int'\|'air'`, `ok?`, `reason?`, `by?`, `b?` | 有事件时（损管结果、拦截提示、舰载机起飞许可） |
| 主→客 | `end` | `win, reason, stats:{kills,lost,time}` | 对局结束时每客机一条 |
| 主→客 | `bye` | — | 房主 dispose / 关房间 |
| 主→客 | `room` / `go` / `sd` / `reject` | 见 §2.2 | 大厅 / 开局 / 拒绝 |
| 客→主 | `in` | `k[], f, u, v, fire, fy?, fpi?, ft?, fmg?` | 变化即时；否则 30 Hz（瞄准中）/ 11 Hz |
| 客→主 | `c` | `c:'repair'\|'torp'\|'depth'\|'vls'\|'sam'\|'air'\|'airrec'\|'bomb'\|'ftgt'\|'auto'\|'bye'` + 各自字段 | 有操作时 |
| 客→主 | `ping` / `pong` | `ts` | 客机 1.0 s ping；对 ping 立即回 pong |
| 客→主 | `hello` / `pick` / `rdy` / `ship` / `back` / `bye` | 见 §2.2 | 大厅 / 结算 |
| 客→主 | `pong` | `ts` | 回应房主 ping |

### 4.3 快照内部字段表（`{t:'s'}`）

```jsonc
{
  "t": "s",
  "ts": 1234.567,                              // 房主游戏时间（秒）
  "s": [                                       // 每艘舰一项，顺序 = ships
    {
      "p": [x, z, heading, speed, turnRate, throttle, steer, roll, pitch,
            extraCells, code, sunkTimer, sunkBase, sunkRollSign, sunkPitch,
            floatSubmerged, floodRatio, left], // 19 个标量（见 §3.3.1）
      "r": [[blockIndex, yaw, pitch], ...],    // 旋转炮塔角度
      "al": "111…",                            // 存活位图（变化时才带）
      "am": [0, 40, …],                        // 弹药（变化时才带）
      "hp": [100, 87, …],                      // 血量%（变化时才带）
      "cd": [0, 0.24, …]                       // 冷却秒（变化时才带）
    }
  ],
  "w": [[id, kindCode, subCode, team, x, y, z, vx, vy, vz, stateCode, aux], ...],
  "air": [[shipIndex, blockId, stateCode, x, y, z, heading, pitch, roll, speed, bombs], ...],
  "fx": [["e", "fireball", [x, y, z, 1]], ["s", "gun", [x, y, z, 0.7]], ...]
}
```

---

## 5. 走一遍完整例子：客机按住 W 并手动开炮

1. 客机 `keydown` 写入 `game.keys['KeyW']=true`（`playerControls` 在本地也只做输入状态，不改船）。
2. `sendInput` 发现 `k` 签名从 `''` 变为 `'KeyW'` → **立即**发 `{t:'in', k:['KeyW'], f:0, u:0, v:0, fire:0}`；之后签名不变，油门输入每 90 ms / 瞄准中每 33 ms 重发同一份。
3. 房主 `onMsg` 更新 `peer.input`/`peer.inputKeys`/`inputT`；下一次 `fixedUpdate(1/60)` 里该玩家的 `isGuest` 舰走 `controlGuest` → `applyPilotInput` 把 throttle +0.85/s → `ship.step` 推进 → 计入下一份快照。
4. 客机在渲染帧 `frame()` 中用收到的相邻两个 `p` 关键帧做插值（`rt = now − 0.09 s`），于是本舰约 1 个快照间隔 + 90 ms 后才在屏幕上动起来。
5. 客机点击某门炮进入第一人称 → `game.fp` 指向该方块，`rawYaw/rawPitch` 随鼠标变；`_buildInput` 变为 `{t:'in', k:[…], f:<炮 id>, u:<yaw>, v:<pitch>, fire:0}`，因签名改变立即发；之后瞄准中每 33 ms 发一次。
6. 房主 `controlGuest` 找到 `blocks[id]`，`aimShipWeapon` 解算并转炮塔、设 `gunControl.firing = inp.fire && ammo>0`；`updateWeaponSystems` 在炮塔对准且冷却到点时 `weapons.spawn('gun', …)` 生成炮弹；弹丸进入 `weapons.list`。
7. 房主下一份快照：该舰 `r` 数组带了炮塔的 `yaw/pitch`、`am` 里该炮的弹药减 1、`w` 里出现新炮弹的 `[id,0,0,team,x,y,z,vx,vy,vz,0,127]`、`fx` 里有炮口焰/炮声的录制参数。所有客机（包括开炮者自己）都用同一份快照渲染。
8. 炮弹命中判定只在房主 `weapons.update → hitShips → 方块掉血/爆炸` 中发生；`hp`/`al` 变化后随下一份快照的增量字段发下来；客机 `_applyShip` 应用 → 模型方块消失、HUD 更新。若打沉：房主 `status='sinking'→'dead'`，`code` 变化，最后 `end` 结算。

---

## 6. 设计特点、带宽与局限（阅读代码后的观察）

**优点 / 设计取向**

- **权威性清晰**：所有随机（弹药散布、爆炸、损坏）只在房主发生，不存在各端漂移/不一致；客机的任何消息都只被当作「输入」。
- **省流**：船位只发必要标量 + 血量/弹药/冷却增量 + 炮塔角度；特效/音效只发房主实际触发的事件；同一份快照文本/字节在多个客机间复用；小文本直接发字符串。
- **抗大船**：`hello`、`sd`、快照超过 DataChannel 256 KB 上限时自动 UTF-8 分片（12 KB/片 + 二进制），测试里覆盖了几千方块的大船（`test/e2e_lan.mjs`、`test/e2e_bigship.mjs`）。
- **重连/续局**：结算保留连接直接下一局；大厅阶段换船/选边/准备都走同一通道。
- **纯局域网零依赖**：`iceServers: []` → 无 STUN/TURN，不依赖外网；服务器只有 Python 标准库。

**取舍 / 局限**

- **无客户端预测 / 回滚**：自己的船也有 RTT + 90 ms 缓冲的输入延迟；高延迟或丢包时船会「拖尾」并依赖外推（≤0.12 s 船 / ≤0.16 s 弹药）后短暂停住。不适合高延迟公网。
- **仅局域网**：无 STUN/TURN，跨 NAT 无法直连；房主必须让防火墙放行 8765（HTTP 信令）与 WebRTC 的临时端口。
- **房主是单点**：房主掉线 = 对局结束（其他客机判胜，无法续局）；客机断线由房主继续模拟其舰直到事件到达。
- **每份快照发全部舰船/全部在飞弹药**：8 人大战时随弹药数量线性增长（不过 20 Hz + 增量字段，实际仍较小）。
- **安全性**：`server.py` 无认证、CORS `*`、4 位房间码（约 32^4 空间）——是局域网娱乐用途，不适合暴露公网；输入指令仅在各自 `peer.idx` 的船上校验方块类型，`repair` 有 2 s 限频，其余开火类指令依赖 `gunControl`/弹药等房主侧状态校验（如 `fire` 需有弹药、`launchMissile` 内部再校验），没有专门的反作弊。
- **无法暂停**：`netMode` 下 `togglePause` 只开遮罩，这是正确设计（避免一端暂停另一端仍被攻击）。
- **大厅中 DataChannel 断开会直接判负/结束房间**（`handlePeerLeft` 给客机判胜）——设计上不在中途重连。

---

## 7. 源码索引（行号为当前 v0.1.1 源码）

| 主题 | 位置 |
| --- | --- |
| 房间 / 事件 / 长轮询 / 超时 | `server.py` `Hub`（约 46~229 行）、常量 35~39 行、`do_GET/do_POST` 328~373 行 |
| 信令客户端 | `js/signal.js` 全文 |
| DataChannel 分片收发 | `js/net.js` `NetChannel` 30~137 行 |
| Offer / Answer | `js/net.js` `createOfferPeer` 140~149、`acceptOfferPeer` 151~161 |
| 主机：收消息 / 指令 | `js/net.js` `NetHost.onMsg` 261~280、`onCmd` 282~352 |
| 主机：驱动客机船 | `js/net.js` `controlGuest` 355~397 |
| 主机：舰船快照 / 增量 | `js/net.js` `_shipSnap` 400~451、`_airSnap` 452~463 |
| 主机：20 Hz 广播 | `js/net.js` `tick` 465~480、`sendSnapshot` 481~511、`sendEnd` 519~531 |
| 客机：输入 | `js/net.js` `_buildInput` 603~621、`sendInput` 623~635、`flushInput` 622 |
| 客机：应用快照 / 插值 | `js/net.js` `applySnap` 637~649、`_applyShip` 651~711、`applyAir` 714~740、`_replayFx` 742~756、`frame` 759~792 |
| 武器快照 | `js/weapons.js` `captureNet` 61~80、`_createNetVisual` 81~120、`netApply` 122~156、`netRender` 158~189 |
| 主机模拟循环 | `js/game.js` `loop` 475~507、`fixedUpdate` 547~600（客机分支 561 行） |
| 玩家输入到船 | `js/game.js` `applyPilotInput` 510~521、`playerControls` 522~544 |
| 联机结束 / 掉线 | `js/game.js` `finish` 755~771、`finishFromNet` 773~781、`handlePeerLeft` 783~790、`handleGuestLeft` 792~812 |
| 大厅 / 房间状态机 | `js/main.js` 652~1171 行（`lanCreateRoom`、`lanJoinRoom`、`hostPeerJoined`、`roomHostMsg`、`broadcastRoom`、`roomGuestMsg`、`guestOnSignal`、`canHostStart`、`hostStartBattle`、`guestTryStartBattle`、`beginNetBattle`、`afterRoomChange`） |
| 结算 / 再来一局 | `js/main.js` `showResult` 1427~1478、`updateRoomResultUI` 1385~1425、`onRoomMessage` 1375~1383 |
| 联机禁用自动攻击 | `js/autofire.js` 19~25、32~87 行；`js/game.js` `toggleWeaponAuto` 377~401 行 |

---

*本文档基于源码静态分析整理（v0.1.1），如代码变更请以实际实现为准。*
