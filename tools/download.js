// 工具脚本：下载文件（支持重定向 + 进度显示）
// 用法: node tools/download.js <url> <output-file>
const https = require('https');
const fs = require('fs');
const path = require('path');

const url = process.argv[2];
const out = process.argv[3];
if (!url || !out) {
  console.error('用法: node tools/download.js <url> <output-file>');
  process.exit(1);
}

fs.mkdirSync(path.dirname(out), { recursive: true });

function download(target, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(target, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects > 5) return reject(new Error('too many redirects'));
        return download(new URL(res.headers.location, target).href, redirects + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let received = 0;
      const ws = fs.createWriteStream(out);
      let lastLog = 0;
      res.on('data', (c) => {
        received += c.length;
        const now = Date.now();
        if (now - lastLog > 800) {
          lastLog = now;
          const pct = total ? Math.round((received / total) * 100) : '?';
          process.stdout.write('\r  ' + pct + '%  ' + Math.round(received / 1048576) + ' MB');
        }
      });
      res.pipe(ws);
      ws.on('finish', () => {
        process.stdout.write('\r  完成: ' + Math.round(received / 1048576) + ' MB (' + total + ' bytes 声称)\n');
        ws.close(resolve);
      });
      ws.on('error', reject);
    }).on('error', reject);
  });
}

download(url)
  .then(() => console.log('OK -> ' + out))
  .catch((e) => {
    console.error('下载失败: ' + e.message);
    process.exit(1);
  });
