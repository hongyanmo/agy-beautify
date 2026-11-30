# AGY Beautify 接入 AGY Dock 说明

本分支为 `hongyanmo/agy-beautify` 新增了 **AGY Dock**（`https://github.com/haoan33/AGY-Dock`）的**原生双轨支持**：

- **原版用户零影响**：`plugin.json`、`sidecar.json`、`server.mjs`、免 TUN 代理助手、自带 GitHub Release 自动更新器等全部保持原有逻辑不变。
- **AGY Dock 托管包零冲突**：通过独立的打包脚本 `node scripts/package-agy-dock.mjs` 生成干净的 `hongyanmo.agy-beautify-v<version>.zip`，仅包含核心美化/监控/汉化/Office 预览/冲突检测模块，打包时自动排除 `proxy_bridge.mjs`、`setup_notun.mjs`、`updater.mjs`、`sidecar.json` 与 `server.mjs`（生命周期、更新、卸载交由 AGY Dock 统一管理，从而 100% 通过商店静态安全扫描）。

---

## 一、新增与兼容的文件说明

| 文件 | 用途 |
| :--- | :--- |
| `agy-dock-entry.mjs` | AGY Dock 托管入口（支持 `--daemon` / `--stop` / `--status` / `--cdp-port` 与 `127.0.0.1:12412/health`） |
| `sidecars/beautify_hub/agy_dock_runtime.mjs` | 面向 AGY Dock 的纯净运行时（自动隐藏独立卸载/更新/免 TUN UI） |
| `settings.html` | AGY Dock 插件管理页内置设置界面（基于 `window.AGYPluginSettings`，零外链、自适应亮/暗主题，并支持模块共存开关与安全模式） |
| `scripts/package-agy-dock.mjs` | 零依赖一键打包脚本，自动生成 `agy-plugin.json`（`id: "hongyanmo.agy-beautify"`）并输出 `dist/hongyanmo.agy-beautify-v<version>.zip` |
| `sidecars/beautify_hub/conflict_detector.mjs` / `telemetry.mjs` / `settings.mjs` / `injector.mjs` / `path_utils.mjs` | 向上兼容调整：解耦对 `proxy_bridge.mjs` 的强依赖、补齐无侧栏环境变量时的 `hub_*.json` 配额与 CDP 端口发现、非阻塞异步扫描对话库 |

---

## 二、本地构建与校验

在仓库根目录执行（需 Node.js >= 22）：

```bash
# 1. 运行原有单元测试 + AGY Dock 生命周期/打包测试
node --test sidecars/beautify_hub/beautify.test.mjs test/agy-dock.test.mjs

# 2. 一键构建 AGY Dock 安装包（输出至 dist/hongyanmo.agy-beautify-v<version>.zip）
node scripts/package-agy-dock.mjs
```

如需在本地用 AGY Dock 安全扫描器做预检（从 `haoan33/AGY-Dock` 仓库执行）：

```bash
node path/to/AGY-Dock/scripts/scan-plugin.mjs path/to/agy-beautify/dist/hongyanmo.agy-beautify-v2.0.1.zip
```

预期输出为 `riskLevel: "none"`（零高危拦截、零警告）。

---

## 三、如何发布并接入 AGY Dock 第三方市场

1. **在 GitHub Release 同时上传两个包（双包共存）**：
   - 原版安装包：`agy-beautify-v<version>.zip`（给 Antigravity 原生插件用户使用）
   - AGY Dock 包：`hongyanmo.agy-beautify-v<version>.zip`（给 AGY Dock 用户一键安装与自动更新使用）
   - AGY Dock 的自动同步机器人会自动忽略原生包，精确匹配并抓取 `<github-owner>.<slug>-v<version>.zip`（即 `hongyanmo.agy-beautify-v<version>.zip`）。
   - 如果需要在 GitHub Actions 发版时自动打包上传，只需要在 Release workflow 里加上一行 `node scripts/package-agy-dock.mjs` 并把 `dist/hongyanmo.agy-beautify-v*.zip` 一并加入 Release Assets 即可。

2. **首次提交至 AGY Dock 第三方市场（只需提交一次）**：
   - 前往 **[haoan33/AGY-Dock](https://github.com/haoan33/AGY-Dock)** 的 Issues 页面，选择 **Third-Party Marketplace Quick Submit** 模板（或在 AGY Dock 客户端内打开 **插件市场 → 第三方市场 → 快速提交**）；
   - 填写仓库地址 `https://github.com/hongyanmo/agy-beautify` 与插件名称 `AGY Beautify` 提交即可。
   - 机器人会自动下载最新 Release 中的 `hongyanmo.agy-beautify-v<version>.zip` 完成校验与安全扫描，几分钟内自动上架到第三方市场（也可以由维护者审核移入官方推荐列表）。

3. **后续发版全自动同步（零额外操作）**：
   - 上架后，AGY Dock 的 `sync-third-party-releases` 工作流会**每小时自动检查** `hongyanmo/agy-beautify` 的新 Release；
   - 只要新 Release 里包含更新版本号的 `hongyanmo.agy-beautify-v<new-version>.zip`，商店就会自动同步版本号、SHA-256、更新日志（直接读取 GitHub Release 正文）并推送更新给用户，**无需再次提交 Issue**。

4. **版权与协议说明**：
   - AGY Dock 第三方市场完全尊重原作者的开源协议，接入后插件仍以 **MIT License** 与原作者 **`hongyanmo`** 署名独立发布，无需更改项目许可证。
