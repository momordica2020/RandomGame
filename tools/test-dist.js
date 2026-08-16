// 工具脚本：统计大陆度/温度/湿度/河流值的分布，辅助阈值调参
import { stringToSeed } from '../js/prng.js';
import { beginFrame, getContinentalness, getTemperature, getHumidity, getRiverValue } from '../js/biome-gen.js';

const seed = stringToSeed(process.argv[2] || 'HelloWorld');
beginFrame(seed);

const contBins = new Array(21).fill(0); // -1..1 每 0.1 一档
const tempBins = new Array(21).fill(0);
const moistBins = new Array(21).fill(0);
const riverBins = new Array(41).fill(0); // 0..0.4 每 0.01 一档

let n = 0;
for (let y = -4000; y < 4000; y += 16) {
  for (let x = -4000; x < 4000; x += 16) {
    n++;
    const c = getContinentalness(seed, x, y);
    const t = getTemperature(seed, x, y);
    const m = getHumidity(seed, x, y);
    const r = getRiverValue(seed, x, y);
    contBins[Math.max(0, Math.min(20, Math.floor((c + 1) * 10)))]++;
    tempBins[Math.max(0, Math.min(20, Math.floor((t + 1) * 10)))]++;
    moistBins[Math.max(0, Math.min(20, Math.floor((m + 1) * 10)))]++;
    if (r < 0.4) riverBins[Math.floor(r / 0.01)]++;
  }
}

function print(name, bins, lo, step) {
  console.log(name + ':');
  const max = Math.max(...bins);
  for (let i = 0; i < bins.length; i++) {
    const v = lo + i * step;
    const pct = (bins[i] / n * 100).toFixed(2);
    const bar = '#'.repeat(Math.round(bins[i] / max * 50));
    console.log('  ' + v.toFixed(2).padStart(6) + ' : ' + pct.padStart(6) + '% ' + bar);
  }
}

print('大陆度 cont', contBins, -1, 0.1);
print('温度 temp', tempBins, -1, 0.1);
print('湿度 moist', moistBins, -1, 0.1);
print('河流值 river (0~0.4)', riverBins, 0, 0.01);
console.log('采样点:', n);
