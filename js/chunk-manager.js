// =============================================================================
// 模块 4: ChunkManager - 16x16 Chunk 离屏预渲染 + 拼图块边缘 + 快速采样
// 依赖: BiomeGen (getTileColor, canHaveTree, getTreeVariant, etc.)
// 职责: 按 Chunk 批量生成地形到 OffscreenCanvas，拼图块边缘渲染，宏观视图快速采样
// =============================================================================

import { getTileColor, getSeasonalTileColor, getSeasonalTreeCrown, canHaveTree, getTreeVariant, getTreeKind, getTreeGrowthStage, getBiome, BIOMES, getFlowerColor, getPlantClusterType, getPlantClusterDensity, getPlantClusterVariant, getPlantGrowthStage, getRiverInfo, isNearRiver, RIVER_THRESH, RIVER_MED_THRESH, getRiverbankColor, getRiverbankParentBiome, getTileOutline, getContinentalness } from './biome-gen.js';
import { hashCoordinate } from './prng.js';

export const CHUNK_SIZE = 16;
// 基础瓦片像素大小：提高到 40 后 Chunk 画布为 640×640，
// 微观缩放时下采样更充分、细节更清晰（绘制成本以路径数为主，不受分辨率影响）
export const BASE_TILE_SIZE = 40;
export const CHUNK_CANVAS_SIZE = CHUNK_SIZE * BASE_TILE_SIZE;

// 各地貌主导色
const DOMINANT_COLORS = {
  ocean: '#1a4a8e', beach: '#d4c090', desert: '#e8d090',
  savanna: '#b4a848', plains: '#6aaa40', forest: '#3d6a24',
  swamp: '#4a5a30', tundra: '#8a9a80', mountain: '#7a7a7a',
  river: '#1a60b0', riverbank: '#8a9e58',
};

// ---- 缓存 ----
const chunkCache = new Map();
const MAX_CACHE_SIZE = 1024;

// Worker 引用
let worker = null;
let workerReady = false;
const pendingCallbacks = new Map();

function getChunkKey(seed, cx, cy, season) { return `${seed}|${cx}|${cy}|${season || 'base'}`; }
function getCacheEntry(seed, cx, cy, season) { return chunkCache.get(getChunkKey(seed, cx, cy, season)); }

function setCacheEntry(seed, cx, cy, season, entry) {
  const key = getChunkKey(seed, cx, cy, season);
  if (chunkCache.size >= MAX_CACHE_SIZE) {
    chunkCache.delete(chunkCache.keys().next().value);
  }
  chunkCache.set(key, entry);
}

// ---- 构建队列（节流主线程绘制，避免缩放进入新区块时卡顿） ----
// Worker 只负责噪声/地貌计算，真正的画布绘制（256 块瓦片 + 树木 + 植物）仍在主线程。
// 若 Worker 结果一到就全部绘制，多 Chunk 同时落地会阻塞主线程导致明显卡顿。
// 因此所有待绘制数据先入队，由渲染循环每帧限量处理（渐进式铺满，平滑不卡）。
const buildQueue = [];
const inflightChunks = new Set(); // 已请求/已排队待绘制的 Chunk，避免重复请求
const MAX_BUILDS_PER_FRAME = 2;

function inflightKey(seed, cx, cy, season) {
  return `${seed}|${cx}|${cy}|${season || 'base'}`;
}

/** 该 Chunk 是否已有排队中的构建任务（未完成时不应重复请求） */
export function isChunkInflight(seed, cx, cy, season) {
  return inflightChunks.has(inflightKey(seed, cx, cy, season));
}

function enqueueBuild(item) {
  inflightChunks.add(inflightKey(item.seed, item.cx, item.cy, item.season));
  buildQueue.push(item);
}

/**
 * 每帧调用：限量处理构建队列（Worker 数据或同步生成），返回剩余队列长度
 * maxPerFrame 以内一次最多绘制的 Chunk 数，保证单帧主线程负载有界
 */
export function flushBuildQueue(maxPerFrame = MAX_BUILDS_PER_FRAME) {
  let n = 0;
  while (buildQueue.length > 0 && n < maxPerFrame) {
    const item = buildQueue.shift();
    n++;
    try {
      if (item.mode === 'sync') {
        doGenerateChunk(item.seed, item.cx, item.cy, item.season);
      } else {
        buildChunkFromWorkerData(item.seed, item.cx, item.cy, item.season,
          item.colors, item.biomeIds, item.treeFlags, item.dominantBiome, item.dominantColor);
      }
    } catch (err) {
      // 忽略单个 Chunk 的绘制异常，不阻断整体渲染
    }
    inflightChunks.delete(inflightKey(item.seed, item.cx, item.cy, item.season));
  }
  return buildQueue.length;
}

/**
 * 排队同步生成 Chunk（Worker 不可用或数据未入队时的兜底）
 * 已排队（inflight）或已有完整画布时跳过，避免重复生成
 */
export function queueSyncChunkBuild(seed, cx, cy, season) {
  if (inflightChunks.has(inflightKey(seed, cx, cy, season))) return;
  const cached = getCacheEntry(seed, cx, cy, season);
  if (cached && cached.canvas) return;
  enqueueBuild({ mode: 'sync', seed, cx, cy, season });
}

// ---- Worker ----
export function initWorker() {
  if (worker) return;
  try {
    worker = new Worker('js/worker.js', { type: 'module' });
    worker.onmessage = (e) => {
      const { type, cx, cy, season, colors, biomeIds, treeFlags, dominantBiome, dominantColor } = e.data;
      if (type === 'chunkReady') {
        const seed = worker._currentSeed;
        if (seed != null) {
          // 入队待绘制：由渲染循环限量绘制，避免多 Chunk 同时落地卡顿
          enqueueBuild({
            mode: 'worker',
            seed,
            cx, cy,
            season: season || worker._currentSeason,
            colors, biomeIds, treeFlags, dominantBiome, dominantColor,
          });
        }
        const key = `${cx},${cy}`;
        if (pendingCallbacks.has(key)) {
          for (const cb of pendingCallbacks.get(key)) cb({ cx, cy, dominantBiome, dominantColor });
          pendingCallbacks.delete(key);
        }
      }
    };
    workerReady = true;
  } catch (err) {
    console.warn('Worker 初始化失败:', err);
    worker = null;
    workerReady = false;
  }
}

export function requestChunkAsync(seed, cx, cy, season) {
  if (!worker || !workerReady) return Promise.resolve(null);
  // 标记为请求中（inflight），避免未绘制完成前被重复请求
  inflightChunks.add(inflightKey(seed, cx, cy, season));
  worker._currentSeed = seed;
  worker._currentSeason = season;
  return new Promise((resolve) => {
    const key = `${cx},${cy}`;
    if (!pendingCallbacks.has(key)) pendingCallbacks.set(key, []);
    pendingCallbacks.get(key).push(resolve);
    worker.postMessage({ type: 'computeChunk', seed, cx, cy, season });
  });
}

function buildChunkFromWorkerData(seed, cx, cy, season, colors, biomeIds, treeFlags, dominantBiome, dominantColor) {
  // 已有完整 Canvas 则跳过；仅主导色占位（canvas 为空）允许覆盖
  const existing = getCacheEntry(seed, cx, cy, season);
  if (existing && existing.canvas) return;
  const canvas = document.createElement('canvas');
  canvas.width = CHUNK_CANVAS_SIZE;
  canvas.height = CHUNK_CANVAS_SIZE;
  const ctx = canvas.getContext('2d');
  for (let ly = 0; ly < CHUNK_SIZE; ly++) {
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const idx = ly * CHUNK_SIZE + lx;
      const px = lx * BASE_TILE_SIZE;
      const py = ly * BASE_TILE_SIZE;
      const wx = cx * CHUNK_SIZE + lx;
      const wy = cy * CHUNK_SIZE + ly;
      const biomeId = biomeIds[idx];

      if (biomeId === 'ocean') {
        drawOceanTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
      } else if (biomeId === 'river') {
        drawRiverTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
      } else if (biomeId === 'riverbank') {
        drawRiverBankTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, season);
      } else {
        drawPuzzleTile(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, colors[idx], season);
      }

      if (treeFlags[idx]) {
        drawTreeOnChunk(ctx, px, py, BASE_TILE_SIZE, getTreeVariant(seed, wx, wy), season, seed, wx, wy);
      }
      drawDecorationsOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, biomeId);
    }
  }
  setCacheEntry(seed, cx, cy, season, { canvas, dominantBiome, dominantColor });
}

// ---- 同步 Chunk 生成 ----
export function generateChunk(seed, cx, cy, season) {
  const cached = getCacheEntry(seed, cx, cy, season);
  if (cached && cached.canvas) return cached.canvas;
  return doGenerateChunk(seed, cx, cy, season);
}

export function getChunkCanvas(seed, cx, cy, season) {
  const cached = getCacheEntry(seed, cx, cy, season);
  return cached ? cached.canvas : null;
}

function doGenerateChunk(seed, cx, cy, season) {
  const canvas = document.createElement('canvas');
  canvas.width = CHUNK_CANVAS_SIZE;
  canvas.height = CHUNK_CANVAS_SIZE;
  const ctx = canvas.getContext('2d');

  const startWX = cx * CHUNK_SIZE;
  const startWY = cy * CHUNK_SIZE;
  const biomeCount = {};

  for (let ly = 0; ly < CHUNK_SIZE; ly++) {
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const wx = startWX + lx;
      const wy = startWY + ly;
      const px = lx * BASE_TILE_SIZE;
      const py = ly * BASE_TILE_SIZE;

      const biome = getBiome(seed, wx, wy);
      biomeCount[biome.id] = (biomeCount[biome.id] || 0) + 1;

      if (biome.id === 'ocean') {
        drawOceanTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
      } else if (biome.id === 'river') {
        drawRiverTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
      } else if (biome.id === 'riverbank') {
        drawRiverBankTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, season);
      } else {
        const color = season ? getSeasonalTileColor(seed, wx, wy, season) : getTileColor(seed, wx, wy);
        drawPuzzleTile(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, color, season);
      }

      if (canHaveTree(seed, wx, wy)) {
        drawTreeOnChunk(ctx, px, py, BASE_TILE_SIZE, getTreeVariant(seed, wx, wy), season, seed, wx, wy);
      }
      drawDecorationsOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, biome.id);
    }
  }

  let dominantBiome = 'ocean';
  let maxCount = 0;
  for (const [id, count] of Object.entries(biomeCount)) {
    if (count > maxCount) { maxCount = count; dominantBiome = id; }
  }

  const entry = { canvas, dominantBiome, dominantColor: DOMINANT_COLORS[dominantBiome] || '#1a4a8e' };
  setCacheEntry(seed, cx, cy, season, entry);
  return canvas;
}

// ---- 快速主导色采样 ----
const SAMPLE_POINTS = [
  [4,4], [4,8], [4,12],
  [8,4], [8,8], [8,12],
  [12,4], [12,8], [12,12],
];

export function getChunkDominantColorFast(seed, cx, cy, season) {
  const cached = getCacheEntry(seed, cx, cy, season);
  if (cached) return cached.dominantColor;

  const startWX = cx * CHUNK_SIZE;
  const startWY = cy * CHUNK_SIZE;
  const biomeCount = {};
  let dominantBiome = 'ocean';

  for (const [lx, ly] of SAMPLE_POINTS) {
    const biome = getBiome(seed, startWX + lx, startWY + ly);
    biomeCount[biome.id] = (biomeCount[biome.id] || 0) + 1;
  }

  let maxCount = 0;
  for (const [id, count] of Object.entries(biomeCount)) {
    if (count > maxCount) { maxCount = count; dominantBiome = id; }
  }

  const color = DOMINANT_COLORS[dominantBiome] || '#1a4a8e';
  setCacheEntry(seed, cx, cy, season, { canvas: null, dominantBiome, dominantColor: color });
  return color;
}

export function getChunkDominantColor(seed, cx, cy, season) {
  return getChunkDominantColorFast(seed, cx, cy, season);
}

// =============================================================================
// 拼图块瓦片渲染（共享边缘曲线 + 地形集聚）
// 相邻方块共享同一条边缘曲线，交界处完美贴合，形成自然复杂的地貌边界
// =============================================================================

/**
 * 绘制拼图块瓦片：使用与相邻方块共享的边缘曲线构建多边形
 * 相邻方块采样同一组曲线点，交界处完美贴合，形成复杂自然交界线
 * 先填充整个方块作为底色（消除拼图块弯曲边缘外的黑色缝隙），再绘制异形多边形
 */
function drawPuzzleTile(ctx, px, py, ts, seed, wx, wy, baseColor, season) {
  // 先用底色填满整个方块，消除拼图曲线外的背景色透出
  ctx.fillStyle = baseColor;
  ctx.fillRect(px, py, ts, ts);

  // 再绘制异形拼图块多边形（覆盖在底色上，边缘曲线自然过渡到邻居）
  const pts = getTileOutline(seed, wx, wy, ts);
  ctx.fillStyle = baseColor;
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.fill();
}

// =============================================================================
// 树木绘制（含生长阶段 + 季节变化 + 风摆角度）
// =============================================================================
function drawTreeOnChunk(ctx, px, py, ts, variant, season, seed, wx, wy) {
  const cx = px + ts / 2;
  const cy = py + ts / 2;
  const stage = getTreeGrowthStage(seed, wx, wy);

  // 生长阶段缩放：幼苗0.4, 幼树0.65, 成熟1.0, 老树1.2
  const stageScale = [0.4, 0.65, 1.0, 1.2][stage];
  // 生物群系专属树形
  const kind = getTreeKind(seed, wx, wy);
  // 冬季落叶：针叶/棕榈常绿，阔叶与沼泽树落叶
  const winterLeafLoss = season === 'winter' && kind !== 'conifer' && kind !== 'palm' ? 0.5 : 1.0;
  // 风摆角度（确定性，基于坐标）
  const windAngle = (hashCoordinate(seed, wx, wy, 950) % 100 - 50) * 0.001;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(windAngle);

  const crownColors = season ? getSeasonalTreeCrown(season, variant) : ['#2d7a1e', '#3a8a2a', '#1e6a12', '#4a9a3a'];
  const crownColor = crownColors[variant % crownColors.length];
  const crownColor2 = crownColors[(variant + 1) % crownColors.length];

  switch (kind) {
    case 'conifer': drawConiferTree(ctx, ts, stage, stageScale, variant); break;
    case 'acacia':  drawAcaciaTree(ctx, ts, stage, stageScale, variant, crownColor); break;
    case 'palm':    drawPalmTree(ctx, ts, stage, stageScale, variant); break;
    case 'swamp':   drawSwampTree(ctx, ts, stage, stageScale, variant, crownColor, crownColor2, winterLeafLoss); break;
    default:        drawBroadleafTree(ctx, ts, stage, stageScale, variant, crownColor, crownColor2, winterLeafLoss);
  }

  ctx.restore();
}

// ---- 阔叶树：圆冠（平原/森林/河岸） ----
function drawBroadleafTree(ctx, ts, stage, stageScale, variant, crownColor, crownColor2, leafLoss) {
  const trunkW = ts * 0.12 * stageScale;
  const trunkH = ts * 0.35 * stageScale;

  // 树干
  ctx.fillStyle = stage >= 2 ? '#5c3a1e' : '#6a4a28';
  ctx.fillRect(-trunkW / 2, -trunkH * 0.2, trunkW, trunkH);

  // 老树树干纹理
  if (stage === 3) {
    ctx.strokeStyle = '#3a2810';
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(-trunkW * 0.3, -trunkH * 0.15);
    ctx.lineTo(-trunkW * 0.3, trunkH * 0.1);
    ctx.stroke();
  }

  const crownR = ts * 0.28 * stageScale * leafLoss + variant * 0.01 * ts;

  if (stage === 0) {
    // 幼苗：仅小圆球，无树冠层次
    ctx.fillStyle = crownColor;
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.3, crownR * 0.7, 0, Math.PI * 2);
    ctx.fill();
  } else if (stage === 1) {
    // 幼树：单层树冠
    ctx.fillStyle = crownColor;
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.3, crownR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath();
    ctx.arc(-crownR * 0.2, -trunkH * 0.3 - crownR * 0.2, crownR * 0.4, 0, Math.PI * 2);
    ctx.fill();
  } else if (stage === 2) {
    // 成熟：双层树冠
    ctx.fillStyle = crownColor;
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.3, crownR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = crownColor2;
    ctx.beginPath();
    ctx.arc(crownR * 0.2, -trunkH * 0.5, crownR * 0.7, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.1)';
    ctx.beginPath();
    ctx.arc(-crownR * 0.25, -trunkH * 0.35 - crownR * 0.2, crownR * 0.45, 0, Math.PI * 2);
    ctx.fill();
  } else {
    // 老树：三层树冠 + 更大体型
    ctx.fillStyle = crownColor;
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.25, crownR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = crownColor2;
    ctx.beginPath();
    ctx.arc(crownR * 0.25, -trunkH * 0.5, crownR * 0.75, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = crownColor;
    ctx.beginPath();
    ctx.arc(-crownR * 0.2, -trunkH * 0.55, crownR * 0.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.arc(-crownR * 0.3, -trunkH * 0.4, crownR * 0.5, 0, Math.PI * 2);
    ctx.fill();
    // 树洞（老树特征）
    ctx.fillStyle = '#2a1808';
    ctx.beginPath();
    ctx.ellipse(trunkW * 0.1, 0, trunkW * 0.15, trunkH * 0.08, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 针叶树：三角层叠塔冠（冻原/山地） ----
function drawConiferTree(ctx, ts, stage, stageScale, variant) {
  const trunkW = ts * 0.1 * stageScale;
  const trunkH = ts * 0.3 * stageScale;
  const greens = ['#1e5a2e', '#2a6a3a', '#175026', '#236032'];

  ctx.fillStyle = '#4a3018';
  ctx.fillRect(-trunkW / 2, -trunkH * 0.1, trunkW, trunkH);

  const h = ts * (0.7 + variant * 0.06) * stageScale;
  const baseW = ts * 0.34 * stageScale;
  const layers = stage === 0 ? 1 : stage === 1 ? 2 : 3;
  for (let i = 0; i < layers; i++) {
    const lh = h / layers;
    const lw = baseW * (1 - i * 0.22);
    const ly = -trunkH * 0.15 - i * lh * 0.72;
    ctx.fillStyle = greens[(variant + i) % greens.length];
    ctx.beginPath();
    ctx.moveTo(0, ly - lh);
    ctx.lineTo(lw / 2, ly);
    ctx.lineTo(-lw / 2, ly);
    ctx.closePath();
    ctx.fill();
  }

  // 雪凇高光（老树更明显）
  if (stage >= 2) {
    ctx.fillStyle = 'rgba(235,240,245,0.25)';
    ctx.beginPath();
    ctx.moveTo(0, -trunkH * 0.15 - h * 0.75);
    ctx.lineTo(baseW * 0.16, -trunkH * 0.15 - h * 0.4);
    ctx.lineTo(-baseW * 0.16, -trunkH * 0.15 - h * 0.4);
    ctx.closePath();
    ctx.fill();
  }
}

// ---- 金合欢：高瘦弯干 + 平顶伞冠（稀树草原） ----
function drawAcaciaTree(ctx, ts, stage, stageScale, variant, crownColor) {
  const trunkW = ts * 0.08 * stageScale;
  const trunkH = ts * (0.55 + variant * 0.06) * stageScale;

  // 高瘦微弯树干
  ctx.strokeStyle = stage >= 2 ? '#7a5a30' : '#8a6a40';
  ctx.lineWidth = trunkW;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(trunkW * 0.5, -trunkH * 0.5, trunkW * 0.2, -trunkH);
  ctx.stroke();

  // 平顶伞冠（宽扁椭圆）
  const crownR = ts * (0.3 + variant * 0.03) * stageScale;
  ctx.fillStyle = crownColor;
  ctx.beginPath();
  ctx.ellipse(trunkW * 0.2, -trunkH, crownR, crownR * 0.38, 0, 0, Math.PI * 2);
  ctx.fill();

  // 顶部高光
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.ellipse(trunkW * 0.2 - crownR * 0.2, -trunkH - crownR * 0.08, crownR * 0.5, crownR * 0.2, 0, 0, Math.PI * 2);
  ctx.fill();
}

// ---- 棕榈：弯曲树干 + 放射状羽叶 + 椰子（沙滩/绿洲） ----
function drawPalmTree(ctx, ts, stage, stageScale, variant) {
  const trunkW = ts * 0.09 * stageScale;
  const trunkH = ts * (0.5 + variant * 0.08) * stageScale;
  const topX = -ts * 0.12 * stageScale;
  const topY = -trunkH;

  // 弯曲树干
  ctx.strokeStyle = '#8a6a3a';
  ctx.lineWidth = trunkW;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(-trunkW, -trunkH * 0.6, topX, topY);
  ctx.stroke();

  // 树干节痕（成熟后可见）
  if (stage >= 2) {
    ctx.strokeStyle = 'rgba(60,40,15,0.5)';
    ctx.lineWidth = Math.max(0.5, ts * 0.012);
    for (let i = 1; i <= 3; i++) {
      const t = i / 4;
      const bx = -trunkW * (t * 1.2);
      const by = -trunkH * (t * 0.9);
      ctx.beginPath();
      ctx.moveTo(bx - trunkW * 0.4, by);
      ctx.lineTo(bx + trunkW * 0.4, by);
      ctx.stroke();
    }
  }

  // 放射状羽叶（带下垂弧度）
  const frondCount = stage === 0 ? 3 : 5 + (variant % 2);
  const leafColors = ['#3a7a2a', '#2a6a1a', '#4a8a3a', '#3a7020'];
  const frondLen = ts * (0.3 + variant * 0.03) * stageScale;
  for (let i = 0; i < frondCount; i++) {
    const angle = -Math.PI / 2 + (i - (frondCount - 1) / 2) * 0.42;
    const ex = topX + Math.cos(angle) * frondLen;
    const ey = topY + Math.sin(angle) * frondLen;
    ctx.strokeStyle = leafColors[(variant + i) % leafColors.length];
    ctx.lineWidth = Math.max(1, ts * 0.03 * stageScale);
    ctx.beginPath();
    ctx.moveTo(topX, topY);
    ctx.quadraticCurveTo(
      topX + Math.cos(angle) * frondLen * 0.5,
      topY + Math.sin(angle) * frondLen * 0.5 - frondLen * 0.3,
      ex, ey
    );
    ctx.stroke();
  }

  // 椰子（成熟期）
  if (stage >= 2) {
    ctx.fillStyle = '#6a4a20';
    ctx.beginPath();
    ctx.arc(topX, topY + ts * 0.02, ts * 0.045 * stageScale, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 沼泽树：板根 + 低垂树冠 + 气生根垂丝（沼泽） ----
function drawSwampTree(ctx, ts, stage, stageScale, variant, crownColor, crownColor2, leafLoss) {
  const trunkW = ts * 0.1 * stageScale;
  const trunkH = ts * 0.4 * stageScale;

  // 板根（沼泽树根系外露特征）
  ctx.fillStyle = '#3a2a18';
  ctx.beginPath();
  ctx.moveTo(-trunkW / 2, 0);
  ctx.lineTo(-trunkW * 1.4, trunkH * 0.15);
  ctx.lineTo(-trunkW / 2, trunkH * 0.35);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(trunkW / 2, 0);
  ctx.lineTo(trunkW * 1.4, trunkH * 0.15);
  ctx.lineTo(trunkW / 2, trunkH * 0.35);
  ctx.closePath();
  ctx.fill();

  // 树干
  ctx.fillStyle = stage >= 2 ? '#3a2a18' : '#4a3a24';
  ctx.fillRect(-trunkW / 2, -trunkH * 0.2, trunkW, trunkH);

  // 低垂树冠
  const crownR = ts * 0.3 * stageScale * leafLoss;
  ctx.fillStyle = crownColor;
  ctx.beginPath();
  ctx.arc(0, -trunkH * 0.35, crownR, 0, Math.PI * 2);
  ctx.fill();
  if (stage >= 2) {
    ctx.fillStyle = crownColor2;
    ctx.beginPath();
    ctx.arc(crownR * 0.25, -trunkH * 0.55, crownR * 0.7, 0, Math.PI * 2);
    ctx.fill();
  }

  // 气生根垂丝
  if (stage >= 1) {
    ctx.strokeStyle = 'rgba(110,120,70,0.8)';
    ctx.lineWidth = Math.max(0.5, ts * 0.012 * stageScale);
    const strandCount = 2 + (variant % 2);
    for (let i = 0; i < strandCount; i++) {
      const sx2 = -crownR * 0.6 + i * crownR * 0.6;
      ctx.beginPath();
      ctx.moveTo(sx2, -trunkH * 0.45);
      ctx.quadraticCurveTo(sx2 * 1.2, -trunkH * 0.1, sx2 * 1.3, trunkH * 0.1);
      ctx.stroke();
    }
  }
}

// =============================================================================
// 海洋瓦片渲染（深度着色 + 波浪白沫 + 浅海阳光闪烁）
// =============================================================================

/**
 * 绘制海洋瓦片：根据大陆度（深度）着色，叠加确定性波浪线与浅海闪光
 */
function drawOceanTileOnChunk(ctx, px, py, ts, seed, wx, wy) {
  // 深度：大陆度越低 = 越深。cont ∈ (-1, -0.12)，映射到 [0, 1]（浅）
  const cont = getContinentalness(seed, wx, wy);
  const depthT = Math.max(0, Math.min(1, (cont + 0.55) / 0.43));
  const r = Math.round(16 + 46 * depthT);
  const g = Math.round(52 + 66 * depthT);
  const b = Math.round(100 + 88 * depthT);
  const color = `rgb(${r},${g},${b})`;

  // 先用底色填满整个方块，消除拼图曲线外的背景色透出
  ctx.fillStyle = color;
  ctx.fillRect(px, py, ts, ts);

  // 异形拼图块多边形
  const pts = getTileOutline(seed, wx, wy, ts);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.fill();

  // 波浪纹理（裁剪到多边形内）
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.clip();

  const h = hashCoordinate(seed, wx, wy, 9500);

  // 波浪白沫线：浅海更多更亮
  const waveAlpha = 0.06 + 0.10 * depthT;
  const waveCount = depthT > 0.6 ? 2 : 1;
  ctx.strokeStyle = `rgba(255,255,255,${waveAlpha.toFixed(3)})`;
  ctx.lineWidth = Math.max(1, ts * 0.025);
  for (let i = 0; i < waveCount; i++) {
    const ry = py + ts * (0.22 + i * 0.34 + ((h >> (i * 3)) % 7) * 0.04);
    const offset = Math.sin(wx * 0.55 + wy * 0.35 + i * 2.1) * ts * 0.1;
    const len = ts * (0.5 + ((h >> (i * 5)) % 5) * 0.1);
    ctx.beginPath();
    ctx.moveTo(px + ts * 0.15 + offset, ry);
    ctx.quadraticCurveTo(px + ts * 0.35 + offset, ry - ts * 0.08, px + ts * 0.15 + len + offset, ry);
    ctx.stroke();
  }

  // 浅海阳光闪烁点
  if (depthT > 0.45 && (h % 5) === 0) {
    ctx.fillStyle = `rgba(255,255,255,${(0.10 + depthT * 0.15).toFixed(3)})`;
    const sx2 = px + ts * (0.2 + ((h >> 4) % 60) / 100);
    const sy2 = py + ts * (0.2 + ((h >> 8) % 60) / 100);
    ctx.beginPath();
    ctx.arc(sx2, sy2, Math.max(1, ts * 0.02), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// =============================================================================
// 河流瓦片渲染（三层宽度：主干/支流/细支流 + 水流纹理 + 异形拼图块）
// =============================================================================

/**
 * 绘制河流瓦片：根据宽度级别着色，使用异形拼图块多边形与四周统一
 * width 3=主干(最宽深蓝), 2=中支流, 1=细支流(最浅)
 */
function drawRiverTileOnChunk(ctx, px, py, ts, seed, wx, wy) {
  const info = getRiverInfo(seed, wx, wy);
  const t = info.value / RIVER_THRESH; // 0=最深, 1=河岸边缘

  // 根据宽度级别选择颜色深度
  let deepR, deepG, deepB, shalR, shalG, shalB;
  if (info.width >= 3) {
    // 主干：深蓝
    deepR = 10; deepG = 55; deepB = 140;
    shalR = 40; shalG = 110; shalB = 180;
  } else if (info.width >= 2) {
    // 中支流：中蓝
    deepR = 15; deepG = 70; deepB = 155;
    shalR = 50; shalG = 125; shalB = 190;
  } else {
    // 细支流：浅蓝
    deepR = 25; deepG = 90; deepB = 170;
    shalR = 60; shalG = 140; shalB = 200;
  }

  const r = Math.round(deepR + (shalR - deepR) * t);
  const g = Math.round(deepG + (shalG - deepG) * t);
  const b = Math.round(deepB + (shalB - deepB) * t);
  const color = `rgb(${r},${g},${b})`;

  // 先用底色填满整个方块，消除拼图曲线外的背景色透出
  ctx.fillStyle = color;
  ctx.fillRect(px, py, ts, ts);

  // 异形拼图块多边形
  const pts = getTileOutline(seed, wx, wy, ts);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.fill();

  // 水流纹理：波纹线（裁剪到多边形内）
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.clip();

  const rippleCount = info.width >= 3 ? 3 : info.width >= 2 ? 2 : 1;
  const rippleAlpha = 0.04 + (1 - t) * 0.06;
  ctx.strokeStyle = `rgba(255,255,255,${rippleAlpha.toFixed(3)})`;
  ctx.lineWidth = Math.max(1, ts * 0.02);
  for (let i = 0; i < rippleCount; i++) {
    const ry = py + ts * (0.2 + i * 0.3);
    const offset = Math.sin(wx * 0.7 + wy * 0.3 + i * 1.5) * ts * 0.08;
    ctx.beginPath();
    ctx.moveTo(px + offset, ry);
    ctx.lineTo(px + ts - offset, ry);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * 绘制河岸瓦片：根据上游地貌使用不同颜色（沙漠=绿洲, 平原=肥沃河岸, 等）
 * 使用异形拼图块多边形与四周统一
 */
function drawRiverBankTileOnChunk(ctx, px, py, ts, seed, wx, wy, season) {
  const color = getRiverbankColor(seed, wx, wy);

  // 先用底色填满整个方块，消除拼图曲线外的背景色透出
  ctx.fillStyle = color;
  ctx.fillRect(px, py, ts, ts);

  // 异形拼图块多边形
  const pts = getTileOutline(seed, wx, wy, ts);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.fill();

  // 河岸斑驳纹理（裁剪到多边形内）
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(px + pts[0][0], py + pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(px + pts[i][0], py + pts[i][1]);
  }
  ctx.closePath();
  ctx.clip();

  const h = hashCoordinate(seed, wx, wy, 1700);
  const parentBiome = getRiverbankParentBiome(seed, wx, wy);

  // 沙漠绿洲：更多植被斑点
  const pebbleCount = parentBiome === 'desert' ? 5 + (h % 3) : 3 + (h % 3);
  for (let i = 0; i < pebbleCount; i++) {
    const ppx = px + ts * (0.1 + (hashCoordinate(seed, wx + i, wy, 1701) % 80) / 100);
    const ppy = py + ts * (0.1 + (hashCoordinate(seed, wx, wy + i, 1702) % 80) / 100);
    const pr = ts * (0.02 + (hashCoordinate(seed, wx, wy, 1703 + i) % 3) * 0.015);

    // 沙漠绿洲用更鲜艳的绿色斑点
    const spotAlpha = parentBiome === 'desert' ? 0.35 : 0.2;
    ctx.fillStyle = parentBiome === 'desert'
      ? `rgba(80,160,50,${spotAlpha})`
      : `rgba(180,170,150,${spotAlpha})`;
    ctx.beginPath();
    ctx.arc(ppx, ppy, pr, 0, Math.PI * 2);
    ctx.fill();
  }

  // 沙漠绿洲：额外添加一些小草丛
  if (parentBiome === 'desert') {
    for (let i = 0; i < 3; i++) {
      const gx = px + ts * (0.2 + (hashCoordinate(seed, wx + i * 2, wy, 1800) % 60) / 100);
      const gy = py + ts * (0.2 + (hashCoordinate(seed, wx, wy + i * 2, 1801) % 60) / 100);
      ctx.fillStyle = 'rgba(90,170,60,0.3)';
      ctx.beginPath();
      ctx.arc(gx, gy, ts * 0.06, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

// ---- 装饰物绘制（植物簇驱动：同簇同种连片生长，随机偏移打破网格感） ----
// 每个瓦片根据密度决定画 0~3 簇植物，位置随机偏移避免居中排列的"种田"感
// 生长阶段由坐标哈希决定（静态视觉差异），信息面板由 tick 驱动动态阶段
// 先绘制地貌底层纹理（沙丘/水洼/沙粒/霜斑/碎石），再叠加植物簇
function drawDecorationsOnChunk(ctx, px, py, ts, seed, wx, wy, biomeId) {
  // ---- 地貌纹理（裁剪到拼图多边形内，避免跨地貌渗色） ----
  ctx.save();
  const clipPts = getTileOutline(seed, wx, wy, ts);
  ctx.beginPath();
  ctx.moveTo(px + clipPts[0][0], py + clipPts[0][1]);
  for (let i = 1; i < clipPts.length; i++) {
    ctx.lineTo(px + clipPts[i][0], py + clipPts[i][1]);
  }
  ctx.closePath();
  ctx.clip();

  switch (biomeId) {
    case 'desert':   drawDesertDunes(ctx, px, py, ts, seed, wx, wy); break;
    case 'swamp':    drawSwampPools(ctx, px, py, ts, seed, wx, wy); break;
    case 'beach':    drawBeachSpeckles(ctx, px, py, ts, seed, wx, wy); break;
    case 'tundra':   drawTundraFrost(ctx, px, py, ts, seed, wx, wy); break;
    case 'mountain': drawMountainScree(ctx, px, py, ts, seed, wx, wy); break;
  }
  ctx.restore();

  const cluster = getPlantClusterType(seed, wx, wy);
  if (!cluster) return;
  const density = getPlantClusterDensity(seed, wx, wy);
  if (density < 0.28) return;

  // 簇内统一形态编号
  const variant = getPlantClusterVariant(seed, wx, wy);
  // 视觉生长阶段：坐标哈希确定，不同位置植物呈现不同大小（自然参差）
  const visualStage = hashCoordinate(seed, wx, wy, 3100) % 4;

  // 根据密度决定画几簇：密度越高，簇数越多
  const extraClumps = density > 0.7 ? 2 : density > 0.5 ? 1 : 0;

  // 第一簇：随机偏移（打破网格中心对齐）
  const offX1 = ((hashCoordinate(seed, wx, wy, 4000) % 100) - 50) / 100 * ts * 0.35;
  const offY1 = ((hashCoordinate(seed, wx, wy, 4001) % 100) - 50) / 100 * ts * 0.25;
  drawPlantAt(ctx, px + ts / 2 + offX1, py + ts * 0.6 + offY1, ts, cluster, variant, visualStage, seed, wx, wy);

  // 额外簇：偏移更大，可能跨出瓦片边界
  for (let i = 0; i < extraClumps; i++) {
    const offX2 = ((hashCoordinate(seed, wx, wy, 4002 + i) % 140) - 70) / 100 * ts * 0.55;
    const offY2 = ((hashCoordinate(seed, wx, wy, 4003 + i) % 120) - 60) / 100 * ts * 0.4;
    // 额外簇的视觉阶段可略有不同（同一瓦片内的参差）
    const subStage = (visualStage + i + 1) % 4;
    drawPlantAt(ctx, px + ts / 2 + offX2, py + ts * 0.6 + offY2, ts, cluster, variant, subStage, seed, wx, wy);
  }
}

/**
 * 在指定坐标绘制单株植物
 * stage: 0=幼苗, 1=生长, 2=成熟, 3=凋零
 */
function drawPlantAt(ctx, cx, cy, ts, type, variant, stage, seed, wx, wy) {
  switch (type) {
    case 'rock':    drawRockAt(ctx, cx, cy, ts, variant, stage); break;
    case 'cactus':  drawCactusAt(ctx, cx, cy, ts, variant, stage); break;
    case 'bush':    drawBushAt(ctx, cx, cy, ts, variant, stage); break;
    case 'reed':    drawReedAt(ctx, cx, cy, ts, variant, stage); break;
    case 'flower':  drawFlowerAt(ctx, cx, cy, ts, seed, wx, wy, variant, stage); break;
    case 'mushroom':drawMushroomAt(ctx, cx, cy, ts, variant, stage); break;
    case 'fern':    drawFernAt(ctx, cx, cy, ts, variant, stage); break;
    case 'grass':   drawGrassAt(ctx, cx, cy, ts, variant, stage); break;
  }
}

// ---- 生长阶段缩放系数 ----
function stageScale(stage) {
  return [0.4, 0.7, 1.0, 0.85][stage];
}
function stageColorOffset(baseIdx, stage) {
  // 凋零时颜色偏黄褐
  if (stage === 3) return 2;
  // 幼苗时颜色偏浅
  if (stage === 0) return 1;
  return 0;
}

// ---- 岩石（天然形态，不同阶段体现大小差异） ----
function drawRockAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const r = ts * (0.22 + variant * 0.04) * ss;
  const rockColors = ['#7a7a78', '#8a8a85', '#6e6e6c', '#92928e'];
  ctx.fillStyle = rockColors[variant % rockColors.length];
  ctx.beginPath();
  ctx.ellipse(cx, cy, r * 1.3, r * 0.85, variant * 0.3, 0, Math.PI * 2);
  ctx.fill();
  if (stage < 2) return; // 幼苗/生长期只画轮廓
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.beginPath();
  ctx.arc(cx - r * 0.2, cy - r * 0.3, r * 0.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,0.08)';
  ctx.beginPath();
  ctx.arc(cx + r * 0.3, cy + r * 0.25, r * 0.3, 0, Math.PI * 2);
  ctx.fill();
  // 凋零时覆苔藓色
  if (stage === 3) {
    ctx.fillStyle = 'rgba(120,140,80,0.3)';
    ctx.beginPath();
    ctx.arc(cx + r * 0.1, cy - r * 0.2, r * 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 仙人掌（幼苗只有主干，成熟才有分支） ----
function drawCactusAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const baseH = ts * (0.6 + variant * 0.1);
  const h = baseH * ss;
  const w = ts * 0.14 * ss;
  const colors = ['#4a7a3a', '#5a8a4a', '#3a6a2a', '#4a7a40'];
  const colorIdx = (variant + stageColorOffset(variant, stage)) % colors.length;
  ctx.fillStyle = colors[colorIdx];
  // 主干
  roundRect(ctx, cx - w / 2, cy - h, w, h, w * 0.4);
  // 成熟/凋零才画分支
  if (stage >= 2) {
    roundRect(ctx, cx - w * 1.1, cy - h * 0.72, w * 0.7, h * 0.34, w * 0.3);
    roundRect(ctx, cx + w * 0.4, cy - h * 0.6, w * 0.7, h * 0.3, w * 0.3);
    // 圆头
    ctx.beginPath();
    ctx.arc(cx, cy - h, w / 2, Math.PI, 0);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx - w * 0.75, cy - h * 0.72, w * 0.35, Math.PI, 0);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + w * 0.75, cy - h * 0.6, w * 0.35, Math.PI, 0);
    ctx.fill();
  } else {
    // 幼苗/生长期：仅圆头
    ctx.beginPath();
    ctx.arc(cx, cy - h, w / 2, Math.PI, 0);
    ctx.fill();
  }
  // 刺（成熟期最密）
  if (stage >= 1) {
    ctx.strokeStyle = 'rgba(220,240,200,0.6)';
    ctx.lineWidth = Math.max(0.5, ts * 0.008 * ss);
    const spineCount = stage >= 2 ? 3 : 1;
    for (let i = 0; i < spineCount; i++) {
      const sy = cy - h * (0.25 + i * 0.25);
      ctx.beginPath();
      ctx.moveTo(cx - w / 2, sy);
      ctx.lineTo(cx - w / 2 - ts * 0.02 * ss, sy - ts * 0.015 * ss);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx + w / 2, sy);
      ctx.lineTo(cx + w / 2 + ts * 0.02 * ss, sy - ts * 0.015 * ss);
      ctx.stroke();
    }
  }
}

// ---- 灌木（幼苗单球，生长多球，成熟三球，凋零稀疏） ----
function drawBushAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const colors = ['#5a8a30', '#4a7a28', '#6a9a40', '#4a8030'];
  const colorIdx = (variant + stageColorOffset(variant, stage)) % colors.length;
  const r = ts * (0.24 + variant * 0.04) * ss;

  if (stage === 0) {
    // 幼苗：单球
    ctx.fillStyle = colors[colorIdx];
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.7, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.fillStyle = colors[colorIdx];
  // 主冠
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  if (stage >= 2) {
    ctx.beginPath();
    ctx.arc(cx + r * 0.75, cy - r * 0.25, r * 0.7, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx - r * 0.65, cy - r * 0.15, r * 0.62, 0, Math.PI * 2);
    ctx.fill();
  }
  // 高光
  if (stage >= 2) {
    ctx.fillStyle = 'rgba(255,255,255,0.1)';
    ctx.beginPath();
    ctx.arc(cx - r * 0.25, cy - r * 0.4, r * 0.3, 0, Math.PI * 2);
    ctx.fill();
  }
  // 凋零时加枯叶色
  if (stage === 3) {
    ctx.fillStyle = 'rgba(160,130,60,0.35)';
    ctx.beginPath();
    ctx.arc(cx + r * 0.15, cy + r * 0.15, r * 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 芦苇（幼苗少秆，成熟多秆+穗，凋零枯黄） ----
function drawReedAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const colors = ['#5a7a3a', '#4a6a2a', '#6a8a4a', '#5a7a40'];
  const dullColors = ['#8a9a50', '#7a8a40', '#9aaa60', '#8a9a48'];
  const colorSet = stage === 3 ? dullColors : colors;
  const colorIdx = variant % colorSet.length;
  ctx.strokeStyle = colorSet[colorIdx];
  ctx.lineWidth = ts * 0.05 * ss;
  const baseH = ts * (0.5 + variant * 0.08);
  const h = baseH * ss;
  const stalkCount = stage === 0 ? 1 : stage === 1 ? 2 : 3;
  for (let i = 0; i < stalkCount; i++) {
    const offsetX = (i - (stalkCount - 1) / 2) * ts * 0.12;
    const sway = variant * 0.3 + i * 0.15;
    ctx.beginPath();
    ctx.moveTo(cx + offsetX, cy);
    ctx.quadraticCurveTo(cx + offsetX + sway * ts * 0.1, cy - h * 0.5, cx + offsetX + sway * ts * 0.18, cy - h);
    ctx.stroke();
    // 芦苇穗（生长期以上才有）
    if (stage >= 1) {
      ctx.fillStyle = stage === 3 ? '#a09060' : '#a08048';
      ctx.beginPath();
      ctx.ellipse(cx + offsetX + sway * ts * 0.18, cy - h, ts * 0.04 * ss, ts * 0.09 * ss, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// ---- 花卉（幼苗仅茎叶，生长含苞，成熟盛开，凋零垂头） ----
function drawFlowerAt(ctx, cx, cy, ts, seed, wx, wy, variant, stage) {
  const ss = stageScale(stage);
  const color = getFlowerColor(seed, wx, wy);
  const baseStemH = ts * (0.3 + variant * 0.05);
  const stemH = baseStemH * ss;

  // 茎（凋零时弯曲更明显）
  const bend = stage === 3 ? variant * ts * 0.08 : variant * ts * 0.03;
  ctx.strokeStyle = stage === 3 ? '#8a7a40' : '#4a8030';
  ctx.lineWidth = ts * 0.025 * ss;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.quadraticCurveTo(cx + bend * 0.5, cy - stemH * 0.5, cx + bend, cy - stemH);
  ctx.stroke();

  // 叶片
  if (stage >= 1) {
    ctx.fillStyle = stage === 3 ? '#8a8040' : '#5a9038';
    ctx.beginPath();
    ctx.ellipse(cx - ts * 0.08 * ss, cy - stemH * 0.4, ts * 0.09 * ss, ts * 0.045 * ss, -0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(cx + ts * 0.06 * ss, cy - stemH * 0.55, ts * 0.075 * ss, ts * 0.038 * ss, 0.5, 0, Math.PI * 2);
    ctx.fill();
  }

  const fx = cx + bend;
  const fy = cy - stemH;

  if (stage === 0) {
    // 幼苗：仅闭合花苞
    ctx.fillStyle = stage === 3 ? '#c09070' : '#80b040';
    ctx.beginPath();
    ctx.ellipse(fx, fy, ts * 0.04 * ss, ts * 0.06 * ss, 0, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (stage === 1) {
    // 生长期：半开
    const petalR = ts * 0.06 * ss;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.7;
    for (let i = 0; i < 5; i++) {
      const angle = (i / 5) * Math.PI * 2;
      ctx.beginPath();
      ctx.ellipse(fx + Math.cos(angle) * petalR * 0.5, fy + Math.sin(angle) * petalR * 0.5,
        petalR * 0.45, petalR * 0.3, angle, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#f0e040';
    ctx.beginPath();
    ctx.arc(fx, fy, petalR * 0.3, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // 成熟/凋零：完全盛开
  const petalCount = 5 + (variant % 3);
  const petalR = ts * 0.085 * ss;
  ctx.fillStyle = stage === 3 ? fadeColor(color, 0.5) : color;
  for (let i = 0; i < petalCount; i++) {
    const angle = (i / petalCount) * Math.PI * 2;
    ctx.beginPath();
    ctx.ellipse(fx + Math.cos(angle) * petalR * 0.62, fy + Math.sin(angle) * petalR * 0.62,
      petalR * 0.55, petalR * 0.4, angle, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = stage === 3 ? '#c0a040' : '#f0e040';
  ctx.beginPath();
  ctx.arc(fx, fy, petalR * 0.34, 0, Math.PI * 2);
  ctx.fill();
}

// ---- 蘑菇（幼苗小帽，生长中帽，成熟大帽+斑点，凋零萎缩） ----
function drawMushroomAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const stemH = ts * (0.2 + variant * 0.04) * ss;
  const capR = ts * (0.14 + variant * 0.04) * ss;

  // 茎
  ctx.fillStyle = stage === 3 ? '#c8b898' : '#e8d8b8';
  ctx.fillRect(cx - capR * 0.32, cy - stemH, capR * 0.64, stemH);

  // 菌盖
  const capColors = ['#c04030', '#a03020', '#d05040', '#803020'];
  const dullColors = ['#a08060', '#907050', '#b09070', '#706040'];
  ctx.fillStyle = (stage === 3 ? dullColors : capColors)[variant % capColors.length];
  ctx.beginPath();
  ctx.ellipse(cx, cy - stemH, capR, capR * 0.72, 0, Math.PI, 0);
  ctx.fill();

  // 斑点（成熟期才有）
  if (stage >= 2) {
    ctx.fillStyle = stage === 3 ? '#d0c8b0' : '#f0e8e0';
    const spotCount = 2 + (variant % 2);
    for (let i = 0; i < spotCount; i++) {
      const sx = cx + (hashCoordinate(i, variant, 0, 100) % 100 - 50) * capR * 0.01;
      const sy = cy - stemH - capR * 0.3 + (hashCoordinate(i, variant, 1, 100) % 100 - 50) * capR * 0.006;
      ctx.beginPath();
      ctx.arc(sx, sy, capR * 0.15, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// ---- 蕨类（幼苗卷曲，生长展开，成熟羽叶丰满，凋零枯黄） ----
function drawFernAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const colors = ['#3a7a2a', '#2a6a1a', '#4a8a3a', '#3a7020'];
  const dullColors = ['#8a7a40', '#7a6a30', '#9a8a50', '#8a7040'];
  const colorSet = stage === 3 ? dullColors : colors;
  const colorIdx = variant % colorSet.length;
  ctx.strokeStyle = colorSet[colorIdx];
  ctx.lineWidth = ts * 0.03 * ss;

  if (stage === 0) {
    // 幼苗：卷曲的蕨尖
    const curlR = ts * 0.12 * ss;
    ctx.beginPath();
    ctx.arc(cx, cy - curlR, curlR, Math.PI * 1.5, Math.PI * 0.5, true);
    ctx.stroke();
    return;
  }

  const frondCount = stage === 1 ? 2 : 3 + (variant % 2);
  for (let i = 0; i < frondCount; i++) {
    const angle = -Math.PI / 2 + (i - (frondCount - 1) / 2) * 0.5;
    const len = ts * (0.42 + variant * 0.05) * ss;
    const ex = cx + Math.cos(angle) * len;
    const ey = cy + Math.sin(angle) * len;

    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.quadraticCurveTo(
      cx + Math.cos(angle) * len * 0.5 + (i % 2 ? ts * 0.015 * ss : -ts * 0.015 * ss),
      cy + Math.sin(angle) * len * 0.5,
      ex, ey
    );
    ctx.stroke();

    // 羽片（生长期稀疏，成熟期茂密）
    if (stage >= 2) {
      ctx.fillStyle = colorSet[colorIdx];
      const pinnaeCount = 4;
      for (let j = 1; j < pinnaeCount; j++) {
        const t = j / pinnaeCount;
        const px2 = cx + (ex - cx) * t;
        const py2 = cy + (ey - cy) * t;
        const perpAngle = angle + Math.PI / 2;
        const leafLen = ts * 0.055 * ss * (1 - t * 0.5);
        ctx.beginPath();
        ctx.ellipse(px2 + Math.cos(perpAngle) * leafLen, py2 + Math.sin(perpAngle) * leafLen,
          leafLen * 0.8, leafLen * 0.4, perpAngle, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(px2 - Math.cos(perpAngle) * leafLen, py2 - Math.sin(perpAngle) * leafLen,
          leafLen * 0.8, leafLen * 0.4, perpAngle, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

// ---- 草丛（幼苗稀疏，生长茂密，成熟抽穗，凋零枯黄） ----
function drawGrassAt(ctx, cx, cy, ts, variant, stage) {
  const ss = stageScale(stage);
  const colors = ['#5a8a30', '#4a7a28', '#6a9a40', '#4a8030'];
  const dullColors = ['#8a8a40', '#7a7a30', '#9a9a50', '#8a8040'];
  const colorSet = stage === 3 ? dullColors : colors;
  const colorIdx = variant % colorSet.length;
  ctx.strokeStyle = colorSet[colorIdx];
  ctx.lineWidth = Math.max(1, ts * 0.02 * ss);

  const bladeCount = stage === 0 ? 3 : stage === 1 ? 5 : 6 + (variant % 2);
  for (let i = 0; i < bladeCount; i++) {
    const spread = stage === 0 ? 0.18 : 0.28;
    const angle = -Math.PI / 2 + (i - (bladeCount - 1) / 2) * spread;
    const baseLen = ts * (0.32 + variant * 0.04);
    const len = baseLen * ss + ((hashCoordinate(i, variant, 2, 100) % 30) / 100) * ts * 0.08 * ss;
    const ex = cx + Math.cos(angle) * len;
    const ey = cy + Math.sin(angle) * len;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.quadraticCurveTo(cx + Math.cos(angle) * len * 0.5, cy + Math.sin(angle) * len * 0.5, ex, ey);
    ctx.stroke();
  }

  // 草尖小花（成熟期点缀）
  if (stage >= 2 && variant % 2 === 0) {
    ctx.fillStyle = stage === 3 ? '#c0a040' : '#e0d050';
    ctx.beginPath();
    ctx.arc(cx, cy - ts * 0.16 * ss, ts * 0.025 * ss, 0, Math.PI * 2);
    ctx.fill();
  }
}

// =============================================================================
// 地貌底层纹理（生物群系专属质感）
// =============================================================================

// 沙漠：沙丘波纹（明暗双线，背风面阴影 + 迎风面高光）
function drawDesertDunes(ctx, px, py, ts, seed, wx, wy) {
  const h = hashCoordinate(seed, wx, wy, 9600);
  if (h % 100 >= 78) return; // ~22% 瓦片有沙丘波纹
  const count = 1 + (h % 2);
  ctx.lineWidth = Math.max(1, ts * 0.02);
  for (let i = 0; i < count; i++) {
    const ry = py + ts * (0.25 + 0.5 * ((h >> (i * 4)) % 100) / 100);
    const off = ((h >> (i * 6)) % 40) / 100 * ts - ts * 0.2;
    const len = ts * (0.5 + ((h >> (i * 8)) % 30) / 100);
    // 阴影线（沙丘背风面）
    ctx.strokeStyle = 'rgba(150,120,55,0.28)';
    ctx.beginPath();
    ctx.moveTo(px + ts * 0.1 + off, ry + ts * 0.035);
    ctx.quadraticCurveTo(px + ts * 0.1 + off + len / 2, ry - ts * 0.05, px + ts * 0.1 + off + len, ry + ts * 0.015);
    ctx.stroke();
    // 高光线（沙丘脊）
    ctx.strokeStyle = 'rgba(255,250,220,0.35)';
    ctx.beginPath();
    ctx.moveTo(px + ts * 0.1 + off, ry);
    ctx.quadraticCurveTo(px + ts * 0.1 + off + len / 2, ry - ts * 0.08, px + ts * 0.1 + off + len, ry - ts * 0.02);
    ctx.stroke();
  }
}

// 沼泽：深浅不一的浅水洼（深色水斑 + 草缘描边）
function drawSwampPools(ctx, px, py, ts, seed, wx, wy) {
  const h = hashCoordinate(seed, wx, wy, 9700);
  if (h % 100 >= 32) return; // ~32% 瓦片有浅水洼
  const cx = px + ts * (0.25 + ((h >> 3) % 50) / 100);
  const cy = py + ts * (0.3 + ((h >> 7) % 40) / 100);
  const r = ts * (0.15 + ((h >> 11) % 20) / 100);
  ctx.fillStyle = 'rgba(28,48,38,0.55)';
  ctx.beginPath();
  ctx.ellipse(cx, cy, r, r * 0.65, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(130,170,105,0.4)';
  ctx.lineWidth = Math.max(0.5, ts * 0.015);
  ctx.beginPath();
  ctx.ellipse(cx, cy, r, r * 0.65, 0, 0, Math.PI * 2);
  ctx.stroke();
}

// 沙滩：深色沙粒与贝壳碎点
function drawBeachSpeckles(ctx, px, py, ts, seed, wx, wy) {
  const h = hashCoordinate(seed, wx, wy, 9800);
  const count = 2 + (h % 3);
  for (let i = 0; i < count; i++) {
    const sx = px + ts * (0.15 + ((hashCoordinate(seed, wx + i, wy, 9801) % 70) / 100));
    const sy = py + ts * (0.15 + ((hashCoordinate(seed, wx, wy + i, 9802) % 70) / 100));
    const sr = ts * (0.015 + ((h >> (i * 3)) % 3) * 0.01);
    ctx.fillStyle = 'rgba(140,118,76,0.4)';
    ctx.beginPath();
    ctx.arc(sx, sy, sr, 0, Math.PI * 2);
    ctx.fill();
  }
}

// 冻原：霜斑与地衣（冷灰白 + 苔绿斑块）
function drawTundraFrost(ctx, px, py, ts, seed, wx, wy) {
  const h = hashCoordinate(seed, wx, wy, 9900);
  if (h % 100 >= 58) return; // ~42% 瓦片有霜斑/地衣
  const cx = px + ts * (0.3 + ((h >> 4) % 40) / 100);
  const cy = py + ts * (0.3 + ((h >> 8) % 40) / 100);
  const r = ts * (0.1 + ((h >> 12) % 15) / 100);
  // 霜斑
  ctx.fillStyle = 'rgba(215,220,230,0.3)';
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  // 地衣（苔绿）
  ctx.fillStyle = 'rgba(150,160,120,0.35)';
  ctx.beginPath();
  ctx.arc(cx - r * 0.4, cy + r * 0.3, r * 0.5, 0, Math.PI * 2);
  ctx.fill();
}

// 山地：碎石堆与岩屑（深灰三角碎石）
function drawMountainScree(ctx, px, py, ts, seed, wx, wy) {
  const h = hashCoordinate(seed, wx, wy, 9950);
  if (h % 100 >= 48) return; // ~48% 瓦片有碎石
  const count = 2 + (h % 2);
  for (let i = 0; i < count; i++) {
    const sx = px + ts * (0.2 + ((hashCoordinate(seed, wx + i, wy, 9951) % 60) / 100));
    const sy = py + ts * (0.3 + ((hashCoordinate(seed, wx, wy + i, 9952) % 50) / 100));
    const sr = ts * (0.05 + ((h >> (i * 3)) % 10) / 100);
    ctx.fillStyle = 'rgba(88,88,94,0.45)';
    ctx.beginPath();
    ctx.moveTo(sx - sr, sy + sr * 0.6);
    ctx.lineTo(sx, sy - sr);
    ctx.lineTo(sx + sr, sy + sr * 0.6);
    ctx.closePath();
    ctx.fill();
  }
}

// ---- 工具：圆角矩形填充 ----
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
  ctx.fill();
}

// ---- 颜色褪色工具 ----
function fadeColor(hex, factor) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const nr = Math.round(r + (180 - r) * factor);
  const ng = Math.round(g + (160 - g) * factor);
  const nb = Math.round(b + (120 - b) * factor);
  return '#' + [nr, ng, nb].map(v => Math.min(255, v).toString(16).padStart(2, '0')).join('');
}

export function clearCache() {
  chunkCache.clear();
  pendingCallbacks.clear();
  buildQueue.length = 0;
  inflightChunks.clear();
}

export function destroyWorker() {
  if (worker) { worker.terminate(); worker = null; workerReady = false; }
}