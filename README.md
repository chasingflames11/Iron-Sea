# Iron Sea · 钢铁怒海 — 3D 方块海战

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

![Iron Sea（钢铁怒海）游戏主菜单](docs/screenshots/hero.png)

> **IRON SEA · VOXEL NAVAL WARFARE** —— 用方块亲手造一艘战舰，然后驶入炮火与浪涛之中。

**Iron Sea（钢铁怒海）** 是一款在浏览器中运行的 3D 体素海战游戏：在船坞里用 30 种方块搭出自己的战舰，实时预测浮力、吃水、稳性与火力，然后和「AI 自主设计」的舰队或联机对战里的真人玩家开战。每一块方块都有独立强度，可以被真实地打碎——装甲破了会进水，进水会倾斜，倾斜到极限就倾覆沉没。联机对战的权威战斗模拟运行在部署联机网关的机器上（`authority.mjs`），不依赖房主的浏览器。

本项目以 **AGPL-3.0** 开源，欢迎 Star、Issue 与 PR。

- **当前版本**：v0.1.4（`index.html`、`js/main.js` 与 HUD 中显示的版本号）
- **技术栈**：原生 ES Module（无打包、无构建步骤）+ 本地化的 Three.js r188 + Python 3 标准库联机网关 + Node.js 权威战斗服务（`authority.mjs`）
- **联机**：**服务器权威**：60 Hz 战斗模拟运行在部署联机网关的机器上（`authority.mjs`，WebSocket 下发 20 Hz 快照）；所有玩家（包括房主）的浏览器只发送输入并插值渲染。最多 8 人、2~6 支队伍
- **运行依赖**：浏览器端零依赖；单机/静态服务只需 Python 3；联机对战需要网关机器上的 Node.js 18+ 与 `npm install`（只依赖 `ws`）
- **开源许可**：GNU AGPL-3.0（见 [LICENSE](LICENSE)）

## 界面截图

| 船坞（建造 + 实时性能预测） | 战斗画面 |
| --- | --- |
| ![船坞](docs/screenshots/builder.png) | ![战斗画面](docs/screenshots/battle.png) |

> 头图（主菜单，含中文名「钢铁怒海」）与以上截图均由当前 v0.1.4 源码实机截取；`test/shots/` 中的其他历史测试截图不入库。

## 目录

- [核心特性](#核心特性)
- [界面截图](#界面截图)
- [快速开始](#快速开始)
- [操作说明](#操作说明)
- [项目结构](#项目结构)
- [架构与模块](#架构与模块)
- [联机对战（服务器权威）](#联机对战服务器权威)
- [测试](#测试)
- [存档与本地数据](#存档与本地数据)
- [开源许可](#开源许可)

## 核心特性

### ⚓ 船坞：用方块造船

- **30 个方块**，分「结构 / 武器 / 航空 / 动力」四个分页：
  - 结构（13）：轻型装甲板 → 标准 → 重型 → 复合 → 反应装甲、船壳板、木质结构、轻质舱室、钢构块、压舱配重、甲板块、装甲玻璃、框架格
  - 武器（9）：舰炮、鱼雷管、近防炮、导弹垂发井阵、雷达、防空导弹架、火箭炮塔、深水炸弹投掷器、防空炮
  - 航空（3）：舰载战斗机（虚拟航空弹药）、战斗机升降平台、阻拦索
  - 动力（5）：螺旋桨、涡轮机、蒸汽锅炉、反应堆、排水泵
- 每个方块都有密度（重量）、结构强度与占地尺寸；武器还有可调参数（火炮口径 76~406 mm、鱼雷管数、垂发单元数、雷达探测半径、桨叶直径、涡轮功率……）与独立弹药量，可逐个方块在船坞里按 `F` 调整。
- **实时性能预测**：预测吃水 / 干舷、最高航速、灵活性（转向 °/s）、总重量、弹药重量、推力、稳定性、方体尺寸、俯视图与侧视吃水图。
- 左键拖动连续涂放、右键删除、`Ctrl+Z` 撤销、Q/E 切层、R 旋转安装朝向（鱼雷管 / 螺旋桨 / 涡轮机）。
- 内置玩家模板与 1~5 级 AI 设计模板；支持多个命名存档、导出/导入全部存档 JSON（换电脑/换打开地址不丢船）。

### 🌊 浮力、进水与方块级毁伤

- 由方块网格计算排水体积、吃水线、重心、浮力、稳性；木/轻/壳等方块提供浮力，铅块等可作压舱。
- 船体内部封闭的**水密空舱**提供空气浮力；被击穿后按破口面积与水头灌水，进水按艏/艉/左/右四个象限分布，产生倾斜与纵倾，超过储备浮力就沉没。
- **每一个方块**都有独立血量/存活状态：被打中就真的从船上消失。武器被毁不能再开火，涡轮/螺旋桨被毁会掉速，船壳被打穿会进水。排水泵可持续抽水。
- 战斗中的航行姿态由浮力、惯性、波浪与推进共同决定（见 `js/ship.js`、`js/shipdata.js`、`js/naval.js`）。

### 💥 武器与火控

| 武器 | 特点（数值见 `js/data.js`） |
| --- | --- |
| 舰炮 | 口径 76~406 mm，射速约 30 发/分（127 mm），单发即可击穿标准装甲，可 360° 旋转，玩家手动瞄准或由火控解算提前量 |
| 鱼雷管 | 固定朝向、可选船首/船尾/左舷/右舷；鱼雷入水后以 38 m/s 直线高速航行，射程 850 m，命中伤害高 |
| 近防炮（CIWS） | 自动拦截近距来袭弹药（拦截弹/导弹/火箭/航弹等），可调拦截半径 20~80 m |
| 垂发 / 防空导弹 | 垂发可对雷达内任意目标齐射；SAM 既能拦来袭导弹也能对海；有射程 / 装填加成（锅炉 +火炮射程，反应堆 +导弹射程装填） |
| 火箭炮 / 深弹 / 防空炮 | 近战洗甲板、近距反潜、专职对空反导的近炸引信防空炮（对舰体只能刮伤） |
| 舰载战斗机 | 每块 = 1 架次「弹药」；在升降平台生成后按住 W 滑跑起飞，玩家可第三人称追尾驾驶（机枪 / 投弹），也可交给 AI 自动执行任务；飞回航母需钩住阻拦索才能回收 |

- 玩家武器**默认自动索敌开火**（`js/autofire.js`），进入某件武器的手动操控（第一人称 / 战术视图）后仅该武器暂停自动；武器栏可逐个开关「自动」。**联机对局禁用全部自动进攻**，只保留近防炮 / 防空导弹反导 / 防空炮对空等防御自动化。
- 第一人称 / 战术界面里可手动操控舰炮、火箭炮、防空炮、鱼雷、深弹、垂发 / SAM，以及驾驶舰载机。

### 🤖 AI 舰长与 AI 自主设计

- 1~5 级 AI，6 种设计取向：均衡 / 重炮 / 导弹 / 防空 / 突击 / 雷击。
- AI **不套固定模板**，而是按等级与随机种子从零「想」出一艘船：选主尺度 → 铺龙骨、收窄首尾、装甲带、水密隔舱 → 布置动力与武器 → 用与船坞相同的物理模型自检浮力、干舷、稳性、航速，直到合格（`js/designs.js` 的 `autoDesignShip`）。
- 战斗中 AI 舰长受雷达探测范围限制，会机动、炮击、鱼雷、导弹与损管（`js/ai.js`）。

### 🛰 联机对战（服务器权威）

- 在一台机器上部署联机网关：`npm install` → `python server.py`。它同时提供静态页面与房间信令，并在本机自动启动 Node.js 权威战斗服务 `authority.mjs`（默认端口 8766）。最多 **8 人 / 6 支队伍**，可选对抗或混战。
- **战斗模拟运行在网关机器上**：60 Hz 的浮力/进水/推进、武器弹道与命中、方块级毁伤、舰载机、胜负判定全部由 `authority.mjs` 执行。所有玩家（**包括房主**）的浏览器都通过 WebSocket 发送输入、接收 20 Hz 快照并插值渲染 —— 房主浏览器不再参与战斗计算，房主中途退出对局照常继续并正常结算。
- 大厅支持选边、房主调队伍数量、自动分队、更换出战战舰（任意船坞存档，自动同步给所有玩家，无需对方有你的存档）、准备开局、同房间连续多局。
- 联机默认禁用自动进攻（舰炮 / 火箭 / 导弹 / 鱼雷 / 深弹 / 防空炮对海 / 舰载机自动任务均需手动操控），防御系统保持自动。
- 兼容模式：`python server.py --no-authority` 时回退到旧版「房主浏览器权威 + WebRTC / 服务器 WS 中继」（房主即服务器；支持 STUN/TURN 与 `/ws/relay` 公网回退）。

> 联机原理、消息格式与数据流的完整分析见 **[docs/LAN_MULTIPLAYER.md](docs/LAN_MULTIPLAYER.md)**。

## v0.1.4 更新

- **实战诊断追踪器**：新增 `js/diag.js`（`DiagTracer`）—— 自动扫描海面遮挡“破洞/透视”并附带当帧截图、舰船与遮挡掩码状态上传 `POST /api/diag`（服务器保存到 `diag/`）；战斗中按 `F4` 可手动抓拍；URL 加 `?nodiag=1` 可关闭。`server.py` 同步新增诊断上传接口
- **海面遮挡 / 透视修复**：只遮挡“头顶仍有存活方块”的干空腔；凹槽槽底高度改用设计坐标（修正龙骨 `y<0` 时的整体偏移）；凹槽解除条件计入横倾 / 纵倾与波浪起伏范围
- **防空拦截平衡**：降低单座近防炮对导弹的拦截成功率（标准 80%→45%，轻型 66%→34%，重型 89%→56%）；同舰多座同类型防空武器（近防炮 / 防空导弹 / 防空炮）各自提供一次拦截机会，综合成功率 `1-∏(1-pk_i)`（上限 97%）
- **核心模块更新**：`builder.js`、`data.js`、`diag.js`、`game.js`、`ship.js`、`shipdata.js`、`weapons.js`、`server.py` 等同步最新内容；新增/更新 `e2e_diag.mjs`、`e2e_recess_flood.mjs`、`e2e_weapons_specs.mjs` 等回归测试
- **延续之前版本的内容**：进水视觉动效、海床 / 搁浅脱浅、武器轻型 / 标准 / 重型规格与概率拦截、反应堆推进功率与动力上限、舰船实体碰撞与结构完整性、甲板倾斜适配、螺旋桨浸没判定、STUN/TURN 与 `/ws/relay` 中继、邀请链接、房间吨位限制、自适应插值等
- **版本清理**：移除源码 / 文档 / 测试（含正则与默认缓存参数）中遗留的旧版本号；版本统一为 `v0.1.4`，模块缓存参数 `?v=0.1.4`
- **保留的自定义修改**：Iron Sea 品牌、AGPL-3.0 开源与「服务器权威联机」（`authority.mjs`，房主退出对局继续）

## 快速开始

### 环境要求

- 任意现代浏览器（支持 ES Module、WebGL 2、WebSocket 的 Chrome / Edge / Firefox 均可）
- Python 3（仅用标准库，无需 `pip install`）
- **联机对战**：网关机器需要 Node.js 18+，先在项目根目录执行一次 `npm install`（只安装 `ws`，用于权威战斗服务 `authority.mjs`）
- 可选：Google Chrome（仅在跑 `test/` 下的自动化测试时需要）

### 启动游戏

```powershell
cd boat\boat
npm install          # 仅联机对战需要：安装 ws，启动权威战斗服务 authority.mjs
python server.py     # 默认：页面/信令 8765，权威战斗服务 8766（主端口 + 1）
# 或指定端口（权威端口默认跟随为 主端口 + 1）
python server.py --port 9000
```

启动后终端会打印本机与局域网访问地址：

```
  本机访问:   http://127.0.0.1:8765/index.html
  局域网访问: http://192.168.x.x:8765/index.html
```

用浏览器打开即可。`server.py` 会：

1. 以 `server.py` 所在目录为根提供静态文件（`index.html` / `js` / `css` / `lib` / `vendor`），并显式设置 JS 的 MIME 与 `Cache-Control: no-store`；
2. 提供 `/api/ping`、`/api/rooms/...` 房间信令接口（见下文）；
3. 默认在 `0.0.0.0:8766` 启动权威战斗服务 `authority.mjs`（`--authority-port` / `--authority-host` 可改；`--no-authority` 关闭并回退旧模式），并在 `/api/ping` 的 `authority` 字段里报告其状态；
4. 默认监听 `0.0.0.0:8765`（`--host` 可改），同一 Wi-Fi / 局域网 / 公网（放行端口后）的设备可直接访问。

> ⚠️ 不要直接双击 `index.html` 以 `file://` 打开：ES Module 在 `file://` 下会被浏览器拦截。请始终通过 `server.py` 或任意静态服务器访问；联机对战请用 `server.py` 启动。如果 Node.js 或 `node_modules/ws` 缺失，`server.py` 会打印警告并回退旧版房主权威模式（此时只能局域网 WebRTC）。

### 联机对战怎么开局

1. 网关机器（可以在某位玩家电脑上，也可以是公网服务器）运行 `npm install` 后运行 `python server.py`，用打印出的地址打开页面。公网部署需在防火墙/安全组放行 **8765/tcp（页面+信令）** 与 **8766/tcp（权威战斗 WebSocket）**；如需外部地址不同于自动推导结果，可设置环境变量 `AUTHORITY_PUBLIC_URL`（如 `https://battle.example.com`）。
2. 其他玩家用浏览器打开 `http://<网关机器IP>:8765/index.html`（无需自己再起服务）。
   - 也可以各自保留原本的页面地址与本地船坞存档：在「联机对战 · 多队房间」弹窗的**联机服务器**一栏填入 `网关IP:8765` 并点「应用」即可，两种方式都能进同一个房间（服务器配置了 `--public-url` 时还会显示邀请链接）。
3. 房主点主菜单的「联机对战 · 多队房间」→「创建房间」，得到 **4 位房间码**；其他玩家在房间列表里点「加入」或输入房间码加入。
4. 进入房间大厅：各自选择出战战舰、点击自己的队伍选边；客机点「准备」，房主点「开始战斗」。
   - 房主可调整任意玩家队伍、切换 2~6 支队伍、自动分队。
   - 至少 2 人、至少 2 支队伍有玩家、所有战舰有效且不可沉没，才能开始。
5. 点击开始后：**战斗模拟运行在网关机器上的 `authority.mjs` 里**；所有浏览器（含房主）只通过 `ws://<网关IP>:8766/ws` 发送输入、接收快照并插值渲染。房主中途关页面只退出他自己的战舰，对局由权威服务器继续并在最后结算给剩余玩家（房间大厅会关闭，不能「再来一局」；大厅续局仍由房主浏览器管理）。

> 如果其他设备打不开，请检查是否同一网络、网关机器命令行窗口是否还在运行、防火墙/安全组是否放行 8765 与 8766 端口。打开 `http://<网关IP>:8765/api/ping` 应返回 `{"ok": true, "app": "iron-sea-signal", ..., "authority": {"ok": true, "port": 8766, ...}}`（`authority.ok` 为 true 才表示权威战斗服务在线）。

## 操作说明

### 船坞

| 操作 | 说明 |
| --- | --- |
| 左键点击方块面 | 在相邻格放置当前方块；按住拖动可连续涂放 |
| 右键点击 | 删除方块 |
| 右键拖动 / `Alt`+左键 / 中键拖动 | 旋转视角（可压低到水面以下看船底） |
| 滚轮 | 缩放 |
| `Q` / `E` | 切换放置层（高度 +1 / -1） |
| `R` | 旋转安装朝向（鱼雷管 / 螺旋桨 / 涡轮机） |
| 悬停武器按 `F` | 调整该方块的弹药量 / 参数（口径等） |
| `Ctrl+Z` | 撤销上一步 |
| 顶部栏 | 舰名、载入模板、撤销、清空、存档名、保存、返回菜单、「下一步：配置对战」 |

### 战斗（玩家 / 本地）

| 操作 | 说明 |
| --- | --- |
| `W` / `S` | 油门加 / 减 |
| `A` / `D` | 左 / 右转 |
| `空格` | 停止（油门回零） |
| `1` ~ `9` | 选择武器槽 |
| 鼠标瞄准 + 左键 | 手动操控当前武器并开火 |
| `F` | 开 / 关当前武器（或悬停武器）的自动射击（**联机中不可用**） |
| `R` | 损管：修复 1 个方块并排出部分进水（冷却约 2.2 s） |
| `Esc` | 暂停菜单（联机中只打开本端遮罩，战斗不会暂停） |

**舰载机**：在武器栏点击舰载机方块登机 → 在「战斗机升降平台」生成 → 按住 `W` 加速滑跑起飞 → 鼠标控制机头方向（`W`/`S` 油门、`A`/`D` 转向）、左键机枪、`空格` 投弹 → 飞回航母需钩住「阻拦索」才能自动着舰回收。

### 联机大厅

- 昵称、联机服务器地址会在浏览器本地记住；房间列表每 2.5 s 自动刷新。
- 换船：房间大厅里的「更换出战战舰」下拉可选择任意船坞存档（或导入 `.json` 存档），换船会自动取消准备。
- 结算屏：「再来一局」（全员准备后房主自动开下一局，沿用各自战舰）或「返回房间大厅」（重新选边 / 换船）。

## 项目结构

```
boat/boat/                         ← 项目根目录（git 仓库根）
├── index.html                     主页面：菜单 / 船坞 / 配置 / 战斗 HUD / 结算 / 联机弹窗
├── server.py                      联机网关：静态文件 + 房间信令；自动拉起 authority.mjs（纯标准库，默认端口 8765）
├── authority.mjs                  Node.js 权威战斗服务：60 Hz 战斗模拟 + WebSocket 快照（默认端口 8766）
├── package.json / package-lock.json  Node 依赖（ws）与脚本；部署联机前执行 npm install
├── README.md                      本文件
├── LICENSE                        开源许可证（GNU AGPL-3.0 全文）
├── .gitignore
├── css/
│   └── style.css                  全部界面样式
├── js/                            游戏源码（19 个 ES Module）
│   ├── main.js                    应用入口：屏幕切换、菜单、配置、存档、结算、联机大厅与房间状态机
│   ├── builder.js                 船坞：方块搭建、实时性能预测、模板、保存
│   ├── data.js                    方块 / 武器 / 动力 的全部数值表
│   ├── shipdata.js                方块列表 → 网格、排水量、吃水、浮力、重心、推进
│   ├── ship.js                    战斗中的军舰：方块级毁伤、真实浮力/进水/倾覆、动力、炮塔
│   ├── game.js                    战斗场景：舰船生成、固定步长模拟（支持 headless 权威模式）、驾驶、武器操控、HUD、主循环
│   ├── weapons.js                 弹药系统：炮弹、鱼雷、导弹、火箭弹、深弹、拦截弹……
│   ├── weaponsys.js               火控系统：弹道解算、提前量、瞄准、发射（玩家与 AI 共用）
│   ├── autofire.js                玩家武器自动索敌 / 开火（联机禁用进攻自动化）
│   ├── ai.js                      AI 舰长：感知、机动、炮击、鱼雷、导弹、损管
│   ├── designs.js                 预设战舰 / 玩家模板 / AI 自主设计船坞
│   ├── air.js                     舰载战斗机系统（虚拟航空弹药、起降、任务、回收）
│   ├── models.js                  方块 3D 模型构建（合批渲染）
│   ├── naval.js                   海面、波浪、天空、爆炸特效与音效
│   ├── islands.js                 程序化岛屿地形与视线遮挡
│   ├── store.js                   localStorage 本地存档
│   ├── net.js                     联机传输：WsSession（浏览器↔权威网关 WebSocket）、NetChannel（旧版 DataChannel）、NetHost / NetGuest、快照与插值
│   ├── signal.js                  信令客户端：房间 API、长轮询
│   └── teams.js                   多队配置（最多 6 队：红/蓝/黄/绿/紫/青）
├── lib/                           Three.js r188 核心（three.module.js / three.core.js，MIT）
├── docs/
│   ├── LAN_MULTIPLAYER.md         联机原理与协议详解
│   ├── LEGACY_WEBRTC.md           旧版 --no-authority 房主权威 WebRTC 协议分析
│   ├── GITHUB_RELEASE.md          GitHub 仓库简介、Topics 与首次推送说明
│   └── screenshots/               README 使用的界面截图
├── vendor/addons/                 Three.js 官方 addons（postprocessing / shaders / utils / environments）
├── test/                          Puppeteer 自动化测试与模拟脚本、截图产物（产物不入库）
│   ├── package.json / package-lock.json
│   ├── e2e_*.mjs                  端到端测试（建造、战斗、毁伤、联机、服务器权威等）
│   ├── sim*.mjs / dbg_*.mjs       数值模拟 / 调试脚本
│   ├── shot_readme.mjs            重新截取 README 头图（主菜单实机截图）
│   └── shots/                     测试截图输出目录（git 忽略）
└── __pycache__/                   Python 缓存（git 忽略）
```

## 架构与模块

### 运行方式

- 纯静态前端：`index.html` 加载 `css/style.css?v=0.1.4` 与 `js/main.js?v=0.1.4`，JS 全部用原生 ES Module 相互 import，**没有打包、转译或构建步骤**。
- 模块之间用 `?v=0.1.4` 查询串做缓存刷新（与版本号同步）；`server.py` 返回 `Cache-Control: no-store`。
- `window.__app` 暴露了应用对象（`updateMenu`、`startBattle`、`battle` 等），测试脚本依赖它。
- 联机对战（默认）：网关机器上的 `authority.mjs` 直接 import 同一份 `game.js` / `ship.js` / `weapons.js` / `air.js` 等模拟模块，在 Node.js 里以 **`headless: true`** 模式运行 `Battle`：跳过 WebGLRenderer、HUD、输入监听和相机，只保留场景图与物理模拟；`NetHost` 以固定 60 Hz 驱动 `fixedUpdate`，20 Hz 通过 WebSocket 下发快照。浏览器端（含房主）使用 `net.role = 'guest'` + `WsSession` + `NetGuest`，不跑 `fixedUpdate`。
- 旧版兼容模式（`--no-authority`）：房主浏览器跑 `NetHost` 权威模拟，客机经 WebRTC DataChannel（STUN/TURN 可穿透 NAT）连接房主；直连失败时自动改走 `server.py` 自带的 WebSocket 中继 `/ws/relay`，也可强制中继。

### 主要模块分工

| 模块 | 行数* | 职责 |
| --- | ---: | --- |
| `authority.mjs` | ~330 | **Node.js 权威战斗网关**：HTTP `POST /api/battles` 创建对局；`ServerPeer`/`NetHost` 管理 WebSocket 玩家会话；在网关机器上跑 60 Hz `Battle.fixedUpdate`；结束/掉线清理 |
| `js/main.js` | ~1550 | 应用入口与全局状态机：菜单 / 船坞 / 对战配置 / 结算；存档导出导入；**联机大厅、房间状态机、WebRTC 信令编排、启动权威战斗** |
| `js/game.js` | ~1760 | `Battle` 战斗场景：按 roster 生成舰船、固定步长模拟（1/60 s）、玩家/AI/客机驾驶、武器操控、镜头、HUD、雷达、结算；支持 `headless`（Node 权威服务内无渲染运行） |
| `js/ship.js` | ~850 | `Warship`：方块级毁伤、浮力/进水/倾覆、推进、炮塔状态机、`step()` |
| `js/shipdata.js` | ~335 | 方块 → 网格 / 排水 / 吃水 / 浮力 / 重心 / 水密空舱（airComps）/ 推进的纯数据计算 |
| `js/weapons.js` | ~1020 | 所有弹药的物理与视觉：炮弹、CIWS、鱼雷、VLS/SAM、火箭、深弹、航弹、机枪弹；**联机武器快照的序列化/插值** |
| `js/weaponsys.js` | ~347 | 火控：抛射弹道解算、提前量、瞄准、导弹发射、AA 自动火控 |
| `js/autofire.js` | ~193 | 玩家自动射击；联机模式只保留防御自动化 |
| `js/ai.js` | ~261 | AI 舰长（感知受雷达范围限制、机动、各武器使用、损管） |
| `js/designs.js` | ~681 | 玩家模板 + 按等级/种子自主设计 AI 战舰（6 种取向） |
| `js/air.js` | ~654 | `Fighter` 舰载机：滑跑、飞行、投弹、机枪、返航着舰、被击落/补充 |
| `js/naval.js` | ~406 | 海浪公式（GPU/CPU 共用）、天空、`Effects` 特效、`Sfx` 音效 |
| `js/islands.js` | ~208 | 岛屿地形高度查询与视线遮挡 |
| `js/builder.js` | ~1107 | `Builder` 船坞交互与预测面板 |
| `js/models.js` | ~559 | 方块/武器/飞机等 3D 模型与合批（`BlockBatch`） |
| `js/store.js` | ~183 | localStorage 存档与旧版本迁移（`SAVE_VERSION = 3`） |
| `js/net.js` | ~870 | `WsSession`（浏览器↔权威网关 WebSocket）、`NetChannel`（旧版 DataChannel 分片收发）、`NetHost`、`NetGuest`、快照/输入/插值 |
| `js/signal.js` | ~97 | `Signal`：对接 `server.py` 的房间 API 与长轮询 |
| `js/teams.js` | ~20 | 队伍调色板与名称 |

\* 行数为大致值，以源码为准。

### 数据驱动

- `js/data.js` 的 `TT` 表定义每种方块的名称、分类、颜色、密度、强度、尺寸、可选参数与默认弹药；`rangeOf / fireRate / damageOf / blastOf / blastFalloff / ammoWeight / defaultAmmo` 等函数按类型给出战斗数值。
- 初始弹药、口径等参数会折算成区块重量（`paramExtraWeight`、`ammoWeight`），影响吃水与性能预测。
- 航行朝向约定：`dir 0=船首(+X), 1=右舷(+Z), 2=船尾(-X), 3=左舷(-Z)`；只有 `orientable` 的方块（鱼雷管、螺旋桨、涡轮机）可旋转安装朝向。
- 存档结构：`ShipData` = `{ blocks: [{ id, type, x, y, z, dir, params, ammo }], nextId, meta }`；`toJSON()` 只序列化 `blocks`。旧存档在 `store.js` 里迁移（雷达量程 ×2、螺旋桨/涡轮机朝向改到船尾等）。

### 战斗循环

- `Battle.loop` 用 `requestAnimationFrame`：把真实帧时间截到 60 ms，累加后在 `fixedUpdate(1/60 s)` 里推进（每帧最多 5 步）。
- `fixedUpdate` 顺序：延时事件 → 每艘舰（AI / 玩家输入 / 客机输入 → 炮塔 → `updateWeaponSystems` → `ship.step` → `syncWorld`）→ `weapons.update` → `air.update` → 雷达接触 → 结束判定。
- 逻辑更新与视觉渲染分离：`updateVisual / updateCamera / ocean.update / renderer.render / updateHUD`。
- **联机对战（默认）中 `fixedUpdate` 循环运行在网关机器的 `authority.mjs` 里**（`setInterval` 60 Hz + `NetHost.tick` 20 Hz 快照）；所有玩家浏览器只执行 `NetGuest.frame` 的插值渲染与 HUD，不调用 `fixedUpdate`。

### AI 自主设计

`designs.js`：`AI_ARCH_BY_TIER`（每级可选取向）→ `AI_SIZE_RANGE`（L/W/H 范围）→ `AI_BASE_LOADOUT` / `aiLoadout()`（按取向增删武器、动力）→ `autoDesignShip()` 铺龙骨、船壳、装甲、隔舱、上层建筑、布置动力与武器，然后**用与船坞一致的物理模型自检**浮力、干舷、稳性、航速，不合格就自动加压载 / 加宽浮力底 / 调推进。同一等级不同种子得到不同的船。

## 联机对战（服务器权威）

> 详细版：**[docs/LAN_MULTIPLAYER.md](docs/LAN_MULTIPLAYER.md)**（含连接时序、全部消息格式、快照字段表、插值与异常处理）

一图流：

```
房主浏览器 ──房主 ──┐
客机A  客机B  客机C  ┴─ 房间大厅：WebRTC DataChannel（房主浏览器管理选边/准备/换船）
        │
        │  战斗阶段：WebSocket  ws://<网关IP>:8766/ws?battle=<id>&player=<cid>
        │  ↑ 输入 {t:'in'} / 指令 {t:'c'}     ↓ 20 Hz 快照 {t:'s', ts, s, w, air?, fx?}
        ▼
  authority.mjs（运行在 server.py 所在机器，Node.js，与房主无关）
    固定 60 Hz：Battle.fixedUpdate → Warship / Weapons / AirSystem / 损管 / 胜负判定
    NetHost：控制每位玩家的战舰，20 Hz 广播整场快照

  server.py（Python 标准库，8765）：静态文件 + 房间列表/4 位房间码/信令长轮询
```

- **发现与房间（沿用旧流程）**：`server.py` 维护内存房间表；房主 `POST /api/rooms` 拿到 4 位房间码；客机 `POST /api/rooms/<code>/join` 加入；所有成员用 `GET /api/rooms/<code>/poll?...` 长轮询接收房间事件（`join` / `leave` / `sig` / `closed`）。房主浏览器与客机之间通过 WebRTC DataChannel（优先）或服务器 WebSocket 中继 `/ws/relay`（直连失败自动回退）交换大厅消息（`hello` / `room` / `pick` / `rdy` / `ship` / `back`）；这部分与战斗权威无关。
- **开局**：房主点「开始战斗」后，房主浏览器把 roster 与全部玩家的战舰数据 `POST` 给权威服务的 `http://<网关IP>:8766/api/battles`，拿到 `battleId`；随后经 DataChannel 下发 `go`（带 `auth:{battleId, port}`）和每位玩家的 `sd`。**所有玩家（包括房主）**都用 `WsSession` 连接 `ws://<网关IP>:8766/ws?battle=<battleId>&player=<cid>`，加载同一份 roster，作为 `NetGuest` 渲染端进入战斗。
- **权威模拟（本机 = 网关机器）**：`authority.mjs` 在服务器进程里 `new Battle({headless:true, net:{role:'server', players}})` —— 只建场景图与物理，不创建 WebGL/HUD。`setInterval` 以 60 Hz 调 `Battle.fixedUpdate`，用 `NetHost.controlGuest` 按玩家输入驱动每一艘舰；`NetHost.tick` 以 20 Hz 向所有 WebSocket 会话发快照。
- **同步**：输入消息 `{t:'in', ...}` 与指令 `{t:'c', ...}` 的格式、客户端 `NetGuest` 的快照应用与 90 ms 插值、`_shipSnap` 增量压缩、`captureNet` 弹药快照、舰载机快照、`fx` 特效/音效重放 —— **与旧版完全相同**，只是传输层从 DataChannel 换成了 WebSocket（不分片、不受 256 KB 限制）。浏览器不再有 `NetHost`；房主浏览器也是 `NetGuest`。
- **房主无关**：房主只是普通客户端。房主中途关闭页面 → 他的战舰由权威服务标记离场（`_netLeft`），其余玩家继续对局，最后照常收到 `end` 结算；大厅随之关闭（不能「再来一局」，续局/大厅管理仍由房主浏览器负责）。若只是房主浏览器卡顿/切后台，模拟不受影响（模拟在网关机器上）。
- **旧版兼容**：`python server.py --no-authority` 时 `/api/ping` 的 `authority.ok=false`，`hostStartBattle` 回退旧版「房主浏览器权威 + WebRTC（STUN/TURN）/ 服务器 WS 中继」，房主即服务器。

## 测试

`test/` 是开发期用 `puppeteer-core` 驱动本机 Chrome 的端到端测试与数值模拟脚本（无统一 runner，直接 `node <file>.mjs` 运行）。测试需要先启动 `python server.py`，页面地址默认 `http://127.0.0.1:8765/index.html`。

```powershell
cd boat\boat\test
npm install                    # 安装 puppeteer-core（package.json 已有依赖声明）
node e2e.mjs                   # 冒烟：打开菜单 / 进入船坞并截图到 test/shots/
node e2e_full.mjs              # 端到端全流程：船坞、第一人称武器、战术界面、暂停、结算
node e2e_authority.mjs         # 服务器权威联机端到端：双浏览器经 authority.mjs 对战；房主退出对局继续并结算
node e2e_weapons_specs.mjs     # 内容回归（武器规格、概率拦截、反应堆推进、建造器 UI 等）
node e2e_floodfx.mjs           # 进水视觉动效回归（破口射流、泡沫、沉没水体、音效电平）
node e2e_diag.mjs              # 实战诊断追踪器回归（遮挡扫描 / F4 抓拍 / /api/diag 上传）
node e2e_occmask.mjs           # 海面遮挡掩码回归
node e2e_recess_flood.mjs      # 甲板凹槽 / 破口进水遮挡回归
node e2e_lan.mjs               # 旧版 WebRTC 房主权威联机端到端（需 python server.py --no-authority）
node sim.mjs                   # 无渲染手动步进 150 秒多舰交火模拟
```

- Chrome 路径大多硬编码为 `C:/Program Files/Google/Chrome/Application/chrome.exe`；`e2e_lan.mjs` / `e2e_authority.mjs` 可用环境变量 `CHROME_PATH` 指定，`e2e.mjs` 可用 `TEST_URL`、`e2e_authority.mjs` 可用 `BOAT_BASE` 覆盖页面地址。
- 测试覆盖：船坞拖拽建造、保存/导入导出、弹道与命中、进水与沉没、CIWS 拦截、飞机/航母、自动射击、雷达与尾迹、多舰性能、联机大厅/房间规则/快照同步/掉线处理等；`e2e_authority.mjs` 额外验证服务器权威模拟、双方输入经网关生效、房主掉线后对局继续并正常结算。
- `e2e_lan.mjs` / `e2e_net_rules.mjs` / `e2e_bigship.mjs` / `e2e_saves_origin.mjs` / `e2e_public.mjs` / `e2e_server_addr.mjs` / `e2e_propeller_tonnage.mjs` / `e2e_power_collision.mjs` 等联机回归脚本验证的是**旧版房主权威 / WebRTC / 中继路径**（例如它们断言房主端存在 `netHost`），运行前请用 `python server.py --no-authority` 启动网关；默认服务器权威路径由 `e2e_authority.mjs` 覆盖。
- 截图输出到 `test/shots/`（另有少量历史产物在 `test/test/shots/`），这些**生成的产物已在 `.gitignore` 中忽略**，不入库。

## 存档与本地数据

| localStorage 键 | 内容 |
| --- | --- |
| `ironsea.current.v1` | 当前船坞里的战舰（自动保存） |
| `ironsea.saves.v1` | 命名存档列表（保存 / 载入 / 导出导入） |
| `boat-lan-nick` | 联机昵称 |
| `boat-lan-server` | 上次使用的联机服务器地址（`host:port`） |

- 「我的存档」支持把全部存档导出为一个 JSON 文件，以及从 JSON 导入（换打开地址或换电脑不会丢船）。
- 这些数据只保存在浏览器本地，不会上传到任何服务器；联机时战舰数据在开局时由房主浏览器交给网关的权威战斗服务（并由其通过 WebSocket 分发给各端），大厅阶段通过房主的 WebRTC 数据通道转发。

## 开源许可

- 本项目以 **[GNU Affero General Public License v3.0（AGPL-3.0）](LICENSE)** 开源。
- 你可以自由使用、修改和分发本项目的代码；如果你分发修改后的版本，或通过网络向用户提供修改后的版本，须按 AGPL-3.0 的要求向用户提供对应的完整源代码。
- 第三方组件保留其原始许可：[Three.js](https://threejs.org/) r188（`lib/three.module.js`、`lib/three.core.js` 与 `vendor/addons/` 下的官方 addons，MIT License，见 [`lib/LICENSE`](lib/LICENSE)）；`test/` 使用的 `puppeteer-core`（Apache-2.0，仅开发期依赖，不随项目分发）。
- 联机权威战斗服务使用 [`ws`](https://github.com/websockets/ws)（MIT License，Node.js 依赖，`npm install` 安装，仅服务端联机对战需要）。
- 除此之外单机游戏本体没有第三方运行时依赖，不加载任何 CDN / 外链资源，可完全离线运行（README 顶部的许可证徽章为 shields.io 图片，仅文档展示用）。

## 已知事项

- 版本号 `v0.1.4` 同时出现在 `index.html`、`js/main.js`（`app.version`）与 HUD 中；所有模块的 import 使用 `?v=0.1.4`，升级版本时需一并修改。
- 外层目录 `boat/boat/` 比项目根多嵌套了一层；`test/test/shots/` 里是早先运行时留下的重复截图。
- 英文名统一为 **Iron Sea**（中文名仍为「钢铁怒海」）。联机探活 `/api/ping` 的 `app` 字段为 `iron-sea-signal`；存档导出文件的 `app` 字段为 `iron-sea-saves`（导入时不校验该字段）。
- **联机默认是服务器权威**：战斗模拟在网关机器上的 Node.js 服务 `authority.mjs` 里运行，通过 WebSocket（默认 8766/tcp）同步；大厅/选边/准备/再来一局仍由房主浏览器经 WebRTC DataChannel 管理。公网部署需开放 8765/tcp 与 8766/tcp；如使用 HTTPS 反向代理，请用 `AUTHORITY_PUBLIC_URL` 指定外部可访问的权威服务地址并相应配置 TLS/`wss://`。
- 旧版兼容模式（`--no-authority`）使用 WebRTC + 默认 STUN/TURN 与服务器 `/ws/relay` 中继，已可跨 NAT / 公网；仍由房主浏览器运行权威模拟（房主掉线则对局结束）。默认的服务器权威模式不受此限制。
- 服务器 `server.py /api/ping` 会同时返回 `features:['relay','ice']`、`public`、`lan` 等字段；可用 `--public-url`、`--turn`、`--turn-user`、`--turn-pass`、`--no-stun` 配置大厅 WebRTC 的公共地址与 STUN/TURN。
