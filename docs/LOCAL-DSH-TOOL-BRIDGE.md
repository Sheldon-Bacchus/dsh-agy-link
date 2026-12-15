# 本地稳定版：DSH 工具桥与轨迹

## 范围与前提

本版本以 `0.6.170-local.3`（提交 `44bd9e3`）为基线，保留原有 DSH 0.3 PTC 展开补丁；**不包含**后续的自动压缩、自动重置或全部原生工具硬禁补丁。本包内置的 `cordis.patch.yml` 已默认开启 `mcpBridge: true` 与 `mcpBridgeScope: 'all'`（仍可被环境变量 `DSH_AGY_MCP_BRIDGE*`、`runtime-overrides.json` 或 profile `cordis.patch.yml` 覆盖）；而 `@chsw/dsh-lazy-tools` 的 `eager` 列表属于独立插件配置，安装包不会自动改写其他插件的 profile 条目。修改前请备份现有配置，保留现有列表中的其他条目。

在 DSH `0.3.0-rc.2`、AGY CLI `1.5.31`、`@chsw/dsh-lazy-tools` `1.9.1` 的一台环境中，新 Hydrogen 子会话实测通过 DSH MCP 调用 `read`、`pwsh`、`list_agents`；DSH 日志及界面均展示相应工具调用卡片和结果。这是该环境、该次测试的证据，不代表其他配置或全部工具已验证。

## 必需配置

1. 在 `@chsw/dsh-lazy-tools` 的现有 `eager` 列表**追加** `agy_tool`，不要替换其他项目。它是 DSH 侧的镜像工具，用于显示工具调用；不是 AGY 原生的文件或命令工具。例如（只示意一个已有条目）：

   ```yaml
   - id: dsh-lazy-tools
     name: '@chsw/dsh-lazy-tools'
     config:
       eager:
         - read
         - agy_tool
         # 保留原有其余条目
   ```

   如存在工具分组、单工具或 preset 级的 lazy 覆盖，仍需确保 `agy_tool` 对目标会话可见。每个会话实际许可和 preset 以 DSH 为准；不要绕过拒绝或扩大不需要的权限。

2. 在 agy-link 设置中开启反向 MCP 桥，并将 `mcpBridgeScope` 设为 `all`，使当前会话获准使用的基础文件和终端工具也能通过桥投影；`host-only` 会过滤这些基础工具。`all` 仍受 DSH 会话工具集、审批、原始白名单和宿主权限限制；它并不等于不受限制地暴露所有工具。对原本仅用 `host-only` 的环境，这会扩大允许通过桥访问的工具类别，请先确认符合你的安全策略。

3. 按当前运行环境的插件重载行为应用设置，并在**新会话**验证。建议依次检查只读 `read`、无副作用的 `pwsh` 命令、`list_agents`，同时在 DSH 日志或界面确认工具调用和结果。已有历史消息不会自动补出此前缺失的轨迹。

## 安全边界

AGY CLI/ACP 仍是模型连接方式；所测试的业务工具通过反向 MCP 在 DSH 中执行，`agy_tool` 只负责回放工具卡。`nativeSubagents: false` 在本基线仅限制部分 AGY 原生子代理工具，**不保证**禁止所有 AGY 原生文件或命令工具。曾观察到 AGY ACP 在没有权限请求时执行原生只读工具，因此不要将提示词、权限回调或事后取消当作执行前硬性隔离。

切换为 `all` 曾在一个旧会话出现 AGY 侧 `tool ... is not enabled`；新会话实测成功不能证明所有场景都已解决。若复现，先保留原始错误和会话记录，不要通过绕开 DSH 步骤授权的旧版宽松门禁补丁解决。
