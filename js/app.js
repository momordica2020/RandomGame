// =============================================================================
// 模块 9: App - 主程序入口
// 依赖: 所有模块
// 职责: 初始化游戏、绑定 UI 事件、管理游戏循环、HUD 更新、Worker 预加载
// =============================================================================

import { stringToSeed } from './prng.js';
import { clearCache as clearNoiseCache } from './simplex-noise.js';
import { getBiome, canHaveTree, getPlantInfo } from './biome-gen.js';
import { clearCache as clearChunkCache, initWorker, requestChunkAsync, destroyWorker, CHUNK_SIZE } from './chunk-manager.js';
import { getEntityAt, getEntityState, setDeferUncachedBasePos, warmCycleBasePositions } from './entity-manager.js';
import { setDelta, getDelta, clear as clearDeltas } from './delta-store.js';
import * as TimeManager from './time-manager.js';
import * as Renderer from './renderer.js';
import { snapCamera, getTargetCamera } from './renderer.js';
import { clearEcologyCache } from './ecology.js';
import { initAudio, updateAudio, updateAmbience, destroyAudio, setVolume, playSfx } from './audio.js';

let seed = 0;
let animationId = null;
let isDragging = false;
let dragStartX = 0, dragStartY = 0;
let dragCamStartX = 0, dragCamStartY = 0;

// 后台预加载队列
let preloadQueue = [];
let preloadTimer = null;

// 实体 basePos 预热定时器（大 tick 跳跃后按时间片预热，避免卡死）
let entityWarmupTimer = null;
const ENTITY_WARMUP_BUDGET = 200000; // 单次预热累计的随机游走步数上限

// HUD 更新计时器（每 10 帧更新一次文本，减少 DOM 操作）
let hudUpdateCounter = 0;
const HUD_UPDATE_INTERVAL = 10;

export function init() {
  const canvas = document.getElementById('gameCanvas');
  Renderer.init(canvas);

  // 解析初始种子
  seed = stringToSeed(document.getElementById('seedInput').value);

  // 初始相机位置（立即到位，无插值）
  snapCamera(0, 0, 1.5);

  // 初始化 Worker（异步计算噪声）
  initWorker();

  setupUI();
  startLoop();
}

/** 将鼠标事件的 clientX/Y 转为世界坐标 */
function eventToWorld(e) {
  const canvas = document.getElementById('gameCanvas');
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  return Renderer.screenToWorld(sx, sy);
}

/**
 * 大 tick 跳跃后按时间片预热可见区域实体的 basePos。
 * 预热期间未缓存的实体先在出生点占位渲染，随预热完成逐步恢复真实位置，
 * 避免一次性重算上万步随机游走导致主线程卡死。
 */
function startEntityWarmup() {
  if (entityWarmupTimer) {
    clearTimeout(entityWarmupTimer);
    entityWarmupTimer = null;
  }
  setDeferUncachedBasePos(true);

  const { w, h } = Renderer.getCanvasSize();
  const tl = Renderer.screenToWorld(0, 0);
  const br = Renderer.screenToWorld(w, h);
  const startX = Math.floor(tl.x);
  const startY = Math.floor(tl.y);
  const endX = Math.ceil(br.x);
  const endY = Math.ceil(br.y);
  const tick = TimeManager.getTick();

  function warmOnce() {
    // warmCycleBasePositions 读取模块级 seed，重新生成后需停止旧的预热
    const more = warmCycleBasePositions(seed, startX, startY, endX, endY, tick, ENTITY_WARMUP_BUDGET);
    if (more) {
      entityWarmupTimer = setTimeout(warmOnce, 0);
    } else {
      entityWarmupTimer = null;
      setDeferUncachedBasePos(false);
    }
  }
  warmOnce();
}

function setupUI() {
  const canvas = document.getElementById('gameCanvas');

  // Seed 输入
  document.getElementById('btnRegen').addEventListener('click', () => {
    const seedStr = document.getElementById('seedInput').value;
    seed = stringToSeed(seedStr);
    playSfx('click', 0.6);
    TimeManager.setTick(0);
    TimeManager.play();
    clearDeltas();
    clearNoiseCache();
    clearChunkCache();
    clearEcologyCache();
    // 停止可能进行中的实体预热
    if (entityWarmupTimer) {
      clearTimeout(entityWarmupTimer);
      entityWarmupTimer = null;
    }
    setDeferUncachedBasePos(false);
    document.getElementById('btnPause').textContent = '⏸';
    document.getElementById('btnRewind').classList.remove('active');
    TimeManager.setDirection(1);
  });

  // 播放/暂停
  const btnPause = document.getElementById('btnPause');
  btnPause.addEventListener('click', () => {
    const playing = TimeManager.toggle();
    btnPause.textContent = playing ? '⏸' : '▶';
  });

  // 倒播
  document.getElementById('btnRewind').addEventListener('click', () => {
    const dir = TimeManager.getDirection();
    const newDir = dir === 1 ? -1 : 1;
    TimeManager.setDirection(newDir);
    TimeManager.play();
    document.getElementById('btnPause').textContent = '⏸';
    document.getElementById('btnRewind').classList.toggle('active', newDir === -1);
  });

  // 时间轴滑块
  const timeSlider = document.getElementById('timeSlider');
  timeSlider.addEventListener('input', () => {
    TimeManager.pause();
    document.getElementById('btnPause').textContent = '▶';
    const val = parseInt(timeSlider.value);
    // 确保不超过 latestTick
    const max = TimeManager.getLatestTick();
    TimeManager.setTick(Math.min(val, max));
  });

  // 速度按钮
  document.querySelectorAll('.speed-group button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.speed-group button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const spd = parseInt(btn.dataset.speed);
      TimeManager.setSpeed(spd);
      if (!TimeManager.isPlaying()) {
        TimeManager.play();
        document.getElementById('btnPause').textContent = '⏸';
      }
    });
  });

  // 快进 100 年
  document.getElementById('btnFastForward').addEventListener('click', () => {
    const TICKS_PER_YEAR = TimeManager.TICKS_PER_DAY * 365;
    const targetTick = TimeManager.getTick() + TICKS_PER_YEAR * 100;
    TimeManager.setTick(targetTick);
    TimeManager.pause();
    document.getElementById('btnPause').textContent = '▶';
    clearEcologyCache();
    if (typeof Renderer.resetEcoCache === 'function') {
      Renderer.resetEcoCache();
    }
    // 大 tick 跳跃后按时间片预热实体 basePos，避免随机游走重算导致卡死
    startEntityWarmup();
  });

  // 生态可视化开关
  const btnToggleEco = document.getElementById('btnToggleEco');
  btnToggleEco.addEventListener('click', () => {
    const on = Renderer.toggleEcologyOverlay();
    btnToggleEco.classList.toggle('active', on);
  });

  // 天气效果开关
  const btnToggleWeather = document.getElementById('btnToggleWeather');
  btnToggleWeather.addEventListener('click', () => {
    const on = Renderer.toggleWeatherEffects();
    btnToggleWeather.classList.toggle('active', on);
  });

  // 音效开关
  let audioOn = true;
  const btnToggleAudio = document.getElementById('btnToggleAudio');
  btnToggleAudio.addEventListener('click', () => {
    audioOn = !audioOn;
    btnToggleAudio.classList.toggle('active', audioOn);
    btnToggleAudio.textContent = audioOn ? '🔊 音效' : '🔇 静音';
    setVolume(audioOn ? 0.6 : 0);
  });

  // Canvas 交互: 拖拽平移 + 点击破坏 + 音频初始化
  canvas.addEventListener('mousedown', (e) => {
    // 首次用户交互时初始化音频（满足浏览器自动播放策略）
    initAudio();

    if (e.button === 0) {
      isDragging = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      const cam = Renderer.getCamera();
      dragCamStartX = cam.x;
      dragCamStartY = cam.y;
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (isDragging) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      const tCam = getTargetCamera();
      const ts = tCam.zoom * 32;
      Renderer.setCamera(
        dragCamStartX - dx / ts,
        dragCamStartY - dy / ts,
        tCam.zoom
      );
    }
    updateTooltip(e);
  });

  window.addEventListener('mouseup', (e) => {
    if (isDragging) {
      const dx = Math.abs(e.clientX - dragStartX);
      const dy = Math.abs(e.clientY - dragStartY);
      if (dx < 3 && dy < 3) {
        handleClick(e);
      }
      isDragging = false;
    }
  });

  // 滚轮缩放（基于目标值累乘，平滑插值在渲染层完成）
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const cam = getTargetCamera();
    const zoomFactor = e.deltaY < 0 ? 1.15 : 0.87;
    const newZoom = Math.max(0.1, Math.min(5, cam.zoom * zoomFactor));
    Renderer.setCamera(cam.x, cam.y, newZoom);

    // 缩放停止后预加载周围 Chunk
    schedulePreload();
  }, { passive: false });

  // 鼠标离开 canvas 时隐藏 tooltip
  canvas.addEventListener('mouseleave', () => {
    document.getElementById('tooltip').style.display = 'none';
  });

  // 窗口大小调整
  window.addEventListener('resize', () => {
    Renderer.resizeCanvas();
  });
}

/**
 * 后台预加载可见范围周围的 Chunk（通过 Worker 异步计算）
 */
function schedulePreload() {
  if (preloadTimer) clearTimeout(preloadTimer);
  preloadTimer = setTimeout(() => {
    const cam = Renderer.getCamera();
    const canvasSize = Renderer.getCanvasSize();
    const { w, h } = canvasSize;
    const tick = TimeManager.getTick();
    const cal = TimeManager.getCalendar(tick);
    const season = cal.season ? cal.season.id : null;

    // 计算当前可见 Chunk 范围
    const worldTL = Renderer.screenToWorld(0, 0);
    const worldBR = Renderer.screenToWorld(w, h);
    const startCx = Math.floor(worldTL.x / CHUNK_SIZE);
    const startCy = Math.floor(worldTL.y / CHUNK_SIZE);
    const endCx = Math.floor(worldBR.x / CHUNK_SIZE);
    const endCy = Math.floor(worldBR.y / CHUNK_SIZE);

    // 预加载周围一圈 Chunk
    const preloadRange = 2;
    for (let cy = startCy - preloadRange; cy <= endCy + preloadRange; cy++) {
      for (let cx = startCx - preloadRange; cx <= endCx + preloadRange; cx++) {
        requestChunkAsync(seed, cx, cy, season);
      }
    }
  }, 150);
}

/**
 * 每帧更新音频四层：天气音效 + 生物群系环境音 + BGM + 音效
 * 以镜头中心所在的生物群系/天气/昼夜驱动
 */
function updateAudioLayers(tick) {
  const cam = Renderer.getCamera();
  const camX = Math.floor(cam.x);
  const camY = Math.floor(cam.y);
  const cal = TimeManager.getCalendar(tick);
  const night = cal.dayPhase.id === 'night' || cal.dayPhase.id === 'predawn';
  const weather = TimeManager.getWeather(seed, camX, camY, tick);
  const biome = getBiome(seed, camX, camY);
  updateAudio(weather.id);            // Layer 1: 天气（合成）
  updateAmbience(biome.id, night, weather.id); // Layer 2+3: 环境音 + BGM
}

function updateTooltip(e) {
  const world = eventToWorld(e);
  const gx = Math.floor(world.x);
  const gy = Math.floor(world.y);
  const biome = getBiome(seed, gx, gy);
  const tick = TimeManager.getTick();
  const season = TimeManager.getCalendar(tick).season ? TimeManager.getCalendar(tick).season.id : null;
  const delta = getDelta(gx, gy, tick);

  let label = delta ? delta.newType.label : biome.label;
  const entity = getEntityAt(seed, gx, gy);
  if (entity && !delta) {
    const state = getEntityState(seed, entity.entityId, tick, entity.baseX, entity.baseY, entity.type);
    const phaseLabel = { eating: '吃草', hunting: '捕猎', moving: '移动', blocked: '受阻', perching: '栖息', drifting: '漂浮', flying: '飞翔', swimming: '游弋' }[state.phase] || state.phase;
    label += ` | ${entity.type.label}(${phaseLabel})`;
  }

  // 植物信息（无动物、无树木遮挡时）
  const plant = getPlantInfo(seed, gx, gy, tick, season);
  if (plant && !entity && !delta && !canHaveTree(seed, gx, gy)) {
    const stageLabels = ['幼苗', '生长', '成熟', '凋零'];
    label += ` | ${plant.label}(${plant.status}·${stageLabels[plant.growthStage]})`;
  }

  const tooltip = document.getElementById('tooltip');
  tooltip.textContent = `(${gx}, ${gy}) ${label}`;
  tooltip.style.display = 'block';
  tooltip.style.left = (e.clientX + 18) + 'px';
  tooltip.style.top = (e.clientY + 18) + 'px';
}

function handleClick(e) {
  const world = eventToWorld(e);
  const gx = Math.floor(world.x);
  const gy = Math.floor(world.y);
  const tick = TimeManager.getTick();

  const delta = getDelta(gx, gy, tick);
  if (delta) return;

  // 检查点击位置周围是否有动物（扩大碰撞检测范围）
  const entity = findEntityNear(seed, gx, gy, tick);
  if (entity) {
    hidePlantInfo();
    showEntityInfo(entity.entity, entity.gx, entity.gy, e);
    return;
  }

  // 非树木瓦片：若长有植物则显示植物信息面板（类似动物的查看方式）
  if (!canHaveTree(seed, gx, gy)) {
    const season = TimeManager.getCalendar(tick).season ? TimeManager.getCalendar(tick).season.id : null;
    const plant = getPlantInfo(seed, gx, gy, tick, season);
    if (plant) {
      hideEntityInfo();
      showPlantInfo(plant, gx, gy, e);
      return;
    }
  }

  // 点击空白处关闭面板
  hideEntityInfo();
  hidePlantInfo();

  if (canHaveTree(seed, gx, gy)) {
    const STUMP = { id: 'stump', color: '#8b6914', label: '树桩' };
    setDelta(gx, gy, tick, STUMP);
    playSfx('chop', 0.85);
    flashCell(gx, gy);
  }
}

// 在目标位置周围搜索最近的实体
// 搜索范围扩大到 5×5，因为动物会周期性漫游到出生点附近
function findEntityNear(seed, gx, gy, tick) {
  let best = null;
  let bestDist = Infinity;
  const clickX = gx + 0.5;
  const clickY = gy + 0.5;
  // 点击容差：动物大小 + 1 格（世界单位）
  const CLICK_TOLERANCE = 1.5;

  const SEARCH_RADIUS = 5;
  for (let dx = -SEARCH_RADIUS; dx <= SEARCH_RADIUS; dx++) {
    for (let dy = -SEARCH_RADIUS; dy <= SEARCH_RADIUS; dy++) {
      const nx = gx + dx;
      const ny = gy + dy;
      const entity = getEntityAt(seed, nx, ny);
      if (!entity) continue;

      const state = getEntityState(seed, entity.entityId, tick, entity.baseX, entity.baseY, entity.type);
      if (!state) continue;

      // 计算实体实际渲染位置与点击位置的距离
      const dist = Math.hypot(state.x - clickX, state.y - clickY);
      // 用动物 size 作为命中半径，外加点击容差
      const hitRadius = (entity.type.size || 0.5) + CLICK_TOLERANCE;
      if (dist < hitRadius && dist < bestDist) {
        bestDist = dist;
        best = { entity, gx: nx, gy: ny, state };
      }
    }
  }
  return best;
}

function flashCell(gx, gy) {
  const canvas = document.getElementById('gameCanvas');
  const rect = canvas.getBoundingClientRect();
  const sp = Renderer.worldToScreen(gx, gy);
  const sp2 = Renderer.worldToScreen(gx + 1, gy + 1);
  const size = Math.max(4, sp2.x - sp.x);

  const flash = document.createElement('div');
  flash.style.cssText = `
    position: fixed;
    left: ${rect.left + sp.x}px;
    top: ${rect.top + sp.y}px;
    width: ${size}px;
    height: ${size}px;
    background: rgba(255,200,50,0.5);
    pointer-events: none;
    z-index: 30;
    border-radius: 2px;
    transition: opacity 0.35s ease-out;
  `;
  document.body.appendChild(flash);
  requestAnimationFrame(() => { flash.style.opacity = '0'; });
  setTimeout(() => flash.remove(), 400);
}

// =============================================================================
// 动物信息面板
// =============================================================================
let selectedEntity = null; // 当前选中的实体 { entity, gx, gy }

function showEntityInfo(entity, gx, gy, e) {
  selectedEntity = { entity, gx, gy };
  updateEntityInfoPanel(e);
  document.getElementById('entityInfo').style.display = 'block';
}

function hideEntityInfo() {
  selectedEntity = null;
  document.getElementById('entityInfo').style.display = 'none';
}

function updateEntityInfoPanel(clickEvent) {
  if (!selectedEntity) return;
  const { entity, gx, gy } = selectedEntity;
  const tick = TimeManager.getTick();
  const state = getEntityState(seed, entity.entityId, tick, entity.baseX, entity.baseY, entity.type);
  if (!state) return;

  const panel = document.getElementById('entityInfo');
  const canvas = document.getElementById('gameCanvas');
  const rect = canvas.getBoundingClientRect();

  // 将世界坐标转换为屏幕坐标
  const sp = Renderer.worldToScreen(state.x, state.y);
  let left = rect.left + sp.x + 20;
  let top = rect.top + sp.y - 60;

  // 防止面板超出屏幕
  if (left + 200 > window.innerWidth) left = rect.left + sp.x - 220;
  if (top < 10) top = 10;
  if (top + 180 > window.innerHeight) top = window.innerHeight - 190;

  panel.style.left = left + 'px';
  panel.style.top = top + 'px';

  // 状态标签
  const phaseLabels = { eating: '吃草', hunting: '捕猎', moving: '移动中', blocked: '受阻', perching: '栖息', drifting: '漂浮', flying: '飞翔中', swimming: '游弋中' };
  const phaseLabel = phaseLabels[state.phase] || state.phase;
  const phaseColor = state.phase === 'eating' ? '#80c060'
    : state.phase === 'hunting' ? '#e07030'
    : (state.phase === 'moving' || state.phase === 'flying' || state.phase === 'swimming') ? '#60c0ff'
    : (state.phase === 'perching' || state.phase === 'drifting') ? '#c0a060'
    : '#ff8060';

  // 标题
  document.getElementById('entityInfoTitle').innerHTML =
    `<span style="color:${entity.type.color};">●</span> ${entity.type.label}`;

  // 详细信息
  const worldX = state.x.toFixed(1);
  const worldY = state.y.toFixed(1);
  const gridX = state.gridX || gx;
  const gridY = state.gridY || gy;
  const personalTick = state.personalTick || 0;

  document.getElementById('entityInfoBody').innerHTML =
    `<span class="label">世界坐标</span> <span class="value">(${worldX}, ${worldY})</span><br>` +
    `<span class="label">网格坐标</span> <span class="value">(${gridX}, ${gridY})</span><br>` +
    `<span class="label">当前状态</span> <span class="value" style="color:${phaseColor}">${phaseLabel}</span><br>` +
    `<span class="label">实体 ID</span> <span class="value">${entity.entityId.toString(16).substring(0, 8)}</span><br>` +
    `<span class="label">周期 Tick</span> <span class="value">${personalTick} / ${300}</span>`;
}

// 关闭按钮
document.getElementById('entityInfoClose').addEventListener('click', (e) => {
  e.stopPropagation();
  hideEntityInfo();
});

// ESC 关闭
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    hideEntityInfo();
    hidePlantInfo();
  }
});

// =============================================================================
// 植物信息面板（点击植物查看生长阶段与季节状态，类似动物）
// =============================================================================
let selectedPlant = null; // 当前选中的植物 { gx, gy }

// 各植物类型颜色圆点（与渲染配色一致）
const PLANT_COLORS = {
  bush: '#5a8a30', flower: '#e060c0', mushroom: '#c04030', fern: '#3a7a2a',
  reed: '#5a7a3a', cactus: '#4a7a3a', rock: '#8a8a85', grass: '#6a9a40',
};

function showPlantInfo(plant, gx, gy, e) {
  selectedPlant = { gx, gy };
  updatePlantInfoPanel();
  document.getElementById('plantInfo').style.display = 'block';
}

function hidePlantInfo() {
  selectedPlant = null;
  document.getElementById('plantInfo').style.display = 'none';
}

function updatePlantInfoPanel() {
  if (!selectedPlant) return;
  const { gx, gy } = selectedPlant;
  const tick = TimeManager.getTick();
  const season = TimeManager.getCalendar(tick).season ? TimeManager.getCalendar(tick).season.id : null;
  const plant = getPlantInfo(seed, gx, gy, tick, season);
  if (!plant) {
    hidePlantInfo();
    return;
  }

  const panel = document.getElementById('plantInfo');
  const canvas = document.getElementById('gameCanvas');
  const rect = canvas.getBoundingClientRect();

  // 植物静止于所在瓦片中心，用瓦片中心定位面板
  const sp = Renderer.worldToScreen(gx + 0.5, gy + 0.5);
  let left = rect.left + sp.x + 20;
  let top = rect.top + sp.y - 60;

  // 防止面板超出屏幕
  if (left + 200 > window.innerWidth) left = rect.left + sp.x - 220;
  if (top < 10) top = 10;
  if (top + 180 > window.innerHeight) top = window.innerHeight - 190;

  panel.style.left = left + 'px';
  panel.style.top = top + 'px';

  // 生长阶段标签与颜色
  const stageLabels = ['幼苗', '生长', '成熟', '凋零'];
  const stageColors = ['#80c060', '#a0d080', '#e0e060', '#a09080'];
  const stageLabel = stageLabels[plant.growthStage] || '未知';
  const stageColor = stageColors[plant.growthStage] || '#80c060';

  document.getElementById('plantInfoTitle').innerHTML =
    `<span style="color:${PLANT_COLORS[plant.type] || '#6aaa40'};">●</span> ${plant.label}`;

  document.getElementById('plantInfoBody').innerHTML =
    `<span class="label">网格坐标</span> <span class="value">(${gx}, ${gy})</span><br>` +
    `<span class="label">生长阶段</span> <span class="value" style="color:${stageColor}">${stageLabel}</span><br>` +
    `<span class="label">季节状态</span> <span class="value">${plant.status}</span><br>` +
    `<span class="label">茂密程度</span> <span class="value">${(plant.density * 100).toFixed(0)}%</span>`;
}

// 关闭按钮
document.getElementById('plantInfoClose').addEventListener('click', (e) => {
  e.stopPropagation();
  hidePlantInfo();
});

// =============================================================================
// HUD 更新
// =============================================================================
function updateHUD(tick) {
  hudUpdateCounter++;
  if (hudUpdateCounter < HUD_UPDATE_INTERVAL) return;
  hudUpdateCounter = 0;

  const cal = TimeManager.getCalendar(tick);
  const cam = Renderer.getCamera();
  const cx = Math.floor(cam.x / CHUNK_SIZE);
  const cy = Math.floor(cam.y / CHUNK_SIZE);

  // 坐标
  document.getElementById('hudCoord').textContent =
    `坐标: (${Math.floor(cam.x)}, ${Math.floor(cam.y)})`;

  // 区块 + 地貌
  const biome = getBiome(seed, Math.floor(cam.x), Math.floor(cam.y));
  document.getElementById('hudChunk').textContent =
    `区块: (${cx}, ${cy}) | ${biome.label}`;

  // 日历
  document.getElementById('hudCalendar').textContent =
    `第${cal.year}年 ${cal.monthName}${cal.dayOfMonth}日`;

  // 时间
  document.getElementById('hudTime').textContent =
    `${cal.dayPhase.label} ${cal.timeStr}`;

  // 季节
  document.getElementById('hudSeason').textContent = cal.season.label;

  // 天气
  const weather = TimeManager.getWeather(seed, Math.floor(cam.x), Math.floor(cam.y), tick);
  document.getElementById('hudWeather').textContent =
    `${weather.icon} ${weather.label}`;

  // 生态信息（仅在用户开启生态可视化时查询）
  if (Renderer.isEcologyOverlayOn()) {
    const eco = Renderer.getEcoAtWorld(cam.x, cam.y);
    if (eco) {
      document.getElementById('hudEco').innerHTML =
        `湿度:${(eco.humidity*100).toFixed(0)}% 植被:${(eco.vegetation*100).toFixed(0)}% ` +
        `${eco.vegType==='forest'?'森林':eco.vegType==='grass'?'草地':'裸地'} ` +
        `兔:${eco.rabbits.toFixed(1)} 狼:${eco.wolves.toFixed(1)}` +
        (eco.fire > 0 ? ` <span style="color:#ff6030">🔥火</span>` : '');
    }
  }
}

// =============================================================================
// 游戏循环
// =============================================================================
function startLoop() {
  let lastTime = performance.now();
  const TARGET_FPS = 60;
  const FRAME_TIME = 1000 / TARGET_FPS;

  const timeSlider = document.getElementById('timeSlider');
  const tickDisplay = document.getElementById('tickDisplay');
  const btnPause = document.getElementById('btnPause');
  const info = document.getElementById('info');

  function loop(timestamp) {
    const elapsed = timestamp - lastTime;
    if (elapsed >= FRAME_TIME) {
      lastTime = timestamp - (elapsed % FRAME_TIME);

      const tick = TimeManager.update();
      const latestTick = TimeManager.getLatestTick();

      // 动态更新时间轴滑块最大值
      const sliderMax = Math.max(latestTick, 1000);
      if (parseInt(timeSlider.max) < sliderMax) {
        timeSlider.max = sliderMax;
      }

      // 更新滑块位置（仅在非拖拽时）
      if (document.activeElement !== timeSlider) {
        timeSlider.value = tick;
      }

      // 更新 HUD
      updateHUD(tick);

      // Tick 显示
      tickDisplay.textContent = `Tick: ${tick}`;

      // 播放/暂停按钮
      btnPause.textContent = TimeManager.isPlaying() ? '⏸' : '▶';

      // LOD 指示器
      const zoom = Renderer.getCamera().zoom;
      const lodLabel = zoom < 0.38 ? '宏观' : zoom < 0.45 ? '过渡' : zoom < 0.6 ? '中观' : '微观';
      info.textContent = `拖拽平移 | 滚轮缩放 | 点击动植物查看详情 | LOD: ${lodLabel} (${zoom.toFixed(2)}x)`;

      // 更新动物/植物信息面板位置（跟随实体移动或随季节变化）
      if (selectedEntity) updateEntityInfoPanel();
      if (selectedPlant) updatePlantInfoPanel();

      // 音频分层跟随镜头生物群系/天气/昼夜
      updateAudioLayers(tick);

      Renderer.render(seed, tick);
    }

    animationId = requestAnimationFrame(loop);
  }

  animationId = requestAnimationFrame(loop);

  // 备用定时器
  const fallbackInterval = setInterval(() => {
    if (!animationId) {
      clearInterval(fallbackInterval);
      return;
    }
    const now = performance.now();
    if (now - lastTime >= FRAME_TIME) {
      lastTime = now - (now - lastTime) % FRAME_TIME;
      const tick = TimeManager.update();
      const latestTick = TimeManager.getLatestTick();

      const sliderMax = Math.max(latestTick, 1000);
      if (parseInt(timeSlider.max) < sliderMax) {
        timeSlider.max = sliderMax;
      }

      if (document.activeElement !== timeSlider) {
        timeSlider.value = tick;
      }

      updateHUD(tick);

      tickDisplay.textContent = `Tick: ${tick}`;
      btnPause.textContent = TimeManager.isPlaying() ? '⏸' : '▶';
      const zoom = Renderer.getCamera().zoom;
      const lodLabel = zoom < 0.38 ? '宏观' : zoom < 0.45 ? '过渡' : zoom < 0.6 ? '中观' : '微观';
      info.textContent = `拖拽平移 | 滚轮缩放 | 点击动植物查看详情 | LOD: ${lodLabel} (${zoom.toFixed(2)}x)`;
      updateAudioLayers(tick);
      Renderer.render(seed, tick);
    }
  }, FRAME_TIME);
}