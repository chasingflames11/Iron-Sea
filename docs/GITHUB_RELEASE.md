# GitHub 发布信息

## 仓库信息

- 仓库名：`iron-sea`
- 显示名：**Iron Sea**
- 中文名：钢铁怒海
- 开源许可：GNU AGPL-3.0（见仓库根目录 [`LICENSE`](../LICENSE)）

## 仓库简介（About → Description，可直接粘贴）

> 《钢铁怒海》（Iron Sea）是一款 3D 体素海战游戏：用 30 种方块亲手搭建战舰，实时计算浮力、吃水、稳性与进水，舰炮、鱼雷、导弹与舰载机一应俱全，每块装甲都能被击碎。AI 会自主设计舰船，也支持最多 8 人、2~6 支队伍联机；战斗模拟运行在服务器端，玩家浏览器只做输入与渲染。以 AGPL-3.0 开源。

共 158 个字符（含标点与英文），满足 300 字以内。

## Topics（建议）

`threejs` `webgl` `voxel` `naval-warfare` `naval-battle` `multiplayer` `webrtc` `websocket` `nodejs` `javascript` `game` `agplv3`

## 首次推送到 GitHub

1. 在 GitHub 上创建一个**空仓库** `iron-sea`（不要勾选添加 README / .gitignore / License，避免和本地历史冲突）。
2. 在本地仓库根目录执行：

```powershell
git remote add origin https://github.com/<你的用户名>/iron-sea.git
git push -u origin main
```

> 当前本地仓库已经初始化并提交（分支 `main`），尚未配置 remote。推送前可用 `git remote -v` 确认。
