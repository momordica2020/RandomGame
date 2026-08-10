// =============================================================================
// 模块 2: SimplexNoise - 2D 单纯形噪声
// 依赖: PRNG (hashCoordinate, splitMix32)
// 职责: 生成确定性 2D 单纯形噪声和分形布朗运动(fBm)
// =============================================================================

import { hashCoordinate, splitMix32 } from './prng.js';

// 3D 梯度向量（用于 2D 单纯形噪声）
const grad3 = [
  [1,1,0], [-1,1,0], [1,-1,0], [-1,-1,0],
  [1,0,1], [-1,0,1], [1,0,-1], [-1,0,-1],
  [0,1,1], [0,-1,1], [0,1,-1], [0,-1,-1]
];

function buildPermutation(seed) {
  const source = [];
  for (let i = 0; i < 256; i++) source[i] = i;

  let state = hashCoordinate(seed, 0, 0, 9999);
  for (let i = 255; i > 0; i--) {
    const r = splitMix32(state);
    state = r.next;
    const j = Math.floor(r.value * (i + 1));
    [source[i], source[j]] = [source[j], source[i]];
  }

  const perm = new Uint8Array(512);
  const mod12 = new Uint8Array(512);
  for (let i = 0; i < 512; i++) {
    perm[i] = source[i & 255];
    mod12[i] = perm[i] % 12;
  }
  return { perm, mod12 };
}

// 缓存最近使用的噪声实例
let cachedSeed = null;
let cachedPerm = null;

function getPerm(seed) {
  if (cachedSeed === seed && cachedPerm) return cachedPerm;
  cachedPerm = buildPermutation(seed);
  cachedSeed = seed;
  return cachedPerm;
}

function dot3(g, x, y, z) {
  return g[0] * x + g[1] * y + g[2] * z;
}

/**
 * 2D 单纯形噪声
 * 返回 [-1, 1] 范围内的值
 */
export function noise2D(seed, x, y) {
  const { perm, mod12 } = getPerm(seed);

  const F2 = 0.5 * (Math.sqrt(3) - 1);
  const G2 = (3 - Math.sqrt(3)) / 6;

  const s = (x + y) * F2;
  const i = Math.floor(x + s);
  const j = Math.floor(y + s);
  const t = (i + j) * G2;
  const X0 = i - t;
  const Y0 = j - t;
  const x0 = x - X0;
  const y0 = y - Y0;

  let i1, j1;
  if (x0 > y0) { i1 = 1; j1 = 0; }
  else { i1 = 0; j1 = 1; }

  const x1 = x0 - i1 + G2;
  const y1 = y0 - j1 + G2;
  const x2 = x0 - 1 + 2 * G2;
  const y2 = y0 - 1 + 2 * G2;

  const ii = i & 255;
  const jj = j & 255;

  let n0 = 0, n1 = 0, n2 = 0;

  let t0 = 0.5 - x0 * x0 - y0 * y0;
  if (t0 >= 0) {
    t0 *= t0;
    const gi0 = mod12[perm[ii + perm[jj]]];
    n0 = t0 * t0 * dot3(grad3[gi0], x0, y0, 0);
  }

  let t1 = 0.5 - x1 * x1 - y1 * y1;
  if (t1 >= 0) {
    t1 *= t1;
    const gi1 = mod12[perm[ii + i1 + perm[jj + j1]]];
    n1 = t1 * t1 * dot3(grad3[gi1], x1, y1, 0);
  }

  let t2 = 0.5 - x2 * x2 - y2 * y2;
  if (t2 >= 0) {
    t2 *= t2;
    const gi2 = mod12[perm[ii + 1 + perm[jj + 1]]];
    n2 = t2 * t2 * dot3(grad3[gi2], x2, y2, 0);
  }

  return 70 * (n0 + n1 + n2);
}

/**
 * 分形布朗运动 (fBm) - 多层噪声叠加
 */
export function fbm(seed, x, y, octaves = 4, lacunarity = 2.0, gain = 0.5) {
  let value = 0;
  let amplitude = 1;
  let frequency = 1;
  let maxValue = 0;

  for (let i = 0; i < octaves; i++) {
    value += amplitude * noise2D(seed + i * 1000, x * frequency, y * frequency);
    maxValue += amplitude;
    amplitude *= gain;
    frequency *= lacunarity;
  }

  return value / maxValue;
}

/**
 * 域扭曲（Domain Warping）：用第二层噪声扭曲输入坐标
 * 让地形边界产生自然的有机褶皱
 * @param {number} warpScale - 扭曲场采样频率
 * @param {number} warpStrength - 扭曲强度（像素/瓦片单位）
 * @returns {{x: number, y: number}} 扭曲后的坐标
 */
export function domainWarp(seed, x, y, warpScale = 0.0005, warpStrength = 250) {
  const wx = fbm(seed + 55555, x * warpScale, y * warpScale, 2, 2.0, 0.5) * warpStrength;
  const wy = fbm(seed + 66666, x * warpScale, y * warpScale, 2, 2.0, 0.5) * warpStrength;
  return { x: x + wx, y: y + wy };
}

/**
 * 山脊噪声（Ridged Noise）：1 - |noise|
 * 在接近 0 的地方形成极细且连续的"线"——用于生成河流
 * 返回 [0, 1]，接近 0 处为山脊线（河流）
 */
export function ridgedNoise(seed, x, y) {
  return 1.0 - Math.abs(noise2D(seed, x, y));
}

/**
 * 山脊分形噪声（Ridged Multifractal）
 * 多层山脊噪声叠加，产生更丰富的脊线结构
 * 返回 [0, 1]，值越低越接近河流/山脊
 */
export function ridgedFbm(seed, x, y, octaves = 3, lacunarity = 2.0, gain = 0.5) {
  let value = 0;
  let amplitude = 1;
  let frequency = 1;
  let maxValue = 0;
  let weight = 1;

  for (let i = 0; i < octaves; i++) {
    const n = ridgedNoise(seed + i * 2000, x * frequency, y * frequency);
    // 加权：之前的值越小（越接近山脊），当前层权重越大
    weight = n;
    value += amplitude * n * weight;
    maxValue += amplitude;
    amplitude *= gain;
    frequency *= lacunarity;
  }

  return value / maxValue;
}

/**
 * 域扭曲 fBm：先扭曲坐标，再采样噪声
 * 用于生成有机形状的大陆/沙漠/山脉
 */
export function warpedFbm(seed, x, y, scale, octaves, warpScale, warpStrength) {
  const w = domainWarp(seed, x, y, warpScale, warpStrength);
  return fbm(seed, w.x * scale, w.y * scale, octaves, 2.0, 0.5);
}

export function clearCache() {
  cachedSeed = null;
  cachedPerm = null;
}