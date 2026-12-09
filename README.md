<div align="center">

<img src="docs/assets/banner.svg" alt="Topaz Remote Monitor" width="100%">

<h1>Topaz Remote Monitor</h1>

<p><strong>远程查看 Topaz Video 的导出进度、硬件负载和已经渲染的画面。</strong></p>

<p>
  <a href="https://github.com/Fluxtivityzz/topaz-remote-monitor/releases/latest"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/Fluxtivityzz/topaz-remote-monitor?label=Release&amp;color=e9a27f&amp;style=flat-square"></a>
  <img alt="Windows 10 and 11 x64" src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-367fc3?style=flat-square">
  <img alt="Private access via Tailscale" src="https://img.shields.io/badge/Remote-Tailscale-428b76?style=flat-square">
  <img alt="Optional public IPv6 video transport" src="https://img.shields.io/badge/Video-IPv6%20optional-7664bc?style=flat-square">
</p>

<p>
  <a href="https://github.com/Fluxtivityzz/topaz-remote-monitor/releases/latest"><strong>下载 Windows 版</strong></a>
  &nbsp;·&nbsp; <a href="#界面预览">界面预览</a>
  &nbsp;·&nbsp; <a href="#快速开始">快速开始</a>
  &nbsp;·&nbsp; <a href="docs/guide.md">完整部署指南</a>
</p>

</div>

---

> [!IMPORTANT]
> 监控读取 Topaz 的本机日志和已写入的媒体。远程网页通过 Tailscale 私有访问。原画播放取决于浏览器对源编码的支持，iPhone 原画仍在兼容性验收中。

## 界面预览

<img src="docs/assets/dashboard.png" alt="网页面板示例，展示当前导出、预计剩余时间、实时 GPU、整机功耗和硬件历史" width="100%">

<sub>网页界面使用示例数据呈现。手机、平板和电脑均可通过浏览器查看。</sub>

| 模块 | 能做什么 |
| :--- | :--- |
| **导出进度** | 查看处理帧数、两位小数进度、近期速度和预计剩余时间。支持从已识别的 Starlight Precise 和 Aion 日志提取进度。 |
| **硬件与功耗** | 查看 CPU、内存、GPU 引擎、显存和温度，默认保存 7 天采样。可通过米家智能插座或 Home Assistant 记录整机功率和耗电量。 |
| **渲染中对比** | 按住看原片或拖动分割线。支持逐帧、缩放、放大镜和暂停帧差异热图。时间轴只开放已写入且可播放的范围。 |
| **任务回顾** | 查看导出时间线、停顿摘要和成片验收报告。支持书签、断点续看、私有定位链接和试跑记录移除。 |
| **桌面管理** | 在 Windows 图形界面配置采集、私有访问和功耗来源。关闭窗口后留在托盘，可选登录自启和导出通知。 |

## 快速开始

1. 从 [GitHub Releases](https://github.com/Fluxtivityzz/topaz-remote-monitor/releases/latest) 下载 **Topaz-Remote-Monitor-Windows-x64.zip**，完整解压到当前账户可写的目录。
2. 双击 **Topaz Monitor.exe**，在「采集与历史」检查 Topaz 日志目录。默认扫描 `%APPDATA%\Topaz Labs LLC\Topaz Video\logs`。
3. 在「概览」开启后台监控并打开网页。默认地址为 [127.0.0.1:8765](http://127.0.0.1:8765/)。
4. 需要远程访问时，让主机与观看端加入同一 Tailscale 网络。在「私有访问」配置 HTTPS，然后在观看端打开界面显示的完整网址。

发布包已包含 Node.js。FFmpeg 用于媒体重封装、原片音轨和成片验收，流畅档还需要支持 NVDEC/NVENC 的 NVIDIA 显卡。温度和整机功耗的接入方式见 [部署指南](docs/guide.md#查看进度和硬件)。

## 两种画质

| 画质 | 处理方式 | 适用场景 |
| :--- | :--- | :--- |
| **原画** | 读取原视频码流，容器需要调整时仅重新封装 | 检查细节、纹理和增强差异 |
| **流畅** | 按需生成短 H.264 预览片段，手机档降低分辨率与码率 | 小屏幕观看或快速拖动检查 |

网页、状态、历史和声音由私有站点提供。可选的公网 IPv6 入口只传输持有短时票据的视频数据。IPv6 不可用时，播放器会回退到私有站点。配置参见 [远程访问](docs/guide.md#远程访问)。

## 文档与反馈

| 文档 | 内容 |
| :--- | :--- |
| [部署和使用](docs/guide.md) | 安装、传感器、播放器操作和远程访问 |
| [常见问题](docs/guide.md#排障) | 日志、视频、音轨、IPv6 与桌面渲染排障 |
| [备份、升级和构建](docs/guide.md#备份升级和构建) | 数据迁移、构建流程和回归测试 |
| [提交反馈](https://github.com/Fluxtivityzz/topaz-remote-monitor/issues) | 请附 Topaz 版本、模型、浏览器和复现步骤，并隐去私有地址与媒体路径 |

本项目是独立工具，与 Topaz Labs 无隶属关系。米家接入参考 [Xiaomi Cloud Tokens Extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor)，第三方许可随对应组件附带。
