# 确定性哈希沙盒 - 项目结构文档

## 项目概述

基于纯确定性哈希与状态机的 2D 网格沙盒游戏。世界的一切由全局 Seed + 空间坐标 (x, y) + 全局 Tick 的纯数学函数决定，实现零数组存储、无限大地图、可倒带与快进的时间轴。

- **技术栈**: 原生 HTML/CSS/JS，ES Modules，Canvas 2D
- **运行方式**: 直接双击 `index.html` 或托管到任意静态服务器（如 GitHub Pages）
- **核心原则**: 绝对确定性（禁止 `Math.random()`，一切通过哈希计算）

---

## 目录结构

```
RandomGame/
├── index.html                  # 页面入口（仅 HTML 结构）
├── css/
│   └── style.css               # 全局样式
├── js/
│   ├── main.js                 # 启动入口
│   ├── prng.js                 # 模块 1: 确定性哈希与伪随机数生成器
│   ├── simplex-noise.js        # 模块 2: 2D 单纯形噪声
│   ├── biome-gen.js            # 模块 3: 多维噪声地貌生成系统
│   ├── chunk-manager.js        # 模块 4: 16x16 Chunk 离屏预渲染
│   ├── entity-manager.js       # 模块 5: 确定性实体相位推演
│   ├── delta-store.js          # 模块 6: 玩家扰动字典
│   ├── time-manager.js         # 模块 7: 全局 Tick 控制器
│   ├── renderer.js             # 模块 8: Chunk 管线渲染器
│   └── app.js                  # 模块 9: 主程序入口（UI 交互 + 游戏循环）
└── docs/
    └── project-structure.md    # 本文档
```

---

## 模块依赖图

```
                         main.js
                           │
                         app.js
                    ┌──────┼──────────┬──────────────┬──────────────┐
                    │      │          │              │              │
              renderer.js  │    time-manager.js  delta-store.js  biome-gen.js
              ┌──┼──────┐  │                                    ┌──┴────┐
              │  │      │  │                                    │       │
    chunk-manager│ entity-manager                          simplex-noise  prng.js
              │  │      │  │                                    │       │
              │  │      │  │                                    └──┬────┘
              │  │      │  └──────── prng.js ─────────────────────┘
              │  │      │
              └──┼──────┴─────── biome-gen.js
                 │
                 └─────────────── biome-gen.js
```

依赖方向：上层依赖下层，无循环依赖。

---

## 模块详细说明

### 模块 1: PRNG (`js/prng.js`)

**依赖**: 无

**职责**: 提供所有确定性随机数生成能力，是整个项目的数学基础。

| 导出函数 | 说明 |
|---|---|
| `stringToSeed(str)` | FNV-1a 哈希，将字符串转为 uint32 种子 |
| `hashCoordinate(seed, x, y, salt)` | MurmurHash3 风格混合哈希，坐标→uint32 |
| `splitMix32(state)` | SplitMix32 伪随机数生成器，返回 `{value, next}` |
| `randInt(seed, x, y, salt, min, max)` | 从坐标哈希生成 [min, max] 随机整数 |
| `randFloat(seed, x, y, salt)` | 从坐标哈希生成 [0, 1) 浮点数 |
| `randAngle(seed, x, y, salt)` | 从坐标哈希生成 [0, 2π) 随机角度 |

**核心约束**: 严禁使用 `Math.random()`，所有随机性必须通过坐标哈希确定。

---

### 模块 2: SimplexNoise (`js/simplex-noise.js`)

**依赖**: `prng.js` (hashCoordinate, splitMix32)

**职责**: 生成确定性 2D 单纯形噪声和分形布朗运动，为地形生成提供连续噪声场。

| 导出函数 | 说明 |
|---|---|
| `noise2D(seed, x, y)` | 2D 单纯形噪声，返回 [-1, 1] |
| `fbm(seed, x, y, octaves, lacunarity, gain)` | 分形布朗运动，多层噪声叠加 |
| `clearCache()` | 清空排列缓存（种子变更时调用） |

**实现细节**:
- 使用 3D 梯度向量做 2D 噪声（经典 Simplex 实现）
- 排列表通过 PRNG 确定性洗牌生成，缓存最近使用的种子
- fBm 默认 4 层 octave，lacunarity=2.0，gain=0.5

---

### 模块 3: BiomeGen (`js/biome-gen.js`)

**依赖**: `simplex-noise.js` (fbm), `prng.js` (hashCoordinate)

**职责**: 使用 3 维噪声（大陆度、温度、湿度）判定 6 种地貌，提供瓦片颜色和树木生成。

| 导出 | 说明 |
|---|---|
| `BIOMES` | 六种地貌常量：OCEAN, BEACH, DESERT, PLAINS, FOREST, MOUNTAIN |
| `beginFrame(seed)` | 帧开始，初始化帧缓存 |
| `getContinentalness(seed, x, y)` | 大陆度，[-1, 1]，决定陆地/海洋分布 |
| `getTemperature(seed, x, y)` | 温度，[-1, 1]，叠加纬度梯度 |
| `getHumidity(seed, x, y)` | 湿度，[-1, 1]，纯噪声 |
| `getBiome(seed, x, y)` | 获取坐标的地貌类型（纯函数） |
| `getTileColor(seed, x, y)` | 获取瓦片颜色（带色板变体） |
| `canHaveTree(seed, x, y)` | 判断坐标是否可以有树（概率+邻域约束） |
| `getTreeVariant(seed, x, y)` | 获取树的确定性外观变体 (0-3) |

**地貌判定逻辑**:

```
大陆度 cont < -0.15  →  海洋 (OCEAN)
大陆度 cont <  0.0   →  沙滩 (BEACH)
大陆度 cont >  0.55  →  山地 (MOUNTAIN)
温度高 + 湿度低      →  沙漠 (DESERT)
湿度 > 0.1           →  森林 (FOREST)
其他                 →  平原 (PLAINS)
```

**帧缓存**: 每帧内相同坐标的噪声计算只执行一次，通过 `beginFrame()` 管理生命周期。

---

### 模块 4: ChunkManager (`js/chunk-manager.js`)

**依赖**: `biome-gen.js` (getTileColor, canHaveTree, getTreeVariant)

**职责**: 按 16x16 瓦片/Chunk 批量生成地形+树木到 OffscreenCanvas，LRU 缓存。

| 导出 | 说明 |
|---|---|
| `CHUNK_SIZE` | 16，每 Chunk 含 16x16 瓦片 |
| `BASE_TILE_SIZE` | 32，基础瓦片像素大小 |
| `CHUNK_CANVAS_SIZE` | 512，Chunk Canvas 像素大小 |
| `generateChunk(seed, cx, cy)` | 生成 Chunk 离屏 Canvas（纯函数） |
| `clearCache()` | 清空缓存（种子变更时调用） |

**缓存策略**: 最多缓存 256 个 Chunk，超出时 LRU 淘汰最旧条目。

---

### 模块 5: EntityManager (`js/entity-manager.js`)

**依赖**: `biome-gen.js` (getBiome, BIOMES), `prng.js` (hashCoordinate)

**职责**: 确定实体在各地的分布，以及实体在任意 Tick 的精确状态（位置、动画帧）。

| 导出 | 说明 |
|---|---|
| `PERIOD` | 300，实体行为周期 (Ticks) |
| `ENTITY_TYPES` | 三种实体：兔子(RABBIT)、狐狸(FOX)、鹿(DEER) |
| `getEntityAt(seed, x, y)` | 获取坐标处的实体信息（含类型、ID、出生点） |
| `getEntityState(seed, entityId, tick, spawnX, spawnY)` | 获取实体在指定 Tick 的精确状态（纯函数） |

**实体行为模型**:
- 每个周期 PERIOD=300 Ticks 分为两个阶段：
  - 吃草阶段 (0-199): 实体原地吃草，咀嚼动画
  - 移动阶段 (200-299): 实体向相邻格子移动，弹跳动画
- 每个实体有独立相位偏移 `offset ∈ [0, PERIOD-1]`，避免所有实体同步
- 实体通过 `getCycleBasePos` 累积跨周期位移，从出生点漫游

**实体分布**:
- 世界划分为 4x4 区块，每区块 ~25% 概率有一个实体
- 实体不出现在海洋中

---

### 模块 6: DeltaStore (`js/delta-store.js`)

**依赖**: 无

**职责**: 存储玩家对世界的修改（砍树等），确保时间轴倒带时正确回放。

| 导出函数 | 说明 |
|---|---|
| `setDelta(x, y, tick, newType)` | 记录修改 |
| `getDelta(x, y, currentTick)` | 获取修改（仅返回 tick <= currentTick 的） |
| `getAllDeltas()` | 获取所有修改记录 |
| `clear()` | 清空所有修改 |

**设计要点**: 时间轴倒带时，`getDelta` 只返回当前 Tick 之前发生的修改，保证回放正确。

---

### 模块 7: TimeManager (`js/time-manager.js`)

**依赖**: 无

**职责**: 管理全局时间轴，支持播放/暂停/倒播/快进。

| 导出函数 | 说明 |
|---|---|
| `getTick()` / `setTick(t)` | 获取/设置当前 Tick |
| `isPlaying()` / `play()` / `pause()` / `toggle()` | 播放控制 |
| `getDirection()` / `setDirection(d)` | 方向控制 (1=正播, -1=倒播) |
| `getSpeed()` / `setSpeed(s)` | 速度控制 (1x, 2x, 5x) |
| `update()` | 每帧更新，返回当前 Tick |
| `getMaxTick()` | 获取最大 Tick (10000) |

**边界行为**: 到达 0 或 maxTick 时自动暂停。

---

### 模块 8: Renderer (`js/renderer.js`)

**依赖**: `chunk-manager.js`, `entity-manager.js`, `delta-store.js`, `biome-gen.js`

**职责**: 三遍渲染管线，处理相机变换和视口裁剪。

| 导出函数 | 说明 |
|---|---|
| `init(canvasEl)` | 初始化，绑定 Canvas |
| `resizeCanvas()` | 处理窗口大小变化（DPR 适配） |
| `render(seed, tick)` | 主渲染循环 |
| `getCamera()` / `setCamera(x, y, z)` | 相机状态 |
| `worldToScreen(wx, wy)` / `screenToWorld(sx, sy)` | 坐标变换 |

**渲染管线（三遍）**:

1. **Chunk 层**: 遍历可见 Chunk，将离屏 Canvas 绘制到主 Canvas
2. **Delta 层**: 叠加玩家修改（树桩覆盖）
3. **实体层**: 收集可见实体，绘制动画状态

**网格线**: 仅在 `tileSize > 12` 时绘制（缩放足够大时），优化性能。

---

### 模块 9: App (`js/app.js`)

**依赖**: 所有模块

**职责**: 初始化游戏、绑定 UI 事件、管理游戏循环。

**UI 交互**:

| 控件 | 功能 |
|---|---|
| Seed 输入框 + 重新生成按钮 | 更换种子，重置世界 |
| 播放/暂停按钮 | 控制时间轴运行 |
| 倒播按钮 | 切换正播/倒播方向 |
| 时间轴滑块 | 手动拖动到任意 Tick |
| 速度按钮 (1x/2x/5x) | 调整播放速度 |
| Canvas 拖拽 | 平移视口 |
| 滚轮 | 缩放 (0.2x ~ 5x) |
| 点击网格 | 砍树（记录到 DeltaStore） |

**游戏循环**: 60 FPS 主循环 + 备用 setInterval（防止后台标签页暂停 rAF）。

---

### 入口: main.js (`js/main.js`)

```js
import { init } from './app.js';
window.addEventListener('DOMContentLoaded', () => init());
```

---

## 核心设计原则

### 1. 绝对确定性
- 世界的一切状态由 `F(Seed, X, Y, Tick)` 纯函数决定
- 严禁使用 `Math.random()`、`Date.now()` 等非确定性 API
- 相同种子 + 相同坐标 + 相同 Tick → 永远返回完全相同的结果

### 2. 零数组存储
- 无限大网格世界无需维护大数组
- 未被玩家扰动的网格和实体状态通过坐标哈希即时计算
- 只有 DeltaStore 存储玩家修改记录

### 3. 可倒带与快进
- 时间轴支持暂停、拖动、正放、倒放、快进
- 世界状态 100% 精准复原
- 基于纯函数计算，无需存储历史快照

---

## 扩展指南

### 添加新地貌
1. 在 `biome-gen.js` 的 `BIOMES` 中添加新类型
2. 在 `COLOR_VARIANTS` 中添加对应色板
3. 在 `getBiome()` 中添加判定逻辑

### 添加新实体类型
1. 在 `entity-manager.js` 的 `ENTITY_TYPES` 中添加新类型
2. 修改 `getEntityAt()` 中的类型选择逻辑（`% 3` 改为 `% N`）
3. 在 `renderer.js` 的 `drawEntity()` 中添加新实体的绘制逻辑

### 添加新交互
1. 在 `app.js` 的 `handleClick()` 中添加交互逻辑
2. 通过 `DeltaStore.setDelta()` 记录修改
3. 在 `renderer.js` 的第二遍渲染中处理新 Delta 类型的绘制

### 性能优化
- ChunkManager 的 `MAX_CACHE_SIZE` 可根据内存调整
- 实体搜索范围 `4x4 区块` 可调整密度
- 渲染可在 `ts < 2` 时跳过（当前已实现）