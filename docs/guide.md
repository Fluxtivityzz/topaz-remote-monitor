# Topaz Remote Monitor 使用指南

[返回项目首页](../README.md)

在 Windows 上监控 Topaz Video 图形界面的导出进度、预计剩余时间、硬件负载和功耗。可以从本机浏览器或 Tailscale 私有网页查看，也可以在成片写入期间对比已经可播放的原片和增强画面。

## 安装和启动

1. 将 `Topaz-Remote-Monitor-Windows-x64.zip` 完整解压到 Windows 10 或 11 x64 上当前账户可写的目录。
2. 双击 `Topaz Monitor.exe`。发布包已包含所需的 Node.js。进入「采集与历史」核对日志目录，默认是 `%APPDATA%\Topaz Labs LLC\Topaz Video\logs`，目录中应有 `*-Main.tzlog`。
3. 在「概览」打开「后台监控」，再点「打开网页」。默认本机地址是 [http://127.0.0.1:8765/](http://127.0.0.1:8765/)。
4. 如需每次登录 Windows 后自动采集，在「概览」打开「登录后自动启动」。

关闭设置窗口会收进系统托盘，双击 EXE 或左键单击托盘图标可唤回窗口。托盘菜单可打开网页、停止采集或退出桌面应用。「退出桌面应用」后后台采集会继续运行。需要彻底停止时，先关后台监控和登录自启，再退出桌面应用。

| 设置页 | 用途 |
| --- | --- |
| 概览 | 启停采集、打开网页、登录自启、导出通知 |
| 采集与历史 | 日志目录、数据目录、端口、采样周期、保留天数、CPU 温度和 NVIDIA 采集 |
| 功耗来源 | 扫码连接米家插座、设置 Home Assistant、选择功耗来源 |
| 私有访问 | 配置 Tailscale Serve，检查 IPv6 监听、证书和观看端连接结果 |
| 诊断 | 检查 Windows 任务、日志扫描、最近的传感器读数和桌面硬件加速 |

调整采集设置后，选择「保存并重启」使其立即生效。网页刷新会重新读取当前状态。默认每 5 秒采样一次，保留 7 天。

## 查看进度和硬件

- **当前导出**显示模型、处理帧数、进度、近期速度和估算剩余时间。鼠标悬停在「预计剩余」上可查看任务已用时。对于 Starlight Precise 2.6，处理节奏稳定后会用最近两个完整周期估算剩余时间，并计入周期内停顿。预计时间由运行数据推算，最终封装耗时另计。
- **硬件历史**可切换 1 小时、12 小时、24 小时和 7 天。在图上悬停、触摸或用左右方向键查看数值。整机功耗与显卡功耗分别记录，耗电量和时间加权平均基于连续有效采样。
- **本次统计**显示帧数、GPU 3D、视频编码、温度和整机功耗的时间线。可锁定读数、保存 PNG，或打开附近的可播放画面。分段摘要列出日志可定位的准备、渲染和封装阶段，以及持续至少 90 秒的帧数停顿。间隔依据实际记录，未注明原因时只显示「帧数未更新」。最近导出可按模型与状态筛选，也可选两次已结束的任务对比。
- **成片验收**位于已完成任务的详情中。可查看 FFprobe 实测的分辨率、帧率、时长、色彩标签和音轨，并保存文本报告。
- **导出记录**在「最近导出」的行尾菜单管理。「⋯ → 移除记录」可在 15 秒内撤销。进行中的任务可选「本次不留记录」，结束前仍可恢复保留。视频和 Topaz 日志仍保存在原路径。
- **桌面通知**默认关闭。在「概览 → 通知」开启后，托盘应用会提示启用后发生的导出完成、失败和部分异常停顿。系统通知设置决定最终呈现方式。

CPU 温度可由 HWiNFO 或 Libre Hardware Monitor 提供。HWiNFO 要保持运行，并在传感器设置里开启「HWiNFO 小工具」上报。AMD 可选择 `CPU (Tctl/Tdie)`。Libre Hardware Monitor 需要开放本机 WMI 传感器读数。NVIDIA 温度与功耗依赖 `nvidia-smi.exe`，GPU 引擎和显存明细还依赖 Windows 性能计数器。

### 整机功耗

- **米家智能插座 3**。在「功耗来源 → 扫码连接插座」生成二维码，使用能管理这只插座的米家账户扫码并确认。存在多个设备时，在桌面窗口选择为主机供电的插座并保存。主机与插座需要在可互通的局域网。扫码协议实现参考了 [Xiaomi Cloud Tokens Extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor)。
- **Home Assistant**。填写 HTTP 或 HTTPS 地址，以及以 W 或 kW 上报的功率实体，例如 `sensor.computer_power`。单独保存访问令牌，再选择 Home Assistant 并保存设置。
- **自动选择**。有米家凭据时使用米家插座，否则使用已配置的 Home Assistant。

凭据由 Windows 按当前账户加密。换电脑或 Windows 账户后，在目标环境重新扫码或填写令牌。

## 原画对比

从「当前导出」或「最近导出」打开原画对比。导出进行中，播放器只读取已完整写入的 MP4/MOV 视频分片。时间轴依次标示已处理、可播放和两路共同缓冲的范围。到达可读边界后会暂停，有新画面时可继续播放。

| 操作 | 用法 |
| --- | --- |
| 按住与分割线 | 按住画面看原片，或用分割线同时观察原片和增强画面。 |
| 暂停与逐帧 | 暂停时以成片的当前帧重新定位两路。点上一帧、下一帧，或按逗号和句号逐帧。 |
| 缩放和平移 | 鼠标滚轮、手机双指或滑杆可在「适应窗口」和「100%」之间调整。手机放大后可单指平移，桌面可用小地图拖动或方向键调整视野。 |
| 观察工具 | 工具栏可直接调整缩放，并使用放大镜、A/B 和差异热图。热图比较等比例 SDR 暂停帧的像素差异，帧率、缩放和轻微错位都会影响结果。 |
| 原片声音 | 点击扬声器。首次开启时，FFmpeg 将导出区间对应的原片音轨提取为独立 AAC 音频。声音随播放、暂停和定位同步，成片中间文件即使没有音轨也可听到原片声音。 |
| 断点续看 | 同一浏览器重新打开任务时，可恢复最近观看时间、对比模式、缩放和取景区域。续看位置保留 7 天，可在对比窗口清除。 |
| 私有定位链接 | 在 Tailscale 私有网页点「复制定位链接」。其他已获准访问的设备打开后，会暂停在所指的位置。链接包含任务和播放时间。 |
| 书签 | 点「书签」或按 `M` 添加备注。默认书签保存在当前浏览器。打开「使用私有站点书签」后，可查看或编辑同一任务的共享书签。每类每任务最多 24 条。 |

原画使用主机文件的区间读取。MKV 等容器需要时由 FFmpeg 复制视频码流重新封装，播放仍取决于浏览器能否解码原始编码。FFmpeg 可通过 PATH、WinGet 或 `TOPAZ_PREVIEW_FFMPEG` 指定的绝对路径找到。

「流畅」用 NVIDIA NVDEC/NVENC 按需编码约 4 秒的 H.264 SDR 片段。桌面端的两路目标码率为原片 8 Mb/s、成片 28 Mb/s。手机端使用最高 1080p 的片段，目标码率为 3 和 6 Mb/s，帧率超过 60 fps 的一路将限制在 720p。媒体缓冲区达到浏览器配额时，播放器会转用原生 MP4 分段播放。声音由原片独立提供。

浏览器最多同时为两个对比窗口预取原画，额外窗口通过私有网页直接读流。播放器关闭后释放浏览器会话，主机上生成的原画封装和音频可在短时间内复用。历史报告可以独立于原始日志保存，历史原画对比仍依赖可读取的 Topaz 日志和对应媒体文件。

## 远程访问

### Tailscale 私有网页

1. 主机和观看设备登录同一 tailnet，并确认 tailnet 访问规则允许连接到主机。
2. 启动采集，在「私有访问」点「配置私有访问」。按需完成管理员确认及 Tailscale HTTPS 授权。
3. 在观看设备打开界面中显示的完整 `https://…ts.net/` 地址。

应用配置 Tailscale Serve 的 HTTPS 443 根路径，转发到本机采集端口。已有其他服务或 Funnel 占用 443 时会提示冲突。更改采集端口时，应在旧端口的采集仍运行时关闭旧转发，再应用新端口并重新配置。参阅 [Windows 安装](https://tailscale.com/docs/install/windows) 和 [Tailscale Serve 文档](https://tailscale.com/docs/features/tailscale-serve)。

### 可选的公网 IPv6 视频加速

Tailscale 私有网页继续提供状态、历史、原片声音和视频票据。观看端可另经公网 IPv6 读取授权的视频分片，失败时回到 Tailscale。无需视频加速时，完成上面的 Tailscale 配置即可。

在**配置的数据目录**创建 `preview-direct.json`，然后重启采集器。

```json
{
  "enabled": true,
  "origin": "https://video.example.net:8443",
  "dashboardOrigin": "https://pc.example-tailnet.ts.net",
  "bindAddress": "auto",
  "viewerAccess": "ticket",
  "certificate": "tls/fullchain.pem",
  "privateKey": "tls/privkey.pem"
}
```

- 域名的公网 AAAA 记录需指向主机的公网 IPv6。使用 DDNS 时由原有 DDNS 更新记录。自动模式每分钟查询公网 DNS，并绑定 DNS 记录与主机网卡共有的地址。固定地址也可直接填入 `bindAddress`。
- 在路由器和 Windows 防火墙允许观看设备访问视频端口。示例为多设备票据模式。若要限制到固定来源，可省略 `viewerAccess`，并提供观看设备的公网 IPv6 作为 `peerAddress`。
- 票据由私有网页签发，对单个任务有效，期限约 90 秒。原画缓存按需续领。证书与私钥使用 PEM 文件，支持相对于数据目录的路径。后台自动检测补齐和续签后的证书。使用 Posh-ACME 的部署可运行 `renew-preview-certificate.ps1` 续签。

## 排障

| 现象 | 先检查 |
| --- | --- |
| 有硬件读数，当前导出为空 | 核对日志目录和「诊断」里的最近扫描时间。有些 Topaz 任务只在写出进度日志后才有帧读数。 |
| 近期速度显示 `0 fps` | 超过 90 秒没有新增帧时会显示 0。结合 GPU、视频编码和最后帧更新时间判断是否仍在处理。 |
| 原画对比显示等待或历史对比打不开 | 检查 Topaz 是否已写出完整可读的分片，原片、成片以及对应日志是否仍在原路径。也可用「详情」查看预览状态。 |
| 原片有声音，网页无声 | 先点击扬声器，再检查 FFmpeg 是否可用、原片是否仍可读。另一个任务正在准备声音时，可稍后点击重试。 |
| IPv6 直连回退到 Tailscale | 检查域名 AAAA、证书、观看设备的 IPv6 连通性和端口规则。桌面「私有访问」分别显示主机监听与观看端报告的连接结果。 |
| 桌面窗口显示异常 | 在「诊断」切换硬件加速。窗口无法显示时，先退出托盘，再用 `Topaz Monitor.exe --software-rendering` 启动。 |

运行日志位于安装目录的 `data\monitor.stdout.log` 和 `data\monitor.stderr.log`，可在「诊断」打开。日志约 2 MiB 时轮转。也可停止后台实例后，从项目目录用 PowerShell 启动前台采集器。

```powershell
& '.\runtime\node.exe' '.\monitor.mjs'
```

前台进程可通过 `TOPAZ_PORT`、`TOPAZ_LOG_DIR`、`TOPAZ_DATA_DIR` 覆盖对应设置。

## 备份、升级和构建

- **备份**。停止后台采集，再复制安装目录的 `data\settings.json` 和实际数据目录中的 `monitor.sqlite`，一并复制仍存在的同名 `-wal` 文件。使用自定义数据目录时，配置文件和数据库可能位于不同目录。历史视频对比还要保留对应的 Topaz 日志和媒体文件。
- **升级或回滚**。停采集并退出托盘，备份旧程序和数据，再覆盖程序文件。在同一目录重新运行可继续使用已有设置。移动目录前关闭旧位置的登录自启，移动后在新位置重新启用。跨电脑迁移后重新设置私有访问以及 Windows 账户凭据。
- **从源码构建**。将官方 Windows x64 的 `node.exe` 和对应的 `LICENSE` 放入 `runtime`。脚本会校验签名和 SQLite 支持，并编译 WPF。发布包不包含数据库、账号凭据或证书。获取运行时可参考 [Node.js 官方下载](https://nodejs.org/en/download)。

```powershell
& '.\runtime\node.exe' --test '.\test\preview-reliability.test.mjs'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File '.\build-release.ps1'
```

构建产物默认为 `dist\Topaz-Remote-Monitor-Windows-x64.zip`。指定 `-OutputDirectory` 可将验收包写到独立目录。

网页的中文界面使用站内的 Noto Sans SC 子集。发布包内附字体和 SIL OFL 许可证。若要给新增界面文字重新生成字体，使用 `python fonts/build-web-font.py NotoSansSC.ttf fonts/noto-sans-sc-ui-v2.woff2`，并同步更新 CSS、静态资源路径和打包清单中的文件版本。生成时需要 FontTools 和 Brotli。字体源文件见 [Google Fonts 仓库固定版本](https://github.com/google/fonts/tree/1179807583d55291a13604e30b6affd988d08bb4/ofl/notosanssc)。
