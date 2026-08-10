// =============================================================================
// 模块 8: Renderer - Chunk 管线渲染器 + LOD 多细节层次 + 昼夜/天气
// 依赖: ChunkManager, EntityManager, DeltaStore, BiomeGen, TimeManager
// 职责: 根据缩放级别自动切换渲染策略，渲染昼夜叠加层和天气粒子
// =============================================================================

import { generateChunk, getChunkCanvas, getChunkDominantColor, CHUNK_SIZE, BASE_TILE_SIZE, CHUNK_CANVAS_SIZE } from './chunk-manager.js';
import { getEntityAt, getEntityState } from './entity-manager.js';
import { getDelta, getAllDeltas } from './delta-store.js';
import { beginFrame } from './biome-gen.js';
import { getCalendar, getWeather, getWeatherSeed } from './time-manager.js';
import { getEcoTick, getEcologyRegion, ECO_CELL_SIZE } from './ecology.js';

// ---- LOD 阈值 ----
const LOD_MICRO_THRESHOLD = 0.4;   // zoom >= 0.4 → 微观细节
const LOD_ENTITY_THRESHOLD = 0.6;  // zoom >= 0.6 → 显示实体

let canvas, ctx;
let cameraX = 0, cameraY = 0;
let zoom = 1;
let tileSize = 32;

// 缩放防抖
let zoomDebounceTimer = null;
let isZooming = false;

// ---- 显示开关 ----
let showEcologyOverlay = false;  // 生态可视化，默认关闭
let showWeatherEffects = true;   // 天气效果，默认开启

// ---- 渐进式 Chunk 加载 ----
// 记录哪些 Chunk 已被请求异步生成（避免重复请求）
const pendingChunks = new Set();
const MAX_CHUNK_GEN_PER_FRAME = 3; // 每帧最多同步生成 N 个 Chunk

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

export function setCamera(x, y, z) {
  cameraX = x;
  cameraY = y;
  zoom = z;
  tileSize = Math.max(4, Math.min(128, 32 * zoom));

  isZooming = true;
  if (zoomDebounceTimer) clearTimeout(zoomDebounceTimer);
  zoomDebounceTimer = setTimeout(() => {
    isZooming = false;
  }, 100);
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
  if (zoom < LOD_MICRO_THRESHOLD) return 'macro';
  return 'micro';
}

// =============================================================================
// 主渲染入口
// =============================================================================
export function render(seed, tick) {
  const lod = getCurrentLOD();
  const cal = getCalendar(tick);
  const season = cal.season ? cal.season.id : null;

  if (lod === 'macro') {
    renderMacro(seed, tick, season);
  } else {
    renderMicro(seed, tick, season);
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

  // 生态可视化叠加层（仅在微观模式下显示，且用户开启）
  if (lod === 'micro' && showEcologyOverlay) {
    renderEcologyOverlay(seed, tick);
  }
}

// =============================================================================
// 微观渲染管线 (zoom >= 0.4): 渐进式 Chunk 加载
// =============================================================================
function renderMicro(seed, tick, season) {
  const { w, h } = getCanvasSize();
  const ts = tileSize;

  ctx.fillStyle = '#0a0a1a';
  ctx.fillRect(0, 0, w, h);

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
        // 无缓存：先用主导色快速填充
        const color = getChunkDominantColor(seed, cx, cy, season);
        ctx.fillStyle = color;
        ctx.fillRect(sx, sy, ss, ss);

        // 异步生成完整 Chunk（限制每帧生成数量）
        const key = `${seed}|${cx}|${cy}|${season}`;
        if (!pendingChunks.has(key) && genCount < MAX_CHUNK_GEN_PER_FRAME) {
          pendingChunks.add(key);
          genCount++;
          setTimeout(() => {
            generateChunk(seed, cx, cy, season);
            pendingChunks.delete(key);
          }, 0);
        }
      }
    }
  }

  // 网格线
  if (ts > 12) {
    ctx.strokeStyle = 'rgba(255,255,255,0.03)';
    ctx.lineWidth = 0.5;
    for (let gx = startX; gx <= endX; gx++) {
      for (let gy = startY; gy <= endY; gy++) {
        const sp = worldToScreen(gx, gy);
        ctx.strokeRect(sp.x, sp.y, ts, ts);
      }
    }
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
// =============================================================================
let weatherParticles = [];
let lastWeatherTick = -1;
let lastWeatherId = '';

function renderWeatherParticles(seed, tick, weather, cal) {
  if (weather.id === 'sunny') {
    weatherParticles = [];
    lastWeatherTick = -1;
    lastWeatherId = '';
    return;
  }

  const { w, h } = getCanvasSize();
  const weatherSeed = getWeatherSeed(seed, Math.floor(cameraX), Math.floor(cameraY), tick);

  // 仅当天气类型真正变化时才重新生成粒子（不再按 tick 周期重置）
  if (weather.id !== lastWeatherId) {
    lastWeatherId = weather.id;
    weatherParticles = generateParticles(weather.id, weatherSeed, w, h);
  }

  // 绘制粒子（使用连续 tick 避免跳跃）
  drawParticles(weather.id, tick, w, h);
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

function drawParticles(weatherId, tick, w, h) {
  // 动态风力：随时间变化的风向和强度
  const windTime = tick * 0.015;
  const baseWind = Math.sin(windTime * 0.7) * 0.6 + Math.cos(windTime * 0.31) * 0.3;
  const gustWind = Math.sin(windTime * 0.13) * 1.2; // 阵风
  const windStrength = baseWind + (gustWind > 0.8 ? gustWind : 0);

  // 雨幕整体速度波动（模拟雨势变化）
  const rainIntensity = 0.8 + Math.sin(windTime * 0.23) * 0.2 + Math.abs(gustWind) * 0.15;

  // 使用周期性 tick 避免大数浮点精度问题导致取模异常
  const CYCLE = 10000;
  const cycleTick = tick % CYCLE;
  const cycleHeight = h + 60;

  for (const p of weatherParticles) {
    // 下落速度：始终为正，确保雨滴只向下落
    const fallSpeed = Math.max(0.3, p.speed * rainIntensity * 0.35);
    const rawY = (p.y + fallSpeed * cycleTick + p.phaseOffset * 120) % cycleHeight;
    const y = rawY - 30;

    if (weatherId === 'snow') {
      // 雪花：柔和飘动，多层正弦叠加
      const sway1 = Math.sin(tick * 0.025 + p.phaseOffset * 6.28) * 18;
      const sway2 = Math.cos(tick * 0.017 + p.phaseOffset * 4.5) * 8;
      const x = (p.x + sway1 + sway2 + windStrength * tick * 0.015 + w) % w;

      ctx.fillStyle = `rgba(255,255,255,${p.opacity})`;
      ctx.beginPath();
      ctx.arc(x, y, p.size, 0, Math.PI * 2);
      ctx.fill();

      // 大雪花加微光晕
      if (p.size > 2.5) {
        ctx.fillStyle = `rgba(255,255,255,${p.opacity * 0.3})`;
        ctx.beginPath();
        ctx.arc(x, y, p.size * 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      // 雨滴：轻微水平摆动 + 风向偏移
      const sway = Math.sin(tick * p.swayFreq + p.phaseOffset * 6.28) * p.swayAmp;
      const x = (p.x + sway + windStrength * 0.8 + w) % w;

      // 雨滴颜色：根据长度和速度变化
      const r = 140 + Math.floor(p.length * 1.5);
      const g = 180 + Math.floor(p.length * 0.8);
      const b = 230 + Math.floor(p.speed * 2);

      ctx.strokeStyle = `rgba(${r},${g},${b},${p.opacity})`;
      ctx.lineWidth = p.size;
      ctx.beginPath();

      // 雨滴倾斜角度受风力影响，但始终向下
      const windAngle = windStrength * 0.3 + sway * 0.05;
      const endX = x + windAngle;
      const endY = y + Math.max(5, p.length); // 确保雨滴始终向下

      ctx.moveTo(x, y);
      ctx.lineTo(endX, endY);
      ctx.stroke();

      // 暴风雨：雨滴尾端加模糊光晕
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
    // 暗角
    const vignette = ctx.createRadialGradient(w / 2, h / 2, w * 0.4, w / 2, h / 2, w * 0.75);
    vignette.addColorStop(0, 'rgba(0,0,0,0)');
    vignette.addColorStop(1, 'rgba(10,10,30,0.35)');
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, w, h);

    // 闪电闪烁（基于确定性种子）
    const lightningSeed = (getWeatherSeed(0, 0, 0, tick) * 7919 + tick) % 10000;
    if (lightningSeed % 100 < 3) {
      const flashAlpha = 0.08 + (lightningSeed % 30) / 100 * 0.15;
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
  const cx = sx;
  const cy = sy;
  const size = type.size * ts;

  ctx.save();
  ctx.translate(cx, cy);

  if (state.phase === 'eating') {
    const bob = Math.sin(state.frame * Math.PI / 5) * ts * 0.05;
    drawAnimalBody(0, bob, size, type.color);

    if (state.frame % 3 === 0) {
      ctx.fillStyle = '#4a8c3f';
      ctx.beginPath();
      ctx.arc(size * 0.3, -size * 0.3, size * 0.12, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (state.phase === 'moving') {
    const bounce = Math.abs(Math.sin(state.frame * Math.PI / 3)) * ts * 0.08;
    drawAnimalBody(0, -bounce, size, type.color);

    if (state.dir) {
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      ctx.beginPath();
      ctx.arc(state.dir.dx * size * 0.3, state.dir.dy * size * 0.3, size * 0.1, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    drawAnimalBody(0, 0, size, type.color);
    ctx.fillStyle = 'rgba(255,0,0,0.3)';
    ctx.beginPath();
    ctx.arc(0, -size * 0.4, size * 0.08, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

function drawAnimalBody(cx, cy, size, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(cx, cy, size * 0.3, size * 0.2, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx + size * 0.2, cy - size * 0.05, size * 0.15, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#111';
  ctx.beginPath();
  ctx.arc(cx + size * 0.25, cy - size * 0.08, size * 0.04, 0, Math.PI * 2);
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