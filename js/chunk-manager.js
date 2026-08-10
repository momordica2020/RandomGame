// =============================================================================
// 模块 4: ChunkManager - 16x16 Chunk 离屏预渲染 + 拼图块边缘 + 快速采样
// 依赖: BiomeGen (getTileColor, canHaveTree, getTreeVariant, etc.)
// 职责: 按 Chunk 批量生成地形到 OffscreenCanvas，拼图块边缘渲染，宏观视图快速采样
// =============================================================================

import { getTileColor, getSeasonalTileColor, getSeasonalTreeCrown, canHaveTree, getTreeVariant, getBiome, BIOMES, canHaveRock, canHaveCactus, canHaveBush, canHaveReed, getDecorationVariant, getRiverInfo, isNearRiver, RIVER_THRESH, RIVER_MED_THRESH, getRiverbankColor, getRiverbankParentBiome, getTileCorners } from './biome-gen.js';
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
const MAX_CACHE_SIZE = 256;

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
        drawTreeOnChunk(ctx, px, py, BASE_TILE_SIZE, getTreeVariant(seed, wx, wy), season);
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
        drawTreeOnChunk(ctx, px, py, BASE_TILE_SIZE, getTreeVariant(seed, wx, wy), season);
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
// 拼图块瓦片渲染（斜向轮廓 + 地形集聚）
// 根据四个角的邻居关系决定切角，形成自然的地貌边界
// =============================================================================

/**
 * 获取邻居地貌（跳过河流/河岸，用上游地貌替代）
 */
function getNeighborBiomeId(seed, x, y) {
  const biome = getBiome(seed, x, y);
  if (biome.id === 'river' || biome.id === 'riverbank') {
    return getRiverbankParentBiome(seed, x, y);
  }
  return biome.id;
}

/**
 * 获取邻居瓦片的颜色（用于切角填充）
 */
function getNeighborColor(seed, x, y, season) {
  const biome = getBiome(seed, x, y);
  if (biome.id === 'river') {
    return '#1a60b0'; // 河流色
  }
  if (biome.id === 'riverbank') {
    return getRiverbankColor(seed, x, y);
  }
  return season ? getSeasonalTileColor(seed, x, y, season) : getTileColor(seed, x, y);
}

/**
 * 绘制拼图块瓦片：根据四个角的切角类型构建多边形
 * 切角类型：0=无切角, 1=对角切, 2=小三角, 3=反向小三角
 */
function drawPuzzleTile(ctx, px, py, ts, seed, wx, wy, baseColor, season) {
  const corners = getTileCorners(seed, wx, wy);
  const [tl, tr, bl, br] = corners;
  const cut = ts * 0.45; // 对角切尺寸

  // 构建多边形顶点
  const verts = [];

  // TL 角
  if (tl === 1) {
    verts.push({ x: px + cut, y: py });
    verts.push({ x: px, y: py + cut });
  } else if (tl === 2) {
    verts.push({ x: px + cut * 0.5, y: py });
    verts.push({ x: px, y: py + cut * 0.5 });
  } else {
    verts.push({ x: px, y: py });
  }

  // TR 角
  if (tr === 1) {
    verts.push({ x: px + ts - cut, y: py });
    verts.push({ x: px + ts, y: py + cut });
  } else if (tr === 2) {
    verts.push({ x: px + ts - cut * 0.5, y: py });
    verts.push({ x: px + ts, y: py + cut * 0.5 });
  } else {
    verts.push({ x: px + ts, y: py });
  }

  // BR 角
  if (br === 1) {
    verts.push({ x: px + ts, y: py + ts - cut });
    verts.push({ x: px + ts - cut, y: py + ts });
  } else if (br === 2) {
    verts.push({ x: px + ts, y: py + ts - cut * 0.5 });
    verts.push({ x: px + ts - cut * 0.5, y: py + ts });
  } else {
    verts.push({ x: px + ts, y: py + ts });
  }

  // BL 角
  if (bl === 1) {
    verts.push({ x: px + cut, y: py + ts });
    verts.push({ x: px, y: py + ts - cut });
  } else if (bl === 2) {
    verts.push({ x: px + cut * 0.5, y: py + ts });
    verts.push({ x: px, y: py + ts - cut * 0.5 });
  } else {
    verts.push({ x: px, y: py + ts });
  }

  // 绘制多边形
  ctx.fillStyle = baseColor;
  ctx.beginPath();
  ctx.moveTo(verts[0].x, verts[0].y);
  for (let i = 1; i < verts.length; i++) {
    ctx.lineTo(verts[i].x, verts[i].y);
  }
  ctx.closePath();
  ctx.fill();

  // 绘制切角三角形（用邻居颜色填充）
  drawCornerCuts(ctx, px, py, ts, seed, wx, wy, corners, season);
}

/**
 * 绘制切角区域：用邻居地貌的颜色填充被切掉的三角形
 */
function drawCornerCuts(ctx, px, py, ts, seed, wx, wy, corners, season) {
  const [tl, tr, bl, br] = corners;
  const cut = ts * 0.45;

  // TL 角切角 → 用对角邻居 (wx-1, wy-1) 的颜色
  if (tl === 1) {
    const nColor = getNeighborColor(seed, wx - 1, wy - 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + cut, py);
    ctx.lineTo(px, py + cut);
    ctx.closePath();
    ctx.fill();
  } else if (tl === 2) {
    const nColor = getNeighborColor(seed, wx - 1, wy - 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + cut * 0.5, py);
    ctx.lineTo(px, py + cut * 0.5);
    ctx.closePath();
    ctx.fill();
  }

  // TR 角切角 → 用对角邻居 (wx+1, wy-1) 的颜色
  if (tr === 1) {
    const nColor = getNeighborColor(seed, wx + 1, wy - 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px + ts, py);
    ctx.lineTo(px + ts - cut, py);
    ctx.lineTo(px + ts, py + cut);
    ctx.closePath();
    ctx.fill();
  } else if (tr === 2) {
    const nColor = getNeighborColor(seed, wx + 1, wy - 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px + ts, py);
    ctx.lineTo(px + ts - cut * 0.5, py);
    ctx.lineTo(px + ts, py + cut * 0.5);
    ctx.closePath();
    ctx.fill();
  }

  // BR 角切角 → 用对角邻居 (wx+1, wy+1) 的颜色
  if (br === 1) {
    const nColor = getNeighborColor(seed, wx + 1, wy + 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px + ts, py + ts);
    ctx.lineTo(px + ts, py + ts - cut);
    ctx.lineTo(px + ts - cut, py + ts);
    ctx.closePath();
    ctx.fill();
  } else if (br === 2) {
    const nColor = getNeighborColor(seed, wx + 1, wy + 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px + ts, py + ts);
    ctx.lineTo(px + ts, py + ts - cut * 0.5);
    ctx.lineTo(px + ts - cut * 0.5, py + ts);
    ctx.closePath();
    ctx.fill();
  }

  // BL 角切角 → 用对角邻居 (wx-1, wy+1) 的颜色
  if (bl === 1) {
    const nColor = getNeighborColor(seed, wx - 1, wy + 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px, py + ts);
    ctx.lineTo(px + cut, py + ts);
    ctx.lineTo(px, py + ts - cut);
    ctx.closePath();
    ctx.fill();
  } else if (bl === 2) {
    const nColor = getNeighborColor(seed, wx - 1, wy + 1, season);
    ctx.fillStyle = nColor;
    ctx.beginPath();
    ctx.moveTo(px, py + ts);
    ctx.lineTo(px + cut * 0.5, py + ts);
    ctx.lineTo(px, py + ts - cut * 0.5);
    ctx.closePath();
    ctx.fill();
  }
}

// =============================================================================
// 树木绘制
// =============================================================================
function drawTreeOnChunk(ctx, px, py, ts, variant, season) {
  const cx = px + ts / 2;
  const cy = py + ts / 2;
  const trunkW = ts * 0.12;
  const trunkH = ts * 0.35;
  ctx.fillStyle = '#5c3a1e';
  ctx.fillRect(cx - trunkW / 2, cy - trunkH * 0.2, trunkW, trunkH);
  const crownColors = season ? getSeasonalTreeCrown(season, variant) : ['#2d7a1e', '#3a8a2a', '#1e6a12', '#4a9a3a'];
  ctx.fillStyle = crownColors[variant % crownColors.length];
  const crownR = ts * 0.28 + variant * 0.01 * ts;
  ctx.beginPath();
  ctx.arc(cx, cy - trunkH * 0.3, crownR, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.arc(cx - crownR * 0.2, cy - trunkH * 0.3 - crownR * 0.2, crownR * 0.5, 0, Math.PI * 2);
  ctx.fill();
}

// =============================================================================
// 河流瓦片渲染（三层宽度：主干/支流/细支流 + 水流纹理）
// =============================================================================

/**
 * 绘制河流瓦片：根据宽度级别着色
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
  ctx.fillStyle = `rgb(${r},${g},${b})`;
  ctx.fillRect(px, py, ts, ts);

  // 水流纹理：波纹线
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
}

/**
 * 绘制河岸瓦片：根据上游地貌使用不同颜色（沙漠=绿洲, 平原=肥沃河岸, 等）
 */
function drawRiverBankTileOnChunk(ctx, px, py, ts, seed, wx, wy, season) {
  const color = getRiverbankColor(seed, wx, wy);
  ctx.fillStyle = color;
  ctx.fillRect(px, py, ts, ts);

  // 河岸斑驳纹理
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

export function clearCache() {
  chunkCache.clear();
  pendingCallbacks.clear();
}

export function destroyWorker() {
  if (worker) { worker.terminate(); worker = null; workerReady = false; }
}