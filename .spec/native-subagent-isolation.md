# SDD: Antigravity 原生编排与黑盒子代理隔离（`showOrchestration` + `nativeSubagents`）

> 关联 Issue：[amlyczz/dsh-agy-link#258](https://github.com/amlyczz/dsh-agy-link/issues/258)
> 状态：Implemented（`0.6.120-local.5`，由 `ds-backend` 与 `ds-frontend` 并行实现，Lead 审阅并验证门禁通过）

## 1. 背景与问题定义

当前本地补丁版 `dsh-agy-link`（`0.6.120-local`）已引入 `showOrchestration` 开关，用于关闭 AGY 原生编排 UI 与 `gemini-pro-orchestrator*` 模型。但在与 DSH / SWS 协同编排共存时，仍存在以下四个实际缺口与 Bug：

1. **AGY 原生黑盒子代理工具未被阻断（与 SWS 冲突）**：
   - `agy` CLI / ACP（实测 `1.5.21`）没有 `--disallowedTools` 命令行参数。
   - `src/provider/prompt.ts` 中的 `bridgeRouting()` 仅针对**同名碰撞工具**（如 `send_message`）提示「禁止调用 AGY 同名内置工具」。
   - AGY 内置的黑盒编排/子代理工具 **`invoke_subagent`、`define_subagent`、`manage_subagents`、`browser_subagent`** 与 DSH / SWS 工具（`subagent`、`subagent_fork`、`sws_subagent`、`sws_team_dispatch`）**不同名**，因此即便 `showOrchestration: false`，模型仍可在单回合内自发拉起 AGY 黑盒子代理，绕过 SWS 路由、配额审计与任务板。
2. **ACP 路径 `SubagentTracker` 双重挂载（条目翻倍 `3 → 6`）**：
   - `src/features/acp/run-attempt.ts` 中 `runAcpAttempt()` 调用 `createAttemptRecorder(deps, cfg, account, sid, !input.isAux)` 并调用 `recorder.startTracker?.()`（挂载第 1 个 `SubagentTracker`）。
   - 进入 `runAcpPrompt()` 后又新建并启动第 2 个 `SubagentTracker`（`subTracker?.start()`），且两者注册到同一个 `sessionKey`。
   - `src/features/subagent/live.ts` 的 `snapshotSessionSubagents()` 直接拼接所有 tracker 的输出，导致每个运行中条目在 `/status.subagents` 中出现两次。
3. **`Background Task` 被误标为 `子代理`，且 `showOrchestration: false` 时反向弹出胶囊**：
   - `TaskActivityTracker`（`src/features/subagent/task-activity.ts`）将 `.system_generated/tasks/*.log`（`run_command` 后台终端任务）以 `typeName: 'Background Task'`、`conversationId: 'task:<id>'` 合并进 `SubagentTracker.snapshot()`。
   - 当 `showOrchestration: false` 时，`canOpenOrchestrationTab()` 返回 `false`，导致 `SubagentControl`（`src/client/sections/SubagentPanel.ts` 的 `if (canOpenOrchestrationTab()) return null`）在顶栏回退显示紫色胶囊 `● N`，点击弹出 `子代理 · N` 列表，把普通 `run_command` 后台命令展示为「子代理」。
4. **缺乏独立的原生黑盒子代理 UI 开关**：
   - 用户无法在设置面板中显式关闭/开启 AGY 自发调用原生黑盒子代理的能力，也无法区分「隐藏编排 UI」与「禁止黑盒子代理」。

---

## 2. 设计目标与非目标

### 目标
1. 新增配置键 **`nativeSubagents: boolean`**（默认值 `true`，遵循既有 opt-out 语义），提供完整的 UI 开关、HTTP 配置读写、环境变量覆盖（`DSH_AGY_NATIVE_SUBAGENTS`）与 4 语言文案。
2. 当 `nativeSubagents === false` 时：
   - **Prompt 强约束与前导命令边界**：`buildPromptPlan()` 在提取 `leadingSlash` 后直接以 `blockedNativeSlashCommand()` 拒绝受限前导原生命令（含 `swarm`/`teamwork`/`browser`/`run_workflow`/`subagent`/`*_subagent`，抛出 `LlmError`，保留 `/plan` 与普通文件路径文本），防止受限命令被恢复到字节零直通 ACP/CLI；正常回合则在头部注入工具路由禁令，替代委派名按 `bridgeDelegationRoutes()` 基于 `mcpBridge`、`bridgeServer` 与 `projectBridgeTools(..., bridgeAllows)` 真实计算，若无可用桥接委派工具则提示在当前回合自行完成；图片专用回合（`isImage: true`）按 `.spec/image.md` 豁免。
   - **原生斜杠命令与 `agy_ask` / `runAgyOnce` 分发边界**：`src/host/agy-slash-commands.ts` 拦截 `/aswarm`、`/ateamwork`、`/abrowser` 与 `/acmd` 下的 `swarm`/`teamwork`/`browser`/`run_workflow`/`subagent`/`*_subagent`（保留 `/acmd list|help|/plan` 等安全命令），共用 `nativeSlashRefusalText()` 返回 `err(...)`，不进入会话转发；`src/host/oneshot.ts`（`runAgyOnce`）在 `disableSlashCommands !== true` 时同样校验前导原生命令并直接拒绝（不 spawn），`src/host/ask-tool.ts`（`agy_ask`）传 `banNativeSubagents: true` 注入无桥接版本 `nativeSubagentBanText()`。
   - **ACP 运行时防线**：
     - `src/features/acp/native-subagent-gate.ts`（`NativeSubagentGate`）按原串 opaque `sessionId`（拒绝缺失、非字符串或纯空白，不做 `.trim()`）维护代际租约集合 `Set<number>`，使同会话并发/重叠回合按各自 token 独立释放；仅在 `session/close` RPC 成功或进程退出时清全量状态，本地超时/失败而进程存活时保留未结算 prompt 租约；图片回合（`AttemptInput.isImage === true`）与 Prompt 路径对齐豁免，不武装 Gate 且不上报 `image-generator` 告警。
     - `session/request_permission`（`src/features/acp/client.ts`）对 `AGY_NATIVE_GUARDED_TOOLS`（4 个原生子代理工具 + `swarm`/`run_workflow`）强制拒绝（`pickPermissionOption(params, 'plan')`，无 deny 选项时返回 `{ outcome: 'cancelled' }`）；身份判定严格以结构化 `name`/`toolName` 为准（带 `mcp_` 前缀的桥接工具永不误杀，且无结构化身份时才按词边界正则匹配展示标题，不因裸标题以 `mcp_` 开头豁免）。
     - `runAcpPrompt` 的 `onUpdate` 监听到受限原生 `tool_call` 时，通过 `nativeSubagentBlockedStep`（`src/common/subagent-guard.ts`）+ `NativeSubagentNoticeLog` 去重记录一条尝试审计步骤（「检测到受限原生工具调用尝试: <tool>（仅在收到 ACP 权限回调时拒绝，此日志不代表已观察到拒绝结果）」）。
   - **UI 联动与能力边界声明**：顶栏 `SubagentControl` 在 `nativeSubagents === false` 时不渲染；UI 与规格明确声明该隔离为**尽力隔离**（`skip` 模式下发往 `--dangerously-skip-permissions` 的进程内调用或 ACP 空失败回退到 CLI `-p` 路径若未触发权限回调，不会在进程内强杀黑盒调用，且 CLI `-p` 无此类工具事件审计）。
3. **修复 ACP 双重 `SubagentTracker`**：
   - `runAcpAttempt()` 传给 `createAttemptRecorder` 的 `trackSubagents` 固定为 `false`（由 `runAcpPrompt()` 的单一 `subTracker` 负责追踪并接入 `wiring.onEvent`、`quotaCtrl`、`bgWait`），移除多余的 `recorder.setTrackerSession` / `recorder.startTracker`。
   - `src/features/subagent/live.ts` 对 `snapshotSessionSubagents()` 与 `snapshotSubagents()` 按 `conversationId` 去重（优先采用 `lastAt` 更新的明确状态，防止过期 `running: true` 掩盖新停止状态；同时间戳才偏向 `running`）。
4. **隔离 `Background Task` 与顶栏 `子代理` 胶囊**：
   - `SubagentControl`（`src/client/sections/SubagentPanel.ts` / `src/client/sections/SessionStatus.ts`）仅对顶栏 `SubagentControl` 过滤 `Background Task`（`conversationId.startsWith('task:') || typeName === 'Background Task'`），避免把普通后台命令日志显示成「子代理」；`OrchestrationButton.liveRunning` 保留原始未过滤计数，与 `/orchestration` 快照保持同口径。
   - 同时保留 `OrchestrationButton` 与 `showOrchestration` 的现行契约。

### 非目标 & 已知能力边界
- 不修改 `agy.exe` 二进制本身；
- 不改变 `TaskActivityTracker` 对看门狗保活与 `BackgroundWaitMonitor` 的事件通道（仅避免在顶栏「子代理」胶囊中误显示为子代理）；
- 不默认破坏现有上游 `showOrchestration: true` / `nativeSubagents: true` 的缺省兼容行为（opt-out 开关）；
- CLI `-p` 模式（包括 ACP 首包空失败回退至 CLI 时）以及 ACP `skip` 下若 `agy` 进程未发出 `session/request_permission` 回调，运行时不承诺进程内硬截断，仍依赖 Prompt 禁令与命令分发拦截。

---

## 3. 架构分层与接口变更

严格遵守 `scripts/check-architecture.mjs` 与 `scripts/check-budgets.mjs`（单文件 ≤ 600 行、目标层单函数 ≤ 120 行、0 循环依赖、`client -> common only`）：

### 3.1 配置与类型层（`src/common/`）
- `src/common/types/config.ts`：
  - `PluginConfig` 新增 `nativeSubagents: boolean`（默认值 `true`）。
- `src/common/config.ts`：
  - `resolveConfig` 分层读取与环境变量覆盖支持 `nativeSubagents` 与 `DSH_AGY_NATIVE_SUBAGENTS`（`asBool`）。
- `src/common/subagent-guard.ts`（新建叶模块，供 `provider` / `host` / `features/acp` / `client` 共用）：
  - 定义 `AGY_NATIVE_SUBAGENT_TOOLS = new Set(['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent'])`、`AGY_NATIVE_ORCHESTRATION_TOOLS = ['swarm', 'run_workflow']` 与 `AGY_NATIVE_GUARDED_TOOLS`（两者并集）。
  - `toolIdentityOf()` 与 `guardedToolOf()` 严格区分结构化身份（`name`/`toolName`）与展示标签（`title`/`kind`）：结构化存在且任一为 `mcp_` 则整条放行，仅无结构化身份时以词边界正则解析展示标题，且权限拒绝与审计告警共用该判定。
  - `blockedNativeSlashCommand()` 识别 `swarm`/`teamwork`/`browser`/`run_workflow`/`subagent`/`*_subagent`；`nativeSubagentBlockedStep()` 构造受限调用审计步骤。

### 3.2 HTTP 契约层与命令分发层（`src/transport/http/routes/`, `src/host/`）
- `src/transport/http/routes/config.ts`：
  - `validateConfigValue` 与 `allowed` 白名单新增 `'nativeSubagents'`（`boolean` 校验）。
- `src/transport/http/routes/status.ts`：
  - `uiAndCommandFlags(cfg)` 返回 `nativeSubagents: cfg.nativeSubagents`。
- `src/host/agy-slash-commands.ts`、`src/host/oneshot.ts`、`src/host/ask-tool.ts`：
  - `nativeSubagents: false` 时在分发边界拒绝 `/aswarm`、`/ateamwork`、`/abrowser` 与 `/acmd` 下的受限原生命令，不向会话转发；
  - `runAgyOnce`（`src/host/oneshot.ts`）在 `disableSlashCommands !== true` 时校验前导原生命令并在 `bin` 检查后直接返回策略拒绝（不 spawn）；`agy_ask`（`src/host/ask-tool.ts`）传 `banNativeSubagents: true` 注入无桥接版本 `nativeSubagentBanText()`。

### 3.3 Prompt 与 ACP 运行时层（`src/provider/`, `src/host/adapter.ts`, `src/features/acp/`, `src/features/subagent/`）
- `src/provider/prompt.ts`：
  - 在 `buildPromptPlan()` 提取 `leadingSlash` 后，若命中 `blockedNativeSlashCommand()` 则直接抛出 `LlmError(nativeSlashRefusalText(...), Err.AGY_ERROR)`（不回填字节零、不进入 ACP/CLI），同时保留 `/plan` 与普通路径文本。
  - 新增 `nativeSubagentGuard(cfg, tools, bridgeServer)`：当 `!cfg.nativeSubagents` 且非 aux/image/translate 会话时，在 prompt 头部复用 `nativeSubagentBanText(...)` 注入禁令（含 `swarm`/`run_workflow`），并按 `bridgeDelegationRoutes()` 基于 `mcpBridge` + `bridgeServer` + `projectBridgeTools()` 生成真实可用替代委派名（无可用桥接委派时提示在当前回合自行完成）。
- `src/provider/attempt.ts` & `src/host/adapter.ts` & `src/features/acp/run-attempt.ts`：
  - `AttemptInput` 新增 `isImage?: boolean`（由 `adapter.ts` 透传），`runAcpPrompt()` 以 `const nativeSubagents = cfg.nativeSubagents || input.isImage === true` 与 Prompt 层保持一致的图片回合豁免（允许 `image-generator`）。
- `src/features/acp/native-subagent-gate.ts` & `src/features/acp/client.ts` & `src/features/acp/turn.ts`：
  - `NativeSubagentGate` 按原串 opaque `sessionId` 维护代际租约集合 `Set<number>`（`arm` / `release`）与关闭态（`beginClose` / `finishClose(sessionId, clearLeases)`）。
  - `runAcpTurn` 在 `nativeSubagents === false` 时获取租约，仅在底层 `session/prompt` RPC 真正落定或未能发出时按各自 token 释放（不因本地超时/取消/schedule 提前撤防，也不与同会话重叠回合互清）。
  - `AcpProcess.closeSession` 仅在收到 `session/close` 成功响应或进程已退出/死亡时传入 `clearLeases = true`；`AcpProcess.handleServerRequest` 委派给 `nativeGuardPermissionOutcome()`：缺失、非字符串或纯空白 `sessionId` 一律 fail-closed 返回 `{ outcome: 'cancelled' }`，非空 `sessionId` 以原串查表并强制拒绝命中 `AGY_NATIVE_GUARDED_TOOLS` 的权限请求。
- `src/features/acp/run-attempt.ts`：
  - 在 `runAcpAttempt()` 中将 `createAttemptRecorder(deps, cfg, account, sid, false)` 的 `trackSubagents` 置为 `false`，移除重复的 `recorder.setTrackerSession` 与 `recorder.startTracker`，确保每次 ACP 回合只存在 `runAcpPrompt()` 创建的那 1 个 `SubagentTracker`。
  - 透传 `nativeSubagents: cfg.nativeSubagents` 给 `proc.prompt(...)`，并在 `onUpdate` 通过 `NativeSubagentNoticeLog.take()` 去重发射审计步骤。
- `src/features/subagent/live.ts`：
  - `snapshotSessionSubagents()` 与 `snapshotSubagents()` 使用 `dedupeSubagentItems()`，按 `conversationId` 合并去重（优先采用 `lastAt` 更新者，同时间戳再偏向 `running: true`）。

### 3.4 客户端 UI 与多语言层（`src/client/`）
- `src/client/status.ts`：
  - `StatusPayload` 新增 `nativeSubagents?: boolean`；
  - `isUiVisible` 保持纯 UI 门控；提供或复用状态判断 `status?.nativeSubagents !== false`。
- `src/client/locales/{en,zh,es,ptBR}.ts`：
  - 新增 `config.nativeSubagents` 与 `config.nativeSubagentsDesc` 四语言键（严格遵循 `issue153` 无硬编码、英文不含 CJK、四语言键对齐）。
- `src/client/sections/RuntimeControlsRows.ts`：
  - 在「运行控制 / Execution」卡片中新增 `nativeSubagents` 开关行（紧邻 `backgroundWakeup` / `mcpBridge`），实时调用 `setCfg('nativeSubagents', true/false)`，无需重启即对下一轮生效。
- `src/client/sections/SessionStatus.ts` & `src/client/sections/SubagentPanel.ts`：
  - 新增纯辅助函数 `filterVisibleSubagentItems(items)` 过滤掉 `conversationId.startsWith('task:') || typeName === 'Background Task'`。
  - 当 `status?.nativeSubagents === false` 时，`SessionStatus.ts` 不渲染 `SubagentControl`。

---

## 4. 任务派发与并行写域划分（Grok 执行契约）

为保证并行修改零冲突，严格划分以下两个互不重叠的写入域（`writeScopes`）：

1. **Worker A（后端配置 + Prompt + ACP 运行时 + 去重修复）**：
   - `src/common/types/config.ts`
   - `src/common/config.ts`
   - `src/common/subagent-guard.ts`（新建）
   - `src/transport/http/routes/config.ts`
   - `src/transport/http/routes/status.ts`
   - `src/provider/prompt.ts`
   - `src/features/acp/client.ts`
   - `src/features/acp/run-attempt.ts`
   - `src/features/subagent/live.ts`
   - `test/common/config-precedence.test.ts`
   - `test/transport/http-contract-config-routes.test.ts`
   - `test/transport/http-contract-status-routes.test.ts`
   - `test/features/subagent/subagent-live.test.ts`
   - `test/provider/prompt-native-subagents.test.ts`（新建）
   - `test/features/acp/native-subagent-guard.test.ts`（新建）

2. **Worker B（客户端 UI 开关 + 四语言 i18n + 顶栏胶囊过滤与单测）**：
   - `src/client/status.ts`
   - `src/client/locales/en.ts`
   - `src/client/locales/zh.ts`
   - `src/client/locales/es.ts`
   - `src/client/locales/ptBR.ts`
   - `src/client/sections/RuntimeControlsRows.ts`
   - `src/client/sections/SessionStatus.ts`
   - `src/client/sections/SubagentPanel.ts`
   - `test/client/ui-visibility.test.ts`
   - `test/client/orchestration-header.test.ts`
   - `test/client/subagent-panel.test.ts`
   - `test/client/client-dom.test.ts`

---

## 5. 验收门禁（Lead 审阅与本地验证）

全部代码合入后，Lead 执行并核验：
1. `npm run check`（TypeScript 类型检查零报错）
2. `npm run lint:arch`（架构方向与零环检查通过）
3. `npm run lint:budget`（文件/函数行数预算通过）
4. `npm run build`（`tsdown` 产物构建成功）
5. `npm test`（全量测试通过，无跳过或放宽断言）
6. 更新 `.spec/subagent-activity.md` / `.spec/ui-visibility.md` 引用、打包 `.tgz` 并在本地 `~/.dsh/agy-link/runtime-overrides.json` 验证配置与安装对齐。
