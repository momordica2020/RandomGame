// =============================================================================
// Web Worker: 异步噪声与地貌计算
// 依赖: BiomeGen (getBiome, getTileColor, getSeasonalTileColor, canHaveTree, getTreeVariant, beginFrame, BIOMES)
// 职责: 在后台线程计算 Chunk 的瓦片颜色和地貌数据，避免阻塞主线程
// =============================================================================

import { beginFrame, getBiome, getTileColor, getSeasonalTileColor, canHaveTree, getTreeVariant, BIOMES } from './biome-gen.js';

// ---- 消息处理 ----
const CHUNK_SIZE = 16;

self.onmessage = (e) => {
  const { type, seed, cx, cy, season } = e.data;

  if (type === 'computeChunk') {
    beginFrame(seed);

    const startWX = cx * CHUNK_SIZE;
    const startWY = cy * CHUNK_SIZE;
    const colors = new Array(CHUNK_SIZE * CHUNK_SIZE);
    const biomeIds = new Array(CHUNK_SIZE * CHUNK_SIZE);
    const treeFlags = new Array(CHUNK_SIZE * CHUNK_SIZE);
    const biomeCount = {};

    for (let ly = 0; ly < CHUNK_SIZE; ly++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const wx = startWX + lx;
        const wy = startWY + ly;
        const idx = ly * CHUNK_SIZE + lx;

        const biome = getBiome(seed, wx, wy);
        const color = season ? getSeasonalTileColor(seed, wx, wy, season) : getTileColor(seed, wx, wy);
        const hasTree = canHaveTree(seed, wx, wy);

        colors[idx] = color;
        biomeIds[idx] = biome.id;
        treeFlags[idx] = hasTree;
        biomeCount[biome.id] = (biomeCount[biome.id] || 0) + 1;
      }
    }

    // 计算主导地貌
    let dominantBiome = 'ocean';
    let maxCount = 0;
    for (const [id, count] of Object.entries(biomeCount)) {
      if (count > maxCount) { maxCount = count; dominantBiome = id; }
    }

    // 主导色
    const dominantColor = BIOMES[dominantBiome.toUpperCase()]?.color || '#1a4a8e';

    self.postMessage({
      type: 'chunkReady',
      cx, cy, season,
      colors,
      biomeIds,
      treeFlags,
      dominantBiome,
      dominantColor,
    });
  }
};