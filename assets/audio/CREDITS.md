# 音频资源来源与许可 (Audio Credits)

本目录下所有音频文件均为**可自由使用**的开源素材：

- **Kenney 素材包**：CC0 1.0（公有领域贡献，可商用、可修改、无需署名）
- **OpenGameArt 条目**：CC0（个别条目同时标注 Public Domain）

文件均保持原始内容未修改（仅重命名），完整许可文本见本目录
`LICENSE-kenney.txt`；OpenGameArt 条目以各内容页面的 CC0 标注为准。

## BGM（音乐循环）

| 文件 | 来源 | 许可 |
|---|---|---|
| `bgm/exploration_theme.ogg` | OpenGameArt [Exploration Theme](https://opengameart.org/content/exploration-theme) | CC0 |
| `bgm/hot_spring_town.mp3` | OpenGameArt [Hot Springs Town](https://opengameart.org/content/hot-springs-town) | CC0 |
| `bgm/bluebonnet_looped.mp3` | OpenGameArt [Bluebonnet](https://opengameart.org/content/bluebonnet)（looped 版） | CC0 |
| `bgm/underwater.mp3` | OpenGameArt [Underwater Theme](https://opengameart.org/content/underwater-theme)（Cleyton RX） | CC0 |
| `bgm/eye_of_storm.mp3` | OpenGameArt [Eye of the Storm](https://opengameart.org/content/eye-of-the-storm) | CC0 |

## 环境音（生物群系氛围循环）

| 文件 | 来源 | 许可 |
|---|---|---|
| `ambience/forest_birds.ogg` | OpenGameArt [choco birds forest](https://opengameart.org/content/choco-birds-forest)（320kbps 版） | CC0 |
| `ambience/swamp.ogg` | OpenGameArt [Swamp Environment Audio](https://opengameart.org/content/swamp-environment-audio) | CC0 |
| `ambience/crickets_night.mp3` | OpenGameArt [Crickets Ambient Noise - loopable](https://opengameart.org/content/crickets-ambient-noise-loopable) | CC0 |
| `ambience/beach_waves.ogg` | OpenGameArt [Beach Ocean Waves](https://opengameart.org/content/beach-ocean-waves)（jasinski 预览循环） | CC0 |
| `ambience/ocean_waves.mp3` | OpenGameArt [Sea and river wave sounds](https://opengameart.org/content/sea-and-river-wave-sounds)（VistulaShort） | CC0 |
| `ambience/winter_wind.mp3` | OpenGameArt [Winter Wind](https://opengameart.org/content/winter-wind) | CC0 / Public Domain |

## 音效（一次性触发）

| 文件 | 来源 | 许可 |
|---|---|---|
| `sfx/chop.ogg` | Kenney [RPG Audio](https://kenney.nl/assets/rpg-audio) 包内 `chop.ogg` | CC0 |
| `sfx/ui_click.ogg` | Kenney [UI Audio](https://kenney.nl/assets/ui-audio) 包内 `click1.ogg` | CC0 |

## 重新下载

完整素材包可用 `tools/` 下的脚本重新获取（`tools/fetch-assets.js` 等），
详见根目录 `README.md` 的「资源获取」一节。

---

### 附加说明

- 雨声、风声、雷鸣等天气音效为 **Web Audio 程序化合成**（`js/audio.js`），不依赖外部文件。
- 游戏核心（世界模拟）严格确定性；音频属于**表现层**，是本项目唯一允许
  非确定性（`Math.random()`）的子系统。
