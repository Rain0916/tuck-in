# Tuck In（进来）

[![Release](https://img.shields.io/github/v/release/Rain0916/tuck-in?label=Windows%20安装包&color=22c55e&style=flat-square)](https://github.com/Rain0916/tuck-in/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Rain0916/tuck-in/total?label=总下载量&color=3b82f6&style=flat-square)](https://github.com/Rain0916/tuck-in/releases)
[![Stars](https://img.shields.io/github/stars/Rain0916/tuck-in?label=点亮%20Star&style=flat-square&color=eab308)](https://github.com/Rain0916/tuck-in/stargazers)
[![License](https://img.shields.io/github/license/Rain0916/tuck-in?label=开源协议&color=64748b&style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011-262626?style=flat-square)](https://github.com/Rain0916/tuck-in/releases/latest)

> 专为 **Windows 10 / 11** 打造的免费开源 **桌面边缘悬浮文件收纳、桌面整理、全盘秒搜、离线快速预览与万年历提醒工具**。  
> 平时静默驻留右下角系统托盘，鼠标滑到屏幕边缘自动滑出，移开快速收回，还你一块干干净净的电脑桌面。  
> 🌐 **官方介绍页**：[https://rain0916.github.io/tuck-in/](https://rain0916.github.io/tuck-in/)

> ⭐ **如果 Tuck In 帮到了你，请一定要点击页面右上角的 `Star` 给项目点一颗星星！**  
> 开源独立软件没有商业推广，你的每一颗 **⭐ Star（星星）** 都能让更多需要的朋友看到它，也是我们持续免费更新的最大动力，万分感谢！

## 立即下载安装（Windows）

普通用户无需任何环境配置，任选以下一种方式即可使用：

- 🪟 **Microsoft Store 微软商店（最推荐，国内直连免翻墙、官方签名零警告）**：  
  👉 **[前往 Microsoft Store 一键下载安装 Tuck In](https://apps.microsoft.com/detail/9p6m1crp6sc8)**
- 👉 **GitHub 标准安装版**：前往 **[GitHub Releases 最新版本页](https://github.com/Rain0916/tuck-in/releases/latest)** 下载 `Tuck.In-Setup-1.10.0.exe` — 双击安装，支持自定义目录、创建桌面快捷方式与开机静默自启，覆盖升级不丢配置与文件。
- 👉 **GitHub 绿色免安装便携版**：下载 `Tuck.In-Portable-1.10.0-win-x64.zip` — 浏览器不会拦截下载，解压后直接双击里面的 **`Tuck In.exe`** 即可使用。
- 💡 **若浏览器下载 `.exe` 时提示「很少有人下载」**：因为开源软件未购买商业签名证书，把鼠标移到该下载条右侧点击 **`···`** → **「保留」** → **「显示详细信息」** → **「仍然保留」** 即可（或直接通过上面的 Microsoft Store / 绿色便携版 `.zip` 安装）。

---

## 界面预览

### 1. 边缘悬浮收纳箱 & 全格式离线封面预览
![Tuck In Windows 桌面边缘悬浮收纳主界面与文件封面预览](./docs/screenshots/01-main-organizer.png)

### 2. 内置万年历（含农历节日）与每日待办定时提醒
![Tuck In 内置万年历与每日待办定时提醒面板](./docs/screenshots/02-calendar-todo.png)

### 3. 极简偏好设置（7 国语言 / 目录管理 / 触发规则 / 后缀收纳）
![Tuck In 偏好设置与自定义收纳规则面板](./docs/screenshots/03-settings-panel.png)

---

## 核心特性

- **三向边缘静默唤出 & 防误触**
  - 开机/双击 `Tuck In.vbs` 无黑框静默驻留托盘，支持停靠弹出与 `Alt + Space` 全局快捷键。
  - 内置三档触发规则，在常用软件窗口中随时划出拖发文件，看电影打游戏绝不误触。
- **全盘毫秒级秒搜**
  - 独立后台线程为本机固定磁盘建索引并落盘缓存，支持 **空格分词 / 盘符过滤 / 类型筛选 / 上下键回车打开 / 空格预览 / 直接拖出原文件到桌面或其他软件**。
- **桌面收纳箱 & 桌面隐藏收纳模式**
  - 一键整理桌面文件、快捷方式（支持右键一键还原回原位置）；支持「桌面新文件自动收纳」与自定义 `.xxx` 多后缀规则。
- **本地文件夹零拷贝映射**
  - 把电脑里任意常用目录（下载、素材库、项目目录等）直接映射到侧边栏，支持进入子目录、实时同步监听、预览与直接拖发，取消映射绝不删除原文件。
- **离线全格式快速预览（Space 空格键）**
  - 内置离线 PDF（含中文 CJK）、文档（`.docx` / `.doc`）、表格（`.xlsx` / `.xls` / `.csv`）、演示文稿（`.pptx`）、设计稿（`.psd` / `.psb` / `.ai` 矢量多画板）、视频/音频悬停与内嵌播放，不依赖外部软件。
- **应用图标分组 & 框选批量操作**
  - 自动提取软件高清图标，支持应用合并分组；支持空白处框选多个文件一块排序、跨标签移动或原生批量拖出到其他软件。
- **内置万年历 & 桌面悬浮定时提醒**
  - 可在设置中自由开关；支持农历与节日显示、每日待办打卡、到点右下角深灰磨砂提醒卡片 + 轻柔提示音（支持直接点「已完成」「推迟 10 分钟」「查看日历」）。
- **7 国语言 & 换机配置迁移**
  - 支持简体中文、繁體中文、English、日本語、한국어、Deutsch、Español 实时切换；支持一键导出/导入个人配置文件。

---

## English Overview

**Tuck In** is a free, open-source **Windows 10 / 11 desktop file organizer, instant full-disk file searcher, offline Quick Look viewer, and calendar reminder utility**.

- **Edge-Docked Silent Drawer**: Lives quietly in the system tray and slides out smoothly from the left, right, or top screen edge (with fullscreen/maximized anti-misclick guards and `Alt + Space` global hotkey).
- **Millisecond Full-Disk Search**: Multi-threaded local disk indexer with space-separated keywords, drive filtering, type pills, keyboard navigation, and direct drag-out to any app.
- **One-Click Desktop Cleanup & Auto-Rules**: Organize desktop files and shortcuts by custom `.xxx` extension tags, link local folders with zero copying, and restore items anytime.
- **Offline Quick Look Preview (`Space`)**: Preview PDF (with CJK fonts), `.docx`, `.xlsx`/`.xls`/`.csv`, `.pptx`, images, audio, and video locally without external apps.
- **Perpetual Calendar & Floating Reminders**: Built-in daily checklist with subtle desktop toast cards, soft chime, Done/Snooze 10m actions, and 7 languages (`zh-CN`, `zh-TW`, `en`, `ja`, `ko`, `de`, `es`).

⭐ **Like Tuck In? Please give this repository a Star on GitHub** — it helps more Windows users discover this free open-source tool!  
📥 **[Download the latest Windows Installer (.exe)](https://github.com/Rain0916/tuck-in/releases/latest)**

---

## 快速开始（源码运行）

环境要求：Windows 10 / 11 + Node.js 18+

```bash
# 1. 安装依赖
npm install

# 2. 启动运行
npm start
```

- 也可以直接双击根目录的 `Tuck In.vbs` 实现无黑框静默启动到右下角系统托盘。

## 打包 Windows 安装程序

```bash
npm run build:win
```

打包完成后，安装包位于 `dist/` 目录（NSIS `.exe` 安装程序）。

---

## ⭐ 点亮一颗 Star & 支持作者（爱发电）

如果 **Tuck In（进来）** 帮你把桌面变得更清爽、找文件更顺手：

1. **⭐ 先求一颗免费的小星星**：请顺手点击本页面右上角的 **`Star`**！星星越多，越多人能用上这款免费开源工具，真心感谢每一位点 Star 的朋友！
2. **⚡ 爱发电自愿支持**：如果你想请作者喝杯水/咖啡，欢迎前往爱发电支持持续更新与维护：
   - **爱发电主页**：[https://ifdian.net/a/tuckin](https://ifdian.net/a/tuckin)
   - **GitHub 仓库**：[https://github.com/Rain0916/tuck-in](https://github.com/Rain0916/tuck-in)

> 本仓库为 Tuck In（进来）官方开源仓库，作者已入驻爱发电：[https://ifdian.net/a/tuckin](https://ifdian.net/a/tuckin)。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
