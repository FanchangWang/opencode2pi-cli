# 审计报告：opencode2pi-cli × OpenCode 2.4.3（v2 serve）

日期：2026-12-02 · 范围：`src/` 全部模块 + `test/` 全部用例 + 与
`C:\Users\guyue\code-ref\opencode-source\opencode-2.4.3` 的协议对照。

## 结论摘要

1. 本扩展此前**同时维护 v1 与 v2 两套协议**。OpenCode 2.4.3 已删除 v1 端点，v1 分支是
   死代码；现整体移除，只保留 v2，并在启动期用 `MIN_VERSION = '2.4.3'` 拒绝旧 CLI。
2. v2 实现里存在 **4 个会直接产生错误结果** 的缺陷：消息列表方向读反、把
   `finish='tool-calls'` 的中间 step 当答案、缺 `idle` 权威回合边界、上一回合的 `idle`
   会被新一轮首轮轮询误判为回合结束。另有 3 个状态串号/串轮问题与 1 套仍在要求
   模型调用 v2 不存在的 `StructuredOutput` 的提示词。均已修复并有回归用例。
3. serve 的新能力中没有需要额外接入的：`/api/experimental/session/:id/wait` 是**阻塞式**
   （实测回合进行中 >120s 不返回），不能用于超时控制；`session.tool.called` 的
   `executed/native`、媒体 blob 引用（`media:`）与本扩展的用途无关。
4. 验证：`npm run typecheck` 干净、`bun test` **78 项全过**、pi 1.3.0 真机冒烟
   `Reply with exactly OK` → `OK`、工具调用链路（handoff → 宿主执行 → 结果回灌）通过；
   免费池的账号级日额度会让部分模型回 `Free usage limit reached`（非本项目故障）。

---

## 一、方法与证据来源

| 来源 | 用法 |
| --- | --- |
| 参考源码 `packages/protocol/src/groups/*`、`packages/schema/src/*`、`packages/server/src/handlers/*`、`packages/core/src/session/*` | 端点、字段、状态机、错误映射的权威定义 |
| 真实 `opencode serve`（2.4.3，隔离 XDG 数据目录，Basic auth） | 逐端点实测：响应包裹、排序、`idle` 顺序、权限载荷、事件帧 |
| 本仓库 `src/*.ts` | 逐个函数对照 v2 事实；`test/` 补齐回归 |

## 二、协议勘察结论（2.4.3 实测）

| 项 | 事实 | 本扩展的处理 |
| --- | --- | --- |
| `GET /api/info` | 未包裹的 `{version, …}` | 就绪探测 + 版本比对 |
| `/api/agent`、`/api/model`、`/api/session/:id/message`、`/permission` | `{location, data}` | 一律取 `.data` |
| `/api/agent` 就绪 | 启动后约 0.5s 才填充，早期 `data: []` | 120 × 500ms 轮询（异步属正常） |
| `GET …/message` | **默认 `order=desc`**、默认 50 条，`type` 过滤先于分页 | 显式 `order=desc&limit=50`；`usage()` 用 `type=assistant&limit=1` |
| 回合边界 | 权威是 `idle` 消息（`outcome: succeeded/failed/interrupted`） | 只认 `idle`；`finish` 仅在 `!== 'tool-calls'` 时快速返回 |
| 中断 | `POST …/abort` 已 404；`POST …/interrupt` 返回 `{interrupted}` | 只用 `interrupt` |
| 权限 | 列表项 `{id, sessionID, action, resources[], save?, metadata?, source?}`；reply 体 `{decision:'once'|'always'|'reject', message?}` | 一律 `reject`；`source.id` = tool part id |
| 权限载荷 | `resources` 只是**前缀**（实测 `shell` 仅 `Where-Object { $_ -ne '' }`），完整参数在 tool part / `session.tool.called` | 参数从 tool part 回读，`metadata` 仅填空缺 |
| 事件 | `/api/event` 帧 `{id, created, type, data}`；`permission.asked` 事件无 `id` | 以列表为准，事件只做信号 |
| 配置 | `permissions` 规则数组（last-match-wins）、`update:'disable'`、`share:'disabled'`、`agents` Record | 已按此下发（`autoupdate` 会在 v2 被静默丢弃，已删） |
| prompt 附件 | `files: [{uri, source?, name?}]`，`uri` 可为 `data:` URL（≤20MB） | 现有 `{uri: dataURL, name}` 即**正确**，无需改 |
| session create | `{agent, model:{id,providerID,variant?}, permissions, title, …}`，`Model.Ref.id` 必须等于 `Model.Info.id` | 已按此构造 |
| `Model.Info` | `cost` 数组、`capabilities.output/input` 数组、`tools` 布尔、`variants[]`、**无 reasoning 字段** | 免费判定按数组任一档全零；`reasoning` 固定 false |

## 三、问题清单

### P0（产生错误结果 / 功能不可用）

| # | 问题 | 证据 |
| --- | --- | --- |
| A1 | 消息列表默认 `order=desc`，旧代码 `[...rows].reverse().find(assistant)` 取到**最旧**一条；多 step 回合返回开场 step，tokens 也取错 | 实测 desc 顺序；同文件另一处注释即写"默认 desc"，自相矛盾 |
| A2 | 只要 `assistant.finish` 存在就返回；仅调工具的中间 step 的 `finish` 也是 `tool-calls`，被当答案返回空文本 → 被误判为格式错误并重试 | 实测一次被拒的原生调用后，该 step `finish='tool-calls'`，其后的 `stop` step 才是答案 |
| A3 | 缺 `idle` 权威边界：失败/中断回合拿不到原因，只能等消息列表 | 实测 `idle` 携带 `outcome` 与 `error{type,message,status}` |
| A4 | 重试发生在**同一 session**：基线只记 assistant id，上一回合的 `idle` 仍可能位于首轮轮询的顶部，被当成"本回合结束"直接抛错（本轮审计新发现） | 单元用例 `a previous turn's idle marker does not end the next attempt` |
| A5 | `session.tool.called` 处理把 `tool: null` 覆盖掉 `session.tool.input.started` 已记下的工具名，导致 handoff 失败 | 事件字段实测：`called` 的 `tool` 可为空 |
| A6 | `handoffMiss` 跨 attempt 残留：下一轮纯文本回复会被"救援"成上一轮的工具调用 | 代码路径 + 用例回归 |
| A7 | 适配层 system prompt 仍要求模型"用 StructuredOutput 工具"，v2 无此工具 → 模型每次都被引导到非法路径 | v2 工具集无 `StructuredOutput`；`protocol.ts`/`repair.ts` 已改 |
| A8 | v1 死代码：`/session/*`、`/permission`、`/provider`、`/global/health`、`/abort`、`serve --pure`、`models opencode --refresh`、`autoupdate`、`OPENCODE_DISABLE_EXTERNAL_SKILLS` | 2.4.3 中均不存在（实测 404 / 变量不存在 / 字段被丢弃） |

### P1（会误导排障或让正确功能白丢）

| # | 问题 | 修复 |
| --- | --- | --- |
| B1 | 低于 2.4.3 的 v2 缺 `idle`/`interrupt`/`order`，失败会表现为"模型坏了" | `MIN_VERSION='2.4.3'` + `assertSupported()`，在 `locateOpencode` 与 `startBackend` 两处校验，报错点名版本 |
| B2 | `assertDedicatedAgent` 只认 `agent.name` | 同时认 `agent.id`（config agent 的 key 才是寻址用的 id） |
| B3 | `TRANSLATOR_ORDER` 仍列已下线的 `oc-space-bunny-free` | 换成目录里真实存在的 id；不存在的 id 本来就会被跳过 |
| B4 | `repair.rawMaterial` 仍是 v1 消息形态（`structured` 字段） | 改为 v2 tool part 形态（`{type:'tool', tool, callID, state}`） |
| B5 | 文档/命令示例指向已下线模型 `oc-space-bunny-free` | README/AGENTS/DEVELOPMENT 全部改 `oc-big-pickle` |

### P2（体验与文档）

| # | 问题 | 处理 |
| --- | --- | --- |
| C1 | pi 1.3.0 在 Windows 打印模式下会静默挂住（启动联网步骤撞系统代理），看起来像扩展没起来 | 文档写明 `< nul` 或 `--offline`；与扩展无关 |
| C2 | 错误对照表没有"账号级免费额度用完"这一条 | 补 README/AGENTS/FINDINGS §18.6 |

## 四、整改内容

| 文件 | 改动 |
| --- | --- |
| `src/backend.ts` | 整体重写为单一 v2 实现（约 700 行，删掉 v1 约 400 行）；回合判定改为 `idle` 权威 + `finish !== 'tool-calls'`；基线覆盖全部 row id（含 `idle`）；`messages()` 显式 `order=desc&limit=50`；`usage()` 用 `type=assistant&limit=1`；删除 v1 的 `complete` 分发、`handleEvent` v1 分支、`pendingPermissions` v1 分支 |
| `src/runtime.ts` | `MIN_VERSION`/`assertSupported`/`parseVersion`/`compareVersions`；唯一 v2 `isolatedConfig`（`permissions` 规则数组 + `update:'disable'` + `share:'disabled'` + 两个 dedicated agent）；删除 v1 配置、`--pure`、`--refresh` 预刷新、`/global/health` 就绪探测、死变量 |
| `src/runtime-host.ts` | 去 `v2` 状态字段；`assertDedicatedAgent` 去 v1 分支并同时认 `id`；`TRANSLATOR_ORDER` 去死 id |
| `src/doctor.ts` | 版本文案/下限；serve 检查固定 v2 接口 |
| `src/protocol.ts` | system prompt 去 `StructuredOutput` 措辞（"不得调用任何原生工具 + 单个 JSON 对象"） |
| `src/handoff.ts` | 删 v1 `rejectFeedback`；参数来源注释改为 v2 事实（tool part / `session.tool.called`） |
| `src/repair.ts` | `rawMaterial` 改 v2 形态；`resendPrompt` 措辞去 `StructuredOutput` |
| `test/backend.test.ts` | 新增：`idle` 边界取"idle 下第一个 assistant"、`tool-calls` 中间步不返回、failed/interrupted 收尾、pendingHandoff 早退、**旧 `idle` 不结束新一轮** |
| `test/repair.test.ts` | 两个集成用例重写为 v2 脚本（`{data:{id}}`/`{data:[…]}`/reply/DELETE），并作为"中间 step 不被当答案"的回归 |
| `test/provider.test.ts` | 删 v1 用例与 fixture，改为 v2 `Model.Info`（数组 cost/capabilities） |
| `test/platform.test.ts` | 版本用例改为 2.x 并新增"低于 2.4.3 被拒绝" |
| `test/lifecycle.test.ts` | fixture 去 `v2`、版本改 2.4.3 |
| `README.md` / `AGENTS.md` / `docs/DEVELOPMENT.md` / `docs/FINDINGS.md` | 安装前置改为 ≥2.4.3、v1 已移除、模型名更新、冒烟注意事项；FINDINGS 新增 §18（2.4.3 逐端点实测） |

## 五、验证记录

| 项 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `bun test` | **78 pass / 0 fail**（12 文件） |
| pi 真机冒烟（`--offline -p -ne -e ./src/index.ts`，`< nul`） | `oc-flint-40b-free` → 恰为 `OK`，exit 0 |
| pi 工具调用链路 | `用 bash 工具列出当前目录的 .ts 文件` → 宿主实际执行并回灌 34 个文件，exit 0 |
| 失败路径（端到端） | 参数被额度拒绝时，OpenCode `provider.free-limit` 的错误原文经本扩展透传到宿主，未被吞成通用 502 |
| 残留进程 | 结束确认：仅剩用户自己的 `opencode.exe serve --service`（pid 3132），扩展拉起的 serve 均已退出 |
| 临时物 | 探测目录 `%TEMP%\oc-probe-1` 已删除 |

## 六、风险与未决

1. **免费额度是账号级、按模型分布不均**：同一时刻 `oc-big-pickle`/`oc-deepseek-v4.1-flash-free`
   回 `Free usage limit reached`，`oc-flint-40b-free` 正常（2026-12-02 实测）。冒烟失败先换模型再怀疑代码。
2. **`MIN_VERSION` 是硬下限**：低于 2.4.3 一律拒绝（即使它自称 v2）。若要放宽，必须先补
   `idle`/`interrupt`/`order` 的降级路径——不建议。
3. **未接入 `/api/experimental/session/:id/wait`**：它是阻塞调用，且没有超时语义，接入等于把
   请求的生命周期交给上游；现有 250ms 轮询 + `idle` 判定已足够。
4. **版本号已 bump 到 0.5.0 并发版**：本次是协议面重写（v1 移除 + v2 回合判定重做），
   属于破坏性变更，按 minor 递增；release notes 写明"仅支持 OpenCode CLI ≥ 2.4.3"。

---

## 修复反馈区

| 编号 | 级别 | 复核结果 | 原因 | 修复说明 |
| --- | --- | --- | --- | --- |
| A1 | P0 | 已复核（实测 desc + 单测） | desc 排序下 `reverse()+find` 取到最旧一条，多 step 回合返回开场 step、usage 取错 | `waitForCompletion` 直接按 desc 读"顶行往下第一条新 assistant"；`usage()` 改用 `type=assistant&limit=1` |
| A2 | P0 | 已复核（单测） | `finish='tool-calls'` 是"只调工具的中间步"，不是终点 | 仅当 `finish` 存在且 `!== 'tool-calls'` 才快速返回；其余等 `idle` |
| A3 | P0 | 已复核（单测） | 失败/中断没有原因，只能靠消息列表猜 | 以 `idle.outcome` 收尾：`failed`→`model_error`、`interrupted`→`upstream_error`，透传 `error.status/message` |
| A4 | P0 | 已复核（新增单测） | 重试在同一 session，旧 `idle` 可能位于首轮轮询顶部，被当作本回合结束 | 基线改为记录全部 row id；`idle` 也必须在基线之外才算本回合边界 |
| A5 | P0 | 已复核（代码路径） | `session.tool.called` 的 `tool` 可为空，覆盖后 handoff 拿不到工具名 | 保留 `session.tool.input.started` 已记录的名字，只补 `input` |
| A6 | P0 | 已复核（回归用例） | `handoffMiss` 跨 attempt 残留，纯文本回复被误救援成工具调用 | 给 `handoffMiss` 加 `attempt` 戳，与 `meta.steps` 比对 |
| A7 | P0 | 已复核（单测断言 resend 文案） | v2 无 `StructuredOutput` 工具，提示词却要求模型用它 | system prompt 与 `rejectFeedback`/`resendPrompt` 改为"不得调用原生工具 + 单个 JSON 对象" |
| A8 | P0 | 已复核（2.4.3 实测 404/字段被丢弃） | v1 CLI 已被上游删除，v1 分支不会再有正确行为 | 删除 v1 全套（backend 分发、配置、就绪探测、`--pure`、`--refresh`、死变量、`/abort`） |
| B1 | P1 | 已复核（新单测） | 低于 2.4.3 的 serve 缺 `idle`/`interrupt`/`order`，故障会伪装成"模型坏了" | `MIN_VERSION='2.4.3'` + `assertSupported()` 两处校验，错误指名版本与升级命令 |
| B2 | P1 | 已复核（代码） | config agent 用 id 寻址，只认 `name` 会在改名时误报缺失 | `assertDedicatedAgent` 同时认 `id` 与 `name` |
| B3 | P1 | 已复核（目录实测该 id 已不存在） | 翻译器候选里留着已下线模型，首选位形同虚设 | 换成目录里真实存在的 id；缺失的 id 仍会被 `usable` 过滤 |
| B4 | P1 | 已复核（单测） | `rawMaterial` 仍按 v1 的 `structured` 结构取料，v2 下等于永远无语料 | 改为 v2 tool part 形态 `{type:'tool', tool, callID, state}` |
| B5 | P1 | 已复核（`--list-models` 实测） | 文档示例指向已下线模型，读者照抄会撞"模型不存在" | README/AGENTS/DEVELOPMENT 改 `oc-big-pickle` 等现存 id |
| C1 | P2 | 已复核（真机复现 + 绕过验证） | pi 打印模式在 Windows 与系统代理交互时静默挂住 | 文档写明 `pi … < nul` 或 `--offline`；代码未改（与本项目无关） |
| C2 | P2 | 已复核（真机报错原文） | 账号级免费额度用尽的文案不在错误对照表里 | README/AGENTS/FINDINGS §18.6 收录该文案与处理方式 |
