// =============================================================================
// 模块 7: TimeManager - 全局 Tick 控制器 + 日历系统 + 昼夜/季节/天气
// 依赖: PRNG (hashCoordinate)
// 职责: 管理无限时间轴、年月日季节昼夜天气、仅允许回溯
// =============================================================================

import { hashCoordinate } from './prng.js';

// ---- 时间常量 ----
export const TICKS_PER_DAY = 1200;        // 每天 1200 ticks (20秒@60fps)
const DAYS_PER_YEAR = 365;

// 每月天数（非闰年）
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_NAMES = ['一月','二月','三月','四月','五月','六月','七月','八月','九月','十月','十一月','十二月'];

// ---- 季节 ----
export const SEASONS = {
  SPRING: { id: 'spring', label: '春', startDay: 0,   endDay: 89 },
  SUMMER: { id: 'summer', label: '夏', startDay: 90,  endDay: 180 },
  AUTUMN: { id: 'autumn', label: '秋', startDay: 181, endDay: 272 },
  WINTER: { id: 'winter', label: '冬', startDay: 273, endDay: 364 },
};

// ---- 天气类型 ----
export const WEATHERS = {
  SUNNY:  { id: 'sunny',  label: '晴', icon: '☀' },
  RAIN:   { id: 'rain',   label: '雨', icon: '🌧' },
  SNOW:   { id: 'snow',   label: '雪', icon: '❄' },
  STORM:  { id: 'storm',  label: '暴风雨', icon: '⛈' },
};

// ---- 昼夜阶段 ----
const DAY_PHASES = {
  DAWN:     { id: 'dawn',     label: '黎明', start: 0,    end: 100 },
  DAY:      { id: 'day',      label: '白天', start: 100,  end: 500 },
  DUSK:     { id: 'dusk',     label: '黄昏', start: 500,  end: 600 },
  NIGHT:    { id: 'night',    label: '夜晚', start: 600,  end: 1100 },
  PREDAWN:  { id: 'predawn',  label: '拂晓', start: 1100, end: 1200 },
};

// ---- 状态 ----
let tick = 0;
let playing = true;
let direction = 1;
let speed = 1;
let latestTick = 0;  // 玩家到达过的最新 tick（正播时扩展，倒播时不扩展）

// 缓存当前帧的日历计算结果
let cachedCalendar = null;
let cachedTick = -1;

export function getTick() { return tick; }
export function getLatestTick() { return latestTick; }

export function setTick(t) {
  tick = Math.max(0, Math.round(t));
  // 设置 tick 时也更新 latestTick（允许跳转到未来）
  if (tick > latestTick) latestTick = tick;
}

export function isPlaying() { return playing; }
export function getDirection() { return direction; }
export function getSpeed() { return speed; }

export function play() { playing = true; }
export function pause() { playing = false; }
export function toggle() { playing = !playing; return playing; }
export function setDirection(d) { direction = d; }
export function setSpeed(s) { speed = s; }

/**
 * 每帧更新，返回当前 tick
 */
export function update() {
  if (playing) {
    let nextTick = tick + direction * speed;
    if (nextTick < 0) nextTick = 0;
    tick = nextTick;

    // 正播时扩展 latestTick，倒播时不扩展
    if (direction > 0 && tick > latestTick) {
      latestTick = tick;
    }

    // 到达 0 自动暂停
    if (tick <= 0) {
      playing = false;
    }
  }
  return tick;
}

// =============================================================================
// 日历计算（纯函数）
// =============================================================================

/**
 * 获取日历信息（带缓存）
 */
export function getCalendar(t) {
  if (t === cachedTick && cachedCalendar) return cachedCalendar;
  cachedTick = t;
  cachedCalendar = computeCalendar(t);
  return cachedCalendar;
}

function computeCalendar(t) {
  const totalDays = Math.floor(t / TICKS_PER_DAY);
  const dayTick = ((t % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY;
  const year = Math.floor(totalDays / DAYS_PER_YEAR) + 1;
  const dayOfYear = totalDays % DAYS_PER_YEAR;

  // 计算月份和日期
  let month = 0;
  let remaining = dayOfYear;
  for (let m = 0; m < 12; m++) {
    if (remaining < MONTH_DAYS[m]) { month = m; break; }
    remaining -= MONTH_DAYS[m];
    if (m === 11) { month = 11; remaining = Math.min(remaining, MONTH_DAYS[11] - 1); }
  }
  const dayOfMonth = remaining + 1;

  // 季节
  let season = SEASONS.SPRING;
  for (const s of Object.values(SEASONS)) {
    if (dayOfYear >= s.startDay && dayOfYear <= s.endDay) { season = s; break; }
  }

  // 昼夜
  let dayPhase = DAY_PHASES.NIGHT;
  for (const p of Object.values(DAY_PHASES)) {
    if (dayTick >= p.start && dayTick < p.end) { dayPhase = p; break; }
  }

  // 昼夜因子 [0, 1]: 0=全黑, 1=全亮
  const brightness = computeBrightness(dayTick);

  return {
    tick: t,
    totalDays,
    dayTick,
    year,
    month: month + 1,
    monthName: MONTH_NAMES[month],
    dayOfMonth,
    dayOfYear,
    season,
    dayPhase,
    brightness,
    timeStr: formatTime(dayTick),
  };
}

function computeBrightness(dayTick) {
  // 简化光照模型
  if (dayTick < 100) return 0.3 + 0.7 * (dayTick / 100);       // 黎明: 0.3→1.0
  if (dayTick < 450) return 1.0;                                 // 白天: 1.0
  if (dayTick < 600) return 1.0 - 0.7 * ((dayTick - 450) / 150);// 黄昏: 1.0→0.3
  if (dayTick < 1050) return 0.3;                                // 夜晚: 0.3
  return 0.3 + 0.7 * ((dayTick - 1050) / 150);                   // 拂晓: 0.3→1.0
}

function formatTime(dayTick) {
  // 将 dayTick 映射到 06:00 - 次日 06:00
  const totalMinutes = Math.floor(dayTick / TICKS_PER_DAY * 1440);
  const hour = Math.floor((totalMinutes + 360) % 1440 / 60);
  const minute = totalMinutes % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// =============================================================================
// 天气计算（确定性纯函数）
// =============================================================================

/**
 * 获取指定坐标的天气
 * 根据 seed + 日期 + 坐标 确定性决定
 */
export function getWeather(seed, worldX, worldY, t) {
  const cal = getCalendar(t);
  const dayOfYear = cal.dayOfYear;
  const season = cal.season;

  // 将坐标聚合到天气区块（每 8x8 格一个天气区块）
  const wx = Math.floor(worldX / 8);
  const wy = Math.floor(worldY / 8);
  const h = hashCoordinate(seed, wx, wy, dayOfYear);
  const val = h % 100;

  // 根据季节决定天气概率
  switch (season.id) {
    case 'spring':
      if (val < 60) return WEATHERS.SUNNY;
      if (val < 88) return WEATHERS.RAIN;
      if (val < 95) return WEATHERS.STORM;
      return WEATHERS.SUNNY;
    case 'summer':
      if (val < 75) return WEATHERS.SUNNY;
      if (val < 90) return WEATHERS.RAIN;
      if (val < 95) return WEATHERS.STORM;
      return WEATHERS.SUNNY;
    case 'autumn':
      if (val < 55) return WEATHERS.SUNNY;
      if (val < 85) return WEATHERS.RAIN;
      if (val < 95) return WEATHERS.STORM;
      return WEATHERS.SUNNY;
    case 'winter':
      if (val < 50) return WEATHERS.SUNNY;
      if (val < 80) return WEATHERS.SNOW;
      if (val < 90) return WEATHERS.RAIN;
      return WEATHERS.SUNNY;
    default:
      return WEATHERS.SUNNY;
  }
}

/**
 * 获取天气的确定性动画种子（用于粒子偏移）
 */
export function getWeatherSeed(seed, worldX, worldY, t) {
  return hashCoordinate(seed, Math.floor(worldX / 4), Math.floor(worldY / 4), t) % 1000;
}