# 安装 Claude 中文插件

需要 Windows、magpie、Node.js 22 或以上版本，以及已配置第三方推理服务的 Claude Desktop。运行时优先使用兼容的本地语言包，也可使用插件随附的 javaht 简繁体词库。

1. 如已安装原版 `magpie-claude-zh`，请在喜鹊中停用旧插件，避免同时监听 Claude。通过[安装链接](https://usemagpie.ai/p/github/xinxinxiaoxin/claude-desktop-zh)添加本版，也可以直接在插件页输入 `github:xinxinxiaoxin/claude-desktop-zh`。
2. 保持默认简体和「启动时加载中文」开启。如果 Claude 已打开，通过 **File → Exit（文件 → 退出）** 正常退出。
3. 等待 Windows 显示「中文已准备好」，再从原来的 Claude 入口打开。

插件会在 Claude 完全退出后备份应用设置并完成首次准备。启动 Claude 时，调试窗口和文件选择框可能短暂出现，加载完成后自动收起。

使用时保持 magpie 运行。源码安装可在插件页添加项目根目录，并保留文件夹所在位置。语言调整在[插件设置](magpie.md)中保存，下次打开 Claude 生效。

原有状态和备份继续使用。需要切回旧版时，先停用本版，再启用旧版。

[返回 README](../README.md)
