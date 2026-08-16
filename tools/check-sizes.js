// 工具脚本：批量 HEAD 检查文件大小
const https = require('https');

const files = [
  ['exploration_theme.ogg', 'https://opengameart.org/sites/default/files/exploration_theme.ogg'],
  ['hot_spring_town.mp3', 'https://opengameart.org/sites/default/files/hot_spring_town.mp3'],
  ['bluebonnet_looped.mp3', 'https://opengameart.org/sites/default/files/bluebonnet_in_b_major_looped_0.mp3'],
  ['underwater.mp3', 'https://opengameart.org/sites/default/files/Cleyton%20RX%20-%20Underwater.mp3'],
  ['eye_of_storm.mp3', 'https://opengameart.org/sites/default/files/Eye%20of%20the%20Storm.mp3'],
  ['forest_birds.ogg', 'https://opengameart.org/sites/default/files/chocobirds_forest_2023_320_kbps.ogg'],
  ['swamp.ogg', 'https://opengameart.org/sites/default/files/swamp.ogg'],
  ['crickets_night.mp3', 'https://opengameart.org/sites/default/files/crickets-oneloop.mp3'],
  ['beach_waves.ogg', 'https://opengameart.org/sites/default/files/jasinski-wave-prev.ogg'],
  ['ocean_waves.mp3', 'https://opengameart.org/sites/default/files/VistulaShort.mp3'],
  ['winter_wind.mp3', 'https://opengameart.org/sites/default/files/winter-wind.mp3'],
];

let i = 0;
function next() {
  if (i >= files.length) return;
  const [name, url] = files[i++];
  const req = https.request(url, { method: 'HEAD', headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
    const len = parseInt(r.headers['content-length'] || '0', 10);
    console.log(name.padEnd(22), r.statusCode, (len / 1048576).toFixed(2).padStart(8) + ' MB', r.headers['content-type'] || '');
    r.resume();
    next();
  });
  req.on('error', (e) => { console.log(name, 'ERR', e.message); next(); });
  req.end();
}
next();
