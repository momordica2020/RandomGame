# 确定性哈希沙盒 - 项目结构文档

## 项目概述

基于纯确定性哈希与状态机的 2D 网格沙盒游戏。世界的一切由全局 Seed + 空间坐标 (x, y) + 全局 Tick 的纯数学函数决定，实现零数组存储、无限大地图、可倒带与快进的时间轴。

- **技术栈**: 原生 HTML/CSS/JS，ES Modules，Canvas 2D，Web Audio API
- **运行方式**: 直接双击 `index.html` 或托管到任意静态服务器（如 GitHub Pages）
- **核心原则**: 绝对确定性（禁止 `Math.random()`，一切通过哈希计算；
  唯一例外是 `js/audio.js` 音频表现层）

---

## 目录结构

```
RandomGame/
├── index.html                  # 页面入口（仅 HTML 结构）
├── README.md                   # 项目说明（操作/生物群系/音频/资源）
├── .gitignore
├── css/
│   └── style.css               # 全局样式
├── js/
│   ├── main.js                 # 启动入口
│   ├── prng.js                 # 模块 1: 确定性哈希与伪随机数生成器
│   ├── simplex-noise.js        # 模块 2: 2D 单纯形噪声 + fBm + 域扭曲
│   ├── biome-gen.js            # 模块 3: 生物群系地貌 + 河流 + 树木 + 植物簇
│   ├── chunk-manager.js        # 模块 4: 16x16 Chunk 离屏预渲染 + Worker
│   ├── entity-manager.js       # 模块 5: 确定性实体相位推演
│   ├── delta-store.js          # 模块 6: 玩家扰动字典
│   ├── time-manager.js         # 模块 7: Tick 控制器 + 日历/季节/天气
│   ├── renderer.js             # 模块 8: LOD 渲染管线 + 昼夜/天气粒子
│   ├── ecology.js              # 模块 9: 生态演化自动机
│   ├── audio.js                # 模块 10: 四层音频系统（环境音+BGM+音效）
│   ├── worker.js               # 模块 11: Web Worker 噪声计算
│   └── app.js                  # 模块 12: 主程序入口（UI + 游戏循环）
├── assets/
│   └── audio/                  # CC0 音频素材（详见 CREDITS.md）
│       ├── bgm/                #   音乐循环（5 首）
│       ├── ambience/           #   生物群系环境音循环（6 条）
│       ├── sfx/                #   一次性音效（2 个）
│       ├── CREDITS.md          #   来源与许可
│       └── LICENSE-kenney.txt  #   Kenney CC0 许可原文
├── tools/                      # 资源抓取与开发工具脚本
│   ├── server.js               #   零依赖静态预览服务器
│   ├── test-audio.js           #   音频素材完整性 + 音轨映射校验
│   ├── fetch-assets.js         #   重新下载全部音频素材
│   ├── fetch-urls.js           #   抓取 Kenney 音频包链接
│   ├── fetch-zips.js           #   抓取多个 Kenney 包的 zip 链接
│   ├── oga-search.js           #   OpenGameArt CC0 条目搜索
│   ├── oga-page.js             #   OpenGameArt 条目详情（许可+文件）
│   ├── download.js             #   通用下载器（重定向+进度）
│   └── check-sizes.js          #   批量 HEAD 检查
└── docs/
    └── project-structure.md    # 本文档
```

---

## 模块依赖图

```
                              main.js
                                 │
                              app.js
              ┌──────┬───────────┼──────────────┬─────────────┐
              │      │           │              │             │
          renderer.js │    time-manager.js  delta-store.js  audio.js
         ┌────┼────┐  │           │              │             │
         │    │    │  │     ┌─────┴─────┐        │             │
   chunk-   │  ecology │  biome-gen.js  │        │             │
   manager  │    │     │  ┌────┴────┐   │        │             │
      │     │    │     └──┤ simplex │   │        │             │
      │     │    │        │  noise  │   │        │             │
      │     │    │        └────┬────┘   │        │             │
      │     │    │             │        │        │             │
      ├─ worker.js             └────── prng.js ──┘             │
      │                                                        │
      └──────────── biome-gen.js (树/植物/瓦片颜色)             │
                                                                │
                          entity-manager ── biome-gen ── prng   │
```

依赖方向：上层依赖下层，无循环依赖。`worker.js` 与主线程共享 `biome-gen.js`。

---

## 模块详细说明

### 模块 1: PRNG (`js/prng.js`)

**依赖**: 无

| 导出函数 | 说明 |
|---|---|
| `stringToSeed(str)` | FNV-1a 哈希，字符串 → uint32 种子 |
| `hashCoordinate(seed, x, y, salt)` | MurmurHash3 风格混合哈希 |
| `splitMix32(state)` | SplitMix32 PRNG |
| `randInt / randFloat / randAngle` | 坐标哈希派生随机量 |

**核心约束**: 严禁 `Math.random()`（音频模块除外）。

### 模块 2: SimplexNoise (`js/simplex-noise.js`)

| 导出函数 | 说明 |
|---|---|
| `noise2D(seed, x, y)` | 2D 单纯形噪声 [-1, 1] |
| `fbm(seed, x, y, octaves, lacunarity, gain)` | 分形布朗运动 |
| `domainWarp(seed, x, y, warpScale, warpStrength)` | 域扭曲 |
| `ridgedNoise / ridgedFbm` | 山脊噪声 |
| `warpedFbm` | 扭曲 fBm（大陆/湿度场用） |
| `clearCache()` | 清空排列缓存 |

### 模块 3: BiomeGen (`js/biome-gen.js`)

**依赖**: `simplex-noise.js`, `prng.js`

**11 种生物群系**（`BIOMES` 常量）: OCEAN, BEACH, DESERT, SAVANNA, PLAINS,
FOREST, SWAMP, TUNDRA, MOUNTAIN, RIVER, RIVERBANK。

| 导出 | 说明 |
|---|---|
| `getContinentalness / getTemperature / getHumidity` | 大陆度/温度（纬度梯度）/湿度三场 |
| `getBiome(seed, x, y)` | 地貌判定（河流优先 → 大陆度/温度/湿度阈值） |
| `getTileColor / getSeasonalTileColor` | 瓦片颜色（色板变体 + 边界混合 + 雪峰） |
| `getRiverInfo / isRiver / isRiverBank / isNearRiver` | 树枝状河流（主干/支流/细支流三级） |
| `getRiverbankColor / getRiverbankParentBiome` | 河岸随上游地貌变色（沙漠绿洲） |
| `canHaveTree / getTreeVariant / getTreeKind / getTreeGrowthStage` | 树木（密度掩码+泊松采样；生物群系专属树形） |
| `getTileOutline(seed, wx, wy, ts)` | 拼图块边缘曲线（相邻方块共享镶嵌） |
| `isSnowPeak(seed, x, y)` | 雪峰判定（山地 + 海拔高于雪线 + 抖动） |
| `getPlantClusterType / Density / Variant / ...` | 植物簇系统（9×9 连片单种植被） |
| `getPlantGrowthStage / getPlantInfo` | 植物生长周期与信息面板数据 |
| `getVoronoiSite / isVillageSite / getVillageInfluence` | Voronoi 村庄选址 |
| `getAnimalClusterCenter / Strength` | 动物群落中心 |
| `beginFrame(seed)` | 帧缓存生命周期（含 100k 上限防内存膨胀） |

**树木形态（生物群系专属）**:

| kind | 生物群系 | 外观 |
|---|---|---|
| `broadleaf` | 平原/森林/河岸 | 圆冠阔叶树 |
| `conifer` | 冻原/山地 | 三角层叠塔冠针叶树（常绿+雪凇高光） |
| `acacia` | 稀树草原 | 高瘦弯干 + 平顶伞冠金合欢 |
| `palm` | 沙滩、沙漠绿洲河岸 | 弯曲树干 + 羽叶 + 椰子 |
| `swamp` | 沼泽 | 板根 + 低垂树冠 + 气生根垂丝 |

### 模块 4: ChunkManager (`js/chunk-manager.js`)

**依赖**: `biome-gen.js`, `prng.js`

16×16 瓦片/Chunk（`CHUNK_SIZE=16`, `BASE_TILE_SIZE=40`），离屏 Canvas 缓存
（LRU，上限 1024），Worker 异步计算噪声 + 主线程限量绘制（`flushBuildQueue`）。

- `generateChunk` / `doGenerateChunk`: 同步兜底生成
- `requestChunkAsync` / `initWorker` / `destroyWorker`: Worker 管线
- `getChunkDominantColor`: 宏观视图快速采样（9 点采样）
- 瓦片绘制: 海洋（深度+波浪）/河流（三级宽度+波纹）/河岸（上游地貌色+斑驳）/拼图块
- 地貌纹理: 沙漠沙丘、沼泽水洼、沙滩沙粒、冻原霜斑、山地碎石
- 树木: 按 `getTreeKind` 分派五种树形绘制器
- 植物: 8 种植被按生长阶段绘制（岩石/仙人掌/灌木/芦苇/花卉/蘑菇/蕨类/草丛）

### 模块 5: EntityManager (`js/entity-manager.js`)

**依赖**: `biome-gen.js`, `prng.js`

6 种实体：兔子/狐狸/鹿/野猪/鸟/鱼。生物群系专属物种表 + 宏观噪声密度场
（32×32 格区块双线性插值）。行为周期 `PERIOD=300`：吃草/捕猎/栖息阶段 (0-199)
+ 移动阶段 (200-299)，跨周期随机游走累积位移，`cycleBasePosCache` + 时间片预热
（大 tick 跳跃防卡死）。

### 模块 6: DeltaStore (`js/delta-store.js`)

玩家扰动字典：`setDelta(x, y, tick, newType)` / `getDelta`（仅返回 ≤ 当前 tick 的
修改，保证倒带正确回放）/ `getAllDeltas` / `clear`。

### 模块 7: TimeManager (`js/time-manager.js`)

无限时间轴：`TICKS_PER_DAY=1200`，年/月/日/四季/昼夜五阶段/亮度曲线/四种天气。
天气按 (seed, 8×8 区块, 日序) 确定性生成，冬季雪、夏季雷雨等季节分布不同。

### 模块 8: Renderer (`js/renderer.js`)

三档 LOD：宏观（zoom<0.38 纯色块）/ 过渡带（交叉淡入）/ 微观（Chunk+实体）。
渲染顺序：Chunk 层 → Delta 层（树桩）→ 实体层 → 昼夜叠加 → 天气粒子 →
生态可视化叠加（可选）。实体缩放阈值 `zoom>=0.6` 显示。

### 模块 9: Ecology (`js/ecology.js`)

8×8 格生态自动机：湿度扩散（水往低处流）、雷击野火（顺风蔓延）、植被生长/
蔓延（草地→森林演替）、兔-狼 Lotka-Volterra 种群动力学。检查点缓存
（每 100 生态 tick）+ 网格并行模拟，支持大 tick 跳跃。

### 模块 10: Audio (`js/audio.js`)

**四层音频系统**（详见 `README.md`）：

1. 天气层（合成）: 雨/风/雷
2. 环境音层（CC0 文件）: 生物群系 + 昼夜驱动，交叉淡入
3. BGM 层（CC0 文件）: 生物群系 + 暴风雨覆盖，文件缺失回退合成铺底
4. 音效层（CC0 文件）: 砍树 `chop`、按钮 `click`

关键导出: `initAudio / updateAudio(weatherId) / updateAmbience(biomeId, isNight,
weatherId) / playSfx(name) / setVolume / pauseAudio / resumeAudio / destroyAudio`。
文件轨用 `HTMLAudioElement + MediaElementSource`（`file://` 兼容）。

### 模块 11: Worker (`js/worker.js`)

Web Worker：批量计算 Chunk 的 256 个瓦片的 biome/颜色/树标记 + 主导地貌，
回传主线程限量绘制。主线程兜底同步生成。

### 模块 12: App (`js/app.js`)

UI 绑定 + 游戏循环（rAF 60fps + setInterval 备用）+ HUD 更新 + Worker 预加载 +
实体预热调度 + 音频分层驱动（`updateAudioLayers`，镜头中心生物群系驱动）。

---

## 核心设计原则

1. **绝对确定性** — `F(Seed, X, Y, Tick)`；唯一例外是音频表现层（`js/audio.js`）
2. **零数组存储** — 无限世界即时计算，仅 DeltaStore 存储玩家修改
3. **可倒带与快进** — 时间轴全向可溯，100% 精准复原

---

## 扩展指南

### 添加新地貌
1. `biome-gen.js` 的 `BIOMES` 添加类型（id/color/label/treeProb）
2. `COLOR_VARIANTS` + `SEASONAL_COLOR_VARIANTS` 添加色板
3. `getBiome()` 添加判定逻辑（注意河流判定优先级）
4. `BIOME_PLANT_TYPES` 添加植被、`getTreeKind` 添加树形、`ecology.js`
   `getInitialEcology/getElevation` 添加生态初始值与海拔
5. `chunk-manager.js` 的 `DOMINANT_COLORS` 添加宏观色
6. `audio.js` 的 `BGM_TRACKS` / `AMBIENCE_TRACKS` 添加音轨映射（可选）

### 添加新实体类型
1. `entity-manager.js` 的 `ENTITY_TYPES` 添加类型
2. `BIOME_ENTITY_TYPES` / `BIOME_ENTITY_DENSITY` 配置分布
3. `renderer.js` 的 `drawEntity()` 添加绘制分支

### 添加新交互
1. `app.js` 的 `handleClick()` 添加交互逻辑
2. 通过 `DeltaStore.setDelta()` 记录修改
3. `renderer.js` 第二遍渲染处理新 Delta 类型
4. 需要音效时在 `audio.js` 的 `SFX_FILES` 注册并在交互处 `playSfx()`

### 添加新音频
1. 将 CC0 音频放入 `assets/audio/{bgm,ambience,sfx}/`
2. 在 `audio.js` 对应映射表中注册
3. 在 `assets/audio/CREDITS.md` 记录来源与许可

### 性能优化
- ChunkManager `MAX_CACHE_SIZE` / `MAX_BUILDS_PER_FRAME` 可调
- BiomeGen `MAX_FRAME_CACHE`（10 万）防帧缓存无限增长
- EntityManager `MAX_CYCLE_CACHE`（2 万）与预热预算 `ENTITY_WARMUP_BUDGET`
- 渲染在 `ts < 2` 时跳过微观管线
