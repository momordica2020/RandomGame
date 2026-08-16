// =============================================================================
// 模块 5: EntityManager - 确定性实体相位推演
// 依赖: BiomeGen (getBiome, BIOMES), PRNG (hashCoordinate)
// 职责: 确定实体在各地的分布，以及实体在任意 Tick 的精确状态（位置、动画帧）
// =============================================================================

import { getBiome, BIOMES } from './biome-gen.js';
import { hashCoordinate } from './prng.js';

export const PERIOD = 300;        // 实体行为周期 (Ticks)
const EAT_DURATION = 200;  // 吃草阶段持续 Tick 数
const MOVE_DURATION = 100; // 移动阶段持续 Tick 数

// 实体类型（新增野猪、鸟、鱼）
export const ENTITY_TYPES = {
  RABBIT: { id: 'rabbit', color: '#d4a574', label: '兔子', size: 0.5,  diet: 'herbivore', legs: 4 },
  FOX:    { id: 'fox',    color: '#e07030', label: '狐狸', size: 0.55, diet: 'carnivore', legs: 4 },
  DEER:   { id: 'deer',   color: '#8b6914', label: '鹿',   size: 0.6,  diet: 'herbivore', legs: 4 },
  BOAR:   { id: 'boar',   color: '#5a4030', label: '野猪', size: 0.65, diet: 'omnivore',  legs: 4 },
  BIRD:   { id: 'bird',   color: '#4080c0', label: '鸟',   size: 0.35, diet: 'omnivore',  legs: 0, flies: true },
  FISH:   { id: 'fish',   color: '#60a0d0', label: '鱼',   size: 0.3,  diet: 'herbivore', legs: 0, swims: true },
};

// 实体类型选择表（按生物群系分布不同物种）
const BIOME_ENTITY_TYPES = {
  plains:    ['rabbit', 'deer', 'bird'],
  forest:    ['deer', 'fox', 'boar', 'bird'],
  savanna:   ['rabbit', 'boar', 'bird'],
  desert:    [],  // 沙漠无动物（地表）
  mountain:  ['bird'],
  beach:     ['bird', 'fish'],
  tundra:    ['bird'],
  swamp:     ['fish', 'bird'],
  ocean:     ['fish'],
  river:     ['fish'],
  riverbank: ['fish', 'bird', 'rabbit'],
};

// 4 个移动方向
const DIRS = [
  { dx: 1, dy: 0 },   // 右
  { dx: -1, dy: 0 },  // 左
  { dx: 0, dy: 1 },   // 下
  { dx: 0, dy: -1 },  // 上
];

// 生物群系密度系数（宏观不均匀分布的关键）
const BIOME_ENTITY_DENSITY = {
  plains:   0.35,  // 平原：动物密集
  forest:   0.28,  // 森林：略少
  savanna:  0.18,  // 稀树草原
  desert:   0.02,  // 沙漠：极少（仅偶尔路过）
  mountain: 0.04,  // 高山：极少
  beach:    0.10,  // 海滩：少量
  tundra:   0.08,  // 冻原
  swamp:    0.15,  // 沼泽
  ocean:    0.08,  // 海洋：鱼
  river:    0.12,  // 河流：鱼
  riverbank:0.10,  // 河岸
};

// 宏观密度区块大小（32 个 4x4 区块 = 128x128 格）
const MACRO_BLOCK = 8;

/**
 * 获取指定坐标是否有实体以及实体类型
 * 使用宏观噪声 + 生物群系密度系数，实现宏观不均匀分布
 * 鱼类可在水域生成，鸟类可在任何非沙漠生物群系生成
 */
export function getEntityAt(seed, x, y) {
  // 将世界划分为 4x4 的区块
  const chunkX = Math.floor(x / 4);
  const chunkY = Math.floor(y / 4);

  // 区块内偏移
  const localX = ((x % 4) + 4) % 4;
  const localY = ((y % 4) + 4) % 4;

  const biome = getBiome(seed, x, y);

  // 该生物群系可生成的物种列表
  const speciesList = BIOME_ENTITY_TYPES[biome.id];
  if (!speciesList || speciesList.length === 0) return null;

  // 大尺度噪声调制密度：MACRO_BLOCK × MACRO_BLOCK 个 4×4 区块构成一个宏观区域
  const macroX = Math.floor(chunkX / MACRO_BLOCK);
  const macroY = Math.floor(chunkY / MACRO_BLOCK);

  // 跨宏观区块边缘的平滑过渡（使用子区块在宏观区块内的相对位置做双线性混合）
  const subX = ((chunkX % MACRO_BLOCK) + MACRO_BLOCK) % MACRO_BLOCK;
  const subY = ((chunkY % MACRO_BLOCK) + MACRO_BLOCK) % MACRO_BLOCK;
  const tx = subX / MACRO_BLOCK;
  const ty = subY / MACRO_BLOCK;

  // 四个邻居宏观区块的噪声值
  const n00 = (hashCoordinate(seed, macroX,     macroY,     777) % 1000) / 1000;
  const n10 = (hashCoordinate(seed, macroX + 1, macroY,     777) % 1000) / 1000;
  const n01 = (hashCoordinate(seed, macroX,     macroY + 1, 777) % 1000) / 1000;
  const n11 = (hashCoordinate(seed, macroX + 1, macroY + 1, 777) % 1000) / 1000;

  // 双线性插值得到平滑的宏观密度噪声
  const smoothNoise = n00 * (1 - tx) * (1 - ty) + n10 * tx * (1 - ty) + n01 * (1 - tx) * ty + n11 * tx * ty;

  // 生物群系密度系数
  const biomeDensity = BIOME_ENTITY_DENSITY[biome.id] || 0.05;

  // 综合密度 = 宏观噪声 × 生物群系系数
  const density = smoothNoise * biomeDensity;

  // 确定性决定该区块是否有实体
  const roll = (hashCoordinate(seed, chunkX, chunkY, 111) % 1000) / 1000;
  if (roll >= density) return null;

  // 确定性决定实体在区块内的位置
  const entityLocalX = hashCoordinate(seed, chunkX, chunkY, 222) % 4;
  const entityLocalY = hashCoordinate(seed, chunkX, chunkY, 333) % 4;

  if (localX !== entityLocalX || localY !== entityLocalY) return null;

  // 确定性选择实体类型（基于该生物群系的物种列表）
  const typeIdx = hashCoordinate(seed, chunkX, chunkY, 444) % speciesList.length;
  const typeId = speciesList[typeIdx];
  const entityType = ENTITY_TYPES[typeId.toUpperCase()];

  if (!entityType) return null;

  // 生成实体唯一 ID
  const entityId = hashCoordinate(seed, chunkX, chunkY, 555);

  return { type: entityType, entityId, baseX: x, baseY: y };
}

/**
 * 检查指定坐标是否可通行
 * 陆地动物：不可入水域；鱼类：仅可在水域；鸟类：可飞越一切
 */
function isWalkable(seed, x, y, entityType) {
  const biome = getBiome(seed, x, y);
  const isWater = biome === BIOMES.OCEAN || biome === BIOMES.RIVER;

  if (entityType) {
    if (entityType.flies) return true;               // 鸟类可飞越一切
    if (entityType.swims) return isWater;             // 鱼类仅限水中
  }
  return !isWater; // 陆地动物不可入水
}

// ---- basePos 缓存 ----
// key: seed|entityId|cycle
// 随机游走是从 cycle=0 逐步推进的 O(cycle) 计算，大 tick 跳跃(如快进100年)时
// cycle 可达上万，若每帧对每个实体都重算会严重卡死，故按 (seed, entityId, cycle) 缓存。
const cycleBasePosCache = new Map();
const MAX_CYCLE_CACHE = 20000;

// 预热阶段开关：未缓存的实体回退到出生点，避免大 tick 跳跃时立即重算随机游走卡死
let deferUncachedBasePos = false;

export function setDeferUncachedBasePos(v) { deferUncachedBasePos = v; }

// 计算并缓存指定实体在指定周期的累积位置
function computeAndCacheBasePos(seed, entityId, spawnX, spawnY, cycle, entityType) {
  const key = `${seed}|${entityId}|${cycle}`;
  const cached = cycleBasePosCache.get(key);
  if (cached) return cached;

  let cx = spawnX;
  let cy = spawnY;
  for (let c = 0; c < cycle; c++) {
    const dirIdx = hashCoordinate(seed, entityId, c, 777) % 4;
    const dir = DIRS[dirIdx];
    const nx = cx + dir.dx;
    const ny = cy + dir.dy;
    if (isWalkable(seed, nx, ny, entityType)) {
      cx = nx;
      cy = ny;
    }
  }

  const pos = { x: cx, y: cy };
  if (cycleBasePosCache.size >= MAX_CYCLE_CACHE) {
    cycleBasePosCache.delete(cycleBasePosCache.keys().next().value);
  }
  cycleBasePosCache.set(key, pos);
  return pos;
}

/**
 * 获取实体在指定周期起始时的累积位置（带缓存）
 * 预热阶段且未缓存时返回出生点，避免卡死
 */
function getCycleBasePos(seed, entityId, spawnX, spawnY, cycle, entityType) {
  const key = `${seed}|${entityId}|${cycle}`;
  if (cycleBasePosCache.has(key)) return cycleBasePosCache.get(key);
  if (deferUncachedBasePos) return { x: spawnX, y: spawnY };
  return computeAndCacheBasePos(seed, entityId, spawnX, spawnY, cycle, entityType);
}

/**
 * 预热指定区域内所有实体在 tick 时刻的 basePos（大 tick 跳跃后调用）
 * 按预算逐块计算并写入缓存，返回是否还有剩余工作（用于时间片调度）
 * @param budget 单次调用最多累计的随机游走步数
 */
export function warmCycleBasePositions(seed, startX, startY, endX, endY, tick, budget) {
  let work = 0;
  for (let gy = startY; gy <= endY; gy++) {
    for (let gx = startX; gx <= endX; gx++) {
      const entity = getEntityAt(seed, gx, gy);
      if (!entity) continue;
      const offset = hashCoordinate(seed, entity.entityId, 0, 666) % PERIOD;
      const cycle = Math.floor((tick + offset) / PERIOD);
      computeAndCacheBasePos(seed, entity.entityId, entity.baseX, entity.baseY, cycle, entity.type);
      work += cycle;
      if (work >= budget) return true; // 预算用完，仍有剩余
    }
  }
  return false;
}

/**
 * 获取实体在当前 Tick 的精确状态
 * 纯函数: State = F(Seed, Entity_ID, Tick)
 * 实体跨周期累积位移，可以在世界中漫游
 */
export function getEntityState(seed, entityId, tick, spawnX, spawnY, entityType) {
  const offset = hashCoordinate(seed, entityId, 0, 666) % PERIOD;
  const personalTick = ((tick + offset) % PERIOD + PERIOD) % PERIOD;
  const personalCycle = Math.floor((tick + offset) / PERIOD);

  // 当前周期的起始位置（累积了所有历史移动）
  const basePos = getCycleBasePos(seed, entityId, spawnX, spawnY, personalCycle, entityType);

  // 根据食性决定行为阶段标签
  const diet = entityType ? entityType.diet : 'herbivore';
  const isCarnivore = diet === 'carnivore';
  // 鸟类和鱼类使用不同状态名
  const isBird = entityType && entityType.flies;
  const isFish = entityType && entityType.swims;

  if (personalTick < EAT_DURATION) {
    // 停留阶段：吃草/捕猎/觅食/游弋
    const chewFrame = personalTick % 10;
    let phase;
    if (isBird) phase = 'perching';      // 鸟栖息
    else if (isFish) phase = 'drifting';  // 鱼漂浮
    else if (isCarnivore) phase = 'hunting';
    else phase = 'eating';
    return {
      phase,
      x: basePos.x + 0.5,
      y: basePos.y + 0.5,
      frame: chewFrame,
      personalTick,
      gridX: basePos.x,
      gridY: basePos.y,
    };
  } else {
    // 移动阶段
    const moveTick = personalTick - EAT_DURATION;
    const moveProgress = moveTick / MOVE_DURATION; // 0 → 1

    // 本周期确定性方向
    const dirIdx = hashCoordinate(seed, entityId, personalCycle, 777) % 4;
    const dir = DIRS[dirIdx];

    const targetX = basePos.x + dir.dx;
    const targetY = basePos.y + dir.dy;

    if (isWalkable(seed, targetX, targetY, entityType)) {
      let phase = 'moving';
      if (isBird) phase = 'flying';
      else if (isFish) phase = 'swimming';
      return {
        phase,
        x: basePos.x + 0.5 + dir.dx * moveProgress,
        y: basePos.y + 0.5 + dir.dy * moveProgress,
        frame: Math.floor(moveProgress * 6) % 6,
        personalTick,
        dir,
        gridX: basePos.x,
        gridY: basePos.y,
      };
    } else {
      // 前方不可通行，原地动画
      return {
        phase: 'blocked',
        x: basePos.x + 0.5,
        y: basePos.y + 0.5,
        frame: moveTick % 6,
        personalTick,
        gridX: basePos.x,
        gridY: basePos.y,
      };
    }
  }
}