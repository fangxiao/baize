# Cloudflare Pages 部署与团队分发指南 (`work.ailearning.top`)

本项目已拆分为标准的 **「永久薄壳插件 + 远程静态前端热更新」** 架构：

- **`web-app/`**：纯静态前端业务代码（零后端、零 Cookie 落地，所有北森与大模型请求均在用户本机浏览器完成），部署到 Cloudflare Pages。
- **`shell-extension/`**：永久本地薄壳（已预埋 `PROXY_FETCH`、`STORAGE`、`GET_ACTIVE_TAB`、`NOTIFY` 四大原子能力），默认指向 `https://ailearning.top/plugin/`。

---

## 一、线上地址与一键热更新 (`https://ailearning.top/plugin/`)

已通过 Cloudflare Pages (`xiaoyi-plugin`) + Cloudflare Worker 路由 (`ailearning.top/plugin/*`) 自动挂载完成，**完全不影响原主站**。

### 以后每次改功能一键热更新（全员免重装）
```bash
wrangler pages deploy /Users/admin/work/kaoqing/web-app --project-name=xiaoyi-plugin --branch=main
```
执行后 3 秒内 `https://ailearning.top/plugin/` 全球节点自动同步为最新版！

---

## 二、分发永久薄壳插件给同事（只需装一次）

- **Edge 用户**：直接把 [dist/xiaoyi-shell-v1.0.0.crx](dist/xiaoyi-shell-v1.0.0.crx) 拖入 `edge://extensions/`（需开启左下角开发人员模式）。
- **Chrome 用户**：解压 [dist/xiaoyi-shell-v1.0.0.zip](dist/xiaoyi-shell-v1.0.0.zip)（或直接使用 `shell-extension/` 目录），在 `chrome://extensions/` 开启开发者模式后「加载已解压的扩展程序」。

> 提示：若上线前你想改用其他二级域名（如 `kaoqin.ailearning.top`），只需修改 `shell-extension/bridge.js` 第 10 行的 `DEFAULT_REMOTE_URL` 再重打一次 `.crx` 即可（白名单已放行全部 `*.ailearning.top`）。
