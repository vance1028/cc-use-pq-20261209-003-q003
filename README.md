# 公益放映设备运行证据回放台

值守人员可以用本工具检查自有训练控制器的运行信号。工具读取二进制采集，结合当时的地址映射和时钟锚点还原设备动作，与场次计划对照，并保留可回放的原始材料和物理字节位置。

## 本地运行

使用 Node.js 24.22.2 与 npm 11.19.1。项目没有第三方依赖。

```sh
npm test
npm run build
npm run acceptance
node bin/projection.js --help
```

验收会分别运行三种训练场景、留档其中一次采集并从档案回查结论。负载验收在十万条背景心跳同时输入时核对结论，记录耗时与峰值内存。

```sh
mkdir -p work
node bin/projection.js capture --out work/matinee.lux --profile incident
node bin/projection.js analyze --capture work/matinee.lux --symbols fixtures/symbols.json --schedule fixtures/schedule.json
node bin/projection.js ingest --archive work/archive --capture work/matinee.lux --symbols fixtures/symbols.json --schedule fixtures/schedule.json
```

校时证据场景（同一设备相邻两场、截止点与分界点贴近）可由生成器落盘后回放：

```sh
node tools/clock-evidence-demo.js work/clock-evidence-demo
node bin/projection.js analyze --capture work/clock-evidence-demo/boundary.lux \
  --symbols work/clock-evidence-demo/symbols.json --schedule work/clock-evidence-demo/schedule.json \
  --clock-evidence work/clock-evidence-demo/evidence-coarse.json
```

样本计划、设备及符号均为合成数据。训练控制器在运行时写出实际记录。可选场景为中断、正常播映或采集受损，三者分别使用 `incident`、`clear`、`incomplete`。采集写入使用独占路径，每次应提供一个新文件名。

`ingest` 返回档案凭据的 `id`。将该 ID 传给 `inspect` 可查看已保存报告，传给 `replay` 可复验原始字节并重新计算。使用 `investigate` 时另提供场次 ID，结果包含里程碑、信号中断和支持该结论的采集帧。`frames` 以一组十进制字节偏移读取本地采集。`compare` 按先后读取同一档案库的两份凭据，对照内容完全相同的计划和符号依据。证据不完整可能改变结论时，复比保持未定。

成功输出为 JSON。参数、完整性、读写和文档错误输出到 stderr，退出码非零。受损采集仍可得到成功的结果，其中包含未能确定的场次判断及损坏位置。

## 采集协议

采集程序写入小端序的 40 字节定长帧。不同设备的帧可以交错。每台设备每次启动后从序号零开始逐一递增。重复传输会留下完全相同的帧。原始时钟是会绕回的 32 位毫秒计数器，正向差超过半圈时切断连续性。解码可从无法识别的字节或错误帧之后恢复，并保留有效帧的物理位置。

| 偏移 | 字节 | 含义 |
| --- | --- | --- |
| 0 | 4 | ASCII `LUX1` |
| 4 | 1 | 协议版本，目前为 1 |
| 5 | 1 | 记录类型 |
| 6 | 2 | 保留位置，置零 |
| 8 | 4 | 设备内序号 |
| 12 | 4 | 非零设备编号 |
| 16 | 4 | 原始时钟读数 |
| 20 | 16 | 四个有效载荷字 |
| 36 | 4 | 前 36 字节的 IEEE CRC32 |

| 类型 | 名称 | 有效载荷字 |
| --- | --- | --- |
| 1 | 启动 | 非零启动身份 |
| 2 | 时钟 | 安全整数范围内 Unix 毫秒的低字、高字 |
| 3 | 装载 | 镜像 ID、绝对基址、字节跨度、装载代次 |
| 4 | 卸载 | 装载代次 |
| 5 | 采样 | 程序计数器、无符号信号值 |
| 6 | 心跳 | 空 |

未使用的字为零。映射包含基址，截止于末地址之前，每次装载使用新的代次。符号清单将镜像 ID 与互不重叠的相对地址范围关联。能匹配唯一活动映射和符号范围时，采样才获得可解释的业务信号。映射有歧义或缺证时，信号保持未解析。序列缺口会使旧映射失去证明效力，新装载之后才恢复。本工具每次处理最多 64 MiB 采集数据，统计全部解码问题并保留前 4,096 项的位置与原因。

同一可确认运行区间内的相邻时钟锚点，只有在实际速率与设备毫秒计数速率偏差不超过 2% 时，才用于还原中间的时间。唯一无冲突的精确锚点也可直接定位样本。时钟回拨、相互冲突的副本及记录缺口会缩小可还原范围。报告给出采样、启动、映射与时钟证词的字节偏移。

## 校时证据（值守终端）

驻场人员有时只能用值守终端为控制器补写校时。终端可提交一份 version 1 的校时证据文档（JSON，≤2 MiB），说明它在某个设备计数器位置读到的墙钟时间与最大误差：

```json
{
  "version": 1,
  "anchors": [
    {
      "id": "terminal-001",
      "device": 2,
      "offset": 280,
      "readMs": 1795000000040,
      "errorMs": 5
    }
  ]
}
```

每个锚点必须给出 `device`、一个位置定位符（`offset` 采集帧字节偏移；或 `seq` 设备内序号；或 `tick` 原始 32 位计数；或 `elapsed` 运行内坐标，可选 `epoch`/`run` 限定），以及 `readMs`（读到的 Unix 毫秒）和非负整数 `errorMs`（最大绝对误差，包含边界；`0` 即精确锚点）。定位到 type-2 时钟帧时，若该帧记录的就是终端写入的读数，该锚点按证据区间降级为不确定；指向其他记录（如启动帧、心跳或采样）时作为新增区间锚点。解析器同时接受 `evidence/readings/entries`、`observedMs/wallMs/timeMs`、`maxErrorMs/uncertaintyMs` 等别名。

`analyze` 与 `ingest` 接受可选的 `--clock-evidence <file>`（也接受 `--evidence`、`--clockEvidence`、`--time-evidence`、`--clock-correction` 等别名）。不提供证据时，所有结论与报告字节仍严格沿用上面的精确锚点契约。

### 相容解释与三态结论

证据不是把每个样本各自放宽成 `wallMs ± errorMs`。同一运行中的全部锚点与信号共享同一组时间变量：求解器在锚点链上施加区间域与 2% 速率差值约束（与 `calibrateRun` 同一判据），经前后向区间传播得到每个信号的可行整数时间区间 `range {loMs, hiMs}`，并保证同一运行内两个信号的不确定性相关。

对每个信号，报告在 `screening.timing.signals[].outcomes` 中给出它对设备各场的归属：

- `necessary: true`：整个可行区间都落在该场半开窗口 `[opensMs, closesMs)` 内；画面/辅助声道还要求截止判定 `onTimeNecessary` 或 `lateNecessary`。
- `feasible: true, necessary: false`：存在相容解释把它放进该场（或在截止点两侧改变准时结论），但并非必然。
- 约束网络无解时为 `contradictory`（`clock-evidence-conflict`），表示校时证据与采集记录相互矛盾。

场次级 `screening.timing.resolution` 取 `unique`（本场已选标记在所有解释中归属与准时性一致）、`ambiguous`（已选标记仍有不同解释，或缺失角色存在可行候选）、`contradictory` 或 `exact`（未受证据影响）。规则：

- 已被所有相容解释证明的晚到（区间下界仍晚于截止）保留 `late` 与 `delayMs`，并附 `delayRangeMs`；已被精确证据与完整覆盖证明的缺失保留 `missing`。
- 仍有多种解释的信号会被降级为 `undetermined`，不能在相邻两场分别充当肯定凭证；它也会阻止对应角色的缺失断言。
- 相邻且首尾相接的窗口（`prev.closesMs === next.opensMs`）在 `clockEvidence.boundaries` 与每场的 `timing.boundaries` 中给出边界三态：`both-possible`（两侧都存在可行解释）、`unique`（联合约束后只剩一种解释，例如同一运行中另一份已明确归属的精确时钟证词收窄了共享约束）、`contradictory`。
- 推理按设备隔离：一台设备的歧义或矛盾不会改变另一台设备已证实的场次结果。

新送来的更精确锚点（更小 `errorMs` 或新增精确锚点）产生新的证据字节与新的档案凭据；对两份凭据执行 `compare` 会在每个场次的 `timing` 段给出 `ambiguous → unique` 之类的转换，并在 `clockEvidence` 段核对两份证据摘要。旧报告在复比中仍按既有规则处理：任一侧关键结论未定时，场次比较状态保持 `inconclusive`，但时间转换单独可见。

### 可重放依据

带证据受理的档案凭据在原有四个对象之外增加可选的第五个对象角色 `clockEvidence`（同样按 SHA-256 内容寻址、仅在对象落盘后提交凭据）。`replay` 会从档案重读证据字节并重新求解、逐字节核对报告；`investigate` 的 `evidence` 引用包含校时锚点对应的物理帧，用途标记为 `clock-evidence`，并像其他证词一样按字节偏移回查 CRC 有效帧。`triage` 额外产出 `clock-attribution-ambiguous`、`clock-attribution-determined`、`clock-evidence-conflict`、`adjacent-window-both-possible/unique/contradiction` 检查。

## 场次判断

版本 1 场次表包含场次 ID、放映地点、设备、绝对时间窗、画面截止时间和辅助声道截止时间。相同设备的场次窗口互不重叠，包含开场毫秒，不含闭场毫秒。恰在截止毫秒到达视为准时。窗口中首个可确认的开映请求启动本场流程。画面、辅助声道和结束信号归属于开映请求所在的连续运行。

`review` 对应观察到的迟到、可证实的缺失或信号中断。判定缺失需要覆盖完整场次窗的连续证据，也要求没有可能改变缺失结论的运行冲突或未解析信号。`insufficient` 表示证据不足以确认场次正常。后续恢复或结束信号可终止已观察到的中断，并给出中断时长。没有可确认终点的中断保留未知时长。

## 档案契约

档案分别按 SHA-256 保存各原始文件及可重复计算的报告。凭据指定分析版本 `projection-evidence/v1` 与必备的四个对象（`capture`、`symbols`、`schedule`、`report`）；受理校时证据时追加可选对象 `clockEvidence`。重复受理相同的捕获、符号、计划与证据字节返回同一凭据 ID。只有引用对象落盘后才提交凭据。失败受理可能留下未被引用的对象，写入尚未完成的暂存件无法作为凭据读取。使用支持硬链接的本地文件系统。

`inspect` 校验凭据和已保存的报告。`replay` 还会逐一校验输入对象的摘要与长度，并核对重新计算的报告字节。用档案检查事后变化时，应独立保留凭据 ID。
