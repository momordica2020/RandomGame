// 工具脚本：校验音频素材完整性与 audio.js 音轨映射
// 用法: node tools/test-audio.js
// 检查内容:
//   1. biome-gen.js 的每个生物群系在 BGM_TRACKS / AMBIENCE_TRACKS 中都有映射
//   2. 全部引用文件存在、非空、文件头（magic）与扩展名一致
//   3. 安装了 ffprobe 时逐文件解码校验（时长 > 0.05s 才视为有效）
//   4. assets/audio 下是否有未被引用的素材（警告，不判失败）
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const AUDIO_JS = path.join(ROOT, 'js', 'audio.js');
const BIOME_JS = path.join(ROOT, 'js', 'biome-gen.js');

let failed = false;
function pass(msg) { console.log('PASS  ' + msg); }
function warn(msg) { console.log('WARN  ' + msg); }
function fail(msg) { console.log('FAIL  ' + msg); failed = true; }

// ---- 从源码中提取音轨清单 ----
const audioSrc = fs.readFileSync(AUDIO_JS, 'utf8');
const biomeSrc = fs.readFileSync(BIOME_JS, 'utf8');

function readObject(src, name) {
  const re = new RegExp('const ' + name + ' = \\{([\\s\\S]*?)\\n\\};');
  const m = src.match(re);
  if (!m) throw new Error('在源码中未找到 ' + name);
  return m[1];
}

const bgmBlock = readObject(audioSrc, 'BGM_TRACKS');
const ambienceBlock = readObject(audioSrc, 'AMBIENCE_TRACKS');
const sfxBlock = readObject(audioSrc, 'SFX_FILES');
const biomesBlock = readObject(biomeSrc, 'BIOMES');

const BGM_TRACKS = {};
for (const m of bgmBlock.matchAll(/(\w+):\s*(\{\s*file:\s*'([^']+)'[^}]*\}|null)/g)) {
  BGM_TRACKS[m[1]] = m[2] === 'null' ? null : m[3];
}

// 环境音条目按生物群系 id 直接匹配（嵌套 day/night 结构不做正则展开）
function hasAmbienceEntry(id) {
  return new RegExp('\\b' + id + ':\\s*(?:\\{|null)').test(ambienceBlock);
}

const STORM_BGM_FILE = (audioSrc.match(/STORM_BGM\s*=\s*\{\s*file:\s*'([^']+)'/) || [])[1];
if (!STORM_BGM_FILE) throw new Error('在源码中未找到 STORM_BGM');

const SFX_FILES = {};
for (const m of sfxBlock.matchAll(/(\w+):\s*'([^']+)'/g)) {
  SFX_FILES[m[1]] = m[2];
}

const BIOME_IDS = [...biomesBlock.matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1]);
if (BIOME_IDS.length === 0) throw new Error('在 biome-gen.js 中未解析到任何生物群系 id');

// ---- 文件校验 ----
const MAGIC = {
  '.mp3': (b) => b.length >= 3 && (b.toString('ascii', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)),
  '.ogg': (b) => b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS',
};

const tmpDir = path.join(ROOT, 'tools', 'tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const tmpProbe = path.join(tmpDir, '.test-audio-ffprobe.json');

const hasFfprobe = (() => {
  const r = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
})();

const referencedFiles = new Set();
const fileResults = new Map();

function validateFile(relPath) {
  referencedFiles.add(relPath);
  if (fileResults.has(relPath)) return fileResults.get(relPath);
  const abs = path.join(ROOT, relPath);
  const ext = path.extname(abs).toLowerCase();

  if (!fs.existsSync(abs)) {
    fileResults.set(relPath, false);
    fail('缺失: ' + relPath);
    return false;
  }
  const size = fs.statSync(abs).size;
  if (size < 4096) {
    fileResults.set(relPath, false);
    fail('文件过小(' + size + 'B): ' + relPath);
    return false;
  }
  const fd = fs.openSync(abs, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  fs.closeSync(fd);
  const magicOk = MAGIC[ext] ? MAGIC[ext](head) : false;
  if (!magicOk) {
    fileResults.set(relPath, false);
    fail('文件头与扩展名 ' + ext + ' 不匹配: ' + relPath);
    return false;
  }

  let probed = null;
  if (hasFfprobe) {
    const outFd = fs.openSync(tmpProbe, 'w');
    const r = spawnSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration,format_name',
      '-of', 'json',
      abs,
    ], { stdio: ['ignore', outFd, 'ignore'] });
    fs.closeSync(outFd);
    if (r.error) {
      probed = { error: r.error.message };
    } else if (r.status !== 0) {
      probed = { error: 'ffprobe 解码失败 (exit ' + r.status + ')' };
    } else {
      try {
        const json = JSON.parse(fs.readFileSync(tmpProbe, 'utf8'));
        const fmt = json.format || {};
        probed = { duration: parseFloat(fmt.duration || '0'), format: fmt.format_name || '' };
      } catch (e) {
        probed = { error: '无法解析 ffprobe 输出: ' + e.message };
      }
    }
  }

  if (probed && probed.error) {
    fileResults.set(relPath, false);
    fail('无法解码: ' + relPath + ' — ' + probed.error);
    return false;
  }
  if (probed && (!Number.isFinite(probed.duration) || probed.duration < 0.05)) {
    fileResults.set(relPath, false);
    fail('解码时长异常(' + probed.duration + 's): ' + relPath);
    return false;
  }

  fileResults.set(relPath, true);
  const extra = probed ? ' | ' + probed.format + ' ' + probed.duration.toFixed(2) + 's' : ' | 未安装 ffprobe，跳过解码校验';
  pass(relPath + ' (' + (size / 1048576).toFixed(2) + 'MB' + extra + ')');
  return true;
}

// ---- 1. 生物群系 → 音轨映射 ----
console.log('== 生物群系音轨映射 ==');
for (const id of BIOME_IDS) {
  const bgm = BGM_TRACKS[id];
  if (bgm === undefined) {
    fail('BGM_TRACKS 缺少生物群系: ' + id);
  } else if (bgm === null) {
    pass(id.padEnd(10) + ' BGM=合成铺底');
  } else {
    validateFile(bgm);
    pass(id.padEnd(10) + ' BGM=' + bgm.replace('assets/audio/bgm/', ''));
  }
  if (!hasAmbienceEntry(id)) {
    fail('AMBIENCE_TRACKS 缺少生物群系: ' + id);
  } else {
    pass(id.padEnd(10) + ' AMBIENCE=已映射');
  }
}

console.log('== 暴风雨 BGM ==');
if (STORM_BGM_FILE) validateFile(STORM_BGM_FILE);

console.log('== 环境音 / 音效文件 ==');
for (const m of audioSrc.matchAll(/file:\s*'([^']+)'/g)) {
  if (m[1].includes('/ambience/')) validateFile(m[1]);
}
for (const file of Object.values(SFX_FILES)) validateFile(file);

// ---- 2. 未引用素材扫描 ----
console.log('== 未引用素材扫描 ==');
const audioRoot = path.join(ROOT, 'assets', 'audio');
const diskFiles = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(mp3|ogg|wav|flac)$/i.test(entry.name)) {
      diskFiles.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  }
})(audioRoot);
for (const f of diskFiles) {
  if (!referencedFiles.has(f)) warn('未被 audio.js 引用: ' + f);
}

// ---- 汇总 ----
try { fs.rmSync(tmpProbe, { force: true }); } catch (e) {}
console.log('== 结果 ==');
console.log(failed ? '存在失败项，请检查上方 FAIL' : '全部音频校验通过（' + referencedFiles.size + ' 个文件）');
process.exit(failed ? 1 : 0);
