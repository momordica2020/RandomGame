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
// 拼图块边缘检测（根据邻居方块产生斜向轮廓变化）
// 每个 tile 的四个角根据邻居地貌决定是否切角
// 返回 4 个角的切角类型：0=无切角, 1=对角切, 2=小三角, 3=反向小三角
// =============================================================================

/**
 * 获取单个角的切角类型
 * 检查以该角为中心的 2x2 四个瓦片的地貌
 * diagDx, diagDy: 对角邻居的相对坐标 (-1 或 1)
 */
function getCornerCutType(seed, x, y, diagDx, diagDy) {
  const myBiome = getBiome(seed, x, y).id;
  // 跳过河流/河岸，用上游地貌替代（河流不应影响大陆边缘形状）
  const getEdgeBiome = (sx, sy) => {
    const b = getBiome(seed, sx, sy).id;
    if (b === 'river' || b === 'riverbank') return getRiverbankParentBiome(seed, sx, sy);
    return b;
  };

  const center = getEdgeBiome(x, y);
  const orth1 = getEdgeBiome(x + diagDx, y);           // 水平邻居
  const orth2 = getEdgeBiome(x, y + diagDy);           // 垂直邻居
  const diag = getEdgeBiome(x + diagDx, y + diagDy);   // 对角邻居

  // 统计与中心相同地貌的数量
  const same = [orth1, orth2, diag].filter(b => b === center).length;

  if (same === 3) return 0; // 全部相同，无切角

  // 用确定性哈希决定切角样式（避免所有边界看起来一样）
  const h = hashCoordinate(seed, x + diagDx * 100, y + diagDy * 100, 8000);
  const style = h % 3;

  if (same === 2) {
    // 对角邻居不同，两个正交邻居相同 → 对角切
    if (diag !== center) return 1; // 对角切（从中心向对角方向切掉）
    // 对角相同，一个正交不同 → 小切角
    return 2;
  }
  if (same === 1) {
    // 只有一个邻居相同 → 大块切角
    return 3;
  }
  // same === 0: 完全孤立 → 保留方块
  return 0;
}

/**
 * 获取瓦片的四个角切角类型 [TL, TR, BL, BR]
 * 0=无切角, 1=对角切, 2=小三角, 3=反向小三角
 */
export function getTileCorners(seed, x, y) {
  return [
    getCornerCutType(seed, x, y, -1, -1),  // TL
    getCornerCutType(seed, x, y, 1, -1),   // TR
    getCornerCutType(seed, x, y, -1, 1),   // BL
    getCornerCutType(seed, x, y, 1, 1),    // BR
  ];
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

// =============================================================================
// 瓦片颜色
// =============================================================================
export function getTileColor(seed, x, y) {
  const biome = getBiome(seed, x, y);
  const variants = COLOR_VARIANTS[biome.id];
  if (!variants) return biome.color;
  const idx = hashCoordinate(seed, x, y, 999) % variants.length;
  return variants[idx];
}

export function getSeasonalTileColor(seed, x, y, season) {
  const biome = getBiome(seed, x, y);
  const biomeId = biome.id;

  const seasonVariants = SEASONAL_COLOR_VARIANTS[season];
  if (seasonVariants && seasonVariants[biomeId]) {
    const variants = seasonVariants[biomeId];
    const idx = hashCoordinate(seed, x, y, 999) % variants.length;
    return variants[idx];
  }

  const variants = COLOR_VARIANTS[biomeId];
  if (!variants) return biome.color;
  const idx = hashCoordinate(seed, x, y, 999) % variants.length;
  return variants[idx];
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