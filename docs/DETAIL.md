# 微信与企业微信（dsh-im）

把**微信**和**企业微信**接入 DeepSeek Harness 的精简插件：在任一聊天里发消息，由当前 DSH agent 处理，回复发回原聊天。

- 两条通道都是出站连接：微信走 iLink bot 长轮询，企业微信走智能机器人长连接，不需要公网回调地址。
- 每个聊天绑定一个 DSH 会话；绑定写在 `~/.dsh/integrations/dsh-im/sessions.json`，重载或重启后继续复用同一个会话。
- 会话默认归属配置 `cwd` 对应的工作区，和界面新建的会话一样出现在侧栏；渠道图标写在会话标题前缀（🟢 微信 / 🔵 企业微信）。

## 安装

以本地目录安装（`file:` 依赖），装完重启一次 DSH：

```powershell
dsh plugin --profile desktop add "file:<插件目录>"
```

- 要求 DSH `0.2.3-alpha.2` ~ `0.3.x`（`engines.dsh` 为 `>=0.2.3-alpha.2 <0.4.0-0`，`dsh.compatibility.dshReleases` 逐版本登记）；不在范围里的 DSH 会直接跳过这个插件，日志里是 `incompatible-version`。
- 依赖 `@wecom/aibot-node-sdk`、`qrcode` 从当前 npm 源安装。
- 装完在「插件」页确认 `dsh-im` 已启用；之后改代码需要重启 DSH，改配置不需要。

## 配置

两种方式任选，保存后**每 15 秒内自动生效**，不需要重启 DSH。

### 配置页（推荐）

侧栏底部的「消息」进入设置页：

1. 微信卡片点「扫码登录」，用微信扫码并在手机上确认；需要关联码时在页面输入后点「提交」。
2. 企业微信卡片填智能机器人的 Bot ID 与 Secret，点「保存并连接」；群聊里需要 @机器人 才会投递。
   企微机器人凭据由管理后台生成，没有微信那样的扫码授权流程：页面提供获取步骤向导（在工作台的「智能机器人」里创建机器人）；保存后状态点约 30 秒内变成「已连接」（绿）或失败原因（红）。
3. 两张卡片各有一个「默认模型」下拉，只对**之后新建**的会话生效；已有会话用聊天里的 `/models` 切换。
4. 退出登录 / 重新登录按钮在各自卡片内；企微输入框默认显示已登录账号的掩码占位，重填凭据后按钮变为「保存并连接」。

### 命令行

在插件目录运行：

```powershell
node bin/cli.mjs status                    # 查看配置（token / secret 脱敏）
node bin/cli.mjs login-weixin              # 扫码登录微信，保存 token
node bin/cli.mjs set-wecom <botId> <secret>
node bin/cli.mjs set-model weixin deepseek/deepseek-flash
node bin/cli.mjs set-model wecom off       # off = 沿用 DSH 默认
node bin/cli.mjs set-workspace C:\path\to\workspace
node bin/cli.mjs set-preset <preset>       # 可选
node bin/cli.mjs enable weixin
node bin/cli.mjs disable wecom
```

插件安装后 `<profile>\node_modules\.bin` 里有 `dsh-im`，PATH 命中时可以直接写 `dsh-im status`。

### 配置文件

`~/.dsh/integrations/dsh-im/config.json`（首次写入权限 0600）。常用字段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `cwd` | 未设置 | 会话默认工作目录；对应的 DSH 工作区会被自动创建 |
| `agentPreset` | DSH 默认 | 新会话使用的 preset |
| `weixin.token` / `weixin.baseUrl` / `weixin.userId` | 扫码写入 | 微信登录凭据 |
| `wecom.botId` / `wecom.secret` | 未设置 | 企业微信智能机器人凭据 |
| `weixin.model` / `wecom.model` | 未设置 | 通道默认模型（`provider/model` 或对象） |
| `busyMode` | `follow` | 忙碌时发送：跟随 DSH 的 busyEnter，或强制 `queue` / `steer` |
| `replyTimeoutMs` | 1800000 | 单轮回复上限（毫秒），超时先发占位、结束后补发 |
| `messageIcon` | `false` | 回复开头加 🟢 / 🔵 |
| `titleIcon` | `true` | 会话标题加渠道图标前缀 |
| `typingIndicator` | `true` | 微信「对方正在输入」 |
| `progressBubble` / `progressIntervalSec` | `true` / `20` | 企业微信流式进度气泡 |
| `weixin.progress` / `progressThresholdSec` / `progressIntervalSec` / `progressMax` | `true` / `600` / `600` / `2` | 微信长任务阶段性进度 |
| `failoverEnabled` / `failoverMaxSwitches` / `failoverStartTimeoutMs` | `true` / `10` / `120000` | 模型异常自动切换 |
| `newSessionGreeting` | `true` | `/new` 之后让 AI 自动回一句确认语，并让会话跑过一轮（避免空白会话被桌面端「新建会话」复用） |

配置写坏时插件会自动把坏文件改名成 `config.json.corrupt-<时间戳>` 并从默认值继续，不会让两条通道一直起不来。

## 聊天命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 列出可用命令 |
| `/status` | 通道、会话、运行状态、模型、上下文占用、累计 token、工作区、Preset、忙碌发送方式 |
| `/models` | 列出可用模型（★ 标当前） |
| `/models <序号>` 或 `/models <provider/model>` | 切换当前会话的模型 |
| `/history` | 会话总结：状态与已跑时长、模型/上下文、最近三轮完整问答（每轮助手结论最多 300 字）、正在跑时的本轮动作 |
| `/sessions` 或 `/s` | 列出会话（序号、标题、id、更新时间、是否运行） |
| `/s <序号>` 或 `/sessions <序号>` | 把当前聊天关联到该会话；该会话正在跑时，这一轮结束会把结果补发到聊天（期间发新消息、换绑或 `/new` 都会取消补发） |
| `/new`（`/reset` 同义） | 新开一个会话并重新绑定，标题固定为「新会话」；随后 AI 自动回一句确认语（`newSessionGreeting: false` 可关） |
| `/file <路径>`（`/sendfile` 同义） | 把工作区内的文件发到当前聊天 |
| `/restart`（`/reboot` 同义） | 重启 DSH，完成后在聊天里回一条消息 |

直接发文字则交给 DSH agent 处理；agent 回复里独占一行的 `[[file:相对路径]]` 会转成真实文件消息。指向允许目录内真实文件的 markdown 链接 `[名字](绝对路径)` 同样会转成文件消息，正文里该链接换成名字；代码块与行内代码里的链接不处理。行内的语法示例、围栏代码块里的内容、以及含 `<路径>` 这类占位符的目标都会被忽略，不会误发或报错。

## 长任务进度

- **微信**：收到消息后显示「对方正在输入」，长任务每 4 秒续一次；任务超过 `progressThresholdSec` 后每 `progressIntervalSec` 发一条进度，最多 `progressMax` 条（iLink 主动消息有配额，别调太密）。
- **企业微信**：超过 400ms 先回一条流式进度气泡「⏳ 正在处理…（已 N 秒）」，每 `progressIntervalSec` 秒原地刷新；到 `bubbleRotateSec` 把气泡收成一条进度总结再开新的。刷新失败会自动退回主动推送，最终回复不会丢。
- 超时占位（`replyTimeoutMs`）发出后，真正的回复结束时会在后台补发；补发失败会隔 20 秒重试一次。
- 微信主动消息被 `-2`（限流/配额）拒绝时：先去掉过期的 `context_token` 再发一次，仍被拒按 2 秒、8 秒退避；最终失败的内容写入 `pending-sends.json`（最多 20 条、12 小时内有效），下次这个聊天收到消息时自动补投。

## 文件收发

- 出站：`/file <工作区内的路径>`、agent 回复里独占一行的 `[[file:路径]]`，或指向允许目录内真实文件的 markdown 链接 `[名字](绝对路径)`（可放行 `extraSendDirs` 配置的额外目录）；单文件上限 50MB。自动附件的发送失败只记日志、不再往聊天里发报错消息。微信走 iLink CDN（AES-128-ECB 加密上传），企业微信走临时素材上传后主动发送。
- 入站：只处理文字（语音用平台侧转写文本）；图片、文件暂不转发。

## 自检与日志

```powershell
node test/check.mjs    # 零依赖自检：客户端契约、槽位、命令解析、状态助手、路由
```

- `~/.dsh/integrations/dsh-im/host-events.jsonl`：宿主侧事件（插件加载、模型目录、消息、错误；超过 4MB 自动清空）
- `~/.dsh/integrations/dsh-im/client-events.jsonl`：配置页请求记录
- `~/.dsh/integrations/dsh-im/sessions.json`：聊天与会话的绑定
- `~/.dsh/integrations/dsh-im/pending-sends.json`：被微信 `-2` 拒绝、等待下次补投的回复（最多 20 条，12 小时后作废）

## 已知限制

- 一个 DSH 会话只记录最后绑定它的聊天；两个聊天用 `/s` 指向同一会话时，重载后只有最后那个聊天自动恢复绑定。
- 微信仅单聊；微信 token 失效（`-14`）需要重新扫码，配置页会提示「令牌已失效」。
- 企业微信群聊只在被 @ 时投递；@ 的前缀按平台显示名剥离，显示名里含空格时可能剥不干净。
- 微信按聊天串行处理：一条长任务运行期间，同一聊天的消息会排队等它结束（其他聊天不受影响）。
- 微信长轮询游标在进程内复用（换 token、断线重连不再从空开始）；DSH 重启后游标从空开始，若服务端重放历史消息，仍可能出现重复回复（待确认 iLink 语义）。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 配置页显示「令牌已失效」 | 点「重新登录」重新扫码，或运行 `node bin/cli.mjs login-weixin` |
| 企业微信一段时间后不回复 | 连接重连次数用尽后插件会自动重建通道；持续失败检查 Bot ID / Secret 与网络 |
| 安装报找不到 pnpm | DSH 运行时载荷不完整时重装/修复 DSH，或用 `dsh plugin` 重新安装本插件 |
| 收不到回复 | 看 `host-events.jsonl` 里的 `handle-error` / `send-error`；确认 DSH 里有可用模型（`/models`） |
