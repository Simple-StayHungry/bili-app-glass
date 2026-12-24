# B站 Mac 客户端关键词屏蔽器

## 适配 macOS 哔哩哔哩官方客户端的液态玻璃关键词与标签屏蔽插件

> 面向 macOS 哔哩哔哩桌面客户端的本地零依赖屏蔽工具：上屏前 100% 数据层拦截、直连 IPv4 视频标签桥接、推荐流预取与液态玻璃原生交互。

## 界面

### 顶部导航栏入口（未展开）

![顶部导航栏液态玻璃屏蔽入口演示](docs/ui-trigger.png)

### 点击展开后的液态玻璃控制面板与右键拉黑菜单

![点击展开后的液态玻璃屏蔽词管理面板演示（词条已打码）](docs/ui-panel.png)

> 演示图基于本仓库真实注入样式（`payload.js`）与合成模拟页面渲染，所有词条、快捷预设及右键 UP 主名称均已打码脱敏，不包含任何真实个人屏蔽词或浏览数据。

官方 macOS 哔哩哔哩桌面客户端默认不提供按关键词、视频标签或 UP 主过滤首页推荐流的能力。常见的纯 DOM 隐藏脚本在信息流渲染后再移除卡片，容易引起排版闪烁、网格跳动或重复补刷；而在开启代理的网络环境下，直接在页面内并发请求视频标签接口又容易出现慢响应或风控限流。

本项目通过浏览器级 CDP 事件驱动注入、本地直连 IPv4 标签桥接与推荐流预取池，在数据进入页面渲染前完成过滤，使推荐页保持顺序稳定与流畅响应。

## 核心能力

| 能力 | 说明 |
|---|---|
| **上屏前数据层拦截** | 仅拦截首页推荐流接口（`feed/rcmd`），在响应交给 Vue 渲染前剔除命中词条或黑名单的卡片，零闪烁、零跳动；视频播放页、弹幕、评论与相关推荐不受影响 |
| **标题 / UP 主 / 视频标签全量过滤** | 支持按视频标题、UP 主名称、推荐理由及全量视频标签匹配；支持批量逗号分隔添加屏蔽词、快捷预设与卡片右键一键拉黑 UP 主 |
| **直连 IPv4 标签桥接** | 通过 CDP `Runtime.addBinding` 将页面标签查询桥接到本地 `tag_service.py`，采用直连 IPv4 10 并发 Keep-Alive 长连接池与最多 20,000 条本地磁盘缓存，绕过慢代理和浏览器 `localStorage` 同步阻塞；主接口遇 `412/429` 自动降级至备用标签接口 |
| **干净推荐流预取池** | 浏览当前推荐页时后台静默预拉下一批推荐流，提前完成标签过滤、近期去重与封面预热；刷新或下滑时优先直接消费已过滤结果 |
| **液态玻璃悬浮面板** | 在客户端顶部导航栏集成液态玻璃风格「屏蔽」入口，提供独立开关、屏蔽词胶囊管理、标签匹配开关、UP 主黑名单管理与实时拦截计数；主动加词或拉黑 UP 主时原地淡出移除对应卡片 |
| **浏览器级非阻塞注入** | 使用单个浏览器级 CDP 连接（`Target.setAutoAttach` 且 `waitForDebuggerOnStart=False`），仅挂载主窗口（`bilipc.bilibili.com/index.html`），播放器与空白预热窗立即放行；支持重连免刷新与脚本热更新 |
| **大版本更新自动恢复** | 轻量 `launchd` 守护进程在官方客户端覆盖更新后自动补回带本机调试端口的启动包装器并补本地临时签名（ad-hoc codesign） |

## 处理流程

```mermaid
flowchart TD
    A["macOS 哔哩哔哩客户端启动"] --> B["watch.py 守护检测<br/>确保本机调试端口与签名就绪"]
    B --> C["inject.py 浏览器级 CDP 连接<br/>仅挂载主窗口 · 播放器立即放行"]
    C --> D["注入 payload.js + 注册 Runtime.addBinding"]
    D --> E["拦截首页推荐流响应<br/>feed/rcmd"]
    E --> F{"是否命中干净预取池?"}
    F -- "是" --> K["直接返回已过滤推荐流<br/>并异步预取下一批"]
    F -- "否" --> G["标题 / UP主 / 本地缓存初筛"]
    G --> H["未命中缓存的 bvid 经 CDP 桥接<br/>至 tag_service.py 直连 IPv4 并发查询"]
    H --> I["按关键词与标签剔除命中卡片<br/>写入本地 20,000 条持久化缓存"]
    I --> J["返回干净 JSON 交给客户端渲染<br/>零跳动上屏"]
```

## 技术实现

| 层 | 实现 |
|---|---|
| 运行时 | macOS + 系统自带 Python 3，**零第三方 Python/JS 依赖** |
| CDP 通信层 | `cdp.py` 基于标准库 `socket` + `select` 实现原生 WebSocket 与多会话 CDP 客户端，跳过系统代理直连本机回环端口（默认 `9333`，可通过 `BLG_PORT` 自定义） |
| 注入与桥接层 | `inject.py` 采用单线程 `self-pipe + select()` 事件循环管理 CDP socket 与工作线程回写，稳态零轮询 |
| 标签加速服务 | `tag_service.py` 强制直连 IPv4 + 10 并发 Keep-Alive 连接池 + 原子落盘缓存（`tag_cache.json`），支持接口限流自动降级 |
| 前端注入层 | `payload.js` 原生 JavaScript + CSS 液态玻璃视觉与交互；提供 `fetch` 拦截与 `XHR` 兜底，以及桥接不可用时的浏览器侧三级降级补查 |
| 系统守护层 | `watch.py` 配合 `launchd`（`~/Library/LaunchAgents/com.blg.bilibili.glass.plist`）常驻，单实例文件锁防重入 |

## 环境要求

- macOS（已安装官方 `/Applications/哔哩哔哩.app` 桌面客户端）
- Python 3（macOS 自带 `/usr/bin/python3` 即可）

## 安装与使用

### 1. 一键安装

```bash
git clone https://github.com/Simple-StayHungry/bili-app-glass.git
cd bili-app-glass
./install.sh
```

安装脚本会完成以下操作：

1. 将核心脚本复制到 `~/Library/Application Support/bili-app-glass/`；
2. 生成当前用户的 `~/Library/LaunchAgents/com.blg.bilibili.glass.plist` 并通过 `launchctl` 加载后台守护；
3. 下次启动（或重启）`/Applications/哔哩哔哩.app` 后，客户端顶部导航栏会出现「屏蔽」按钮。

### 2. 使用方式

- 点击顶部导航栏中的「**屏蔽**」胶囊，打开液态玻璃面板，输入屏蔽词（支持逗号/空格分隔批量添加）或点击快捷预设；
- 勾选「**按视频标签匹配**」启用本地直连 IPv4 标签过滤与推荐流预取；
- 在首页任意视频卡片上**右键点击**，可一键屏蔽对应 UP 主。

### 3. 卸载与恢复原版客户端

```bash
./uninstall.sh
```

卸载脚本会停止并移除 `LaunchAgent` 守护进程与支持目录；若检测到 `/Applications/哔哩哔哩.app` 已被替换为带调试端口的包装脚本且存在原始二进制 `哔哩哔哩-bin`，会尝试自动还原。若系统更新过客户端，也可直接重新安装官方客户端覆盖恢复。

> **关于客户端包装器与签名的说明：** 为了在每次正常打开官方客户端时启用本机回环调试端口（`127.0.0.1:9333`），`watch.py` 会将 `/Applications/哔哩哔哩.app/Contents/MacOS/哔哩哔哩` 重命名为 `哔哩哔哩-bin`，写入薄包装脚本并执行本地临时签名（`codesign --force --deep --sign -`）。所有调试端口仅监听本机回环地址，不对外网暴露。

## 项目结构

```text
cdp.py                       纯标准库 WebSocket / CDP 多会话客户端
inject.py                    浏览器级事件驱动注入器与本地标签桥接服务
tag_service.py               直连 IPv4 10 并发标签查询池与磁盘持久化缓存
watch.py                     launchd 守护进程（包装器维护、签名修复与进程拉起）
payload.js                   页面注入脚本（数据层拦截、预取池与液态玻璃 UI）
install.sh                   macOS 一键安装与 LaunchAgent 注册脚本
uninstall.sh                 卸载与原版客户端二进制还原脚本
docs/                        界面演示图（入口外观与展开面板，词条已打码）
tools/public_release_check.py 公开版脱敏检查脚本
```

## 隐私与安全说明

- 全部逻辑仅在本机运行，不连接任何第三方服务器，不采集账号 Cookie、登录凭证或个人浏览记录；
- 屏蔽词与 UP 主黑名单保存在客户端本地 `localStorage`，标签缓存保存在本机 `~/Library/Application Support/bili-app-glass/tag_cache.json`；
- 公开仓库仅包含程序源码与安装脚本，不含个人运行日志、本地缓存或本机路径；
- 本工具仅用于个人桌面端信息流净化与体验优化，请遵守相关平台使用规范。

## 许可

本仓库当前未附开源许可证。公开可见不代表自动授予复制、修改或再分发权限；如需复用，请先联系作者确认授权。
