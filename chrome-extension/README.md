# 效易工作台 · 北森考勤与 AI 助手（Edge & Chrome 双端扩展）

基于 Manifest V3 右侧常驻侧边栏构建，内置公司官方考勤值公式（`考勤值 = H ÷ D + W ÷ N`）、AI 优先 + 底层公式兜底冲刺规划、年度各月趋势对比以及可扩展团队 AI 工具箱。

## 一、安装方式

### 1. Microsoft Edge 安装（推荐用 `.crx` 插件文件或直接选文件夹）
1. 在 Edge 地址栏输入：`edge://extensions/`
2. 打开页面左下角（或左侧栏）的 **「开发人员模式」**。
3. **方式 A（单文件拖入）**：直接将打包好的 `dist/xiaoyi-beisen-helper.crx` 拖拽到 `edge://extensions/` 页面中，点击「添加扩展」即可。
4. **方式 B（文件夹载入）**：点击页面上方的 **「加载解压缩的扩展」**，选择 `chrome-extension` 目录即可。

### 2. Google Chrome 开发者模式载入
1. 在 Chrome 地址栏输入：`chrome://extensions/`
2. 打开页面右上角的 **「开发者模式」**。
3. 点击左上角 **「加载已解压的扩展程序」**，选择 `chrome-extension` 文件夹即可。

> 安装完成后，点击浏览器右上角拼图图标将 **「效易工作台」** 固定到工具栏，随时点击即可呼出右侧常驻侧边栏！

## 二、重新打包命令（后续二次开发叠加新功能后）

项目根目录保留了签名私钥 `.extension.pem`（已加入 `.gitignore`），后续更新版本后执行以下命令重新打包，**插件 ID 与用户本地保存的大模型配置不会丢失**：

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --pack-extension=/Users/admin/work/kaoqing/chrome-extension \
  --pack-extension-key=/Users/admin/work/kaoqing/.extension.pem
mv /Users/admin/work/kaoqing/chrome-extension.crx /Users/admin/work/kaoqing/dist/xiaoyi-beisen-helper.crx
```
