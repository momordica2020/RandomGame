// =============================================================================
// 模块 1: PRNG - 确定性哈希与伪随机数生成器
// 依赖: 无
// 职责: 提供所有确定性随机数生成能力，禁止使用 Math.random()
// =============================================================================

/**
 * 将字符串转为32位整数种子
 * 使用 FNV-1a 哈希，确保确定性
 */
export function stringToSeed(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
    hash = (hash >>> 0);
  }
  return hash;
}

/**
 * MurmurHash3 风格的32位混合哈希
 * 输入: (seed, x, y, salt) → 输出: uint32
 * 确定性: 相同输入永远返回相同结果
 */
export function hashCoordinate(seed, x, y, salt = 0) {
  let h = (seed >>> 0) + (x >>> 0) * 374761393 + (y >>> 0) * 668265263 + (salt >>> 0) * 1274126177;
  h = (h >>> 0);

  // MurmurHash3 32-bit finalizer
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h = (h >>> 0);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h = (h >>> 0);
  h ^= h >>> 16;

  return h >>> 0;
}

/**
 * SplitMix32 确定性伪随机数生成器
 * 输入: 32位种子状态 → 输出: [0, 1) 的浮点数 + 新的种子状态
 */
export function splitMix32(state) {
  state = (state >>> 0);
  state = (state + 0x9e3779b9) >>> 0;
  let t = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
  t = Math.imul(t ^ (t >>> 15), 0x735a2d97);
  t = (t ^ (t >>> 15)) >>> 0;
  return { value: (t >>> 0) / 4294967296, next: state };
}

/**
 * 从哈希坐标生成一个范围内的随机整数 [min, max]
 */
export function randInt(seed, x, y, salt, min, max) {
  const h = hashCoordinate(seed, x, y, salt);
  const range = max - min + 1;
  return min + (h % range);
}

/**
 * 从哈希坐标生成 [0, 1) 的浮点数
 */
export function randFloat(seed, x, y, salt) {
  const h = hashCoordinate(seed, x, y, salt);
  return h / 4294967296;
}

/**
 * 从哈希坐标生成一个随机角度（用于实体方向）
 */
export function randAngle(seed, x, y, salt) {
  return randFloat(seed, x, y, salt) * Math.PI * 2;
}