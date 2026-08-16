// =============================================================================
// 模块 3: BiomeGen - 域扭曲 + 极低频大陆场 + 树枝状河流 + 密度掩码 + 拼图边缘
// 依赖: SimplexNoise (fbm, domainWarp, ridgedFbm, warpedFbm), PRNG (hashCoordinate)
// 职责: 消除"散沙一盘"感，用控制场主导大格局，树枝状分叉河流，拼图块边缘
// =============================================================================

import { fbm, domainWarp, ridgedFbm, warpedFbm } from './simplex-noise.js';
import { hashCoordinate } from './prng.js';

// =============================================================================
// 极低频尺度参数（集聚化：增大波长，减小扭曲，减少碎片）
// =============================================================================
const CONT_SCALE   = 0.0001;   // 大陆度：波长 ~10000（2x 更大）
const TEMP_SCALE   = 0.00008;  // 温度场：波长 ~12500（2x 更大）
const MOIST_SCALE  = 0.0001;   // 湿度场：波长 ~10000（2x 更大）
const WARP_SCALE   = 0.0005;   // 域扭曲采样
const WARP_STR     = 120;      // 域扭曲强度（减半，更干净的大陆边界）
const NOISE_OCTAVES = 4;

// =============================================================================
// 树枝状河流参数（多层噪声叠加产生主干+支流）
// =============================================================================
const RIVER_WARP_SCALE  = 0.0005;
const RIVER_WARP_STR    = 80;
// 三层河流噪声：主干(极低频) → 大支流(中频) → 细支流(高频)
const RIVER_TRUNK_SCALE  = 0.00006;  // 主干：波长 ~17000，极长蜿蜒
const RIVER_BRANCH1_SCALE = 0.00025; // 一级支流：波长 ~4000
const RIVER_BRANCH2_SCALE = 0.0010;  // 二级支流：波长 ~1000
// 河流宽度阈值（值越小越接近河流中心）
export const RIVER_WIDE_THRESH  = 0.012;  // 主干宽河段
export const RIVER_MED_THRESH   = 0.030;  // 支流中河段
export const RIVER_THRESH       = 0.055;  // 细支流/末梢
const RIVER_BANK_THRESH         = 0.12;   // 河岸过渡带

// =============================================================================
// 树木与装饰物参数
// =============================================================================
const TREE_SCALE   = 0.003;   // 树密度掩码：波长 ~333
const POISSON_MIN_DIST = 3;   // 树之间最小间距（瓦片）

// =============================================================================
// 地貌定义
// =============================================================================
export const BIOMES = {
  OCEAN:    { id: 'ocean',    color: '#1a4a8e', label: '海洋',    treeProb: 0 },
  BEACH:    { id: 'beach',    color: '#d4c090', label: '沙滩',    treeProb: 0 },
  DESERT:   { id: 'desert',   color: '#e8d090', label: '沙漠',    treeProb: 0 },
  SAVANNA:  { id: 'savanna',  color: '#b4a848', label: '稀树草原', treeProb: 0.03 },
  PLAINS:   { id: 'plains',   color: '#6aaa40', label: '平原',    treeProb: 0.08 },
  FOREST:   { id: 'forest',   color: '#3d6a24', label: '森林',    treeProb: 0.40 },
  SWAMP:    { id: 'swamp',    color: '#4a5a30', label: '沼泽',    treeProb: 0.15 },
  TUNDRA:   { id: 'tundra',   color: '#8a9a80', label: '冻原',    treeProb: 0.02 },
  MOUNTAIN: { id: 'mountain', color: '#7a7a7a', label: '山地',    treeProb: 0.12 },
  RIVER:    { id: 'river',    color: '#2a6a9e', label: '河流',    treeProb: 0 },
  RIVERBANK:{ id: 'riverbank',color: '#8a9a50', label: '河岸',    treeProb: 0.04 },
};

// =============================================================================
// 色板
// =============================================================================
const COLOR_VARIANTS = {
  ocean:    ['#1a4a8e', '#163d7a', '#1e5298', '#184082'],
  beach:    ['#d4c090', '#dcc898', '#ccb888', '#d8c494'],
  desert:   ['#e8d090', '#e0c880', '#ecd898', '#e4cc8c'],
  savanna:  ['#b4a848', '#aca040', '#bcb050', '#b0ac4c'],
  plains:   ['#6aaa40', '#62a238', '#72b248', '#6ea844'],
  forest:   ['#3d6a24', '#35601e', '#45742a', '#3d6e28'],
  swamp:    ['#4a5a30', '#425228', '#526238', '#46562c'],
  tundra:   ['#8a9a80', '#829278', '#92a288', '#86967c'],
  mountain: ['#7a7a7a', '#727272', '#828282', '#767676'],
  river:    ['#1a60b0', '#1e68b8', '#1658a0', '#2270c0'],
  riverbank:['#8a9e58', '#829650', '#92a660', '#869a54'],
};

// ---- 河岸地形变体颜色（根据上游地貌） ----
const RIVERBANK_BIOME_COLORS = {
  desert:  ['#6a9a30', '#629028', '#72a238', '#66962c'],  // 沙漠绿洲：鲜绿
  savanna: ['#8aaa40', '#82a238', '#92b248', '#86a63c'],  // 稀树草原河岸
  plains:  ['#7aaa44', '#72a23c', '#82b24c', '#76a640'],  // 平原河岸
  forest:  ['#5a8a34', '#52822c', '#62923c', '#568630'],  // 森林河岸
  swamp:   ['#5a7a38', '#527230', '#628a40', '#567e34'],  // 沼泽河岸
  tundra:  ['#8a9a70', '#829268', '#92a278', '#86966c'],  // 冻原河岸
  mountain:['#8a8a6a', '#828262', '#929272', '#868e66'],  // 山地河岸
  beach:   ['#b4b870', '#acb068', '#bcc078', '#b0b46c'],  // 沙滩河岸
};

// 四季颜色变体
const SEASONAL_COLOR_VARIANTS = {
  spring: {
    plains:  ['#7ab84a', '#72b042', '#82c052', '#7ebc4e'],
    forest:  ['#4d7a30', '#457028', '#558a38', '#4d7e34'],
    savanna: ['#c4b858', '#bcb050', '#ccc060', '#c0bc5c'],
    swamp:   ['#5a6a40', '#526238', '#627248', '#56663c'],
    tundra:  ['#9aaa90', '#92a288', '#a2b298', '#96a68c'],
    mountain:['#8a8a82', '#82827a', '#92928a', '#86867e'],
  },
  summer: {},
  autumn: {
    plains:  ['#c4a840', '#bc9838', '#ccb848', '#c0ac44'],
    forest:  ['#8a4a20', '#7a4018', '#9a5a28', '#8e4e24'],
    savanna: ['#c89830', '#c09028', '#d0a038', '#c4942c'],
    swamp:   ['#6a4a28', '#624220', '#725a30', '#664e24'],
    tundra:  ['#a09080', '#988878', '#a89888', '#9c8c84'],
    desert:  ['#e0c870', '#d8c068', '#e8d078', '#dcc474'],
    mountain:['#8a7a6a', '#827262', '#928272', '#867e6e'],
  },
  winter: {
    plains:  ['#a0a080', '#989878', '#a8a888', '#9c9c84'],
    forest:  ['#6a5a40', '#625238', '#726248', '#665e44'],
    savanna: ['#a89870', '#a09068', '#b0a078', '#a4946c'],
    swamp:   ['#5a5a48', '#525240', '#626250', '#56564c'],
    tundra:  ['#c0c0d0', '#b8b8c8', '#c8c8d8', '#bcbcd4'],
    desert:  ['#c8c0a0', '#c0b898', '#d0c8a8', '#c4bca4'],
    mountain:['#c0c0d0', '#b8b8c8', '#c8c8d8', '#bcbcd4'],
    beach:   ['#c8c0b0', '#c0b8a8', '#d0c8b8', '#c4bcb4'],
  },
};

const SEASONAL_TREE_CROWNS = {
  spring: ['#4da830', '#5ab83a', '#3d9820', '#d090a0'],
  summer: ['#2d7a1e', '#3a8a2a', '#1e6a12', '#4a9a3a'],
  autumn: ['#d47820', '#c86018', '#e89030', '#b05010'],
  winter: ['#6a5a4a', '#7a6a5a', '#5a4a3a', '#8a7a6a'],
};

// =============================================================================
// 帧缓存
// =============================================================================
let frameCache = new Map();
let currentFrameSeed = null;

function cacheKey(x, y) { return `${x},${y}`; }

export function beginFrame(seed) {
  if (currentFrameSeed !== seed) {
    frameCache.clear();
    currentFrameSeed = seed;
  }
}

// =============================================================================
// 颜色混合工具（用于生物群系边界的平滑过渡）
// =============================================================================
function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.substring(0, 2), 16),
    g: parseInt(h.substring(2, 4), 16),
    b: parseInt(h.substring(4, 6), 16),
  };
}

function rgbToHex(r, g, b) {
  const toHex = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * 获取瓦片与邻居生物群系混合后的颜色
 * 在生物群系边界处，将自身颜色与邻居颜色按权重混合，形成自然过渡带
 * 利用 frameCache 高效查询邻居 biome
 */
function getBiomeBlendColor(seed, x, y, baseColor, season) {
  const myBiomeId = getBiome(seed, x, y).id;
  const neighbors = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
  ];

  let blendR = 0, blendG = 0, blendB = 0;
  let blendCount = 0;

  for (const [dx, dy] of neighbors) {
    const nBiome = getBiome(seed, x + dx, y + dy);
    if (nBiome.id === myBiomeId) continue;

    // 获取邻居代表色
    let nColor;
    const seasonVariants = season ? SEASONAL_COLOR_VARIANTS[season] : null;
    if (seasonVariants && seasonVariants[nBiome.id]) {
      const variants = seasonVariants[nBiome.id];
      nColor = variants[hashCoordinate(seed, x + dx, y + dy, 999) % variants.length];
    } else {
      const variants = COLOR_VARIANTS[nBiome.id];
      if (variants) {
        nColor = variants[hashCoordinate(seed, x + dx, y + dy, 999) % variants.length];
      } else {
        nColor = nBiome.color;
      }
    }

    const rgb = hexToRgb(nColor);
    blendR += rgb.r;
    blendG += rgb.g;
    blendB += rgb.b;
    blendCount++;
  }

  if (blendCount === 0) return baseColor;

  // 与邻居平均色混合 20%，形成柔和过渡
  blendR /= blendCount;
  blendG /= blendCount;
  blendB /= blendCount;
  const base = hexToRgb(baseColor);
  const t = 0.2;
  return rgbToHex(
    base.r + (blendR - base.r) * t,
    base.g + (blendG - base.g) * t,
    base.b + (blendB - base.b) * t,
  );
}

// =============================================================================
// 极低频大陆场（域扭曲 + 极低频）——集聚化参数
// =============================================================================
export function getContinentalness(seed, x, y) {
  return warpedFbm(seed, x, y, CONT_SCALE, NOISE_OCTAVES, WARP_SCALE, WARP_STR);
}

export function getTemperature(seed, x, y) {
  const latGradient = -y * 0.0008;
  const w = domainWarp(seed + 11111, x, y, WARP_SCALE * 1.5, WARP_STR * 0.5);
  const noise = fbm(seed + 11111, w.x * TEMP_SCALE, w.y * TEMP_SCALE, NOISE_OCTAVES, 2.0, 0.5);
  return latGradient + noise;
}

export function getHumidity(seed, x, y) {
  return warpedFbm(seed + 22222, x, y, MOIST_SCALE, NOISE_OCTAVES, WARP_SCALE * 1.2, WARP_STR * 0.6);
}

// =============================================================================
// 树枝状河流系统（多层噪声叠加产生主干+支流+细支流）
// 三层频率：主干极低频 → 大支流中频 → 细支流高频
// Math.min(各层) = 所有层的河流线并集，自然形成树枝状分叉
// =============================================================================
export function getRiverValue(seed, x, y) {
  const w = domainWarp(seed + 33333, x, y, RIVER_WARP_SCALE, RIVER_WARP_STR);

  // 主干：极低频，形成最长最连续的河流主干
  const trunk = Math.abs(fbm(seed + 33333, w.x * RIVER_TRUNK_SCALE, w.y * RIVER_TRUNK_SCALE, 4, 2.0, 0.5));

  // 一级支流：中频，从主干分出的大支流
  const branch1 = Math.abs(fbm(seed + 44444, w.x * RIVER_BRANCH1_SCALE, w.y * RIVER_BRANCH1_SCALE, 3, 2.2, 0.5));

  // 二级支流：高频，细小末梢支流
  const branch2 = Math.abs(fbm(seed + 55555, w.x * RIVER_BRANCH2_SCALE, w.y * RIVER_BRANCH2_SCALE, 3, 2.3, 0.5));

  // 取各层最小值 = 所有河流线的并集
  // 缩放系数使高频支流更细（需要更大的阈值放大才能达到相同宽度）
  return Math.min(trunk, branch1 * 1.4, branch2 * 2.2);
}

/**
 * 获取河流信息（宽度分级 + 上游地貌）
 * 返回 { isRiver, isBank, width, value, parentBiome }
 *   width: 0=非河流, 1=细支流, 2=中支流, 3=主干
 */
export function getRiverInfo(seed, x, y) {
  const val = getRiverValue(seed, x, y);
  if (val < RIVER_WIDE_THRESH) {
    return { isRiver: true, isBank: false, width: 3, value: val };
  }
  if (val < RIVER_MED_THRESH) {
    return { isRiver: true, isBank: false, width: 2, value: val };
  }
  if (val < RIVER_THRESH) {
    return { isRiver: true, isBank: false, width: 1, value: val };
  }
  if (val < RIVER_BANK_THRESH) {
    return { isRiver: false, isBank: true, width: 0, value: val };
  }
  return { isRiver: false, isBank: false, width: 0, value: val };
}

/**
 * 是否为河流中心
 */
export function isRiver(seed, x, y) {
  return getRiverValue(seed, x, y) < RIVER_THRESH;
}

/**
 * 是否为河岸过渡带
 */
export function isRiverBank(seed, x, y) {
  const val = getRiverValue(seed, x, y);
  return val >= RIVER_THRESH && val < RIVER_BANK_THRESH;
}

/**
 * 获取河岸对应的上游地貌（河流不存在时的地貌）
 * 用于渲染河岸的地形变体（如沙漠河流两岸 = 绿洲）
 */
export function getRiverbankParentBiome(seed, x, y) {
  const cont = getContinentalness(seed, x, y);
  const temp = getTemperature(seed, x, y);
  const moist = getHumidity(seed, x, y);

  if (cont < -0.12) return 'ocean';
  if (cont < 0.04) return 'beach';

  if (cont > 0.58) return 'mountain';
  if (temp < -0.35) return 'tundra';
  if (temp > 0.15 && moist < -0.18) return 'desert';
  if (temp > 0.0 && moist >= -0.18 && moist < -0.05) return 'savanna';
  if (moist > 0.25) return 'swamp';
  if (moist > 0.08) return 'forest';
  return 'plains';
}

/**
 * 检测坐标附近是否有河流（用于装饰物判定）
 */
export function isNearRiver(seed, x, y, radius = 3) {
  if (isRiver(seed, x, y) || isRiverBank(seed, x, y)) return true;
  for (let r = 1; r <= radius; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (Math.abs(dx) === r || Math.abs(dy) === r) {
          if (isRiver(seed, x + dx, y + dy)) return true;
        }
      }
    }
  }
  return false;
}

// =============================================================================
// 拼图块边缘（共享边缘曲线，保证相邻方块互相镶嵌）
// 相邻两个方块共享同一条边缘曲线，因此交界处完美贴合，形成复杂自然交界线
// 所有生物群系（含河流、河岸、海洋）统一使用异形拼图块边缘
// =============================================================================

/**
 * 生成一条边缘的偏移函数（返回 t∈[0,1] → 垂直偏移量，单位=瓦片）
 * 边缘由规范坐标 (cx, cy) 唯一确定，
 * 相邻两个方块都调用同一参数，故得到完全相同的曲线 → 互相镶嵌
 */
function edgeOffsetFn(seed, cx, cy) {
  const h1 = hashCoordinate(seed, cx, cy, 7000);
  const h2 = hashCoordinate(seed, cx, cy, 7001);
  const h3 = hashCoordinate(seed, cx, cy, 7002);
  const bumps = h1 % 3; // 0=单个瘤, 1=双波峰, 2=复合波动
  const sign = h2 % 2 === 0 ? 1 : -1;
  const amp = sign * (0.14 + (h3 % 100) / 100 * 0.22); // 0.14~0.36（可正可负）
  // 所有谐波在 t=0 和 t=1 处均为 0，保证曲线在方块角点精确汇合，实现无缝镶嵌
  return (t) => {
    if (bumps === 2) return amp * (Math.sin(Math.PI * t) * 0.5 + Math.sin(Math.PI * t * 3) * 0.5);
    if (bumps === 1) return amp * Math.sin(Math.PI * t * 2) * 0.8;
    return amp * Math.sin(Math.PI * t);
  };
}

/**
 * 生成方块的外轮廓点（局部坐标，相对方块左上角 0..ts，顺时针）
 * 每条边都与相邻方块共享同一条曲线，从不同方向采样得到同一组点
 * ts: 瓦片边长（像素）
 */
export function getTileOutline(seed, wx, wy, ts) {
  const N = 8; // 每条边采样点数
  const pts = [];
  const add = (x, y) => pts.push([x, y]);

  // 上边：规范 (wx, wy-1)，从左到右
  const topOff = edgeOffsetFn(seed, wx, wy - 1);
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    add(t * ts, topOff(t) * ts);
  }

  // 右边：规范 (wx, wy)，从上到下
  const rightOff = edgeOffsetFn(seed, wx, wy);
  for (let i = 1; i <= N; i++) {
    const t = i / N;
    add(ts + rightOff(t) * ts, t * ts);
  }

  // 下边：规范 (wx, wy)，从右到左
  const bottomOff = edgeOffsetFn(seed, wx, wy);
  for (let i = 1; i <= N; i++) {
    const t = 1 - i / N;
    add(t * ts, ts + bottomOff(t) * ts);
  }

  // 左边：规范 (wx-1, wy)，从下到上
  const leftOff = edgeOffsetFn(seed, wx - 1, wy);
  for (let i = 1; i <= N; i++) {
    const t = 1 - i / N;
    add(leftOff(t) * ts, t * ts);
  }

  return pts;
}

// =============================================================================
// 树密度掩码场（聚集-空旷的节奏感）
// =============================================================================
export function getTreeDensity(seed, x, y) {
  return fbm(seed + 44444, x * TREE_SCALE, y * TREE_SCALE, 3, 2.0, 0.5);
}

// =============================================================================
// 泊松盘采样近似
// =============================================================================
function poissonHash(seed, gx, gy) {
  const cellX = Math.floor(gx / POISSON_MIN_DIST);
  const cellY = Math.floor(gy / POISSON_MIN_DIST);
  const localX = ((gx % POISSON_MIN_DIST) + POISSON_MIN_DIST) % POISSON_MIN_DIST;
  const localY = ((gy % POISSON_MIN_DIST) + POISSON_MIN_DIST) % POISSON_MIN_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 111) % POISSON_MIN_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 222) % POISSON_MIN_DIST;
  return localX === candX && localY === candY;
}

// =============================================================================
// 地貌判定（纯函数）
// =============================================================================
export function getBiome(seed, x, y) {
  const key = cacheKey(x, y);
  if (frameCache.has(key)) return frameCache.get(key);

  // 河流优先判定（覆盖其他地貌）
  const riverInfo = getRiverInfo(seed, x, y);
  if (riverInfo.isRiver) {
    frameCache.set(key, BIOMES.RIVER);
    return BIOMES.RIVER;
  }
  if (riverInfo.isBank) {
    frameCache.set(key, BIOMES.RIVERBANK);
    return BIOMES.RIVERBANK;
  }

  const cont = getContinentalness(seed, x, y);
  const temp = getTemperature(seed, x, y);
  const moist = getHumidity(seed, x, y);

  let result;

  if (cont < -0.12) {
    result = BIOMES.OCEAN;
  } else if (cont < 0.04) {
    result = BIOMES.BEACH;
  } else {
    if (cont > 0.58) {
      result = BIOMES.MOUNTAIN;
    } else if (temp < -0.35) {
      result = BIOMES.TUNDRA;
    } else if (temp > 0.15 && moist < -0.18) {
      result = BIOMES.DESERT;
    } else if (temp > 0.0 && moist >= -0.18 && moist < -0.05) {
      result = BIOMES.SAVANNA;
    } else if (moist > 0.25) {
      result = BIOMES.SWAMP;
    } else if (moist > 0.08) {
      result = BIOMES.FOREST;
    } else {
      result = BIOMES.PLAINS;
    }
  }

  frameCache.set(key, result);
  return result;
}

// =============================================================================
// 树木生成（密度掩码 + 泊松盘采样）
// =============================================================================
export function canHaveTree(seed, x, y) {
  const biome = getBiome(seed, x, y);
  if (biome.treeProb <= 0) return false;

  const density = getTreeDensity(seed, x, y);
  if (density < 0.25) return false;
  const densityMult = density > 0.7 ? 1.6 : (density - 0.25) / 0.45;
  if (!poissonHash(seed, x, y)) return false;

  const h = hashCoordinate(seed, x, y, 777);
  return (h % 100) < (biome.treeProb * 100 * densityMult);
}

export function getTreeVariant(seed, x, y) {
  return hashCoordinate(seed, x, y, 888) % 4;
}

// 树木生长阶段：0=幼苗, 1=幼树, 2=成熟, 3=老树
export function getTreeGrowthStage(seed, x, y) {
  const h = hashCoordinate(seed, x, y, 889);
  const density = getTreeDensity(seed, x, y);
  // 密度高的区域更多成熟/老树，密度低的区域更多幼苗
  if (density > 0.7) {
    // 森林核心：成熟/老树为主
    return h % 10 < 3 ? 2 : 3;
  } else if (density > 0.5) {
    return h % 10 < 2 ? 0 : h % 10 < 5 ? 1 : 2;
  } else {
    // 边缘：更多幼苗/幼树
    return h % 10 < 4 ? 0 : h % 10 < 7 ? 1 : 2;
  }
}

// =============================================================================
// 瓦片颜色
// =============================================================================
export function getTileColor(seed, x, y) {
  const biome = getBiome(seed, x, y);
  // 河流和河岸保持原色，不与邻居混合（避免颜色污染水域）
  if (biome.id === 'river' || biome.id === 'ocean') return biome.color;
  const variants = COLOR_VARIANTS[biome.id];
  const baseColor = variants
    ? variants[hashCoordinate(seed, x, y, 999) % variants.length]
    : biome.color;
  return getBiomeBlendColor(seed, x, y, baseColor, null);
}

export function getSeasonalTileColor(seed, x, y, season) {
  const biome = getBiome(seed, x, y);
  const biomeId = biome.id;
  // 河流和海洋保持原色
  if (biomeId === 'river' || biomeId === 'ocean') return biome.color;

  const seasonVariants = SEASONAL_COLOR_VARIANTS[season];
  let baseColor;
  if (seasonVariants && seasonVariants[biomeId]) {
    const variants = seasonVariants[biomeId];
    baseColor = variants[hashCoordinate(seed, x, y, 999) % variants.length];
  } else {
    const variants = COLOR_VARIANTS[biomeId];
    baseColor = variants
      ? variants[hashCoordinate(seed, x, y, 999) % variants.length]
      : biome.color;
  }
  return getBiomeBlendColor(seed, x, y, baseColor, season);
}

export function getSeasonalTreeCrown(season, variant) {
  const crowns = SEASONAL_TREE_CROWNS[season] || SEASONAL_TREE_CROWNS.summer;
  return crowns[variant % crowns.length];
}

// =============================================================================
// 河岸颜色（根据上游地貌变化）
// =============================================================================
export function getRiverbankColor(seed, x, y) {
  const parentBiome = getRiverbankParentBiome(seed, x, y);
  const variants = RIVERBANK_BIOME_COLORS[parentBiome];
  if (variants) {
    const idx = hashCoordinate(seed, x, y, 1700) % variants.length;
    return variants[idx];
  }
  // 回退到默认河岸色
  const defaultVariants = COLOR_VARIANTS.riverbank;
  const idx = hashCoordinate(seed, x, y, 1700) % defaultVariants.length;
  return defaultVariants[idx];
}

// =============================================================================
// Voronoi 村庄系统
// =============================================================================
const VILLAGE_CELL = 64;

export function getVoronoiSite(seed, x, y) {
  const cellX = Math.floor(x / VILLAGE_CELL);
  const cellY = Math.floor(y / VILLAGE_CELL);

  let bestSite = null;
  let bestDist = Infinity;

  for (let dcx = -1; dcx <= 1; dcx++) {
    for (let dcy = -1; dcy <= 1; dcy++) {
      const ncX = cellX + dcx;
      const ncY = cellY + dcy;
      const siteX = ncX * VILLAGE_CELL + (hashCoordinate(seed, ncX, ncY, 111) % VILLAGE_CELL);
      const siteY = ncY * VILLAGE_CELL + (hashCoordinate(seed, ncX, ncY, 222) % VILLAGE_CELL);
      const dist = Math.hypot(x - siteX, y - siteY);
      if (dist < bestDist) {
        bestDist = dist;
        bestSite = { siteX, siteY, dist, cellX: ncX, cellY: ncY };
      }
    }
  }

  return bestSite;
}

export function isVillageSite(seed, cellX, cellY) {
  const siteX = cellX * VILLAGE_CELL + (hashCoordinate(seed, cellX, cellY, 111) % VILLAGE_CELL);
  const siteY = cellY * VILLAGE_CELL + (hashCoordinate(seed, cellX, cellY, 222) % VILLAGE_CELL);

  const biome = getBiome(seed, siteX, siteY);
  if (biome === BIOMES.OCEAN || biome === BIOMES.DESERT ||
      biome === BIOMES.TUNDRA || biome === BIOMES.MOUNTAIN ||
      biome === BIOMES.RIVER) return false;

  let nearRiver = false;
  for (let dx = -20; dx <= 20; dx += 4) {
    for (let dy = -20; dy <= 20; dy += 4) {
      if (isRiver(seed, siteX + dx, siteY + dy)) {
        nearRiver = true;
        break;
      }
    }
    if (nearRiver) break;
  }

  const roll = hashCoordinate(seed, cellX, cellY, 333) % 100;
  return nearRiver && roll < 30;
}

export function getVillageInfluence(seed, x, y) {
  const site = getVoronoiSite(seed, x, y);
  if (!site) return 0;
  if (!isVillageSite(seed, site.cellX, site.cellY)) return 0;
  const radius = 30;
  const influence = 1 - Math.min(1, site.dist / radius);
  return Math.max(0, influence);
}

// =============================================================================
// 装饰物判定
// =============================================================================

export function canHaveRock(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const rockBiomes = { desert: 0.06, mountain: 0.12, tundra: 0.05, beach: 0.03, savanna: 0.02 };
  const prob = rockBiomes[biome.id];
  if (!prob) return false;

  const ROCK_DIST = 5;
  const cellX = Math.floor(x / ROCK_DIST);
  const cellY = Math.floor(y / ROCK_DIST);
  const localX = ((x % ROCK_DIST) + ROCK_DIST) % ROCK_DIST;
  const localY = ((y % ROCK_DIST) + ROCK_DIST) % ROCK_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 333) % ROCK_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 444) % ROCK_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 555);
  return (h % 100) < (prob * 100);
}

export function canHaveCactus(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const cactusBiomes = { desert: 0.04, savanna: 0.01 };
  const prob = cactusBiomes[biome.id];
  if (!prob) return false;

  const CACTUS_DIST = 4;
  const cellX = Math.floor(x / CACTUS_DIST);
  const cellY = Math.floor(y / CACTUS_DIST);
  const localX = ((x % CACTUS_DIST) + CACTUS_DIST) % CACTUS_DIST;
  const localY = ((y % CACTUS_DIST) + CACTUS_DIST) % CACTUS_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 666) % CACTUS_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 777) % CACTUS_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 888);
  return (h % 100) < (prob * 100);
}

export function canHaveBush(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const bushBiomes = { savanna: 0.08, plains: 0.05, tundra: 0.03, forest: 0.04 };
  const prob = bushBiomes[biome.id];
  if (!prob) return false;
  if (canHaveTree(seed, x, y)) return false;

  const BUSH_DIST = 3;
  const cellX = Math.floor(x / BUSH_DIST);
  const cellY = Math.floor(y / BUSH_DIST);
  const localX = ((x % BUSH_DIST) + BUSH_DIST) % BUSH_DIST;
  const localY = ((y % BUSH_DIST) + BUSH_DIST) % BUSH_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 999) % BUSH_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 1111) % BUSH_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 1222);
  return (h % 100) < (prob * 100);
}

export function canHaveReed(seed, x, y) {
  const biome = getBiome(seed, x, y);
  if (biome.id !== 'swamp') return false;

  const REED_DIST = 2;
  const cellX = Math.floor(x / REED_DIST);
  const cellY = Math.floor(y / REED_DIST);
  const localX = ((x % REED_DIST) + REED_DIST) % REED_DIST;
  const localY = ((y % REED_DIST) + REED_DIST) % REED_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 1333) % REED_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 1444) % REED_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 1555);
  return (h % 100) < 40;
}

// 花卉：平原、稀树草原、河岸（春夏季更密集）
export function canHaveFlower(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const flowerBiomes = { plains: 0.12, savanna: 0.08, forest: 0.04, riverbank: 0.06, beach: 0.02 };
  const prob = flowerBiomes[biome.id];
  if (!prob) return false;
  if (canHaveTree(seed, x, y)) return false;

  const FLOWER_DIST = 2;
  const cellX = Math.floor(x / FLOWER_DIST);
  const cellY = Math.floor(y / FLOWER_DIST);
  const localX = ((x % FLOWER_DIST) + FLOWER_DIST) % FLOWER_DIST;
  const localY = ((y % FLOWER_DIST) + FLOWER_DIST) % FLOWER_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 2000) % FLOWER_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 2001) % FLOWER_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 2002);
  return (h % 100) < (prob * 100);
}

// 蘑菇：森林、沼泽（阴暗潮湿处）
export function canHaveMushroom(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const mushBiomes = { forest: 0.06, swamp: 0.08, riverbank: 0.03 };
  const prob = mushBiomes[biome.id];
  if (!prob) return false;
  if (canHaveTree(seed, x, y)) return false;

  const MUSH_DIST = 3;
  const cellX = Math.floor(x / MUSH_DIST);
  const cellY = Math.floor(y / MUSH_DIST);
  const localX = ((x % MUSH_DIST) + MUSH_DIST) % MUSH_DIST;
  const localY = ((y % MUSH_DIST) + MUSH_DIST) % MUSH_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 2100) % MUSH_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 2101) % MUSH_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 2102);
  return (h % 100) < (prob * 100);
}

// 蕨类：森林、沼泽（大型叶植物）
export function canHaveFern(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const fernBiomes = { forest: 0.10, swamp: 0.08, riverbank: 0.04, plains: 0.03 };
  const prob = fernBiomes[biome.id];
  if (!prob) return false;
  if (canHaveTree(seed, x, y)) return false;

  const FERN_DIST = 2;
  const cellX = Math.floor(x / FERN_DIST);
  const cellY = Math.floor(y / FERN_DIST);
  const localX = ((x % FERN_DIST) + FERN_DIST) % FERN_DIST;
  const localY = ((y % FERN_DIST) + FERN_DIST) % FERN_DIST;
  const candX = hashCoordinate(seed, cellX, cellY, 2200) % FERN_DIST;
  const candY = hashCoordinate(seed, cellX, cellY, 2201) % FERN_DIST;
  if (localX !== candX || localY !== candY) return false;

  const h = hashCoordinate(seed, x, y, 2202);
  return (h % 100) < (prob * 100);
}

// 获取花卉颜色变体（确定性）
export function getFlowerColor(seed, x, y) {
  const h = hashCoordinate(seed, x, y, 2300);
  const colors = ['#e04040', '#f0c020', '#e060c0', '#8040e0', '#f0f0f0', '#e08030'];
  return colors[h % colors.length];
}

export function getDecorationVariant(seed, x, y) {
  return hashCoordinate(seed, x, y, 1666) % 4;
}

// =============================================================================
// 动物群落中心
// =============================================================================
const ANIMAL_CLUSTER_SIZE = 32;

export function getAnimalClusterCenter(seed, x, y, salt) {
  const cx = Math.floor(x / ANIMAL_CLUSTER_SIZE);
  const cy = Math.floor(y / ANIMAL_CLUSTER_SIZE);
  const centerX = cx * ANIMAL_CLUSTER_SIZE + (hashCoordinate(seed, cx, cy, salt) % ANIMAL_CLUSTER_SIZE);
  const centerY = cy * ANIMAL_CLUSTER_SIZE + (hashCoordinate(seed, cx, cy, salt + 100) % ANIMAL_CLUSTER_SIZE);
  return { cx: centerX, cy: centerY, cellX: cx, cellY: cy };
}

export function getAnimalClusterStrength(seed, x, y, salt) {
  const center = getAnimalClusterCenter(seed, x, y, salt);
  const dist = Math.hypot(x - center.cx, y - center.cy);
  const radius = ANIMAL_CLUSTER_SIZE * 0.6;
  if (dist > radius) return 0;
  const t = dist / radius;
  return 1.0 - t * t * 0.8;
}