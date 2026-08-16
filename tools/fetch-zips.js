// 工具脚本：抓取多个 Kenney 资源包的 zip 下载链接
const https = require('https');

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => resolve({ status: r.statusCode, body: d }));
    }).on('error', reject);
  });
}

(async () => {
  const slugs = process.argv.slice(2);
  if (slugs.length === 0) {
    console.error('用法: node tools/fetch-zips.js <slug1> <slug2> ...');
    process.exit(1);
  }
  for (const slug of slugs) {
    try {
      const r = await get('https://kenney.nl/assets/' + slug);
      const zips = [...new Set([...r.body.matchAll(/href=["']([^"']*kenney_[^"']*\.zip)["']/g)].map((m) => m[1]))];
      console.log('== ' + slug + ' status=' + r.status);
      console.log(zips.length ? zips.join('\n') : '  (no zip link)');
    } catch (e) {
      console.log(slug, 'ERR', e.message);
    }
  }
})();
