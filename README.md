# MeloX 酷狗音乐

旧酷狗音乐来源的独立试用插件。支持访客歌曲搜索和行同步歌词，曲目以酷狗 FileHash 标识。登录、旧记录迁移待接入。

执行 `node build.mjs` 打包，随后通过 MeloX 的「设置 → 音乐源插件」导入 `.melox-plugin`。源码采用 GPL-3.0-only，打包脚本许可见 `BUILD-SCRIPT-LICENSE`。

支持酷狗公开曲目的访客播放。返回实际音质并跳过明显偏短的音频。

逐字歌词解压使用 fflate 0.8.2，许可见 `vendor/fflate.LICENSE`。
