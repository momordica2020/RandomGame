// 工具脚本：批量下载音频资源清单（见 assets/audio/CREDITS.md）
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const manifest = [
  // BGM
  { url: 'https://opengameart.org/sites/default/files/exploration_theme.ogg', out: 'assets/audio/bgm/exploration_theme.ogg' },
  { url: 'https://opengameart.org/sites/default/files/hot_spring_town.mp3', out: 'assets/audio/bgm/hot_spring_town.mp3' },
  { url: 'https://opengameart.org/sites/default/files/bluebonnet_in_b_major_looped_0.mp3', out: 'assets/audio/bgm/bluebonnet_looped.mp3' },
  { url: 'https://opengameart.org/sites/default/files/Cleyton%20RX%20-%20Underwater.mp3', out: 'assets/audio/bgm/underwater.mp3' },
  { url: 'https://opengameart.org/sites/default/files/Eye%20of%20the%20Storm.mp3', out: 'assets/audio/bgm/eye_of_storm.mp3' },
  // 环境音
  { url: 'https://opengameart.org/sites/default/files/chocobirds_forest_2023_320_kbps.ogg', out: 'assets/audio/ambience/forest_birds.ogg' },
  { url: 'https://opengameart.org/sites/default/files/swamp.ogg', out: 'assets/audio/ambience/swamp.ogg' },
  { url: 'https://opengameart.org/sites/default/files/crickets-oneloop.mp3', out: 'assets/audio/ambience/crickets_night.mp3' },
  { url: 'https://opengameart.org/sites/default/files/jasinski-wave-prev.ogg', out: 'assets/audio/ambience/beach_waves.ogg' },
  { url: 'https://opengameart.org/sites/default/files/VistulaShort_0.mp3', out: 'assets/audio/ambience/ocean_waves.mp3' },
  { url: 'https://opengameart.org/sites/default/files/winter-wind.mp3', out: 'assets/audio/ambience/winter_wind.mp3' },
];

// 从已下载的 Kenney 包中复制 SFX（CC0）
const copyJobs = [
  { src: 'tools/tmp/rpg-audio/Audio/chop.ogg', out: 'assets/audio/sfx/chop.ogg' },
  { src: 'tools/tmp/ui-audio/Audio/click1.ogg', out: 'assets/audio/sfx/ui_click.ogg' },
  { src: 'tools/tmp/rpg-audio/License.txt', out: 'assets/audio/LICENSE-kenney.txt' },
];

(async () => {
  // 先复制本地文件
  for (const j of copyJobs) {
    const src = path.join(ROOT, j.src);
    const dst = path.join(ROOT, j.out);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      console.log('copy OK: ' + j.out);
    } else {
      console.log('copy MISSING: ' + j.src);
    }
  }

  // 逐个下载（串行，复用 download.js）
  for (const m of manifest) {
    const dst = path.join(ROOT, m.out);
    if (fs.existsSync(dst) && fs.statSync(dst).size > 10000) {
      console.log('skip (exists): ' + m.out);
      continue;
    }
    console.log('downloading: ' + m.out);
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'download.js'), m.url, dst], { stdio: 'inherit' });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('exit ' + code + ' for ' + m.out))));
    });
  }
  console.log('ALL DONE');
})();
