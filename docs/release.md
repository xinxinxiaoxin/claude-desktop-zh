# GitHub 发布与安装

维护仓库为 [xinxinxiaoxin/claude-desktop-zh](https://github.com/xinxinxiaoxin/claude-desktop-zh)。本版打包名称为 `magpie-claude-zh-xinxin`，安装来源为 `github:xinxinxiaoxin/claude-desktop-zh`。上游的 npm 包 `magpie-claude-zh` 仍由原作者维护。

## 检查与打包

```sh
npm test
npm run check
npm pack --pack-destination <release-dir>
```

包回归会把 tarball 安装到隔离目录，实际导入插件、调用 CLI，并核对页面、Windows 源码及发布文件清单。

## 发布

在独立喜鹊宿主验证插件入口、页面和启动加载。确认安装步骤与本版一致后推送主分支，按根目录版本号创建标签并将测试过的打包文件附在 GitHub Release 上。保留 `magpie-plugin` topic。发布后从 GitHub 安装并检查插件版本、设置页与监听状态。

[安装步骤](first-install.md) · [喜鹊插件开发手册](https://usemagpie.ai/docs/zh/plugins)
