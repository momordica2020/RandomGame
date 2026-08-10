// =============================================================================
// 模块 6: DeltaStore - 玩家扰动字典
// 依赖: 无
// 职责: 存储玩家对世界的修改（砍树等），确保时间轴倒带时正确回放
// =============================================================================

let deltas = new Map();

/**
 * 记录玩家对坐标的修改
 */
export function setDelta(x, y, tick, newType) {
  const key = `${x},${y}`;
  deltas.set(key, { tick, newType, x, y });
}

/**
 * 获取坐标已被修改的状态（若有），否则返回 null
 * 只返回发生时间 <= currentTick 的修改
 */
export function getDelta(x, y, currentTick) {
  const key = `${x},${y}`;
  const delta = deltas.get(key);
  if (delta && delta.tick <= currentTick) {
    return delta;
  }
  return null;
}

/**
 * 获取所有修改记录
 */
export function getAllDeltas() {
  return Array.from(deltas.values());
}

/**
 * 清空所有修改
 */
export function clear() {
  deltas.clear();
}