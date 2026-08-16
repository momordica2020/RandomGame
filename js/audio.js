// =============================================================================
// 模块: Audio - 生物群系环境音 + BGM + 气候音效 + 交互音效
// 依赖: 无（纯 Web Audio API + HTMLAudioElement）
// 职责: 四层音频混合
//   Layer 1 天气层（程序化合成）: 雨/风/雷 —— 无需外部文件，始终可用
//   Layer 2 环境音层（文件循环）: 鸟鸣/海浪/虫鸣/风声 等，按生物群系交叉淡入
//   Layer 3 BGM 层（文件循环）: 按生物群系/天气选择音乐，交叉淡入
//   Layer 4 音效层（一次性播放）: 砍树、按钮点击
// 文件使用 HTMLAudioElement + MediaElementSource（file:// 与 http(s) 均可工作），
// 文件缺失时自动降级：BGM 回退到程序化铺底和弦，环境音静默。
// 注意: 本模块是游戏唯一的"非确定性"子系统（浏览器音频），不影响世界模拟确定性。
// 音源许可: 见 assets/audio/CREDITS.md
// =============================================================================

let audioCtx = null;
let masterGain = null;
let isPlaying = false;

// ---- 音量配置 ----
const BGM_VOLUME = 0.10;        // 合成铺底和弦音量（文件 BGM 不可用时的回退）
const RAIN_VOLUME = 0.15;
const WIND_VOLUME = 0.06;
const STORM_VOLUME = 0.22;

// =============================================================================
// 音轨清单（相对 index.html 的路径）
// =============================================================================

// BGM: 生物群系 → 音乐循环（null = 使用合成铺底和弦）
const BGM_TRACKS = {
  ocean:     { file: 'assets/audio/bgm/underwater.mp3',       vol: 0.42 },
  river:     { file: 'assets/audio/bgm/underwater.mp3',       vol: 0.28 },
  beach:     { file: 'assets/audio/bgm/hot_spring_town.mp3',  vol: 0.40 },
  riverbank: { file: 'assets/audio/bgm/hot_spring_town.mp3',  vol: 0.34 },
  plains:    { file: 'assets/audio/bgm/bluebonnet_looped.mp3', vol: 0.40 },
  savanna:   { file: 'assets/audio/bgm/bluebonnet_looped.mp3', vol: 0.38 },
  forest:    { file: 'assets/audio/bgm/exploration_theme.ogg', vol: 0.40 },
  swamp:     { file: 'assets/audio/bgm/exploration_theme.ogg', vol: 0.30 },
  desert:    null,  // 沙漠：合成铺底 + 风声
  tundra:    null,  // 冻原：合成铺底 + 冬风
  mountain:  null,  // 山地：合成铺底 + 寒风
};

// 暴风雨天气专用 BGM（覆盖生物群系 BGM）
const STORM_BGM = { file: 'assets/audio/bgm/eye_of_storm.mp3', vol: 0.45 };

// 环境音: 生物群系 → { day: 白天循环, night: 夜晚循环 }
const AMBIENCE_TRACKS = {
  ocean:   { day: { file: 'assets/audio/ambience/ocean_waves.mp3',  vol: 0.50 }, night: { file: 'assets/audio/ambience/ocean_waves.mp3', vol: 0.45 } },
  river:   { day: { file: 'assets/audio/ambience/ocean_waves.mp3',  vol: 0.26 }, night: { file: 'assets/audio/ambience/ocean_waves.mp3', vol: 0.22 } },
  beach:   { day: { file: 'assets/audio/ambience/beach_waves.ogg',  vol: 0.50 }, night: { file: 'assets/audio/ambience/beach_waves.ogg', vol: 0.32 } },
  forest:  { day: { file: 'assets/audio/ambience/forest_birds.ogg', vol: 0.55 }, night: { file: 'assets/audio/ambience/crickets_night.mp3', vol: 0.48 } },
  swamp:   { day: { file: 'assets/audio/ambience/swamp.ogg',        vol: 0.62 }, night: { file: 'assets/audio/ambience/crickets_night.mp3', vol: 0.40 } },
  plains:  { day: null, night: { file: 'assets/audio/ambience/crickets_night.mp3', vol: 0.45 } },
  savanna: { day: null, night: { file: 'assets/audio/ambience/crickets_night.mp3', vol: 0.50 } },
  riverbank: { day: null, night: { file: 'assets/audio/ambience/crickets_night.mp3', vol: 0.32 } },
  tundra:  { day: { file: 'assets/audio/ambience/winter_wind.mp3',  vol: 0.50 }, night: { file: 'assets/audio/ambience/winter_wind.mp3', vol: 0.46 } },
  mountain:{ day: { file: 'assets/audio/ambience/winter_wind.mp3',  vol: 0.40 }, night: { file: 'assets/audio/ambience/winter_wind.mp3', vol: 0.38 } },
  desert:  null,  // 沙漠：合成风声（Layer 1 变体）
};

// 交互音效
const SFX_FILES = {
  chop:  'assets/audio/sfx/chop.ogg',
  click: 'assets/audio/sfx/ui_click.ogg',
};

// =============================================================================
// 运行状态
// =============================================================================
let bgmNodes = [];        // 合成铺底 BGM 节点
let climateNodes = [];    // 天气音效节点（雨/风/雷）
let biomeWindNodes = [];  // 生物群系合成风节点（沙漠等）
let bgmGain = null;       // 合成铺底总增益
let currentWeather = 'sunny';

// 文件音轨: { key, el, source, gain }
let bgmTrack = null;      // 当前 BGM 文件轨
let ambienceTrack = null; // 当前环境音文件轨
let currentBgmKey = '';   // 描述当前 BGM 选择（含"合成"回退）
let currentAmbienceKey = '';
const unavailableFiles = new Set(); // 加载失败的文件（本次会话不再重试）

const CROSSFADE_TIME = 1.2; // 交叉淡入秒数

/**
 * 初始化音频上下文（需在用户交互后调用，满足浏览器自动播放策略）
 */
export function initAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') resumeAudio();
    return;
  }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = 0.6;
    masterGain.connect(audioCtx.destination);
    startSynthPad();
    isPlaying = true;
  } catch (e) {
    console.warn('音频初始化失败:', e);
  }
}

/**
 * 更新气候音效层（根据天气类型切换，程序化合成）
 */
export function updateAudio(weatherId) {
  if (!audioCtx || !isPlaying) return;
  if (weatherId === currentWeather) return;
  currentWeather = weatherId;

  stopClimateSounds();

  switch (weatherId) {
    case 'rain':   startRainSound(); break;
    case 'storm':  startStormSound(); break;
    case 'snow':   startWindSound(); break;
    // sunny 时无气候音效
  }
}

/**
 * 更新环境音 + BGM 层（每帧调用；内部按 key 去重，仅在变化时切换）
 * @param biomeId  镜头中心生物群系 id
 * @param isNight  是否夜晚（决定虫鸣等夜间环境音）
 * @param weatherId 天气 id（暴风雨时切换 BGM）
 */
export function updateAmbience(biomeId, isNight, weatherId) {
  if (!audioCtx || !isPlaying) return;

  // ---- BGM 层 ----
  const stormBgm = weatherId === 'storm' ? STORM_BGM : null;
  const bgmDef = stormBgm || BGM_TRACKS[biomeId] || null;
  const bgmKey = bgmDef ? bgmDef.file : 'synth';
  if (bgmKey !== currentBgmKey) {
    currentBgmKey = bgmKey;
    if (bgmDef) {
      const started = switchFileTrack('bgm', bgmDef.file, bgmDef.vol, () => {
        // 文件不可用 → 回退合成铺底
        if (currentBgmKey === bgmDef.file) currentBgmKey = 'synth';
        setSynthPadVolume(BGM_VOLUME);
      });
      if (started) setSynthPadVolume(0);
    } else {
      stopFileTrack('bgm');
      setSynthPadVolume(BGM_VOLUME);
    }
  }

  // ---- 环境音层 ----
  const ambienceDef = AMBIENCE_TRACKS[biomeId];
  const amb = ambienceDef ? (isNight && ambienceDef.night ? ambienceDef.night : ambienceDef.day) : null;
  const ambienceKey = amb ? amb.file : 'none';
  if (ambienceKey !== currentAmbienceKey) {
    currentAmbienceKey = ambienceKey;
    if (amb) {
      switchFileTrack('ambience', amb.file, amb.vol, () => {
        if (currentAmbienceKey === amb.file) currentAmbienceKey = 'none';
      });
    } else {
      stopFileTrack('ambience');
    }
  }

  // ---- 沙漠/干旱生物群系的合成风声 ----
  const wantBiomeWind = biomeId === 'desert' && weatherId !== 'storm';
  if (wantBiomeWind && biomeWindNodes.length === 0) {
    const windGain = audioCtx.createGain();
    windGain.gain.value = WIND_VOLUME * 1.4;
    windGain.connect(masterGain);
    createWindLayer(audioCtx, windGain, biomeWindNodes);
  } else if (!wantBiomeWind && biomeWindNodes.length > 0) {
    stopBiomeWind();
  }
}

/**
 * 播放一次性音效
 * 每次播放创建独立的 Audio 元素（MediaElementSource 每元素只能创建一次），
 * 播放结束后自动断开释放。音效触发频率低（砍树/按钮），无性能负担。
 * @param name 'chop' | 'click'
 * @param volume 0~1
 */
export function playSfx(name, volume = 0.8) {
  if (!audioCtx || !isPlaying) return;
  const file = SFX_FILES[name];
  if (!file || unavailableFiles.has(file)) return;

  const el = new Audio(file);
  let source = null;
  let gain = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { if (source) source.disconnect(); } catch (e) {}
    try { if (gain) gain.disconnect(); } catch (e) {}
  };

  try {
    source = audioCtx.createMediaElementSource(el);
    gain = audioCtx.createGain();
    gain.gain.value = Math.max(0, Math.min(1, volume));
    source.connect(gain);
    gain.connect(masterGain);
  } catch (e) {
    // 某些浏览器限制：直接无增益播放
    el.volume = Math.max(0, Math.min(1, volume));
  }

  el.addEventListener('error', () => {
    unavailableFiles.add(file);
    cleanup();
  });
  el.addEventListener('ended', cleanup);
  el.play().catch(() => cleanup());
}

/**
 * 设置总音量 0~1
 */
export function setVolume(v) {
  if (masterGain) {
    masterGain.gain.linearRampToValueAtTime(Math.max(0, Math.min(1, v)), audioCtx.currentTime + 0.2);
  }
}

/**
 * 暂停所有音频
 */
export function pauseAudio() {
  if (!audioCtx || !isPlaying) return;
  audioCtx.suspend();
  isPlaying = false;
}

/**
 * 恢复所有音频
 */
export function resumeAudio() {
  if (!audioCtx) return;
  audioCtx.resume();
  isPlaying = true;
}

/**
 * 销毁音频上下文
 */
export function destroyAudio() {
  stopSynthPad();
  stopClimateSounds();
  stopBiomeWind();
  stopFileTrack('bgm');
  stopFileTrack('ambience');
  unavailableFiles.clear();
  currentBgmKey = '';
  currentAmbienceKey = '';
  if (audioCtx) {
    audioCtx.close();
    audioCtx = null;
    masterGain = null;
  }
  isPlaying = false;
  currentWeather = 'sunny';
}

// =============================================================================
// 文件音轨层（HTMLAudioElement → MediaElementSource → Gain → masterGain）
// =============================================================================

/**
 * 切换到新文件音轨：新轨淡入，旧轨淡出后销毁
 * slot: 'bgm' | 'ambience'
 */
function switchFileTrack(slot, file, volume, onFail) {
  const old = slot === 'bgm' ? bgmTrack : ambienceTrack;

  // 同一文件已在播放 → 只调音量
  if (old && old.file === file) {
    fadeGain(old.gain, volume, CROSSFADE_TIME);
    return true;
  }

  // 本次会话已确认加载失败的文件 → 不再重试，直接回退
  if (unavailableFiles.has(file)) {
    stopFileTrack(slot);
    if (onFail) onFail();
    return false;
  }

  const el = new Audio(file);
  el.loop = true;
  el.preload = 'auto';

  const source = audioCtx.createMediaElementSource(el);
  const gain = audioCtx.createGain();
  gain.gain.value = 0;
  source.connect(gain);
  gain.connect(masterGain);

  const track = { file, el, source, gain };
  if (slot === 'bgm') bgmTrack = track; else ambienceTrack = track;

  let disposed = false;
  const isCurrent = () => (slot === 'bgm' ? bgmTrack : ambienceTrack) === track;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try { el.pause(); } catch (e) {}
    try { source.disconnect(); gain.disconnect(); } catch (e) {}
  };
  const fail = () => {
    const wasCurrent = isCurrent();
    if (wasCurrent) {
      if (slot === 'bgm') bgmTrack = null; else ambienceTrack = null;
    }
    dispose();
    if (wasCurrent && onFail) onFail();
  };

  el.addEventListener('error', () => {
    unavailableFiles.add(file);
    fail();
  });

  el.play().then(() => {
    if (disposed) return;
    fadeGain(gain, volume, CROSSFADE_TIME);
  }).catch(() => {
    // 自动播放被拦截等：回退到合成铺底；下次切回该生物群系时会重试
    fail();
  });

  // 旧轨淡出
  if (old) {
    fadeGain(old.gain, 0, CROSSFADE_TIME);
    const oldTrack = old;
    setTimeout(() => {
      try { oldTrack.el.pause(); oldTrack.source.disconnect(); oldTrack.gain.disconnect(); } catch (e) {}
    }, CROSSFADE_TIME * 1000 + 100);
  }

  return true;
}

function stopFileTrack(slot) {
  const track = slot === 'bgm' ? bgmTrack : ambienceTrack;
  if (!track) return;
  fadeGain(track.gain, 0, CROSSFADE_TIME);
  setTimeout(() => {
    try { track.el.pause(); track.source.disconnect(); track.gain.disconnect(); } catch (e) {}
  }, CROSSFADE_TIME * 1000 + 100);
  if (slot === 'bgm') bgmTrack = null; else ambienceTrack = null;
}

function fadeGain(gain, target, dur) {
  const t = audioCtx.currentTime;
  gain.gain.cancelScheduledValues(t);
  gain.gain.setValueAtTime(gain.gain.value, t);
  gain.gain.linearRampToValueAtTime(target, t + dur);
}

// =============================================================================
// 合成铺底和弦 BGM（文件 BGM 不可用 / 无 BGM 生物群系时的回退）
// =============================================================================
function startSynthPad() {
  if (!audioCtx || !masterGain || bgmGain) return;
  bgmGain = audioCtx.createGain();
  bgmGain.gain.value = 0;
  bgmGain.connect(masterGain);

  // 五度音程铺底：根音 + 五度音 + 八度音，温暖空旷的泛音
  const baseFreq = 130.81; // C3
  const chordFreqs = [
    baseFreq,           // 根音
    baseFreq * 1.5,     // 五度 (G3)
    baseFreq * 2.0,     // 八度 (C4)
    baseFreq * 2.25,    // 八度+大三度 (E4)
  ];

  bgmNodes = [];
  for (let i = 0; i < chordFreqs.length; i++) {
    const osc = audioCtx.createOscillator();
    const oscGain = audioCtx.createGain();
    const lfo = audioCtx.createOscillator();
    const lfoGain = audioCtx.createGain();

    osc.type = 'sine';
    osc.frequency.value = chordFreqs[i];

    // LFO 调制振幅（缓慢呼吸感）
    lfo.type = 'sine';
    lfo.frequency.value = 0.08 + i * 0.03;
    lfoGain.gain.value = 0.25;

    lfo.connect(lfoGain);
    lfoGain.connect(oscGain.gain);

    const voiceGain = 0.5 - i * 0.1;
    oscGain.gain.value = voiceGain;

    osc.connect(oscGain);
    oscGain.connect(bgmGain);

    osc.start();
    lfo.start();

    bgmNodes.push({ osc, oscGain, lfo, lfoGain });
  }
}

function setSynthPadVolume(v) {
  if (bgmGain) {
    bgmGain.gain.linearRampToValueAtTime(v, audioCtx.currentTime + CROSSFADE_TIME);
  }
}

function stopSynthPad() {
  for (const node of bgmNodes) {
    try { node.osc.stop(); } catch (e) {}
    try { node.lfo.stop(); } catch (e) {}
    try { node.oscGain.disconnect(); } catch (e) {}
    try { node.lfoGain.disconnect(); } catch (e) {}
  }
  bgmNodes = [];
  if (bgmGain) {
    try { bgmGain.disconnect(); } catch (e) {}
    bgmGain = null;
  }
}

// =============================================================================
// 天气音效（程序化合成，无外部文件）
// =============================================================================

// 雨声：白噪声 → 低通滤波 → 带通整形
function startRainSound() {
  climateNodes = [];
  const gain = audioCtx.createGain();
  gain.gain.value = RAIN_VOLUME;
  gain.connect(masterGain);
  climateNodes.push(gain);

  createNoiseLayer(audioCtx, gain, climateNodes, {
    lowpass: 3000, highpass: 200, type: 'white', volume: 0.7,
  });
  createNoiseLayer(audioCtx, gain, climateNodes, {
    lowpass: 6000, highpass: 800, type: 'pink', volume: 0.5,
  });
}

// 暴风雨：雨声加强 + 风 + 低频雷鸣
function startStormSound() {
  climateNodes = [];
  const gain = audioCtx.createGain();
  gain.gain.value = STORM_VOLUME;
  gain.connect(masterGain);
  climateNodes.push(gain);

  createNoiseLayer(audioCtx, gain, climateNodes, {
    lowpass: 4000, highpass: 150, type: 'white', volume: 0.8,
  });
  createNoiseLayer(audioCtx, gain, climateNodes, {
    lowpass: 7000, highpass: 600, type: 'pink', volume: 0.6,
  });

  const windGain = audioCtx.createGain();
  windGain.gain.value = WIND_VOLUME * 1.5;
  windGain.connect(masterGain);
  createWindLayer(audioCtx, windGain, climateNodes);

  scheduleThunder(audioCtx, masterGain);
}

// 风声（降雪天气）
function startWindSound() {
  climateNodes = [];
  const gain = audioCtx.createGain();
  gain.gain.value = WIND_VOLUME * 1.2;
  gain.connect(masterGain);
  climateNodes.push(gain);
  createWindLayer(audioCtx, gain, climateNodes);
}

function stopClimateSounds() {
  if (thunderTimer) {
    clearTimeout(thunderTimer);
    thunderTimer = null;
  }
  for (const node of climateNodes) {
    if (node.lfo) {
      try { node.lfo.stop(); } catch (e) {}
      try { node.lfoGain.disconnect(); } catch (e) {}
    }
    if (node.noiseNode) {
      try { node.noiseNode.disconnect(); } catch (e) {}
      try { node.noiseGain.disconnect(); } catch (e) {}
    }
    if (node instanceof GainNode || (node.gain !== undefined && node.connect)) {
      try { node.disconnect(); } catch (e) {}
    }
  }
  climateNodes = [];
}

function stopBiomeWind() {
  for (const node of biomeWindNodes) {
    if (node.lfo) {
      try { node.lfo.stop(); } catch (e) {}
      try { node.lfoGain.disconnect(); } catch (e) {}
    }
    if (node.noiseNode) {
      try { node.noiseNode.disconnect(); } catch (e) {}
      try { node.noiseGain.disconnect(); } catch (e) {}
    }
    if (node instanceof GainNode || (node.gain !== undefined && node.connect)) {
      try { node.disconnect(); } catch (e) {}
    }
  }
  biomeWindNodes = [];
}

// ---- 风声：带通滤波噪声 + LFO 调制模拟风啸 ----
function createWindLayer(ctx, destGain, nodeList) {
  const bufferSize = 4096;
  const noiseNode = ctx.createScriptProcessor(bufferSize, 1, 1);
  const noiseGain = ctx.createGain();
  noiseGain.gain.value = 0.5;

  const bandpass = ctx.createBiquadFilter();
  bandpass.type = 'bandpass';
  bandpass.frequency.value = 400;
  bandpass.Q.value = 0.5;

  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();
  lfo.type = 'sine';
  lfo.frequency.value = 0.3;
  lfoGain.gain.value = 250;
  lfo.connect(lfoGain);
  lfoGain.connect(bandpass.frequency);
  lfo.start();
  nodeList.push({ lfo, lfoGain });

  noiseNode.onaudioprocess = (e) => {
    const out = e.outputBuffer.getChannelData(0);
    for (let i = 0; i < out.length; i++) {
      out[i] = Math.random() * 2 - 1;
    }
  };

  noiseNode.connect(noiseGain);
  noiseGain.connect(bandpass);
  bandpass.connect(destGain);
  nodeList.push({ noiseNode, noiseGain, bandpass });
}

// ---- 雷鸣定时器 ----
let thunderTimer = null;

function scheduleThunder(ctx, destGain) {
  if (thunderTimer) clearTimeout(thunderTimer);

  function scheduleNext() {
    const delay = 8000 + Math.random() * 17000; // 随机间隔 8~25 秒
    thunderTimer = setTimeout(() => {
      playThunder(ctx, destGain);
      scheduleNext();
    }, delay);
  }
  scheduleNext();
}

function playThunder(ctx, destGain) {
  const now = ctx.currentTime;
  const dur = 1.5 + Math.random() * 2.5;

  const osc = ctx.createOscillator();
  const oscGain = ctx.createGain();
  osc.type = 'sawtooth';
  osc.frequency.value = 30 + Math.random() * 20;

  oscGain.gain.setValueAtTime(0, now);
  oscGain.gain.linearRampToValueAtTime(0.35, now + 0.1);
  oscGain.gain.exponentialRampToValueAtTime(0.001, now + dur);

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 80 + Math.random() * 60;

  osc.connect(oscGain);
  oscGain.connect(lp);
  lp.connect(destGain);

  osc.start(now);
  osc.stop(now + dur);

  setTimeout(() => {
    try { osc.disconnect(); oscGain.disconnect(); lp.disconnect(); } catch (e) {}
  }, dur * 1000 + 500);
}

// =============================================================================
// 噪声层工具
// =============================================================================
function createNoiseLayer(ctx, destGain, nodeList, opts) {
  const bufferSize = 4096;
  const noiseNode = ctx.createScriptProcessor(bufferSize, 1, 1);
  const noiseGain = ctx.createGain();
  noiseGain.gain.value = opts.volume || 0.5;

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = opts.lowpass || 3000;

  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = opts.highpass || 200;

  const usePink = opts.type === 'pink';
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;

  noiseNode.onaudioprocess = (e) => {
    const out = e.outputBuffer.getChannelData(0);
    if (usePink) {
      for (let i = 0; i < out.length; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
      }
    } else {
      for (let i = 0; i < out.length; i++) {
        out[i] = Math.random() * 2 - 1;
      }
    }
  };

  noiseNode.connect(noiseGain);
  noiseGain.connect(hp);
  hp.connect(lp);
  lp.connect(destGain);
  nodeList.push({ noiseNode, noiseGain, lp, hp });
}
