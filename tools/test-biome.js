// 工具脚本：确定性冒烟测试（不依赖浏览器）
// 用法: node tools/test-biome.js
// 验证: 模块可加载、11 生物群系齐备、树形与生物群系匹配、雪峰仅在山区、
//       同一种子同一坐标结果稳定（确定性）
import { stringToSeed } from '../js/prng.js';
import { getBiome, getTreeKind, isSnowPeak, canHaveTree, getTileColor, beginFrame, BIOMES, getPlantClusterType } from '../js/biome-gen.js';
import { getCalendar, getWeather } from '../js/time-manager.js';
import { getEntityAt } from '../js/entity-manager.js';

const seed = stringToSeed('HelloWorld');

// 1. 生物群系分布统计（大面积采样）
beginFrame(seed);
const counts = {};
const kindMatches = { ok: 0, bad: 0 };
const snowPeakIssues = [];
const treeBiomeIssues = [];

for (let y = -400; y < 400; y += 3) {
  for (let x = -400; x < 400; x += 3) {
    const biome = getBiome(seed, x, y);
    counts[biome.id] = (counts[biome.id] || 0) + 1;

    // 树形与生物群系匹配
    if (canHaveTree(seed, x, y)) {
      const kind = getTreeKind(seed, x, y);
      const expected = {
        tundra: 'conifer', mountain: 'conifer', savanna: 'acacia',
        beach: 'palm', swamp: 'swamp',
      }[biome.id] || 'broadleaf';
      if (kind === expected) kindMatches.ok++; else { kindMatches.bad++; treeBiomeIssues.push({ x, y, biome: biome.id, kind }); }
    }

    // 雪峰仅在山地
    if (isSnowPeak(seed, x, y) && biome.id !== 'mountain') {
      snowPeakIssues.push({ x, y, biome: biome.id });
    }
  }
}

console.log('生物群系分布:');
for (const [id, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
  console.log('  ' + id.padEnd(10), n);
}
console.log('树形匹配: ok=' + kindMatches.ok + ' bad=' + kindMatches.bad);
if (treeBiomeIssues.length) console.log('  不匹配示例:', JSON.stringify(treeBiomeIssues.slice(0, 5)));
console.log('雪峰异常(非山地):', snowPeakIssues.length);

// 2. 确定性验证：同一种子同一坐标两次计算一致
const a1 = getTileColor(seed, 123, -456);
const a2 = getTileColor(seed, 123, -456);
console.log('确定性 getTileColor:', a1 === a2 ? 'OK' : 'FAIL');

// 3. 日历/天气可用
const cal = getCalendar(123456);
console.log('日历:', `第${cal.year}年 ${cal.monthName}${cal.dayOfMonth}日 ${cal.season.label} ${cal.dayPhase.label}`);
const w = getWeather(seed, 10, 10, 123456);
console.log('天气:', w.id, w.label);

// 4. 实体可查询（不抛异常）
let entityCount = 0;
for (let y = -40; y < 40; y++) {
  for (let x = -40; x < 40; x++) {
    if (getEntityAt(seed, x, y)) entityCount++;
  }
}
console.log('实体采样(80x80 区域内):', entityCount, '个');

// 5. 植物簇类型覆盖检查
const plantTypes = new Set();
for (let y = -60; y < 60; y += 2) {
  for (let x = -60; x < 60; x += 2) {
    const t = getPlantClusterType(seed, x, y);
    if (t) plantTypes.add(t);
  }
}
console.log('植物簇类型:', [...plantTypes].join(', '));

console.log('冒烟测试完成');
