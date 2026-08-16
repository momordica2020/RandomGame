// 工具脚本：OpenGameArt 高级搜索抓取（CC0 音效/音乐条目）
// 用法: node tools/oga-search.js <关键词>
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

const query = process.argv[2] || 'ambient';
const url = 'https://opengameart.org/art-search-advanced?keys=' + encodeURIComponent(query) +
  '&field_art_type_tid%5B%5D=13&field_art_type_tid%5B%5D=12&field_art_licenses_tid%5B%5D=4&sort_by=count&sort_order=DESC';

(async () => {
  try {
    const r = await get(url);
    console.log('status=' + r.status + ' len=' + r.body.length);
    // 提取内容条目链接
    const items = [...r.body.matchAll(/href="(\/content\/[^"]+)"/g)].map((m) => m[1]);
    const uniq = [...new Set(items)];
    console.log('entries: ' + uniq.length);
    console.log(uniq.slice(0, 30).join('\n'));
  } catch (e) {
    console.error('ERR', e.message);
  }
})();
