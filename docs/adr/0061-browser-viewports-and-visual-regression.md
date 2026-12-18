# ADR 0061：浏览器视口与交互补齐，视觉回归检查

日期：2026-12-05
状态：接受

> 编号说明：本分支原按 0049 起草；合入时 runner-submit 已有 ADR 0049—0060，因此顺延为 0061。

## 背景

ADR 0039 让 agent 能对自己的浏览器截图，但只能截当前视口（无头窗口默认约 780×493），没有视口和设备尺寸、整页或元素截图，也不能滚动、悬停、按键、等待元素。截图比对完全没有：改了 CSS 之后，agent 只能凭肉眼看截图判断有没有改坏别处。自动验证闭环（ADR 0028/0029）只能跑命令，不能做 UI 回归。

## 决策

### 浏览器

1. 新增 host 工具 `browser_viewport`（设备预设 desktop、laptop、wide、tablet、tablet-landscape、mobile、iphone-se、pixel-7，或宽、高、DPR、mobile），`browser_scroll`、`browser_hover`、`browser_key`（含 `Control+A`、`Shift+Tab` 组合）、`browser_wait_for`（选择器的 visible/attached/hidden/detached，或文字，带超时）。`browser_screenshot` 增加 `full_page`、`index`、`selector`。
2. 视口用 CDP `Emulation.setDeviceMetricsOverride` 和触摸模拟实现，浏览器重启后自动重新应用。视口截图不加裁剪区域，按设备实际看到的样子截（没有 mobile meta viewport 的页面在手机上会缩小显示）；整页和元素截图用 `captureBeyondViewport` 加裁剪。交给模型的截图最长边限制在 7680 像素，超出按比例缩小。
3. 截图尺寸从图片文件头读取，不再依赖 `Page.getLayoutMetrics`。这顺带绕开了"截图尺寸总是 0×0"的问题（另有修复分支处理同一处代码，合并时以本分支的读取方式为准或二选一即可）。
4. 启动参数增加 `--hide-scrollbars`，避免滚动条随平台变化造成像素差异。
5. 权限、审计与原有浏览器工具一致：所有 `browser_*` 在核心里都归到 `browser` 这一个名字，计划模式可用，读者角色不可用，deny 规则可整体关闭；每个动作写审计（视口、滚动、悬停、按键、等待都记录）。浏览器工具不弹确认卡，这一点没有变化。

### 视觉回归

1. 项目文件 `.kaelvik/visual.json` 描述检查：页面地址、视口列表、可选元素选择器或整页、等待选择器、忽略区域（选择器或矩形）、逐像素颜色阈值 `threshold`（默认 0.1）、允许差异 `maxDiffPixels`/`maxDiffRatio`（默认 0），以及可选的开发服务器 `server`（命令、地址、超时）。
2. 基线图存在 `.kaelvik/visual/<检查名>/<视口名>.png`，随仓库提交。最近一次截图和差异图写到 `.kaelvik/visual/.results/`，该目录自带 `.gitignore`。
3. 比较用 pixelmatch（感知色差 + 抗锯齿识别），支持忽略掩码；尺寸不同不报错，多出来的部分算差异。差异像素按 8 像素网格聚成区域，取最大的 8 个，换算回页面 CSS 坐标，再用 `elementFromPoint` 找出区域中心的元素（如 `div#c2.card`），写进报告。
4. 截图前冻结动画、过渡和光标，等字体加载完。
5. 工具 `visual_check`：跑项目文件里的检查，或用 `url` + `name` 临时检查一个页面。报告逐条列出视口、差异像素和比例、差异区域及元素、三张图的路径；失败时把差异图（红色为改变或新增，蓝色为变暗）和当前截图作为图片附给模型（模型不支持图片时不附）。它从不改基线。核心里归为 `browser`。
6. 工具 `visual_baseline`：创建缺失的基线或替换有差异的基线。它先截图、算出每张基线会怎样变化，再**总是**请人确认：桌面端走确认卡并标为 `forced`，自动模式也照样询问；CLI 在终端询问，`/auto` 也不跳过；无人值守任务没人可问，直接拒绝。核心里归为 `file_edit`，所以计划模式、读者角色不能用。
7. 防静默覆盖：`VisualChecker` 在每次运行开始时记下所有基线的 SHA-256。运行期间如果基线被别的途径改了（例如 agent 用 shell `cp` 把截图盖到基线上），检查直接判失败并说明原因，不会因此通过。写基线只经过一个入口，它拒绝 `.kaelvik/visual/` 以外的路径、解析到工作区外的目录和符号链接（用 `lstat` 判断，悬空链接也算）。
8. 接入自动验证：验证命令列表里写 `visual` 或 `visual:home,about` 即在宿主侧跑视觉检查，而不是当 shell 命令执行；没有显式命令列表时，如果项目有视觉检查且本次改动包含前端文件（css、html、js/ts/jsx/tsx、vue、svelte、图片、字体等），验证会自动加上 `visual`。失败交回模型修复时，反馈里有差异区域和元素，并提示用 `visual_check` 看差异图；如果本轮改过 `.kaelvik/visual.json`，报告会注明"放宽检查不算修复"。需要时由 `server` 命令启动开发服务器（经安全核心、按项目命令对待，不预先批准），最后一轮结束后停止。

## 依赖

- `pixelmatch` 8.0.0，ISC 许可证，无运行时依赖以外的包（依赖 pngjs）。
- `pngjs` 7.0.0，MIT 许可证，无依赖。
- `@types/pngjs` 6.0.5（开发依赖），MIT。

均在 `scripts/licenses.mjs` 的允许列表内。桌面端打包时它们被编进主进程 bundle，安装包里仍然没有 node_modules。

## 影响与限制

- 基线和平台、字体、GPU 有关。同一台机器上结果稳定；跨机器（例如 Windows 本机与 Linux CI）可能有细小差异，需要用 `threshold`、`maxDiffRatio` 或忽略区域调整，或每个平台各自维护基线。
- 只比较像素，没有做 SSIM；对整体亮度、轻微抗锯齿以外的感知差异不做特殊处理。
- 视觉检查复用 agent 的浏览器，跑完会恢复原来的视口，但页面停在最后检查的地址。
- 桌面端或 Electron 应用自身的截图仍不在范围内（ADR 0039 §5）。
