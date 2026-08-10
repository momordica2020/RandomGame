// =============================================================================
// 模块 10: Ecology - 环境演化与生态链网格自动机
// 依赖: BiomeGen (getBiome, BIOMES), PRNG (hashCoordinate), TimeManager
// 职责: 水流扩散、植被蔓延、野火传播、Lotka-Volterra 种群动力学
//       所有计算基于 (Seed, ecoX, ecoY, ecoTick) 确定性
// =============================================================================

import { getBiome, BIOMES } from './biome-gen.js';
import { hashCoordinate } from './prng.js';

// ---- 常量 ----
export const ECO_CELL_SIZE = 8;         // 每个生态格覆盖 8x8 世界瓦片
const ECO_TICK_INTERVAL = 100;          // 每 100 游戏 tick = 1 生态 tick
const CHECKPOINT_INTERVAL = 100;        // 每 100 生态 tick 存一个检查点
const LV_SUBSTEPS = 10;                 // Lotka-Volterra 每生态 tick 内的子步数
const MAX_CHECKPOINT_SEARCH = 10;       // 最多回溯 N 个检查点，防止大 tick 跳跃时卡死

// ---- Lotka-Volterra 参数 ----
const LV_PARAMS = {
  grassGrowth: 0.08,       // 草的生长率 r
  grassCapacity: 1.0,      // 草的环境容量 K
  rabbitGraze: 0.15,       // 兔子吃草率 c
  rabbitGrowth: 0.06,      // 兔子从草中增长率 a
  rabbitPredation: 0.04,   // 狼捕食兔子率 b
  rabbitDeath: 0.02,       // 兔子自然死亡率 d
  wolfGrowth: 0.03,        // 狼从捕食中增长率 e
  wolfDeath: 0.04,         // 狼自然死亡率 f
  diffusion: 0.02,         // 种群扩散率
};

// ---- 生物群系是否允许植被生长 ----
function canGrowVegetation(biomeId) {
  // 沙漠、水域不生长植被
  return biomeId !== 'desert' && biomeId !== 'ocean' && biomeId !== 'river';
}

// ---- 生物群系是否允许野火 ----
function canHaveFire(biomeId) {
  // 水域和沙漠不着火
  return biomeId !== 'ocean' && biomeId !== 'river' && biomeId !== 'desert' && biomeId !== 'beach';
}

// ---- 生态格初始状态（根据 biome 决定） ----
function getInitialEcology(biomeId) {
  switch (biomeId) {
    case 'ocean':    return { humidity: 1.0, vegetation: 0.0, vegType: 'none', rabbits: 0, wolves: 0 };
    case 'beach':    return { humidity: 0.6, vegetation: 0.1, vegType: 'grass', rabbits: 0.5, wolves: 0 };
    case 'desert':   return { humidity: 0.1, vegetation: 0.02, vegType: 'none', rabbits: 0.1, wolves: 0 };
    case 'savanna':  return { humidity: 0.35, vegetation: 0.4, vegType: 'grass', rabbits: 2.5, wolves: 0.4 };
    case 'plains':   return { humidity: 0.5, vegetation: 0.6, vegType: 'grass', rabbits: 2.0, wolves: 0.3 };
    case 'forest':   return { humidity: 0.7, vegetation: 0.9, vegType: 'forest', rabbits: 1.5, wolves: 0.8 };
    case 'swamp':    return { humidity: 0.85, vegetation: 0.7, vegType: 'grass', rabbits: 1.0, wolves: 0.3 };
    case 'tundra':   return { humidity: 0.4, vegetation: 0.2, vegType: 'grass', rabbits: 0.3, wolves: 0.1 };
    case 'mountain': return { humidity: 0.3, vegetation: 0.3, vegType: 'grass', rabbits: 0.5, wolves: 0.2 };
    case 'river':    return { humidity: 0.9, vegetation: 0.0, vegType: 'none', rabbits: 0, wolves: 0 };
    case 'riverbank':return { humidity: 0.65, vegetation: 0.5, vegType: 'grass', rabbits: 1.2, wolves: 0.2 };
    default:         return { humidity: 0.5, vegetation: 0.3, vegType: 'grass', rabbits: 1.0, wolves: 0.2 };
  }
}

// ---- 海拔（从 biome 推导） ----
function getElevation(biomeId) {
  switch (biomeId) {
    case 'ocean':    return 0;
    case 'beach':    return 1;
    case 'river':    return 1;
    case 'riverbank':return 2;
    case 'swamp':    return 2;
    case 'desert':   return 3;
    case 'savanna':  return 3;
    case 'plains':   return 4;
    case 'tundra':   return 4;
    case 'forest':   return 5;
    case 'mountain': return 8;
    default:         return 4;
  }
}

// ---- 检查点缓存 ----
// key: "seed|ecoX|ecoY|checkpointTick"
const checkpointCache = new Map();
const MAX_CHECKPOINT_CACHE = 5000;

function checkpointKey(seed, ecoX, ecoY, cpt) {
  return `${seed}|${ecoX}|${ecoY}|${cpt}`;
}

function getCheckpoint(seed, ecoX, ecoY, cpt) {
  return checkpointCache.get(checkpointKey(seed, ecoX, ecoY, cpt));
}

function setCheckpoint(seed, ecoX, ecoY, cpt, state) {
  if (checkpointCache.size >= MAX_CHECKPOINT_CACHE) {
    checkpointCache.delete(checkpointCache.keys().next().value);
  }
  checkpointCache.set(checkpointKey(seed, ecoX, ecoY, cpt), state);
}

// ---- 生态 tick 转换 ----
export function getEcoTick(gameTick) {
  return Math.floor(gameTick / ECO_TICK_INTERVAL);
}

// ---- 邻居偏移 ----
const NEIGHBORS = [
  [-1,-1], [0,-1], [1,-1],
  [-1, 0],          [1, 0],
  [-1, 1], [0, 1], [1, 1],
];
const NEIGHBORS_4 = [
  [0,-1], [-1,0], [1,0], [0,1],
];

// =============================================================================
// 核心：获取生态格状态（迭代版本，避免递归栈溢出）
// =============================================================================
export function getEcologyCell(seed, ecoX, ecoY, ecoTick) {
  if (ecoTick <= 0) {
    const biome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
    return { ...getInitialEcology(biome.id), fire: 0, fireAge: 0 };
  }

  // 找到目标检查点（最近的 CHECKPOINT_INTERVAL 倍数）
  const targetCpt = Math.floor(ecoTick / CHECKPOINT_INTERVAL) * CHECKPOINT_INTERVAL;

  // 检查目标检查点是否已缓存
  let state = getCheckpoint(seed, ecoX, ecoY, targetCpt);
  if (state) {
    if (ecoTick === targetCpt) return state;
    return simulateCell(seed, ecoX, ecoY, targetCpt, ecoTick, state);
  }

  // 迭代查找最近的已缓存检查点（限制搜索范围，防止大 tick 跳跃时卡死）
  let currentCpt = targetCpt;
  let currentState = null;
  let searchAttempts = 0;

  while (currentCpt > 0 && searchAttempts < MAX_CHECKPOINT_SEARCH) {
    currentState = getCheckpoint(seed, ecoX, ecoY, currentCpt);
    if (currentState) break;
    currentCpt -= CHECKPOINT_INTERVAL;
    searchAttempts++;
  }

  // 如果缓存太远或不存在，直接返回初始状态（避免模拟数百万步）
  if (!currentState) {
    const biome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
    return { ...getInitialEcology(biome.id), fire: 0, fireAge: 0 };
  }

  // 从当前检查点模拟到目标检查点，沿途缓存
  while (currentCpt < targetCpt) {
    const nextCpt = Math.min(currentCpt + CHECKPOINT_INTERVAL, targetCpt);
    currentState = simulateCell(seed, ecoX, ecoY, currentCpt, nextCpt, currentState);
    currentCpt = nextCpt;
    setCheckpoint(seed, ecoX, ecoY, currentCpt, currentState);
  }

  // 从目标检查点模拟到目标 ecoTick
  if (ecoTick === targetCpt) return currentState;
  return simulateCell(seed, ecoX, ecoY, targetCpt, ecoTick, currentState);
}

// =============================================================================
// 模拟单个生态格从 startTick 到 endTick
// =============================================================================
function simulateCell(seed, ecoX, ecoY, startTick, endTick, initialState) {
  let state = { ...initialState };
  const steps = endTick - startTick;

  for (let s = 0; s < steps; s++) {
    const currentTick = startTick + s + 1;
    state = stepEcology(seed, ecoX, ecoY, currentTick, state);
  }

  return state;
}

// =============================================================================
// 单步生态演化
// =============================================================================
function stepEcology(seed, ecoX, ecoY, ecoTick, state) {
  let { humidity, vegetation, vegType, rabbits, wolves, fire, fireAge } = state;

  // ---- 1. 水流与湿度扩散 ----
  humidity = stepHumidity(seed, ecoX, ecoY, ecoTick, humidity);

  // ---- 2. 野火 ----
  const fireResult = stepFire(seed, ecoX, ecoY, ecoTick, vegetation, vegType, fire, fireAge);
  fire = fireResult.fire;
  fireAge = fireResult.fireAge;

  // 火烧毁植被
  if (fire > 0) {
    vegetation = Math.max(0, vegetation - fire * 0.3);
    if (vegetation < 0.1) vegType = 'none';
  }

  // ---- 3. 植被生长与蔓延 ----
  const vegResult = stepVegetation(seed, ecoX, ecoY, ecoTick, vegetation, vegType, humidity, fire);
  vegetation = vegResult.vegetation;
  vegType = vegResult.vegType;

  // ---- 4. Lotka-Volterra 种群动力学 ----
  const popResult = stepPopulation(seed, ecoX, ecoY, ecoTick, vegetation, vegType, rabbits, wolves);
  rabbits = popResult.rabbits;
  wolves = popResult.wolves;

  return { humidity, vegetation, vegType, rabbits, wolves, fire, fireAge };
}

// =============================================================================
// 1. 水流与湿度
// =============================================================================
function stepHumidity(seed, ecoX, ecoY, ecoTick, currentHumidity) {
  const myBiome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
  const myElev = getElevation(myBiome.id);

  // 基础湿度：海洋最高，沙漠最低
  let baseHumidity;
  switch (myBiome.id) {
    case 'ocean': baseHumidity = 1.0; break;
    case 'river': baseHumidity = 0.95; break;
    case 'beach': baseHumidity = 0.7; break;
    case 'riverbank': baseHumidity = 0.68; break;
    case 'desert': baseHumidity = 0.1; break;
    case 'plains': baseHumidity = 0.5; break;
    case 'forest': baseHumidity = 0.65; break;
    case 'swamp': baseHumidity = 0.85; break;
    case 'mountain': baseHumidity = 0.35; break;
    default: baseHumidity = 0.5;
  }

  // 水流从高处流向低处：计算邻居流入
  let inflow = 0;
  let inflowCount = 0;
  for (const [dx, dy] of NEIGHBORS_4) {
    const nx = ecoX + dx;
    const ny = ecoY + dy;
    const nBiome = getBiome(seed, nx * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ny * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
    const nElev = getElevation(nBiome.id);

    if (nElev > myElev) {
      // 邻居海拔更高，水流向本格
      const nState = getEcologyCell(seed, nx, ny, ecoTick - 1);
      inflow += nState.humidity * 0.05; // 5% 的水流下
      inflowCount++;
    }
  }

  // 自己流向更低处
  let outflow = 0;
  for (const [dx, dy] of NEIGHBORS_4) {
    const nx = ecoX + dx;
    const ny = ecoY + dy;
    const nBiome = getBiome(seed, nx * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ny * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
    const nElev = getElevation(nBiome.id);

    if (nElev < myElev) {
      outflow += 0.05;
    }
  }

  // 新湿度 = 基础湿度 + 流入 - 流出，向基础湿度回归
  let target = baseHumidity + inflow - outflow * currentHumidity;
  target = Math.max(0, Math.min(1, target));

  // 平滑过渡
  const newHumidity = currentHumidity + (target - currentHumidity) * 0.1;

  return Math.max(0, Math.min(1, newHumidity));
}

// =============================================================================
// 2. 野火
// =============================================================================
function stepFire(seed, ecoX, ecoY, ecoTick, vegetation, vegType, fire, fireAge) {
  const myBiome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);

  // 水域和沙漠不能着火
  if (!canHaveFire(myBiome.id)) {
    return { fire: 0, fireAge: 0 };
  }

  // 雷击概率（基于确定性哈希）
  const lightningHash = hashCoordinate(seed, ecoX, ecoY, ecoTick);
  const lightningProb = (lightningHash % 1000) / 1000;

  // 雷击条件：植被 > 0.3, 湿度 < 0.6, 概率约 0.1%
  const lightningThreshold = 0.001;
  if (fire === 0 && vegetation > 0.3 && lightningProb < lightningThreshold) {
    // 雷击点火
    fire = 0.3 + (lightningHash % 70) / 100;
    fireAge = 0;
  }

  // 火势蔓延
  if (fire > 0) {
    fireAge++;

    // 从邻居接收火势
    let neighborFire = 0;
    const windDir = getWindDirection(seed, ecoX, ecoY, ecoTick);
    for (const [dx, dy] of NEIGHBORS) {
      const nx = ecoX + dx;
      const ny = ecoY + dy;
      const nState = getEcologyCell(seed, nx, ny, ecoTick - 1);

      if (nState.fire > 0) {
        let spreadChance = 0.25;
        // 顺风方向蔓延概率更高
        if (dx === windDir.dx && dy === windDir.dy) spreadChance = 0.6;
        if (dx === -windDir.dx && dy === -windDir.dy) spreadChance = 0.05;

        const spreadHash = hashCoordinate(seed, ecoX + nx, ecoY + ny, ecoTick);
        if ((spreadHash % 100) / 100 < spreadChance) {
          neighborFire = Math.max(neighborFire, nState.fire * 0.4);
        }
      }
    }

    if (neighborFire > 0 && fire === 0) {
      fire = neighborFire;
      fireAge = 0;
    }

    // 火势自然衰减
    if (vegetation < 0.05 || fireAge > 8) {
      fire = Math.max(0, fire - 0.3);
    }

    // 雨水灭火（高湿度环境自然灭火）
    if (myBiome.id === 'swamp') {
      fire = Math.max(0, fire - 0.2);
    }

    if (fire < 0.01) fire = 0;
  }

  return { fire, fireAge };
}

// 风向（确定性，每个生态 tick 变化）
function getWindDirection(seed, ecoX, ecoY, ecoTick) {
  const h = hashCoordinate(seed, ecoX, ecoY, ecoTick);
  const dirs = [
    { dx: 0, dy: -1 },  // 北
    { dx: 1, dy: -1 },  // 东北
    { dx: 1, dy: 0 },   // 东
    { dx: 1, dy: 1 },   // 东南
    { dx: 0, dy: 1 },   // 南
    { dx: -1, dy: 1 },  // 西南
    { dx: -1, dy: 0 },  // 西
    { dx: -1, dy: -1 }, // 西北
  ];
  return dirs[h % 8];
}

// =============================================================================
// 3. 植被生长与蔓延
// =============================================================================
function stepVegetation(seed, ecoX, ecoY, ecoTick, vegetation, vegType, humidity, fire) {
  const myBiome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);

  // 沙漠和水域不生长植被
  if (!canGrowVegetation(myBiome.id)) {
    return { vegetation: 0, vegType: 'none' };
  }

  if (vegType === 'none' && vegetation < 0.05) {
    // 裸地：检查邻居是否有植被可蔓延
    let spreadProb = 0;
    for (const [dx, dy] of NEIGHBORS) {
      const nx = ecoX + dx;
      const ny = ecoY + dy;
      const nState = getEcologyCell(seed, nx, ny, ecoTick - 1);
      if (nState.vegetation > 0.3) {
        spreadProb += 0.03;
      }
    }

    const spreadHash = hashCoordinate(seed, ecoX, ecoY, ecoTick);
    if ((spreadHash % 1000) / 1000 < spreadProb) {
      vegetation = 0.1;
      // 根据邻居决定植被类型
      let grassCount = 0, forestCount = 0;
      for (const [dx, dy] of NEIGHBORS) {
        const nState = getEcologyCell(seed, ecoX + dx, ecoY + dy, ecoTick - 1);
        if (nState.vegType === 'grass') grassCount++;
        if (nState.vegType === 'forest') forestCount++;
      }
      vegType = forestCount > grassCount ? 'forest' : 'grass';
    }
  }

  // 植被生长
  if (vegetation > 0 && fire === 0) {
    let growthRate = 0.01;

    // 湿度影响生长
    if (humidity > 0.6) growthRate = 0.02;
    if (humidity < 0.2) growthRate = 0.003;

    // 植被类型影响
    if (vegType === 'forest') growthRate *= 0.5;

    vegetation = Math.min(1.0, vegetation + growthRate);

    // 草地变森林（高植被 + 长时间）
    if (vegType === 'grass' && vegetation > 0.8) {
      const forestHash = hashCoordinate(seed, ecoX, ecoY, ecoTick + 999);
      if ((forestHash % 100) / 100 < 0.01) {
        vegType = 'forest';
      }
    }
  }

  // 火烧后恢复
  if (fire > 0 && vegetation < 0.05) {
    vegType = 'none';
  }

  return { vegetation, vegType };
}

// =============================================================================
// 4. Lotka-Volterra 种群动力学
// =============================================================================
function stepPopulation(seed, ecoX, ecoY, ecoTick, vegetation, vegType, rabbits, wolves) {
  const p = LV_PARAMS;

  // 用 Euler 法在生态 tick 内做子步积分
  let G = vegetation;  // 草密度
  let R = rabbits;     // 兔子数量
  let W = wolves;      // 狼数量

  const dt = 1.0 / LV_SUBSTEPS;

  for (let i = 0; i < LV_SUBSTEPS; i++) {
    // 草的生长 (logistic)
    const dG = p.grassGrowth * G * (1 - G / p.grassCapacity) - p.rabbitGraze * R * G;
    G = Math.max(0, Math.min(1, G + dG * dt));

    // 兔子: 增长 - 被狼捕食 - 自然死亡
    const dR = p.rabbitGrowth * R * G - p.rabbitPredation * R * W - p.rabbitDeath * R;
    R = Math.max(0, R + dR * dt);

    // 狼: 从捕食中增长 - 自然死亡
    const dW = p.wolfGrowth * R * W - p.wolfDeath * W;
    W = Math.max(0, W + dW * dt);
  }

  // 种群扩散：与邻居平均
  let neighborR = 0, neighborW = 0, neighborCount = 0;
  for (const [dx, dy] of NEIGHBORS_4) {
    const nx = ecoX + dx;
    const ny = ecoY + dy;
    const nState = getEcologyCell(seed, nx, ny, ecoTick - 1);
    neighborR += nState.rabbits;
    neighborW += nState.wolves;
    neighborCount++;
  }

  if (neighborCount > 0) {
    neighborR /= neighborCount;
    neighborW /= neighborCount;
    R = R + (neighborR - R) * p.diffusion;
    W = W + (neighborW - W) * p.diffusion;
  }

  return { rabbits: R, wolves: W };
}

// =============================================================================
// 批量获取可见区域的生态格状态（网格并行模拟，性能优化）
// =============================================================================
export function getEcologyRegion(seed, worldStartX, worldStartY, worldEndX, worldEndY, gameTick) {
  const ecoTick = getEcoTick(gameTick);
  const ecoStartX = Math.floor(worldStartX / ECO_CELL_SIZE);
  const ecoStartY = Math.floor(worldStartY / ECO_CELL_SIZE);
  const ecoEndX = Math.floor(worldEndX / ECO_CELL_SIZE);
  const ecoEndY = Math.floor(worldEndY / ECO_CELL_SIZE);

  const gridW = ecoEndX - ecoStartX + 1;
  const gridH = ecoEndY - ecoStartY + 1;

  // 初始化网格状态（eco tick 0）
  const grid = [];
  for (let gy = 0; gy < gridH; gy++) {
    grid[gy] = [];
    for (let gx = 0; gx < gridW; gx++) {
      const ex = ecoStartX + gx;
      const ey = ecoStartY + gy;
      const biome = getBiome(seed, ex * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ey * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
      grid[gy][gx] = { ...getInitialEcology(biome.id), fire: 0, fireAge: 0 };
    }
  }

  if (ecoTick <= 0) {
    return buildResult(ecoStartX, ecoStartY, gridW, gridH, grid);
  }

  // 找到最近的已缓存检查点（整个网格的）
  const targetCpt = Math.floor(ecoTick / CHECKPOINT_INTERVAL) * CHECKPOINT_INTERVAL;
  let currentCpt = 0;
  let currentGrid = grid;

  // 尝试从最近的缓存检查点恢复（限制搜索范围）
  let foundCpt = targetCpt;
  let searchAttempts = 0;
  while (foundCpt > 0 && searchAttempts < MAX_CHECKPOINT_SEARCH) {
    const cached = getCheckpoint(seed, ecoStartX, ecoStartY, foundCpt);
    if (cached && cached._grid) {
      currentGrid = cached._grid;
      currentCpt = foundCpt;
      break;
    }
    foundCpt -= CHECKPOINT_INTERVAL;
    searchAttempts++;
  }

  // 如果缓存太远或不存在，直接返回初始状态（避免模拟数百万步）
  if (currentCpt === 0) {
    return buildResult(ecoStartX, ecoStartY, gridW, gridH, grid);
  }

  // 模拟到目标检查点，沿途缓存
  while (currentCpt < targetCpt) {
    const nextCpt = Math.min(currentCpt + CHECKPOINT_INTERVAL, targetCpt);
    currentGrid = simulateGrid(seed, ecoStartX, ecoStartY, gridW, gridH, currentCpt, nextCpt, currentGrid);
    currentCpt = nextCpt;
    // 缓存整个网格
    setCheckpoint(seed, ecoStartX, ecoStartY, currentCpt, { _grid: currentGrid });
  }

  // 模拟到目标 ecoTick
  if (ecoTick > targetCpt) {
    currentGrid = simulateGrid(seed, ecoStartX, ecoStartY, gridW, gridH, targetCpt, ecoTick, currentGrid);
  }

  return buildResult(ecoStartX, ecoStartY, gridW, gridH, currentGrid);
}

function buildResult(ecoStartX, ecoStartY, gridW, gridH, grid) {
  const cells = [];
  for (let gy = 0; gy < gridH; gy++) {
    for (let gx = 0; gx < gridW; gx++) {
      cells.push({
        ecoX: ecoStartX + gx,
        ecoY: ecoStartY + gy,
        worldX: (ecoStartX + gx) * ECO_CELL_SIZE,
        worldY: (ecoStartY + gy) * ECO_CELL_SIZE,
        state: grid[gy][gx],
      });
    }
  }
  return cells;
}

// =============================================================================
// 网格并行模拟（所有格同时推进，避免邻居查询的递归爆炸）
// =============================================================================
function simulateGrid(seed, ecoStartX, ecoStartY, gridW, gridH, startTick, endTick, grid) {
  let current = grid.map(row => row.map(cell => ({ ...cell })));
  const steps = endTick - startTick;

  for (let s = 0; s < steps; s++) {
    const tick = startTick + s + 1;
    const next = [];

    for (let gy = 0; gy < gridH; gy++) {
      next[gy] = [];
      for (let gx = 0; gx < gridW; gx++) {
        const ex = ecoStartX + gx;
        const ey = ecoStartY + gy;
        const state = current[gy][gx];

        // 收集邻居状态（从当前步骤的网格中获取，不递归）
        const neighbors = {};
        for (const [dx, dy] of NEIGHBORS) {
          const ngx = gx + dx;
          const ngy = gy + dy;
          if (ngx >= 0 && ngx < gridW && ngy >= 0 && ngy < gridH) {
            neighbors[`${dx},${dy}`] = current[ngy][ngx];
          }
        }
        const neighbors4 = {};
        for (const [dx, dy] of NEIGHBORS_4) {
          const ngx = gx + dx;
          const ngy = gy + dy;
          if (ngx >= 0 && ngx < gridW && ngy >= 0 && ngy < gridH) {
            neighbors4[`${dx},${dy}`] = current[ngy][ngx];
          }
        }

        next[gy][gx] = stepEcologyGrid(seed, ex, ey, tick, state, neighbors, neighbors4);
      }
    }

    current = next;
  }

  return current;
}

// 网格版单步演化（使用预计算的邻居状态，避免递归查询）
function stepEcologyGrid(seed, ecoX, ecoY, ecoTick, state, neighbors, neighbors4) {
  let { humidity, vegetation, vegType, rabbits, wolves, fire, fireAge } = state;

  // 水流与湿度
  humidity = stepHumidityGrid(seed, ecoX, ecoY, ecoTick, humidity, neighbors4);

  // 野火
  const fireResult = stepFireGrid(seed, ecoX, ecoY, ecoTick, vegetation, vegType, fire, fireAge, neighbors);
  fire = fireResult.fire;
  fireAge = fireResult.fireAge;

  if (fire > 0) {
    vegetation = Math.max(0, vegetation - fire * 0.3);
    if (vegetation < 0.1) vegType = 'none';
  }

  // 植被生长与蔓延
  const vegResult = stepVegetationGrid(seed, ecoX, ecoY, ecoTick, vegetation, vegType, humidity, fire, neighbors);
  vegetation = vegResult.vegetation;
  vegType = vegResult.vegType;

  // Lotka-Volterra
  const popResult = stepPopulationGrid(seed, ecoX, ecoY, ecoTick, vegetation, vegType, rabbits, wolves, neighbors4);
  rabbits = popResult.rabbits;
  wolves = popResult.wolves;

  return { humidity, vegetation, vegType, rabbits, wolves, fire, fireAge };
}

function stepHumidityGrid(seed, ecoX, ecoY, ecoTick, currentHumidity, neighbors4) {
  const myBiome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
  const myElev = getElevation(myBiome.id);

  let baseHumidity;
  switch (myBiome.id) {
    case 'ocean': baseHumidity = 1.0; break;
    case 'river': baseHumidity = 0.95; break;
    case 'beach': baseHumidity = 0.7; break;
    case 'riverbank': baseHumidity = 0.68; break;
    case 'desert': baseHumidity = 0.1; break;
    case 'plains': baseHumidity = 0.5; break;
    case 'forest': baseHumidity = 0.65; break;
    case 'swamp': baseHumidity = 0.85; break;
    case 'mountain': baseHumidity = 0.35; break;
    default: baseHumidity = 0.5;
  }

  let inflow = 0;
  for (const [dx, dy] of NEIGHBORS_4) {
    const key = `${dx},${dy}`;
    const nState = neighbors4[key];
    if (!nState) continue;
    const nBiome = getBiome(seed, (ecoX + dx) * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, (ecoY + dy) * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
    const nElev = getElevation(nBiome.id);
    if (nElev > myElev) {
      inflow += nState.humidity * 0.05;
    }
  }

  let outflow = 0;
  for (const [dx, dy] of NEIGHBORS_4) {
    const nBiome = getBiome(seed, (ecoX + dx) * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, (ecoY + dy) * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);
    const nElev = getElevation(nBiome.id);
    if (nElev < myElev) outflow += 0.05;
  }

  let target = baseHumidity + inflow - outflow * currentHumidity;
  target = Math.max(0, Math.min(1, target));
  return Math.max(0, Math.min(1, currentHumidity + (target - currentHumidity) * 0.1));
}

function stepFireGrid(seed, ecoX, ecoY, ecoTick, vegetation, vegType, fire, fireAge, neighbors) {
  const myBiome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);

  // 水域和沙漠不能着火
  if (!canHaveFire(myBiome.id)) {
    return { fire: 0, fireAge: 0 };
  }

  const lightningHash = hashCoordinate(seed, ecoX, ecoY, ecoTick);
  const lightningProb = (lightningHash % 1000) / 1000;

  if (fire === 0 && vegetation > 0.3 && lightningProb < 0.001) {
    fire = 0.3 + (lightningHash % 70) / 100;
    fireAge = 0;
  }

  if (fire > 0) {
    fireAge++;
    let neighborFire = 0;
    const windDir = getWindDirection(seed, ecoX, ecoY, ecoTick);

    for (const [dx, dy] of NEIGHBORS) {
      const key = `${dx},${dy}`;
      const nState = neighbors[key];
      if (!nState || nState.fire <= 0) continue;

      let spreadChance = 0.25;
      if (dx === windDir.dx && dy === windDir.dy) spreadChance = 0.6;
      if (dx === -windDir.dx && dy === -windDir.dy) spreadChance = 0.05;

      const spreadHash = hashCoordinate(seed, ecoX + (ecoX + dx), ecoY + (ecoY + dy), ecoTick);
      if ((spreadHash % 100) / 100 < spreadChance) {
        neighborFire = Math.max(neighborFire, nState.fire * 0.4);
      }
    }

    if (neighborFire > 0 && fire === 0) { fire = neighborFire; fireAge = 0; }
    if (vegetation < 0.05 || fireAge > 8) fire = Math.max(0, fire - 0.3);

    // 雨水灭火（高湿度环境自然灭火）
    if (myBiome.id === 'swamp') fire = Math.max(0, fire - 0.2);
    if (fire < 0.01) fire = 0;
  }

  return { fire, fireAge };
}

function stepVegetationGrid(seed, ecoX, ecoY, ecoTick, vegetation, vegType, humidity, fire, neighbors) {
  const myBiome = getBiome(seed, ecoX * ECO_CELL_SIZE + ECO_CELL_SIZE / 2, ecoY * ECO_CELL_SIZE + ECO_CELL_SIZE / 2);

  // 沙漠和水域不生长植被
  if (!canGrowVegetation(myBiome.id)) {
    return { vegetation: 0, vegType: 'none' };
  }

  if (vegType === 'none' && vegetation < 0.05) {
    let spreadProb = 0;
    let grassCount = 0, forestCount = 0;
    for (const [dx, dy] of NEIGHBORS) {
      const key = `${dx},${dy}`;
      const nState = neighbors[key];
      if (!nState) continue;
      if (nState.vegetation > 0.3) spreadProb += 0.03;
      if (nState.vegType === 'grass') grassCount++;
      if (nState.vegType === 'forest') forestCount++;
    }

    const spreadHash = hashCoordinate(seed, ecoX, ecoY, ecoTick);
    if ((spreadHash % 1000) / 1000 < spreadProb) {
      vegetation = 0.1;
      vegType = forestCount > grassCount ? 'forest' : 'grass';
    }
  }

  if (vegetation > 0 && fire === 0) {
    let growthRate = 0.01;
    if (humidity > 0.6) growthRate = 0.02;
    if (humidity < 0.2) growthRate = 0.003;
    if (vegType === 'forest') growthRate *= 0.5;
    vegetation = Math.min(1.0, vegetation + growthRate);

    if (vegType === 'grass' && vegetation > 0.8) {
      const forestHash = hashCoordinate(seed, ecoX, ecoY, ecoTick + 999);
      if ((forestHash % 100) / 100 < 0.01) vegType = 'forest';
    }
  }

  if (fire > 0 && vegetation < 0.05) vegType = 'none';
  return { vegetation, vegType };
}

function stepPopulationGrid(seed, ecoX, ecoY, ecoTick, vegetation, vegType, rabbits, wolves, neighbors4) {
  const p = LV_PARAMS;
  let G = vegetation;
  let R = rabbits;
  let W = wolves;
  const dt = 1.0 / LV_SUBSTEPS;

  for (let i = 0; i < LV_SUBSTEPS; i++) {
    const dG = p.grassGrowth * G * (1 - G / p.grassCapacity) - p.rabbitGraze * R * G;
    G = Math.max(0, Math.min(1, G + dG * dt));
    const dR = p.rabbitGrowth * R * G - p.rabbitPredation * R * W - p.rabbitDeath * R;
    R = Math.max(0, R + dR * dt);
    const dW = p.wolfGrowth * R * W - p.wolfDeath * W;
    W = Math.max(0, W + dW * dt);
  }

  let neighborR = 0, neighborW = 0, neighborCount = 0;
  for (const [dx, dy] of NEIGHBORS_4) {
    const key = `${dx},${dy}`;
    const nState = neighbors4[key];
    if (!nState) continue;
    neighborR += nState.rabbits;
    neighborW += nState.wolves;
    neighborCount++;
  }

  if (neighborCount > 0) {
    neighborR /= neighborCount;
    neighborW /= neighborCount;
    R = R + (neighborR - R) * p.diffusion;
    W = W + (neighborW - W) * p.diffusion;
  }

  return { rabbits: R, wolves: W };
}

// ---- 清除缓存 ----
export function clearEcologyCache() {
  checkpointCache.clear();
}