// 工具脚本：抓取 Kenney / OpenGameArt 页面中的下载链接
// 用法: node tools/fetch-urls.js
const https = require('https');

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        return get(new URL(r.headers.location, url).href).then(resolve).catch(reject);
      }
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => resolve({ status: r.statusCode, body: d, url }));
    }).on('error', reject);
  });
}

(async () => {
  for (const slug of ['rpg-audio', 'digital-audio', 'ui-audio', 'music-jingles', 'interface-sounds']) {
    try {
      const r = await get('https://kenney.nl/assets/' + slug);
      const zips = [...r.body.matchAll(/href=["']([^"']*\.zip)["']/g)].map((m) => m[1]);
      console.log('== ' + slug + ' status=' + r.status);
      console.log(zips.length ? zips.join('\n') : '  (no zip link found)');
    } catch (e) {
      console.log(slug, 'ERR', e.message);
    }
  }
})();
