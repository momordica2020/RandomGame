// 工具脚本：解析 OpenGameArt 内容页 → 标题 + 许可 + 直接文件链接
// 用法: node tools/oga-page.js <content-slug-or-url> ...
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
  for (const slug of process.argv.slice(2)) {
    const url = slug.startsWith('http') ? slug : 'https://opengameart.org' + slug;
    try {
      const r = await get(url);
      const title = (r.body.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
      const licenseTexts = [...new Set([...r.body.matchAll(/CC0|CC-BY[^<\s]*|GPL[^<\s]*|OGA-BY[^<\s]*|Public Domain|LGPL[^<\s]*/g)].map((m) => m[0]))];
      const files = [...new Set([...r.body.matchAll(/https?:\/\/opengameart\.org\/sites\/default\/files\/([A-Za-z0-9_\-\.%]+\.(?:mp3|ogg|wav|flac|m4a))/g)].map((m) => m[0]))];
      console.log('== ' + url);
      console.log('  title: ' + title.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().substring(0, 120));
      console.log('  licenses: ' + (licenseTexts.slice(0, 6).join(' | ') || '(unknown)'));
      console.log('  files(' + files.length + '):');
      for (const f of files.slice(0, 12)) console.log('    ' + f);
    } catch (e) {
      console.log('== ' + url + ' ERR ' + e.message);
    }
  }
})();
