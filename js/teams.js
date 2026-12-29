// 联机多队配置：最多 6 支队伍（红/蓝/黄/绿/紫/青），可选 2 队对抗或 3~6 队混战
export const TEAM_PALETTE = [
  { id: 0, name: '红方', short: '红', color: '#e0524a' },
  { id: 1, name: '蓝方', short: '蓝', color: '#3f8fe0' },
  { id: 2, name: '黄方', short: '黄', color: '#e0a52e' },
  { id: 3, name: '绿方', short: '绿', color: '#3fb26a' },
  { id: 4, name: '紫方', short: '紫', color: '#9a6fe0' },
  { id: 5, name: '青方', short: '青', color: '#2fb6b6' },
];
export const MIN_TEAMS = 2;
export const MAX_TEAMS = TEAM_PALETTE.length;
export const MAX_PLAYERS = 8; // 1 房主 + 最多 7 名玩家

export function teamInfo(t) {
  const n = TEAM_PALETTE.length;
  const i = ((t | 0) % n + n) % n;
  return TEAM_PALETTE[i];
}
export function teamName(t) { return teamInfo(t).name; }
export function teamColor(t) { return teamInfo(t).color; }
