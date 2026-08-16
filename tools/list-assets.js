// 工具脚本：列出 Kenney 站点全部资源包名称（按音频过滤）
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
  for (const page of ['https://kenney.nl/assets?q=audio', 'https://kenney.nl/assets']) {
    try {
      const r = await get(page);
      // 资源卡片的链接形如 /assets/<slug>
      const slugs = [...new Set([...r.body.matchAll(/href="\/assets\/([a-z0-9\-]+)"/g)].map((m) => m[1]))];
      console.log('== ' + page + ' status=' + r.status + ' assets=' + slugs.length);
      console.log(slugs.join('\n'));
    } catch (e) {
      console.log(page, 'ERR', e.message);
    }
  }
})();
