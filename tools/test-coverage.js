// 工具脚本：大范围生物群系覆盖检查
import { stringToSeed } from '../js/prng.js';
import { getBiome, beginFrame } from '../js/biome-gen.js';

const seed = stringToSeed(process.argv[2] || 'HelloWorld');
beginFrame(seed);
const counts = {};

// 更大范围、更粗采样（多个尺度）
for (let y = -6000; y < 6000; y += 40) {
  for (let x = -6000; x < 6000; x += 40) {
    const biome = getBiome(seed, x, y);
    counts[biome.id] = (counts[biome.id] || 0) + 1;
  }
}
const total = Object.values(counts).reduce((a, b) => a + b, 0);
console.log('seed=' + process.argv[2] + ' 采样点=' + total);
for (const [id, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
  console.log('  ' + id.padEnd(10) + (n / total * 100).toFixed(1) + '%');
}
