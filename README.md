<div align="center">

<img src="docs/assets/banner.svg" alt="Topaz Remote Monitor" width="100%">

<h1>Topaz Remote Monitor</h1>

<p><strong>看导出进度、查硬件负载、对比已渲染的原画。</strong><br>在 Windows 主机上采集，从电脑或手机浏览器查看 Topaz Video 任务。</p>

<p>
  <a href="https://github.com/Fluxtivityzz/topaz-remote-monitor/releases/tag/v0.4.0"><img alt="版本 v0.4.0" src="https://img.shields.io/badge/Release-v0.4.0-e9a27f?style=flat-square"></a>
  <img alt="Windows 10 和 11 x64" src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-367fc3?style=flat-square">
  <img alt="IPv6 浏览器配对" src="https://img.shields.io/badge/IPv6-Browser%20pairing-7664bc?style=flat-square">
  <img alt="Tailscale 私有访问" src="https://img.shields.io/badge/Tailscale-Private%20access-428b76?style=flat-square">
</p>

<p>
  <a href="https://github.com/Fluxtivityzz/topaz-remote-monitor/releases/latest/download/Topaz-Remote-Monitor-Windows-x64.zip"><strong>下载 Windows x64</strong></a>
  &nbsp;·&nbsp; <a href="#快速开始">快速开始</a>
  &nbsp;·&nbsp; <a href="#成片验收与备份迁移">成片验收与备份迁移</a>
  &nbsp;·&nbsp; <a href="#远程访问">远程访问</a>
  &nbsp;·&nbsp; <a href="docs/guide.md">部署指南</a>
</p>

</div>

---

## 界面预览

<img src="docs/assets/dashboard.png" alt="网页面板示例，展示当前导出、预计剩余时间、实时 GPU、整机功耗和硬件历史" width="100%">

<sub>网页控制台 · 导出概览、实时 GPU、硬件历史。截图使用示例数据。</sub>

<details>
<summary><strong>查看 Windows 客户端</strong></summary>
<br>
<img src="docs/assets/desktop-remote.png" alt="Windows 客户端的远程访问页，展示 IPv6 域名、连通性测试和 Tailscale 备用入口" width="100%">
<sub>Windows 客户端 · 使用示例域名和连接状态。</sub>
</details>

## 功能一览

| 模块 | 能做什么 |
| :--- | :--- |
| **导出进度** | 按已完成帧数和总帧数显示进度，查看近期速度和预计剩余时间。支持识别 Starlight Precise 和 Aion 的进度日志。 |
| **硬件与功耗** | 查看 CPU 温度、GPU 引擎、显存和硬件历史，默认保留 7 天。支持内置 CPU 温度检测，或使用 HWiNFO 等读数来源。米家智能插座 3 支持扫码接入、掉线恢复和 1–60 秒轮询，默认 3 秒。也可接入 Home Assistant。 |
| **渲染中对比** | 按住看原片、拖动分割线、逐帧切换。支持缩放、放大镜和暂停帧差异热图。 |
| **任务回顾** | 查看导出时间线、停顿摘要和成片验收报告。可记录待检查的片段、添加书签、恢复上次观看位置，或移除试跑记录。 |
| **桌面管理** | 在 Windows 客户端管理采集、远程设备和配置迁移。保存的采集设置可稍后应用，启动验证失败时自动恢复上一份配置。关闭窗口后收进托盘，可选登录自启和导出通知。 |

## 快速开始

1. 下载 **Topaz-Remote-Monitor-Windows-x64.zip**，完整解压到当前账户可写的目录。包内已包含 Node.js。[下载发布包](https://github.com/Fluxtivityzz/topaz-remote-monitor/releases/latest/download/Topaz-Remote-Monitor-Windows-x64.zip)
2. 双击 **Topaz Monitor.exe**。在「采集与历史」检查 Topaz 日志目录，默认是 `%APPDATA%\Topaz Labs LLC\Topaz Video\logs`。
3. 在「概览」开启「后台监控」，点「打开本机网页」。默认地址为 [127.0.0.1:8765](http://127.0.0.1:8765/)。
4. 需要异地访问时，按 [远程访问](#远程访问) 配置域名 IPv6 或 Tailscale。需要登录后自动采集时，在「应用设置」开启「登录后自动启动」。

## 成片验收与备份迁移

- **成片验收工作单**。在「最近导出」打开已完成任务的「详情」，从书签或手动时间段添加待检查项。每项可写备注、查看按需生成的缩略图、跳到原画对比并标记已确认。工作单可导出为文本，也可在已授权的远程网页复制定位链接。[查看操作说明](docs/guide.md#查看进度和硬件)
- **配置备份迁移**。在 Windows「应用设置 → 备份与迁移」导出配置，可同时保存一份历史快照。导入时先预览差异，再按需合并历史并应用配置。换电脑后，在新主机重新配置插座凭据、HTTPS 证书和设备配对。[查看迁移步骤](docs/guide.md#备份与迁移)

## 远程访问

| 入口 | 所需配置 | 访问权限 |
| :--- | :--- | :--- |
| **本机网页** | 开启后台监控 | 供 Windows 主机本机使用 |
| **IPv6 域名** | 域名 AAAA 记录、可信 HTTPS 证书、允许入站的 IPv6 TCP 端口 | 扫码或打开配对链接，核对确认码后由 Windows 主机批准 |
| **Tailscale** | 主机和观看设备加入同一 tailnet，主机启用 Tailscale Serve | 由 tailnet 的访问规则管理 |

**IPv6 域名**让网页、API、视频和音轨共用一个自定义 HTTPS 端口。保存配置后，可以点「测试连接」查看 Windows 到域名的可达性和耗时。已批准的浏览器可以查看或编辑，权限可随时从「配对设备」管理。[域名和配对设置](docs/guide.md#已配对的-ipv6-域名)

**Tailscale** 可独立使用，也可与域名入口同时开启。观看端只有 IPv4 时，仍可通过 Tailscale 私有网址使用完整网页和播放器。[Tailscale 配置](docs/guide.md#tailscale-私有网页)

## 原画对比

| 画质 | 处理方式 | 适用场景 |
| :--- | :--- | :--- |
| **原画** | 读取原码流，按需重封装 | 检查纹理、锐度和增强差异 |
| **流畅** | 用 NVIDIA NVDEC/NVENC 按需生成短 H.264 片段 | 手机观看或快速拖动定位 |

导出期间，时间轴只开放已经写入并且可播放的范围，到达边界会暂停。可逐帧对比，也可开启原片声音。原画能否播放取决于浏览器对编码的支持。媒体重封装、独立音轨和成片验收等功能需要 FFmpeg。[播放器操作](docs/guide.md#原画对比)

## 文档与反馈

| 文档 | 内容 |
| :--- | :--- |
| [部署和使用](docs/guide.md) | 安装、传感器、播放器操作和远程访问 |
| [常见问题](docs/guide.md#排障) | 日志、视频、音轨、IPv6 与桌面渲染排障 |
| [备份、升级和构建](docs/guide.md#备份升级和构建) | 数据迁移、构建流程和回归测试 |
| [提交反馈](https://github.com/Fluxtivityzz/topaz-remote-monitor/issues) | 可附 Topaz 版本、模型、浏览器和复现步骤。请隐去私有地址和媒体路径。 |

本项目是独立工具，与 Topaz Labs 无隶属关系。米家接入参考 [Xiaomi Cloud Tokens Extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor)，第三方许可随对应组件附带。
