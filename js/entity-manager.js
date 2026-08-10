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

// 实体类型
export const ENTITY_TYPES = {
  RABBIT: { id: 'rabbit', color: '#d4a574', label: '兔子', size: 0.5 },
  FOX:    { id: 'fox',    color: '#e07030', label: '狐狸', size: 0.55 },
  DEER:   { id: 'deer',   color: '#8b6914', label: '鹿',   size: 0.6 },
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
  desert:   0.06,  // 沙漠：稀少
  mountain: 0.04,  // 高山：极少
  beach:    0.10,  // 海滩：少量
  tundra:   0.08,  // 冻原
  swamp:    0.15,  // 沼泽
  ocean:    0,     // 海洋：无
  river:    0,     // 河流：水域无动物
  riverbank:0.06,  // 河岸：少量
};

// 宏观密度区块大小（32 个 4x4 区块 = 128x128 格）
const MACRO_BLOCK = 8;

/**
 * 获取指定坐标是否有实体以及实体类型
 * 使用宏观噪声 + 生物群系密度系数，实现宏观不均匀分布
 */
export function getEntityAt(seed, x, y) {
  // 将世界划分为 4x4 的区块
  const chunkX = Math.floor(x / 4);
  const chunkY = Math.floor(y / 4);

  // 区块内偏移
  const localX = ((x % 4) + 4) % 4;
  const localY = ((y % 4) + 4) % 4;

  // 实体不能在水域中
  const biome = getBiome(seed, x, y);
  if (biome === BIOMES.OCEAN || biome === BIOMES.RIVER) return null;

  // 大尺度噪声调制密度：MACRO_BLOCK × MACRO_BLOCK 个 4×4 区块构成一个宏观区域
  const macroX = Math.floor(chunkX / MACRO_BLOCK);
  const macroY = Math.floor(chunkY / MACRO_BLOCK);

  // 宏观噪声值 [0, 1)，决定该宏观区域的动物密度倍率
  const macroNoise = (hashCoordinate(seed, macroX, macroY, 777) % 1000) / 1000;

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

  // 综合密度 = 宏观噪声 × 生物群系系数（范围 0 ~ biomeDensity）
  const density = smoothNoise * biomeDensity;

  // 确定性决定该区块是否有实体
  const roll = (hashCoordinate(seed, chunkX, chunkY, 111) % 1000) / 1000;
  if (roll >= density) return null;

  // 确定性决定实体在区块内的位置
  const entityLocalX = hashCoordinate(seed, chunkX, chunkY, 222) % 4;
  const entityLocalY = hashCoordinate(seed, chunkX, chunkY, 333) % 4;

  if (localX !== entityLocalX || localY !== entityLocalY) return null;

  // 确定性选择实体类型
  const typeIdx = hashCoordinate(seed, chunkX, chunkY, 444) % 3;
  const types = [ENTITY_TYPES.RABBIT, ENTITY_TYPES.FOX, ENTITY_TYPES.DEER];
  const entityType = types[typeIdx];

  // 生成实体唯一 ID
  const entityId = hashCoordinate(seed, chunkX, chunkY, 555);

  return { type: entityType, entityId, baseX: x, baseY: y };
}

/**
 * 检查指定坐标是否可通行（非水域）
 */
function isWalkable(seed, x, y) {
  const biome = getBiome(seed, x, y);
  return biome !== BIOMES.OCEAN && biome !== BIOMES.RIVER;
}

/**
 * 计算实体在指定周期起始时的累积位置
 * 从出生点出发，对每个已完成周期累加移动方向
 */
function getCycleBasePos(seed, entityId, spawnX, spawnY, cycle) {
  let cx = spawnX;
  let cy = spawnY;
  for (let c = 0; c < cycle; c++) {
    const dirIdx = hashCoordinate(seed, entityId, c, 777) % 4;
    const dir = DIRS[dirIdx];
    const nx = cx + dir.dx;
    const ny = cy + dir.dy;
    if (isWalkable(seed, nx, ny)) {
      cx = nx;
      cy = ny;
    }
  }
  return { x: cx, y: cy };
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
  const basePos = getCycleBasePos(seed, entityId, spawnX, spawnY, personalCycle);

  // 狐狸是捕猎者，兔子/鹿是吃草者
  const isFox = entityType && entityType.id === 'fox';

  if (personalTick < EAT_DURATION) {
    // 吃草/捕猎状态：在当前周期起始位置原地停留
    const chewFrame = personalTick % 10;
    return {
      phase: isFox ? 'hunting' : 'eating',
      x: basePos.x + 0.5,
      y: basePos.y + 0.5,
      frame: chewFrame,
      personalTick,
      gridX: basePos.x,
      gridY: basePos.y,
    };
  } else {
    // 移动状态：从当前周期起始位置向本周期目标移动
    const moveTick = personalTick - EAT_DURATION;
    const moveProgress = moveTick / MOVE_DURATION; // 0 → 1

    // 本周期确定性方向
    const dirIdx = hashCoordinate(seed, entityId, personalCycle, 777) % 4;
    const dir = DIRS[dirIdx];

    const targetX = basePos.x + dir.dx;
    const targetY = basePos.y + dir.dy;

    if (isWalkable(seed, targetX, targetY)) {
      return {
        phase: 'moving',
        x: basePos.x + 0.5 + dir.dx * moveProgress,
        y: basePos.y + 0.5 + dir.dy * moveProgress,
        frame: Math.floor(moveProgress * 6) % 6,
        personalTick,
        dir,
        gridX: basePos.x,
        gridY: basePos.y,
      };
    } else {
      // 前方有水域，原地踏步动画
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