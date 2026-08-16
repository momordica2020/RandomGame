# 确定性哈希沙盒 (Deterministic Sandbox)

基于**纯确定性哈希与状态机**的 2D 无限网格沙盒游戏。世界的一切状态由
`F(Seed, X, Y, Tick)` 纯函数决定：零数组存储、无限大地图、可倒带/快进的时间轴、
生态演化、昼夜季节天气、生物群系环境音与 BGM。

## 运行方式

直接双击 `index.html`，或托管到任意静态服务器：

```bash
# 任意一种均可
python -m http.server 8000
npx serve .
node tools/server.js   # 项目自带零依赖静态服务器（默认 8137）
```

然后浏览器打开 `http://localhost:8137`。

> 音频需在**首次点击页面**后才会启动（浏览器自动播放策略）。
> 顶部工具栏的「🔊 音效」按钮可整体静音/恢复。

## 操作

| 操作 | 功能 |
|---|---|
| 拖拽画布 | 平移视口 |
| 滚轮 | 缩放 (0.1x ~ 5x，多级 LOD) |
| 点击树木 | 砍树（记录到时间轴，倒带可还原） |
| 点击动物/植物 | 查看详细信息面板 |
| Seed 输入 + 重新生成 | 更换世界种子 |
| ▶ / ⏪ | 播放暂停 / 正倒播切换 |
| 时间轴滑块 | 拖到任意 Tick |
| 1x / 2x / 5x | 播放速度 |
| ⏩ 100年 | 快进 100 年 |
| 🌿 生态 | 生态可视化叠加层（湿度/野火/种群） |
| 🌧 天气 | 雨/雪粒子效果开关 |
| 🔊 音效 | 音频总开关 |

## 世界构成

### 11 种生物群系（地貌特征）

| 生物群系 | 地貌特征 | 专属树形 | 环境音 | BGM |
|---|---|---|---|---|
| 海洋 | 深度着色、波浪白沫、浅海闪光 | — | 海浪 | Underwater |
| 沙滩 | 沙粒贝壳、近海浅色 | 棕榈 | 海浪 | Hot Springs Town |
| 河流 | 主干/支流/细支流三级水系 + 水流纹理 | — | 水声（轻） | Underwater（轻） |
| 河岸 | 随上游地貌变色（沙漠绿洲） | 绿洲棕榈/阔叶 | 夜虫鸣 | Hot Springs Town |
| 沙漠 | 沙丘波纹、仙人掌、岩石 | — | 风声（合成） | 合成铺底 |
| 稀树草原 | 金合欢、灌木、仙人掌 | 金合欢（平顶伞冠） | 夜虫鸣 | Bluebonnet |
| 平原 | 野花、灌木、草丛 | 阔叶（圆冠） | 夜虫鸣 | Bluebonnet |
| 森林 | 茂密阔叶林、蘑菇、蕨类 | 阔叶（圆冠） | 鸟鸣 / 夜虫鸣 | Exploration Theme |
| 沼泽 | 浅水洼、芦苇、蘑菇、气生根垂树 | 沼泽树（板根+垂丝） | 蛙鸣虫声 | Exploration Theme |
| 冻原 | 霜斑地衣、矮灌木、岩石 | 针叶（常绿塔冠） | 冬风 | 合成铺底 |
| 山地 | 雪峰雪线、碎石坡 | 针叶（常绿塔冠） | 寒风 | 合成铺底 |

### 其他系统

- **树枝状河流**：三层频率噪声叠加，主干→支流→末梢自然分叉
- **拼图块边缘**：相邻方块共享边缘曲线，地貌边界互相镶嵌
- **四季**：春/夏/秋/冬色板 + 落叶 + 针叶常绿 + 高山雪线
- **昼夜**：黎明/白天/黄昏/夜晚亮度与色温，夜晚虫鸣
- **天气**：晴/雨/雪/暴风雨（确定性按季节+坐标），粒子 + 合成音效
- **生态**：湿度扩散、植被蔓延、雷击野火、兔-狼 Lotka-Volterra 种群动力学
- **实体**：兔/狐/鹿/野猪/鸟/鱼，按生物群系分布与密度，周期相位推演
- **村庄**：Voronoi 村落选址（近河宜居地）
- **时间轴**：正放/倒放/快进/跳转，DeltaStore 记录玩家砍树并可倒带还原

## 音频架构（`js/audio.js`）

四层混合，按镜头中心所在生物群系/天气/昼夜自动交叉淡入：

1. **天气层**（程序化合成）：雨/风/雷 —— 无外部文件，始终可用
2. **环境音层**（CC0 文件循环）：鸟鸣/海浪/虫鸣/冬风，按生物群系 + 昼夜切换
3. **BGM 层**（CC0 音乐循环）：按生物群系选曲；暴风雨切换专属曲目；
   文件缺失时回退到程序化铺底和弦
4. **音效层**（CC0 一次性音效）：砍树、按钮

文件音轨使用 `HTMLAudioElement + MediaElementSource`，`file://` 与 http(s) 均可运行。
素材清单与许可见 [assets/audio/CREDITS.md](assets/audio/CREDITS.md)。

## 目录结构

```
RandomGame/
├── index.html                  # 页面入口
├── css/style.css               # 全局样式
├── js/                         # 游戏逻辑（ES Modules）
│   ├── main.js                 # 启动入口
│   ├── prng.js                 # 确定性哈希/PRNG（核心）
│   ├── simplex-noise.js        # 单纯形噪声 + fBm + 域扭曲
│   ├── biome-gen.js            # 11 生物群系地貌、河流、树、植物簇、村庄
│   ├── chunk-manager.js        # 16×16 Chunk 离屏渲染 + Worker 管线
│   ├── entity-manager.js       # 实体分布与相位推演
│   ├── delta-store.js          # 玩家扰动字典（砍树）
│   ├── time-manager.js         # Tick/日历/季节/昼夜/天气
│   ├── renderer.js             # LOD 渲染管线 + 昼夜/天气粒子
│   ├── ecology.js              # 生态演化自动机
│   ├── worker.js               # Web Worker 噪声计算
│   ├── audio.js                # 四层音频系统（唯一非确定性子系统）
│   └── app.js                  # UI 交互 + 游戏循环
├── assets/audio/               # CC0 音频素材
│   ├── bgm/                    #   音乐循环（5 首）
│   ├── ambience/               #   环境音循环（6 条）
│   ├── sfx/                    #   一次性音效（2 个）
│   └── CREDITS.md              #   来源与许可清单
├── tools/                      # 资源抓取/下载脚本（见下）
└── docs/project-structure.md   # 详细设计文档
```

## 资源获取（tools/）

`assets/audio` 内文件已随仓库提供；如需重新获取：

```bash
node tools/test-audio.js     # 校验音频素材完整性与 audio.js 音轨映射
node tools/fetch-assets.js   # 从 OpenGameArt/Kenney 重新下载全部音频
node tools/fetch-urls.js     # 抓取 Kenney 音频包 zip 链接
node tools/oga-search.js <关键词>  # OpenGameArt CC0 条目搜索
node tools/oga-page.js <条目>      # 查看条目许可与文件链接
node tools/server.js         # 零依赖静态预览服务器
```

## 核心设计原则

1. **绝对确定性**：世界状态 = `F(Seed, X, Y, Tick)`，禁止 `Math.random()`
   （唯一例外：音频表现层，见 `js/audio.js` 顶部注释）
2. **零数组存储**：无限世界即时计算，只有 DeltaStore 记录玩家修改
3. **可倒带**：正放/倒放/快进/跳转，100% 精准复原
