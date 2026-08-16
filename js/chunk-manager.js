// =============================================================================
// 模块 4: ChunkManager - 16x16 Chunk 离屏预渲染 + 拼图块边缘 + 快速采样
// 依赖: BiomeGen (getTileColor, canHaveTree, getTreeVariant, etc.)
// 职责: 按 Chunk 批量生成地形到 OffscreenCanvas，拼图块边缘渲染，宏观视图快速采样
// =============================================================================

import { getTileColor, getSeasonalTileColor, getSeasonalTreeCrown, canHaveTree, getTreeVariant, getTreeGrowthStage, getBiome, BIOMES, canHaveRock, canHaveCactus, canHaveBush, canHaveReed, canHaveFlower, canHaveMushroom, canHaveFern, getFlowerColor, getDecorationVariant, getRiverInfo, isNearRiver, RIVER_THRESH, RIVER_MED_THRESH, getRiverbankColor, getRiverbankParentBiome, getTileOutline } from './biome-gen.js';
import { hashCoordinate } from './prng.js';

export const CHUNK_SIZE = 16;
export const BASE_TILE_SIZE = 32;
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
          buildChunkFromWorkerData(seed, cx, cy, season || worker._currentSeason, colors, biomeIds, treeFlags, dominantBiome, dominantColor);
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
  if (chunkCache.has(getChunkKey(seed, cx, cy, season))) return;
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

      if (biomeId === 'river') {
        drawRiverTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
      } else if (biomeId === 'riverbank') {
        drawRiverBankTileOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, season);
      } else {
        drawPuzzleTile(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy, colors[idx], season);
      }

      if (treeFlags[idx]) {
        drawTreeOnChunk(ctx, px, py, BASE_TILE_SIZE, getTreeVariant(seed, wx, wy), season, seed, wx, wy);
      }
      drawDecorationsOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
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

      if (biome.id === 'river') {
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
      drawDecorationsOnChunk(ctx, px, py, BASE_TILE_SIZE, seed, wx, wy);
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
  // 冬季落叶树缩小树冠（针叶树除外，variant 0 为针叶）
  const isConifer = variant === 0;
  const winterLeafLoss = season === 'winter' && !isConifer ? 0.5 : 1.0;

  const trunkW = ts * 0.12 * stageScale;
  const trunkH = ts * 0.35 * stageScale;
  // 风摆角度（确定性，基于坐标）
  const windAngle = (hashCoordinate(seed, wx, wy, 950) % 100 - 50) * 0.001;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(windAngle);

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

  const crownColors = season ? getSeasonalTreeCrown(season, variant) : ['#2d7a1e', '#3a8a2a', '#1e6a12', '#4a9a3a'];
  ctx.fillStyle = crownColors[variant % crownColors.length];
  const crownR = ts * 0.28 * stageScale * winterLeafLoss + variant * 0.01 * ts;

  if (stage === 0) {
    // 幼苗：仅小圆球，无树冠层次
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.3, crownR * 0.7, 0, Math.PI * 2);
    ctx.fill();
  } else if (stage === 1) {
    // 幼树：单层树冠
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.3, crownR, 0, Math.PI * 2);
    ctx.fill();
    // 高光
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath();
    ctx.arc(-crownR * 0.2, -trunkH * 0.3 - crownR * 0.2, crownR * 0.4, 0, Math.PI * 2);
    ctx.fill();
  } else if (stage === 2) {
    // 成熟：双层树冠
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.3, crownR, 0, Math.PI * 2);
    ctx.fill();
    // 第二层（偏移制造体积感）
    ctx.fillStyle = crownColors[(variant + 1) % crownColors.length];
    ctx.beginPath();
    ctx.arc(crownR * 0.2, -trunkH * 0.5, crownR * 0.7, 0, Math.PI * 2);
    ctx.fill();
    // 高光
    ctx.fillStyle = 'rgba(255,255,255,0.1)';
    ctx.beginPath();
    ctx.arc(-crownR * 0.25, -trunkH * 0.35 - crownR * 0.2, crownR * 0.45, 0, Math.PI * 2);
    ctx.fill();
  } else {
    // 老树：三层树冠 + 更大体型
    ctx.beginPath();
    ctx.arc(0, -trunkH * 0.25, crownR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = crownColors[(variant + 1) % crownColors.length];
    ctx.beginPath();
    ctx.arc(crownR * 0.25, -trunkH * 0.5, crownR * 0.75, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = crownColors[(variant + 2) % crownColors.length];
    ctx.beginPath();
    ctx.arc(-crownR * 0.2, -trunkH * 0.55, crownR * 0.6, 0, Math.PI * 2);
    ctx.fill();
    // 高光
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

// ---- 装饰物绘制 ----
function drawDecorationsOnChunk(ctx, px, py, ts, seed, wx, wy) {
  const variant = getDecorationVariant(seed, wx, wy);

  if (canHaveRock(seed, wx, wy)) {
    drawRock(ctx, px, py, ts, variant);
  } else if (canHaveCactus(seed, wx, wy)) {
    drawCactus(ctx, px, py, ts, variant);
  } else if (canHaveBush(seed, wx, wy)) {
    drawBush(ctx, px, py, ts, variant);
  } else if (canHaveReed(seed, wx, wy)) {
    drawReed(ctx, px, py, ts, variant);
  } else if (canHaveFlower(seed, wx, wy)) {
    drawFlower(ctx, px, py, ts, seed, wx, wy, variant);
  } else if (canHaveMushroom(seed, wx, wy)) {
    drawMushroom(ctx, px, py, ts, variant);
  } else if (canHaveFern(seed, wx, wy)) {
    drawFern(ctx, px, py, ts, variant);
  }
}

function drawRock(ctx, px, py, ts, variant) {
  const cx = px + ts / 2;
  const cy = py + ts * 0.65;
  const r = ts * (0.12 + variant * 0.02);
  const rockColors = ['#7a7a78', '#8a8a85', '#6e6e6c', '#92928e'];
  ctx.fillStyle = rockColors[variant % rockColors.length];
  ctx.beginPath();
  ctx.ellipse(cx, cy, r * 1.2, r * 0.8, variant * 0.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.beginPath();
  ctx.arc(cx - r * 0.2, cy - r * 0.3, r * 0.4, 0, Math.PI * 2);
  ctx.fill();
}

function drawCactus(ctx, px, py, ts, variant) {
  const cx = px + ts / 2;
  const baseY = py + ts * 0.7;
  const h = ts * (0.35 + variant * 0.06);
  const w = ts * 0.08;
  const colors = ['#4a7a3a', '#5a8a4a', '#3a6a2a', '#4a7a40'];
  ctx.fillStyle = colors[variant % colors.length];
  ctx.fillRect(cx - w / 2, baseY - h, w, h);
  ctx.fillRect(cx - w * 0.3, baseY - h * 0.7, w * 0.6, h * 0.3);
  ctx.fillRect(cx + w * 0.3, baseY - h * 0.55, w * 0.6, h * 0.25);
  ctx.beginPath();
  ctx.arc(cx, baseY - h, w / 2, Math.PI, 0);
  ctx.fill();
}

function drawBush(ctx, px, py, ts, variant) {
  const cx = px + ts / 2;
  const cy = py + ts * 0.6;
  const colors = ['#5a8a30', '#4a7a28', '#6a9a40', '#4a8030'];
  ctx.fillStyle = colors[variant % colors.length];
  const r = ts * (0.1 + variant * 0.015);
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx + r * 0.7, cy - r * 0.2, r * 0.7, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx - r * 0.6, cy - r * 0.1, r * 0.6, 0, Math.PI * 2);
  ctx.fill();
}

function drawReed(ctx, px, py, ts, variant) {
  const cx = px + ts / 2;
  const baseY = py + ts * 0.7;
  const colors = ['#5a7a3a', '#4a6a2a', '#6a8a4a', '#5a7a40'];
  ctx.strokeStyle = colors[variant % colors.length];
  ctx.lineWidth = ts * 0.04;
  const h = ts * (0.25 + variant * 0.05);
  for (let i = 0; i < 3; i++) {
    const offsetX = (i - 1) * ts * 0.08;
    const sway = variant * 0.3 + i * 0.15;
    ctx.beginPath();
    ctx.moveTo(cx + offsetX, baseY);
    ctx.quadraticCurveTo(cx + offsetX + sway * ts * 0.1, baseY - h * 0.5, cx + offsetX + sway * ts * 0.15, baseY - h);
    ctx.stroke();
    ctx.fillStyle = '#8a6a40';
    ctx.beginPath();
    ctx.ellipse(cx + offsetX + sway * ts * 0.15, baseY - h, ts * 0.03, ts * 0.06, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 花卉绘制 ----
function drawFlower(ctx, px, py, ts, seed, wx, wy, variant) {
  const cx = px + ts / 2;
  const cy = py + ts * 0.65;
  const color = getFlowerColor(seed, wx, wy);
  const stemH = ts * (0.15 + variant * 0.03);

  // 茎
  ctx.strokeStyle = '#4a8030';
  ctx.lineWidth = ts * 0.015;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.quadraticCurveTo(cx + variant * ts * 0.02, cy - stemH * 0.5, cx + variant * ts * 0.03, cy - stemH);
  ctx.stroke();

  // 叶片
  ctx.fillStyle = '#5a9038';
  ctx.beginPath();
  ctx.ellipse(cx - ts * 0.03, cy - stemH * 0.4, ts * 0.04, ts * 0.02, -0.5, 0, Math.PI * 2);
  ctx.fill();

  // 花瓣（4-6瓣）
  const petalCount = 4 + (variant % 3);
  const petalR = ts * 0.04;
  const fx = cx + variant * ts * 0.03;
  const fy = cy - stemH;
  ctx.fillStyle = color;
  for (let i = 0; i < petalCount; i++) {
    const angle = (i / petalCount) * Math.PI * 2;
    ctx.beginPath();
    ctx.ellipse(
      fx + Math.cos(angle) * petalR * 0.6,
      fy + Math.sin(angle) * petalR * 0.6,
      petalR * 0.5, petalR * 0.35,
      angle, 0, Math.PI * 2
    );
    ctx.fill();
  }

  // 花心
  ctx.fillStyle = '#f0e040';
  ctx.beginPath();
  ctx.arc(fx, fy, petalR * 0.3, 0, Math.PI * 2);
  ctx.fill();
}

// ---- 蘑菇绘制 ----
function drawMushroom(ctx, px, py, ts, variant) {
  const cx = px + ts / 2;
  const cy = py + ts * 0.65;
  const stemH = ts * (0.08 + variant * 0.02);
  const capR = ts * (0.06 + variant * 0.015);

  // 茎
  ctx.fillStyle = '#e8d8b8';
  ctx.fillRect(cx - capR * 0.3, cy - stemH, capR * 0.6, stemH);

  // 菌盖
  const capColors = ['#c04030', '#a03020', '#d05040', '#803020'];
  ctx.fillStyle = capColors[variant % capColors.length];
  ctx.beginPath();
  ctx.ellipse(cx, cy - stemH, capR, capR * 0.7, 0, Math.PI, 0);
  ctx.fill();

  // 白色斑点
  ctx.fillStyle = '#f0e8e0';
  const spotCount = 2 + (variant % 2);
  for (let i = 0; i < spotCount; i++) {
    const sx = cx + (hashCoordinate(i, variant, 0, 100) % 100 - 50) * capR * 0.01;
    const sy = cy - stemH - capR * 0.3 + (hashCoordinate(i, variant, 1, 100) % 100 - 50) * capR * 0.005;
    ctx.beginPath();
    ctx.arc(sx, sy, capR * 0.15, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 蕨类绘制 ----
function drawFern(ctx, px, py, ts, variant) {
  const cx = px + ts / 2;
  const baseY = py + ts * 0.7;
  const colors = ['#3a7a2a', '#2a6a1a', '#4a8a3a', '#3a7020'];
  ctx.strokeStyle = colors[variant % colors.length];
  ctx.lineWidth = ts * 0.025;

  // 蕨叶：3-4 条从基部呈扇形展开的曲线
  const frondCount = 3 + (variant % 2);
  for (let i = 0; i < frondCount; i++) {
    const angle = -Math.PI / 2 + (i - (frondCount - 1) / 2) * 0.5;
    const len = ts * (0.18 + variant * 0.02);
    const ex = cx + Math.cos(angle) * len;
    const ey = baseY + Math.sin(angle) * len;

    ctx.beginPath();
    ctx.moveTo(cx, baseY);
    ctx.quadraticCurveTo(
      cx + Math.cos(angle) * len * 0.5 + (i % 2 ? ts * 0.01 : -ts * 0.01),
      baseY + Math.sin(angle) * len * 0.5,
      ex, ey
    );
    ctx.stroke();

    // 小羽片
    ctx.fillStyle = colors[variant % colors.length];
    for (let j = 1; j < 4; j++) {
      const t = j / 4;
      const px2 = cx + (ex - cx) * t;
      const py2 = baseY + (ey - baseY) * t;
      const perpAngle = angle + Math.PI / 2;
      const leafLen = ts * 0.025 * (1 - t * 0.5);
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

export function clearCache() {
  chunkCache.clear();
  pendingCallbacks.clear();
}

export function destroyWorker() {
  if (worker) { worker.terminate(); worker = null; workerReady = false; }
}