# SpeedyChrome · Chromium 倍速实验

用 Chrome DevTools Protocol（CDP）测量 Chromium 虚拟时间的控制范围。页面定时器可以快进，也可以分批推进来近似平均倍率。持续缩放浏览器内部逻辑需要修改 Chromium 的时钟和任务调度，并为动画及媒体接入对应的速率控制。真实网络、屏幕刷新和音频输出设备依然受各自的时钟约束。

## 快速验证

仓库有两条独立路线：

- **现成 Chrome / Edge**：运行下面的 CDP 探针，比较定时器、动画、媒体和真实网络延迟。无需编译 Chromium。
- **源码补丁 v0**：测试缩放 Blink 主线程调度器的逻辑时钟。它不是浏览器安装包，也不支持全局倍速。先运行下面的独立 C++ 测试，再查看 [补丁与验证范围](#chromium-native-time-scaling-v0)。

在 Linux 上，用支持 C++20 的 GCC 验证独立时钟（不运行浏览器，也不会访问网络）：

```bash
cd native-time-v0/native-clock
g++ -std=c++20 -O2 -Wall -Wextra -Werror -pedantic logical_clock_test.cc -o /tmp/speedychrome-clock-test
/tmp/speedychrome-clock-test
g++ -std=c++20 -O2 -Wall -Wextra -Werror -pedantic logical_clock_smoke.cc -o /tmp/speedychrome-clock-smoke
/tmp/speedychrome-clock-smoke
```

第一条程序检查倍率切换的连续性、暂停、在途定时任务、溢出和逆映射；第二条输出四组真实等待时间的 JSON，正常时每组 `passed` 都为 `true`。这些测试不能代替完整 Chromium 构建或浏览器测试。Windows 的 MSVC 命令见 [CI 工作流](./.github/workflows/native-time-v0.yml)。

## 运行原型

需要 Node.js 22.15 或更新版本，以及支持远程调试的 Chromium 浏览器。把浏览器可执行文件的完整路径传给脚本。以下命令从仓库根目录在 Windows PowerShell 中运行 Edge。

```powershell
node ./chromium-time-probe.mjs "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
```

脚本启动一个无窗口、使用临时用户目录的浏览器，并在本地回环地址上提供测试页面。音视频片段由页面生成，无需安装第三方 Node.js 包或下载测试媒体。结果以 JSON 写到标准输出。本仓库附有 [Edge 和 Chrome 的原始结果](./chromium-time-probe-results.json)。

## 实测结果

在 Windows 上测试了 Edge 158.0.4370.45 和 Chrome 156.0.8078.4。下面是 Edge 的一轮结果，每组观察约 1.15 秒真实时间。Chrome 呈现了同样的趋势。

| 指标 | 原速 | 显式设置动画和媒体 2× | 一次快进 2 秒 | 分批推进约 2× |
| --- | ---: | ---: | ---: | ---: |
| `performance.now()` 增量 | 1.15 秒 | 1.15 秒 | 2.00 秒 | 2.30 秒 |
| 50 ms 定时器触发次数 | 23 | 23 | 40 | 46 |
| 文档动画进度 | 1.13 秒 | 2.29 秒 | 1.15 秒 | 1.16 秒 |
| 带音轨视频 `currentTime` 增量 | 1.08 秒 | 2.18 秒 | 1.09 秒 | 1.23 秒 |
| 无音轨视频 `currentTime` 增量 | 1.15 秒 | 2.31 秒 | 2.00 秒 | 2.30 秒 |
| 实时 Web Audio 进度 | 1.16 秒 | 1.15 秒 | 1.16 秒 | 1.16 秒 |
| 本地服务端真实延迟 | 655 ms | 664 ms | 655 ms | 656 ms |

两个浏览器都在约 0.7 ms 真实时间内用完了一次性的 2 秒虚拟预算。分批推进时，Edge 的无音轨视频时间戳增量翻倍，浏览器报告的该视频帧计数却只从 28 增至 29。判断媒体是否真正加速，需要同时看媒体时间、帧计数和音频节奏。

原型覆盖单页面、无窗口模式和本地未加密点播。浏览器进程定时器、有窗口模式、实体显示与音频硬件、直播和受保护媒体仍需实测。

## 有窗口的 Edge：网页倍速不等于视频倍速

在原版 Edge 158.0.4370.45 上，用本地生成的带音轨视频做了单轮对照。窗口可见，页面在采样开始和结束时均未获焦；每组观察约 1.15 秒真实时间。

| 设置 | 视频播放进度 | 浏览器报告的已提交视频帧 | 50 ms 定时器回调 |
| --- | ---: | ---: | ---: |
| 原速 | 1.08 秒 | 27 | 23 |
| 显式设置媒体和动画 2× | 2.17 秒 | 51 | 23 |
| 分批推进虚拟时间约 2× | 1.23 秒 | 7 | 46 |

显式设置媒体倍速时，视频播放进度接近翻倍。分批推进虚拟时间时，页面定时器回调翻倍，但视频播放进度没有翻倍，提交的帧反而更少。提交帧是浏览器的观测值，不等于屏幕实际显示帧数；这组结果也不能外推到所有网站、直播或受保护媒体。[桌面 Edge 原始数据](./native-time-v0/edge-desktop-time-probe-results.json)

## CDP 的控制边界

- **页面时钟和定时器**。实验命令 `Emulation.setVirtualTimePolicy` 支持 `advance`、`pause` 和 `pauseIfNetworkFetchesPending`。用 `budget` 指定虚拟毫秒数，监听 `Emulation.virtualTimeBudgetExpired`。脚本每隔约 100 ms 按宿主机的单调时钟补发虚拟预算。协议没有连续倍率参数。渲染进程内的部分时钟共享覆盖，跨进程 iframe、标签页和 worker 要按目标及内核版本分别验证。做 A/B 对照时使用新进程。 [CDP Emulation](https://chromedevtools.github.io/devtools-protocol/tot/Emulation/#method-setVirtualTimePolicy) · [Blink 进程时钟协调器](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/scheduler/common/process_time_override_coordinator.cc#L43-L139) · [worker 调试支持](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/inspector/worker_inspector_controller.cc#L125-L135)
- **动画和合成**。`Animation.setPlaybackRate` 调整文档时间线，也可以影响 `requestAnimationFrame` 的时间戳。回调交付、GPU 工作和显示刷新仍受帧调度与硬件约束。支持 BeginFrame 控制的 `chrome-headless-shell` 可单独驱动合成帧。 [Blink 动画调度](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/page/page_animator.cc#L111-L142) · [Viz VSync](https://github.com/chromium/chromium/blob/main/components/viz/service/frame_sinks/root_compositor_frame_sink_impl.cc#L300-L331) · [Headless BeginFrame](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/HeadlessExperimental.pdl#L21-L49)
- **媒体和 Web Audio**。HTML5 点播直接通过 `HTMLMediaElement.playbackRate` 变速。Chromium 的常见媒体路径在有音轨时使用音频渲染器时钟，无音轨时可能读取受进程内虚拟时间影响的时钟。实时 Web Audio 按处理的采样帧数推进。 [媒体时钟选择](https://github.com/chromium/chromium/blob/main/media/renderers/renderer_impl.cc#L469-L476) · [无音轨时钟](https://raw.githubusercontent.com/chromium/chromium/main/media/base/wall_clock_time_source.cc) · [Web Audio 时钟](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/modules/webaudio/audio_destination_handler.h#L40-L61)
- **网络和浏览器进程**。虚拟时间可以等待相关资源加载，DNS、连接和服务器响应还按真实时间进行。浏览器进程有自己的调度器，Blink CDP 指令无法调整其任务队列。 [资源加载与虚拟暂停](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/loader/fetch/resource_fetcher.cc#L2922-L2943) · [Chromium 网络服务](https://chromium.googlesource.com/chromium/src/+/main/services/network/README.md) · [浏览器 UI 调度器](https://raw.githubusercontent.com/chromium/chromium/main/content/browser/scheduler/browser_ui_thread_scheduler.cc)

## Chromium 源码验证计划

1. 由浏览器进程保存真实时间锚点、逻辑时间锚点、倍率和版本号，并分发给新旧渲染进程。逻辑时间按 `T = T₀ + (R − R₀) × rate` 计算。切换倍率时按旧倍率求出当前逻辑时间，再以这个时间重新设锚，从而保持连续。 [跨进程时钟约束](https://github.com/chromium/chromium/blob/main/base/time/time.h#L1137-L1142)
2. 让参加倍速的调度器把逻辑剩余时间除以倍率，转换成操作系统等待时间。变速时重算已挂起的唤醒。现有虚拟 `TimeDomain` 会抑制原生延迟唤醒，持续变速需扩展这一边界。网络、安全校验、看门狗与设备回调使用真实时钟。 [SequenceManager 唤醒实现](https://github.com/chromium/chromium/blob/main/base/task/sequence_manager/sequence_manager_impl.cc#L633-L652)
3. 合成器继续按真实显示节奏提交帧，每帧按逻辑时间取样。点播采用现有媒体速率、保音高与音画同步路径，同时防止对无音轨媒体重复施加倍率。实时 Web Audio 需要显式推进音频图，并把结果适配设备节奏。 [媒体速率传递](https://github.com/chromium/chromium/blob/main/media/renderers/renderer_impl.cc#L263-L301) · [音频变速实现](https://github.com/chromium/chromium/blob/main/media/filters/audio_renderer_algorithm.cc#L299-L364)

第一阶段接入一个 Blink 调度器和一条浏览器 UI 测试队列。检查 1 秒逻辑定时器在 0.5×、1×、2× 时分别约在 2 秒、1 秒、0.5 秒真实时间后触发。切换 1× → 2×，检查逻辑时间连续、在途任务重排，以及本地服务延迟仍约 650 ms。再扩展至跨进程 iframe、worker 和音画同步。源码设计尚未编译验证。

## Edge 与 AdsPower 兼容性

- **Edge 和 Chrome**。上述版本已通过原型验证。Edge 的企业策略可能关闭远程调试。 [Edge CDP](https://learn.microsoft.com/en-us/microsoft-edge/devtools/protocol/) · [远程调试策略](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/remotedebuggingallowed)
- **AdsPower**。Chromium SunBrowser 的 Local API 可返回 `data.ws.puppeteer` 和 `debug_port`。若要移植原型，可在测试配置启动后检查 `/json/protocol`，再对页面目标实际执行实验命令。该流程尚未实测。FlowerBrowser 使用 Firefox。源码级持续倍率需要自行构建 Chromium，或由浏览器厂商集成。 [AdsPower Local API](https://localapi-doc-en.adspower.com/docs/Open-Browser-V2) · [AdsPower 内核说明](https://www.adspower.com/blog/why-you-should-update-browser-kernel-regularly)

## Chromium Native Time Scaling v0

A first Chromium source-level prototype based on Chromium **156.0.8078.4**
(commit `f842f52ef39fd97b449eb27cff414bf05a98ddce`). It adds a fixed-point
logical clock and a rate-scaled task time domain, then installs that domain
for the Blink main-thread scheduler behind
`--logical-time-rate-for-testing=<rate>`.

- [Patch](./native-time-v0/chromium-native-time-v0.patch)
- [Portable native-clock source and tests](./native-time-v0/native-clock/)
- [GitHub Actions validation workflow](./.github/workflows/native-time-v0.yml)
- [Edge desktop-window probe results](./native-time-v0/edge-desktop-time-probe-results.json)

The portable logical-clock implementation and unit/real-wait smoke-test sources
are stored individually in the repository. The Chromium source patch and Edge
desktop-window probe are separate files. [GitHub Actions validation](./.github/workflows/native-time-v0.yml)
compiles the portable tests with GCC and MSVC, runs independent smoke processes
and sanitizers, verifies that the patch applies to the pinned Chromium source,
and publishes a downloadable source/test artifact. See [the passing validation run for the pinned patch](https://github.com/YongQI233/SpeedyChrome/actions/runs/46853938792). It does not build Chromium itself.

**Scope and validation status:** this is a scheduler-layer prototype, not
global browser time scaling. Browser UI/I/O queues, workers, `Date.now()`,
`performance.now()`, WebAudio, media, GPU, and real network timing are not
scaled by this patch. The full Chromium build and Chromium browser tests have
not yet been run; the included native clock tests and process smoke tests are
not substitutes for that integration validation.
