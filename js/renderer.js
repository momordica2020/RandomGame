// =============================================================================
// 模块 8: Renderer - Chunk 管线渲染器 + LOD 多细节层次 + 昼夜/天气
// 依赖: ChunkManager, EntityManager, DeltaStore, BiomeGen, TimeManager
// 职责: 根据缩放级别自动切换渲染策略，渲染昼夜叠加层和天气粒子
// =============================================================================

import { getChunkCanvas, getChunkDominantColor, requestChunkAsync, CHUNK_SIZE, BASE_TILE_SIZE, CHUNK_CANVAS_SIZE, isChunkInflight, queueSyncChunkBuild, flushBuildQueue } from './chunk-manager.js';
import { getEntityAt, getEntityState } from './entity-manager.js';
import { getDelta, getAllDeltas } from './delta-store.js';
import { beginFrame } from './biome-gen.js';
import { getCalendar, getWeather, getWeatherSeed } from './time-manager.js';
import { getEcoTick, getEcologyRegion, ECO_CELL_SIZE } from './ecology.js';

// ---- LOD 阈值 ----
const LOD_MACRO_MAX = 0.38;       // zoom < 此值 → 纯宏观
const LOD_MICRO_MIN = 0.45;       // zoom > 此值 → 纯微观
const LOD_ENTITY_THRESHOLD = 0.6; // zoom >= 此值 → 显示实体
// 0.38 ~ 0.45 之间为过渡带，宏观/微观交叉淡入淡出

let canvas, ctx;
// 当前实际相机值（每帧向目标值插值靠近，实现平滑缩放/平移）
let cameraX = 0, cameraY = 0;
let zoom = 1;
let tileSize = 32;
// 目标相机值（setCamera 设置目标，render 时平滑过渡）
let targetX = 0, targetY = 0, targetZoom = 1;

// 缩放防抖
let zoomDebounceTimer = null;
let isZooming = false;

// 平滑插值系数（越大越快到达目标，0.25 = 约4帧到位）
const CAMERA_LERP = 0.25;

// ---- 显示开关 ----
let showEcologyOverlay = false;  // 生态可视化，默认关闭
let showWeatherEffects = true;   // 天气效果，默认开启

// ---- 渐进式 Chunk 加载 ----
// 每帧最多请求生成的 Chunk 数。生成走 Worker（不阻塞主线程），
// 过渡带也保持较高的每帧请求量，滚轮缩放时画面能快速铺满。
const MAX_CHUNK_GEN_PER_FRAME = 12;

/**
 * 请求异步生成 Chunk：优先走 Worker，Worker 不可用时回退到同步生成（同样入队限量绘制）
 */
function requestChunkBuild(seed, cx, cy, season) {
  requestChunkAsync(seed, cx, cy, season).then(() => {
    // Worker 完成后若仍无完整缓存（Worker 不可用等），排队同步生成兜底。
    // queueSyncChunkBuild 内部会检查 inflight，避免与已入队的 Worker 数据重复。
    if (!getChunkCanvas(seed, cx, cy, season)) {
      queueSyncChunkBuild(seed, cx, cy, season);
    }
  }).catch(() => {
    queueSyncChunkBuild(seed, cx, cy, season);
  });
}

export function init(canvasEl) {
  canvas = canvasEl;
  ctx = canvas.getContext('2d');
  resizeCanvas();
}

export function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

export function getCanvasSize() {
  return { w: canvas.width / (window.devicePixelRatio || 1), h: canvas.height / (window.devicePixelRatio || 1) };
}

export function getCamera() { return { x: cameraX, y: cameraY, zoom }; }

/** 获取目标相机值（用于滚轮缩放基于目标值而非插值中的当前值） */
export function getTargetCamera() { return { x: targetX, y: targetY, zoom: targetZoom }; }

export function setCamera(x, y, z) {
  targetX = x;
  targetY = y;
  targetZoom = Math.max(0.1, Math.min(5, z));

  // 标记正在缩放/平移，用于防抖预加载
  isZooming = true;
  if (zoomDebounceTimer) clearTimeout(zoomDebounceTimer);
  zoomDebounceTimer = setTimeout(() => {
    isZooming = false;
  }, 120);
}

/**
 * 立即跳转到目标值（无插值），用于重新生成世界或大 tick 跳跃
 */
export function snapCamera(x, y, z) {
  targetX = cameraX = x;
  targetY = cameraY = y;
  targetZoom = zoom = Math.max(0.1, Math.min(5, z));
  tileSize = Math.max(4, Math.min(128, 32 * zoom));
  isZooming = false;
  if (zoomDebounceTimer) { clearTimeout(zoomDebounceTimer); zoomDebounceTimer = null; }
}

/**
 * 每帧将当前相机值向目标值插值靠近
 * 使用指数衰减实现帧率无关的平滑过渡
 */
function updateCameraSmoothing() {
  const needUpdate = Math.abs(targetX - cameraX) > 0.001 ||
                     Math.abs(targetY - cameraY) > 0.001 ||
                     Math.abs(targetZoom - zoom) > 0.001;
  if (!needUpdate) return;

  cameraX += (targetX - cameraX) * CAMERA_LERP;
  cameraY += (targetY - cameraY) * CAMERA_LERP;
  zoom += (targetZoom - zoom) * CAMERA_LERP;
  tileSize = Math.max(4, Math.min(128, 32 * zoom));
}

export function isInZoomTransition() { return isZooming; }

// ---- 显示开关 ----
export function toggleEcologyOverlay() { showEcologyOverlay = !showEcologyOverlay; return showEcologyOverlay; }
export function toggleWeatherEffects() { showWeatherEffects = !showWeatherEffects; return showWeatherEffects; }
export function isEcologyOverlayOn() { return showEcologyOverlay; }
export function isWeatherEffectsOn() { return showWeatherEffects; }

export function worldToScreen(wx, wy) {
  const { w, h } = getCanvasSize();
  const sx = (wx - cameraX) * tileSize + w / 2;
  const sy = (wy - cameraY) * tileSize + h / 2;
  return { x: sx, y: sy };
}

export function screenToWorld(sx, sy) {
  const { w, h } = getCanvasSize();
  const wx = (sx - w / 2) / tileSize + cameraX;
  const wy = (sy - h / 2) / tileSize + cameraY;
  return { x: wx, y: wy };
}

function getCurrentLOD() {
  if (zoom < LOD_MACRO_MAX) return 'macro';
  if (zoom > LOD_MICRO_MIN) return 'micro';
  return 'blend'; // 过渡带
}

/** 过渡带中的微观混合比例 (0=纯宏观, 1=纯微观) */
function getBlendFactor() {
  if (zoom <= LOD_MACRO_MAX) return 0;
  if (zoom >= LOD_MICRO_MIN) return 1;
  return (zoom - LOD_MACRO_MAX) / (LOD_MICRO_MIN - LOD_MACRO_MAX);
}

// =============================================================================
// 主渲染入口
// =============================================================================
export function render(seed, tick) {
  // 每帧平滑插值相机
  updateCameraSmoothing();

  // 限量绘制排队中的 Chunk（Worker 结果/同步生成兜底），保证单帧主线程负载有界
  flushBuildQueue(2);

  const lod = getCurrentLOD();
  const cal = getCalendar(tick);
  const season = cal.season ? cal.season.id : null;

  if (lod === 'macro') {
    renderMacro(seed, tick, season);
  } else if (lod === 'micro') {
    renderMicro(seed, tick, season);
  } else {
    // 过渡带：先画宏观底图，再叠加微观（带 alpha 淡入）
    renderMacro(seed, tick, season);
    const alpha = getBlendFactor();
    ctx.globalAlpha = alpha;
    renderMicro(seed, tick, season, true);
    ctx.globalAlpha = 1;
  }

  // 昼夜叠加层
  renderDayNightOverlay(cal);

  // 天气粒子
  if (showWeatherEffects) {
    const camCenter = screenToWorld(
      (canvas.width / (window.devicePixelRatio || 1)) / 2,
      (canvas.height / (window.devicePixelRatio || 1)) / 2
    );
    const weather = getWeather(seed, Math.floor(camCenter.x), Math.floor(camCenter.y), tick);
    renderWeatherParticles(seed, tick, weather, cal);
  }

  // 生态可视化叠加层（在微观或过渡带显示，且用户开启）
  if ((lod === 'micro' || lod === 'blend') && showEcologyOverlay) {
    renderEcologyOverlay(seed, tick);
  }
}

// =============================================================================
// 微观渲染管线 (zoom >= 0.4): 渐进式 Chunk 加载
// =============================================================================
function renderMicro(seed, tick, season, blendMode) {
  const { w, h } = getCanvasSize();
  const ts = tileSize;

  if (!blendMode) {
    ctx.fillStyle = '#0a0a1a';
    ctx.fillRect(0, 0, w, h);
  }

  if (ts < 2) return;

  beginFrame(seed);

  const { startX, startY, endX, endY, startCx, startCy, endCx, endCy } = getVisibleRange(w, h);
  const scale = ts / BASE_TILE_SIZE;
  const chunkScreenSize = CHUNK_CANVAS_SIZE * scale;

  let genCount = 0;

  // === 第一遍：绘制 Chunk（渐进式：有缓存用完整图，无缓存用主导色） ===
  for (let cy = startCy; cy <= endCy; cy++) {
    for (let cx = startCx; cx <= endCx; cx++) {
      const worldX = cx * CHUNK_SIZE;
      const worldY = cy * CHUNK_SIZE;
      const screenPos = worldToScreen(worldX, worldY);

      // 先尝试获取缓存 Canvas（不触发生成，避免阻塞）
      const chunkCanvas = getChunkCanvas(seed, cx, cy, season);

      // 取整坐标 + 1px 扩展，消除区块间亚像素缝隙
      const sx = Math.round(screenPos.x);
      const sy = Math.round(screenPos.y);
      const ss = Math.ceil(chunkScreenSize) + 1;

      if (chunkCanvas) {
        // 有完整缓存：直接绘制（扩展1px消除接缝）
        ctx.drawImage(chunkCanvas, sx, sy, ss, ss);
      } else {
        // 无缓存：先用主导色快速填充，同时异步生成完整 Chunk
        const color = getChunkDominantColor(seed, cx, cy, season);
        ctx.fillStyle = color;
        ctx.fillRect(sx, sy, ss, ss);

        // 已排队待绘制的 Chunk 不重复请求（避免重复生成）
        if (genCount < MAX_CHUNK_GEN_PER_FRAME && !isChunkInflight(seed, cx, cy, season)) {
          genCount++;
          requestChunkBuild(seed, cx, cy, season);
        }
      }
    }
  }

  // 网格线（在过渡带中随微观比例淡入）—— 仅画纵横线，O(n) 而非 O(n²)
  const gridAlpha = blendMode ? 0.03 * getBlendFactor() : 0.03;
  if (ts > 12 && gridAlpha > 0.001) {
    ctx.strokeStyle = `rgba(255,255,255,${gridAlpha})`;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    for (let gx = startX; gx <= endX + 1; gx++) {
      const sp = worldToScreen(gx, 0);
      ctx.moveTo(sp.x, 0);
      ctx.lineTo(sp.x, h);
    }
    for (let gy = startY; gy <= endY + 1; gy++) {
      const sp = worldToScreen(0, gy);
      ctx.moveTo(0, sp.y);
      ctx.lineTo(w, sp.y);
    }
    ctx.stroke();
  }

  // === 第二遍：叠加 Delta 修改 ===
  const allDeltas = getAllDeltas();
  for (const delta of allDeltas) {
    if (delta.tick <= tick && delta.x >= startX && delta.x <= endX && delta.y >= startY && delta.y <= endY) {
      const screenPos = worldToScreen(delta.x, delta.y);
      ctx.fillStyle = '#8b6914';
      ctx.fillRect(screenPos.x, screenPos.y, ts, ts);
      drawStump(screenPos.x, screenPos.y, ts);
    }
  }

  // === 第三遍：实体渲染 ===
  if (zoom >= LOD_ENTITY_THRESHOLD) {
    renderEntities(seed, tick, startX, startY, endX, endY, ts);
  }
}

// =============================================================================
// 宏观渲染管线 (zoom < 0.4): 纯色块
// =============================================================================
function renderMacro(seed, tick, season) {
  const { w, h } = getCanvasSize();

  ctx.fillStyle = '#0a0a1a';
  ctx.fillRect(0, 0, w, h);

  beginFrame(seed);

  const { startCx, startCy, endCx, endCy } = getVisibleRange(w, h);
  const scale = tileSize / BASE_TILE_SIZE;
  const chunkScreenSize = CHUNK_CANVAS_SIZE * scale;

  // 每个 Chunk 只画一个纯色块（扩展1px消除接缝）
  for (let cy = startCy; cy <= endCy; cy++) {
    for (let cx = startCx; cx <= endCx; cx++) {
      const color = getChunkDominantColor(seed, cx, cy, season);
      const worldX = cx * CHUNK_SIZE;
      const worldY = cy * CHUNK_SIZE;
      const screenPos = worldToScreen(worldX, worldY);

      const sx = Math.round(screenPos.x);
      const sy = Math.round(screenPos.y);
      const ss = Math.ceil(chunkScreenSize) + 1;

      ctx.fillStyle = color;
      ctx.fillRect(sx, sy, ss, ss);
    }
  }

  // Chunk 边界线
  if (chunkScreenSize > 20) {
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 0.5;
    for (let cy = startCy; cy <= endCy; cy++) {
      for (let cx = startCx; cx <= endCx; cx++) {
        const worldX = cx * CHUNK_SIZE;
        const worldY = cy * CHUNK_SIZE;
        const sp = worldToScreen(worldX, worldY);
        ctx.strokeRect(sp.x, sp.y, chunkScreenSize, chunkScreenSize);
      }
    }
  }
}

// =============================================================================
// 昼夜叠加层
// =============================================================================
function renderDayNightOverlay(cal) {
  const { w, h } = getCanvasSize();
  const brightness = cal.brightness;
  const phase = cal.dayPhase;

  if (brightness >= 1.0) return; // 完全白天，无需叠加

  // 基础暗度：0 = 全黑, 1 = 全亮
  const alpha = 1.0 - brightness;

  // 根据昼夜阶段选择叠加色
  let overlayColor;
  switch (phase.id) {
    case 'dawn':
    case 'predawn':
      overlayColor = `rgba(20, 30, 80, ${alpha * 0.7})`;  // 蓝紫色黎明
      break;
    case 'dusk':
      overlayColor = `rgba(60, 20, 20, ${alpha * 0.7})`;  // 橙红色黄昏
      break;
    case 'night':
      overlayColor = `rgba(5, 5, 25, ${alpha * 0.85})`;   // 深蓝黑夜
      break;
    default:
      overlayColor = `rgba(5, 5, 25, ${alpha * 0.5})`;
  }

  ctx.fillStyle = overlayColor;
  ctx.fillRect(0, 0, w, h);
}

// =============================================================================
// 天气粒子渲染
// 使用独立帧计数器 weatherFrame 而非 game tick 驱动粒子动画，
// 避免 tick 取模周期边界导致粒子瞬间跳回（反向飘 / 瞬间消失）。
// =============================================================================
let weatherParticles = [];
let weatherFrame = 0;
let lastWeatherId = '';

function renderWeatherParticles(seed, tick, weather, cal) {
  if (weather.id === 'sunny') {
    weatherParticles = [];
    weatherFrame = 0;
    lastWeatherId = '';
    return;
  }

  const { w, h } = getCanvasSize();
  const weatherSeed = getWeatherSeed(seed, Math.floor(cameraX), Math.floor(cameraY), tick);

  // 天气类型变化时重新生成粒子，帧计数器从 0 开始
  if (weather.id !== lastWeatherId) {
    lastWeatherId = weather.id;
    weatherParticles = generateParticles(weather.id, weatherSeed, w, h);
    weatherFrame = 0;
  }

  weatherFrame++;
  drawParticles(weather.id, weatherFrame, w, h);
}

function generateParticles(weatherId, seed, w, h) {
  const particles = [];
  const count = weatherId === 'storm' ? 250 : weatherId === 'snow' ? 80 : 150;

  // 使用多层 Poisson 分布使雨滴间距不均匀（模拟真实雨幕的疏密变化）
  // 将屏幕划分为条带，不同条带内雨滴密度不同
  const bands = 6;
  const bandHeight = h / bands;

  for (let i = 0; i < count; i++) {
    // 条带索引（部分条带雨滴更密集）
    const bandIdx = (seed * 7919 + i * 6271) % bands;
    const bandDensity = 0.5 + ((seed * 4093 + bandIdx * 3547) % 100) / 100; // 0.5-1.5

    // 非均匀水平分布：使用分层噪声
    const xNoise = ((seed * 7351 + i * 8363) % 10000) / 10000;
    let x = xNoise * w;

    // 在 x 方向上添加聚类效果（模拟真实雨幕中的雨柱）
    const clusterOffset = Math.sin(xNoise * Math.PI * 3 + (seed % 1000) * 0.01) * 20;
    x = (x + clusterOffset + w) % w;

    // 非均匀垂直分布（条带内）
    const yBase = bandIdx * bandHeight;
    const yOffset = ((seed * 3547 + i * 1277) % 10000) / 10000 * bandHeight * bandDensity;
    const y = (yBase + yOffset) % h;

    // 雨滴速度：核心速度 + 随机变化
    const baseSpeed = weatherId === 'storm' ? 4 : 1.5;
    const speedVar = ((seed * 4093 + i * 1153) % 100) / 100;
    const speed = baseSpeed + speedVar * (weatherId === 'storm' ? 5 : 2);

    // 雨滴长度：受速度和密度影响
    const lenVar = ((seed * 5179 + i * 2341) % 100) / 100;
    const length = weatherId === 'storm'
      ? 18 + lenVar * 25
      : 10 + lenVar * 14;

    // 不透明度：远离中心的雨滴更透明
    const distFromCenter = Math.abs(x - w / 2) / (w / 2);
    const opacity = 0.25 + (1 - distFromCenter * 0.4) * 0.5;

    // 相位偏移（每个粒子有不同的下落节奏）
    const phaseOffset = ((seed * 2791 + i * 3613) % 1000) / 1000;

    // 水平摆动参数
    const swayAmp = weatherId === 'storm' ? 3 + lenVar * 4 : 1 + lenVar * 2;
    const swayFreq = 0.02 + lenVar * 0.03;

    particles.push({
      x, y,
      speed,
      length,
      opacity: Math.min(0.8, Math.max(0.2, opacity)),
      size: weatherId === 'snow' ? 1.5 + lenVar * 2 : 0.8 + lenVar * 0.6,
      phaseOffset,
      swayAmp,
      swayFreq,
      clusterOffset,
    });
  }
  return particles;
}

function drawParticles(weatherId, frame, w, h) {
  // 动态风力：随时间变化的风向和强度（用帧数模拟连续时间）
  const windTime = frame * 0.25;
  const baseWind = Math.sin(windTime * 0.7) * 0.6 + Math.cos(windTime * 0.31) * 0.3;
  const gustWind = Math.sin(windTime * 0.13) * 1.2;
  const windStrength = baseWind + (gustWind > 0.8 ? gustWind : 0);

  // 雨幕整体速度波动
  const rainIntensity = 0.8 + Math.sin(windTime * 0.23) * 0.2 + Math.abs(gustWind) * 0.15;

  // 包裹高度：粒子从顶部重新进入
  const wrapH = h + 80;

  for (const p of weatherParticles) {
    // 每帧下落距离：粒子速度 * 帧率因子（约 0.35 使下落速度适中）
    const fallSpeed = Math.max(0.8, p.speed * rainIntensity * 0.35);
    // 连续帧驱动的 y 坐标：从初始位置开始，每帧递增 fallSpeed，到 wrapH 后自动包裹回 0
    const rawY = (p.y + fallSpeed * frame + p.phaseOffset * 120) % wrapH;
    const y = rawY - 40;

    if (weatherId === 'snow') {
      // 雪花：柔和飘动，多层正弦叠加，用帧数驱动
      const sway1 = Math.sin(frame * 0.04 + p.phaseOffset * 6.28) * 18;
      const sway2 = Math.cos(frame * 0.027 + p.phaseOffset * 4.5) * 8;
      const windOffset = windStrength * frame * 0.02;
      const x = (p.x + sway1 + sway2 + windOffset + w) % w;

      ctx.fillStyle = `rgba(255,255,255,${p.opacity})`;
      ctx.beginPath();
      ctx.arc(x, y, p.size, 0, Math.PI * 2);
      ctx.fill();

      if (p.size > 2.5) {
        ctx.fillStyle = `rgba(255,255,255,${p.opacity * 0.3})`;
        ctx.beginPath();
        ctx.arc(x, y, p.size * 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // 雨滴：轻微水平摆动 + 风向偏移
      const sway = Math.sin(frame * p.swayFreq + p.phaseOffset * 6.28) * p.swayAmp;
      const x = (p.x + sway + windStrength * 0.8 + w) % w;

      const r = 140 + Math.floor(p.length * 1.5);
      const g = 180 + Math.floor(p.length * 0.8);
      const b = 230 + Math.floor(p.speed * 2);

      ctx.strokeStyle = `rgba(${r},${g},${b},${p.opacity})`;
      ctx.lineWidth = p.size;
      ctx.beginPath();

      const windAngle = windStrength * 0.3 + sway * 0.05;
      const endX = x + windAngle;
      const endY = y + Math.max(5, p.length);

      ctx.moveTo(x, y);
      ctx.lineTo(endX, endY);
      ctx.stroke();

      if (weatherId === 'storm' && p.length > 25) {
        ctx.strokeStyle = `rgba(${r},${g},${b},${p.opacity * 0.2})`;
        ctx.lineWidth = p.size * 2;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(endX, endY);
        ctx.stroke();
      }
    }
  }

  // 暴风雨额外效果：屏幕边缘暗角 + 动态闪电闪烁
  if (weatherId === 'storm') {
    const vignette = ctx.createRadialGradient(w / 2, h / 2, w * 0.4, w / 2, h / 2, w * 0.75);
    vignette.addColorStop(0, 'rgba(0,0,0,0)');
    vignette.addColorStop(1, 'rgba(10,10,30,0.35)');
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, w, h);

    // 闪电闪烁（帧驱动）
    if ((frame * 7919 + 3547) % 300 < 5) {
      const flashAlpha = 0.08 + ((frame * 6271) % 30) / 100 * 0.15;
      ctx.fillStyle = `rgba(200,210,255,${flashAlpha})`;
      ctx.fillRect(0, 0, w, h);
    }
  }
}

// =============================================================================
// 公共: 计算可见范围
// =============================================================================
function getVisibleRange(w, h) {
  const worldTopLeft = screenToWorld(0, 0);
  const worldBottomRight = screenToWorld(w, h);

  const startX = Math.floor(worldTopLeft.x);
  const startY = Math.floor(worldTopLeft.y);
  const endX = Math.ceil(worldBottomRight.x);
  const endY = Math.ceil(worldBottomRight.y);

  const startCx = Math.floor(startX / CHUNK_SIZE);
  const startCy = Math.floor(startY / CHUNK_SIZE);
  const endCx = Math.floor(endX / CHUNK_SIZE);
  const endCy = Math.floor(endY / CHUNK_SIZE);

  return { startX, startY, endX, endY, startCx, startCy, endCx, endCy };
}

// =============================================================================
// 实体渲染
// =============================================================================
function renderEntities(seed, tick, startX, startY, endX, endY, ts) {
  const entities = [];
  for (let gx = startX; gx <= endX; gx++) {
    for (let gy = startY; gy <= endY; gy++) {
      if (getDelta(gx, gy, tick)) continue;
      const entity = getEntityAt(seed, gx, gy);
      if (entity) entities.push(entity);
    }
  }

  for (const entity of entities) {
    try {
      if (!entity || !entity.type || typeof entity.type.size !== 'number') continue;
      const state = getEntityState(seed, entity.entityId, tick, entity.baseX, entity.baseY, entity.type);
      if (!state) continue;
      const screenPos = worldToScreen(state.x, state.y);
      drawEntity(screenPos.x, screenPos.y, ts, entity.type, state);
    } catch (err) {
      // 跳过渲染异常的实体
    }
  }
}

// =============================================================================
// 绘制辅助函数
// =============================================================================
function drawStump(sx, sy, ts) {
  const cx = sx + ts / 2;
  const cy = sy + ts / 2;
  ctx.fillStyle = '#8b6914';
  const r = ts * 0.15;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#6b4f10';
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.5, 0, Math.PI * 2);
  ctx.fill();
}

function drawEntity(sx, sy, ts, type, state) {
  if (!type || !state) return;
  const size = type.size * ts;
  const dir = state.dir || { dx: 0, dy: 1 };

  ctx.save();
  ctx.translate(sx, sy);

  // 根据移动方向旋转/翻转身体朝向
  const facingRight = dir.dx >= 0;
  if (!facingRight) ctx.scale(-1, 1);

  // 各物种不同的绘制方式
  switch (type.id) {
    case 'rabbit': drawRabbit(size, state, ts); break;
    case 'fox':    drawFox(size, state, ts); break;
    case 'deer':   drawDeer(size, state, ts); break;
    case 'boar':   drawBoar(size, state, ts); break;
    case 'bird':   drawBird(size, state, ts, facingRight); break;
    case 'fish':   drawFish(size, state, ts); break;
    default:       drawGenericAnimal(size, state, type.color, ts);
  }

  ctx.restore();
}

// ---- 兔子：圆身体 + 长耳 + 跳跃步态 ----
function drawRabbit(size, state, ts) {
  const color = '#d4a574';
  const isMoving = state.phase === 'moving';
  const hop = isMoving ? Math.abs(Math.sin(state.frame * Math.PI / 3)) * ts * 0.12 : 0;
  const earWag = Math.sin(state.frame * 0.5) * 0.15;

  // 影子
  ctx.fillStyle = 'rgba(0,0,0,0.15)';
  ctx.beginPath();
  ctx.ellipse(0, size * 0.25, size * 0.28, size * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();

  // 身体（椭圆）
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, -hop, size * 0.28, size * 0.2, 0, 0, Math.PI * 2);
  ctx.fill();

  // 头
  ctx.beginPath();
  ctx.arc(size * 0.18, -hop - size * 0.08, size * 0.14, 0, Math.PI * 2);
  ctx.fill();

  // 长耳朵
  ctx.fillStyle = '#c4956a';
  ctx.save();
  ctx.translate(size * 0.15, -hop - size * 0.2);
  ctx.rotate(earWag);
  ctx.beginPath();
  ctx.ellipse(0, -size * 0.08, size * 0.04, size * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.translate(size * 0.22, -hop - size * 0.2);
  ctx.rotate(-earWag);
  ctx.beginPath();
  ctx.ellipse(0, -size * 0.08, size * 0.04, size * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 眼睛
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.24, -hop - size * 0.1, size * 0.025, 0, Math.PI * 2);
  ctx.fill();

  // 尾巴（白色绒球）
  ctx.fillStyle = '#f0e8d8';
  ctx.beginPath();
  ctx.arc(-size * 0.22, -hop, size * 0.06, 0, Math.PI * 2);
  ctx.fill();

  // 吃草特效
  if (state.phase === 'eating' && state.frame % 4 < 2) {
    ctx.fillStyle = '#6a9a3a';
    ctx.beginPath();
    ctx.arc(size * 0.32, -hop + size * 0.05, size * 0.04, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 狐狸：尖嘴 + 大尾巴 + 潜行步态 ----
function drawFox(size, state, ts) {
  const color = '#e07030';
  const isMoving = state.phase === 'moving';
  const crouch = isMoving ? Math.sin(state.frame * Math.PI / 3) * ts * 0.03 : 0;

  // 影子
  ctx.fillStyle = 'rgba(0,0,0,0.15)';
  ctx.beginPath();
  ctx.ellipse(0, size * 0.22, size * 0.3, size * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();

  // 大尾巴（蓬松）
  ctx.fillStyle = '#d06020';
  const tailWag = Math.sin(state.frame * 0.4) * 0.3;
  ctx.save();
  ctx.translate(-size * 0.25, crouch - size * 0.05);
  ctx.rotate(-0.5 + tailWag);
  ctx.beginPath();
  ctx.ellipse(0, 0, size * 0.1, size * 0.18, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f0d0a0';
  ctx.beginPath();
  ctx.arc(-size * 0.06, -size * 0.1, size * 0.05, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 身体
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, crouch, size * 0.3, size * 0.16, 0, 0, Math.PI * 2);
  ctx.fill();

  // 头（尖嘴）
  ctx.beginPath();
  ctx.ellipse(size * 0.22, crouch - size * 0.05, size * 0.16, size * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();

  // 尖嘴
  ctx.fillStyle = '#c06020';
  ctx.beginPath();
  ctx.moveTo(size * 0.35, crouch - size * 0.05);
  ctx.lineTo(size * 0.42, crouch - size * 0.02);
  ctx.lineTo(size * 0.35, crouch + size * 0.02);
  ctx.closePath();
  ctx.fill();

  // 耳朵（三角尖耳）
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(size * 0.16, crouch - size * 0.14);
  ctx.lineTo(size * 0.22, crouch - size * 0.24);
  ctx.lineTo(size * 0.24, crouch - size * 0.12);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(size * 0.26, crouch - size * 0.14);
  ctx.lineTo(size * 0.32, crouch - size * 0.22);
  ctx.lineTo(size * 0.3, crouch - size * 0.1);
  ctx.closePath();
  ctx.fill();

  // 眼睛
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.28, crouch - size * 0.07, size * 0.025, 0, Math.PI * 2);
  ctx.fill();

  // 捕猎指示器
  if (state.phase === 'hunting') {
    ctx.fillStyle = 'rgba(255,0,0,0.25)';
    ctx.beginPath();
    ctx.arc(size * 0.28, crouch - size * 0.12, size * 0.04, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---- 鹿：长腿 + 鹿角 + 优雅步态 ----
function drawDeer(size, state, ts) {
  const color = '#8b6914';
  const isMoving = state.phase === 'moving';
  const legPhase = isMoving ? state.frame : 0;

  // 影子
  ctx.fillStyle = 'rgba(0,0,0,0.15)';
  ctx.beginPath();
  ctx.ellipse(0, size * 0.3, size * 0.3, size * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();

  // 四条腿（步态动画）
  ctx.strokeStyle = '#6b5010';
  ctx.lineWidth = size * 0.04;
  const legOffsets = [
    [size * 0.12, size * 0.08, Math.sin(legPhase * Math.PI / 3) * size * 0.06],
    [size * 0.18, size * 0.08, -Math.sin(legPhase * Math.PI / 3) * size * 0.06],
    [-size * 0.12, size * 0.08, Math.sin(legPhase * Math.PI / 3 + Math.PI) * size * 0.06],
    [-size * 0.18, size * 0.08, -Math.sin(legPhase * Math.PI / 3 + Math.PI) * size * 0.06],
  ];
  for (const [lx, ly, swing] of legOffsets) {
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    ctx.lineTo(lx + swing, size * 0.28);
    ctx.stroke();
  }

  // 身体
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, 0, size * 0.3, size * 0.14, 0, 0, Math.PI * 2);
  ctx.fill();

  // 颈
  ctx.beginPath();
  ctx.moveTo(size * 0.2, -size * 0.05);
  ctx.quadraticCurveTo(size * 0.3, -size * 0.18, size * 0.3, -size * 0.22);
  ctx.quadraticCurveTo(size * 0.25, -size * 0.05, size * 0.2, -size * 0.05);
  ctx.fill();

  // 头
  ctx.beginPath();
  ctx.ellipse(size * 0.32, -size * 0.22, size * 0.1, size * 0.07, 0, 0, Math.PI * 2);
  ctx.fill();

  // 鹿角
  ctx.strokeStyle = '#5a3a10';
  ctx.lineWidth = size * 0.03;
  ctx.beginPath();
  ctx.moveTo(size * 0.28, -size * 0.28);
  ctx.lineTo(size * 0.25, -size * 0.38);
  ctx.moveTo(size * 0.25, -size * 0.35);
  ctx.lineTo(size * 0.2, -size * 0.35);
  ctx.moveTo(size * 0.32, -size * 0.28);
  ctx.lineTo(size * 0.36, -size * 0.38);
  ctx.moveTo(size * 0.35, -size * 0.35);
  ctx.lineTo(size * 0.4, -size * 0.33);
  ctx.stroke();

  // 眼睛
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.35, -size * 0.22, size * 0.02, 0, Math.PI * 2);
  ctx.fill();

  // 尾巴
  ctx.fillStyle = '#f0e8d8';
  ctx.beginPath();
  ctx.arc(-size * 0.25, -size * 0.02, size * 0.04, 0, Math.PI * 2);
  ctx.fill();
}

// ---- 野猪：粗壮身体 + 獠牙 + 蹒跚步态 ----
function drawBoar(size, state, ts) {
  const color = '#5a4030';
  const isMoving = state.phase === 'moving';
  const wobble = isMoving ? Math.sin(state.frame * Math.PI / 3) * ts * 0.04 : 0;

  // 影子
  ctx.fillStyle = 'rgba(0,0,0,0.2)';
  ctx.beginPath();
  ctx.ellipse(0, size * 0.25, size * 0.32, size * 0.1, 0, 0, Math.PI * 2);
  ctx.fill();

  // 短粗腿
  ctx.fillStyle = '#4a3528';
  ctx.fillRect(size * 0.1, size * 0.1, size * 0.06, size * 0.18);
  ctx.fillRect(-size * 0.16, size * 0.1, size * 0.06, size * 0.18);

  // 身体（粗壮椭圆）
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, wobble, size * 0.32, size * 0.18, 0, 0, Math.PI * 2);
  ctx.fill();

  // 背部鬃毛
  ctx.strokeStyle = '#3a2818';
  ctx.lineWidth = size * 0.025;
  for (let i = 0; i < 4; i++) {
    const mx = -size * 0.18 + i * size * 0.1;
    ctx.beginPath();
    ctx.moveTo(mx, wobble - size * 0.15);
    ctx.lineTo(mx, wobble - size * 0.22);
    ctx.stroke();
  }

  // 头（大鼻子）
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(size * 0.26, wobble - size * 0.05, size * 0.15, size * 0.13, 0, 0, Math.PI * 2);
  ctx.fill();

  // 鼻子
  ctx.fillStyle = '#4a3528';
  ctx.beginPath();
  ctx.ellipse(size * 0.38, wobble, size * 0.06, size * 0.05, 0, 0, Math.PI * 2);
  ctx.fill();

  // 獠牙
  ctx.strokeStyle = '#e0d8c0';
  ctx.lineWidth = size * 0.02;
  ctx.beginPath();
  ctx.moveTo(size * 0.34, wobble + size * 0.02);
  ctx.lineTo(size * 0.3, wobble + size * 0.08);
  ctx.stroke();

  // 小耳朵
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(size * 0.18, wobble - size * 0.16);
  ctx.lineTo(size * 0.24, wobble - size * 0.22);
  ctx.lineTo(size * 0.22, wobble - size * 0.1);
  ctx.closePath();
  ctx.fill();

  // 眼睛
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.3, wobble - size * 0.08, size * 0.02, 0, Math.PI * 2);
  ctx.fill();
}

// ---- 鸟：翅膀拍动 + 飞翔/栖息 ----
function drawBird(size, state, ts, facingRight) {
  const color = '#4080c0';
  const wingFlap = Math.sin(state.frame * Math.PI / 2) * 0.6;
  const isFlying = state.phase === 'flying';

  // 影子（飞行时影子在地面）
  if (isFlying) {
    ctx.fillStyle = 'rgba(0,0,0,0.1)';
    ctx.beginPath();
    ctx.ellipse(0, size * 0.5, size * 0.2, size * 0.05, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  const yOffset = isFlying ? Math.sin(state.frame * 0.2) * size * 0.1 : 0;

  // 身体
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, yOffset, size * 0.18, size * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();

  // 翅膀（拍动动画）
  ctx.fillStyle = '#3070b0';
  ctx.save();
  ctx.translate(-size * 0.05, yOffset - size * 0.05);
  ctx.rotate(wingFlap);
  ctx.beginPath();
  ctx.ellipse(0, -size * 0.08, size * 0.12, size * 0.05, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.translate(size * 0.05, yOffset - size * 0.05);
  ctx.rotate(-wingFlap);
  ctx.beginPath();
  ctx.ellipse(0, -size * 0.08, size * 0.12, size * 0.05, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 头
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(size * 0.15, yOffset - size * 0.08, size * 0.08, 0, Math.PI * 2);
  ctx.fill();

  // 喙
  ctx.fillStyle = '#e0a020';
  ctx.beginPath();
  ctx.moveTo(size * 0.2, yOffset - size * 0.1);
  ctx.lineTo(size * 0.26, yOffset - size * 0.06);
  ctx.lineTo(size * 0.2, yOffset - size * 0.04);
  ctx.closePath();
  ctx.fill();

  // 眼睛
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.17, yOffset - size * 0.1, size * 0.02, 0, Math.PI * 2);
  ctx.fill();

  // 尾羽
  ctx.fillStyle = '#3070b0';
  ctx.beginPath();
  ctx.moveTo(-size * 0.15, yOffset);
  ctx.lineTo(-size * 0.3, yOffset - size * 0.04);
  ctx.lineTo(-size * 0.3, yOffset + size * 0.04);
  ctx.closePath();
  ctx.fill();
}

// ---- 鱼：身体摆动 + 水波纹 ----
function drawFish(size, state, ts) {
  const color = '#60a0d0';
  const tailWag = Math.sin(state.frame * Math.PI / 2) * 0.4;
  const isSwimming = state.phase === 'swimming';

  // 水波纹
  if (state.frame % 3 === 0) {
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, size * 0.3, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 身体
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, 0, size * 0.22, size * 0.1, 0, 0, Math.PI * 2);
  ctx.fill();

  // 尾巴（摆动）
  ctx.save();
  ctx.translate(-size * 0.2, 0);
  ctx.rotate(tailWag);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-size * 0.12, -size * 0.08);
  ctx.lineTo(-size * 0.12, size * 0.08);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // 鳍
  ctx.fillStyle = '#5090c0';
  ctx.beginPath();
  ctx.moveTo(0, -size * 0.08);
  ctx.lineTo(-size * 0.04, -size * 0.14);
  ctx.lineTo(size * 0.04, -size * 0.08);
  ctx.closePath();
  ctx.fill();

  // 眼睛
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.14, -size * 0.02, size * 0.02, 0, Math.PI * 2);
  ctx.fill();
}

// ---- 通用动物绘制（后备） ----
function drawGenericAnimal(size, state, color, ts) {
  const isMoving = state.phase === 'moving';
  const bounce = isMoving ? Math.abs(Math.sin(state.frame * Math.PI / 3)) * ts * 0.06 : 0;
  ctx.fillStyle = 'rgba(0,0,0,0.15)';
  ctx.beginPath();
  ctx.ellipse(0, size * 0.22, size * 0.28, size * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, -bounce, size * 0.28, size * 0.18, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(size * 0.2, -bounce - size * 0.05, size * 0.14, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(size * 0.24, -bounce - size * 0.08, size * 0.03, 0, Math.PI * 2);
  ctx.fill();
}

// =============================================================================
// 生态可视化叠加层
// =============================================================================
// 每 N 帧更新一次生态数据（生态计算较重，不必每帧更新）
let ecoCacheTick = -1;
let ecoCachedData = [];

export function resetEcoCache() {
  ecoCacheTick = -1;
  ecoCachedData = [];
}

/** 从缓存中获取指定世界坐标的生态状态 */
export function getEcoAtWorld(worldX, worldY) {
  const ecoX = Math.floor(worldX / ECO_CELL_SIZE);
  const ecoY = Math.floor(worldY / ECO_CELL_SIZE);
  for (const cell of ecoCachedData) {
    if (cell.ecoX === ecoX && cell.ecoY === ecoY) {
      return cell.state;
    }
  }
  return null;
}

function renderEcologyOverlay(seed, tick) {
  const ecoTick = getEcoTick(tick);

  // 生态 tick 没变时复用缓存
  if (ecoTick === ecoCacheTick) {
    drawEcologyCells(ecoCachedData);
    return;
  }

  const { w, h } = getCanvasSize();
  const worldTL = screenToWorld(0, 0);
  const worldBR = screenToWorld(w, h);

  // 扩展一点缓冲区
  const buf = ECO_CELL_SIZE * 2;
  const ecoData = getEcologyRegion(
    seed,
    worldTL.x - buf, worldTL.y - buf,
    worldBR.x + buf, worldBR.y + buf,
    tick
  );

  ecoCacheTick = ecoTick;
  ecoCachedData = ecoData;
  drawEcologyCells(ecoData);
}

function drawEcologyCells(ecoData) {
  for (const cell of ecoData) {
    const s = cell.state;
    const worldX = cell.worldX;
    const worldY = cell.worldY;
    const sp = worldToScreen(worldX, worldY);
    const sp2 = worldToScreen(worldX + ECO_CELL_SIZE, worldY + ECO_CELL_SIZE);
    const cellW = sp2.x - sp.x;
    const cellH = sp2.y - sp.y;

    if (cellW < 4 || cellH < 4) continue; // 太小不渲染

    // 野火覆盖
    if (s.fire > 0) {
      const alpha = s.fire * 0.6;
      ctx.fillStyle = `rgba(255, ${Math.floor(80 - s.fire * 60)}, 0, ${alpha})`;
      ctx.fillRect(sp.x, sp.y, cellW, cellH);

      // 火焰边缘闪烁
      if (s.fire > 0.5) {
        ctx.fillStyle = `rgba(255, 200, 50, ${s.fire * 0.3})`;
        ctx.fillRect(sp.x + 2, sp.y + 2, cellW - 4, cellH - 4);
      }
    }

    // 湿度可视化（仅在高湿度区域显示蓝色薄雾）
    if (s.humidity > 0.7 && s.fire === 0) {
      const alpha = (s.humidity - 0.7) * 0.3;
      ctx.fillStyle = `rgba(40, 80, 180, ${alpha})`;
      ctx.fillRect(sp.x, sp.y, cellW, cellH);
    }

    // 种群指示器（仅在微观视图下显示，且种群数量足够大时）
    if (cellW > 40) {
      drawPopulationIndicators(sp.x, sp.y, cellW, cellH, s);
    }
  }
}

function drawPopulationIndicators(x, y, w, h, state) {
  const cx = x + w / 2;
  const cy = y + h / 2;

  // 兔子（白色小点）：仅当数量 > 2 时显示
  if (state.rabbits > 2.0) {
    const count = Math.min(4, Math.ceil(state.rabbits / 2));
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2;
      const r = w * 0.25;
      const rx = cx + Math.cos(angle) * r;
      const ry = cy + Math.sin(angle) * r;
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      ctx.beginPath();
      ctx.arc(rx, ry, Math.max(1.5, w * 0.03), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 狼（红色小点）：仅当数量 > 1 时显示
  if (state.wolves > 1.0) {
    const count = Math.min(3, Math.ceil(state.wolves));
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + 0.5;
      const r = w * 0.15;
      const rx = cx + Math.cos(angle) * r;
      const ry = cy + Math.sin(angle) * r;
      ctx.fillStyle = 'rgba(255,80,60,0.8)';
      ctx.beginPath();
      ctx.arc(rx, ry, Math.max(1.5, w * 0.035), 0, Math.PI * 2);
      ctx.fill();
    }
  }
}