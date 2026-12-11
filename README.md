# dsh-im

把**微信**和**企业微信**接入 DeepSeek Harness 的精简插件：在微信或企微里发消息，由当前 DSH agent 处理，回复再发回聊天。

零构建产物，只用两个运行时依赖（`@wecom/aibot-node-sdk`、`qrcode`）。

> 当前版本 **0.11.6** · 不限制 DSH 版本（已测试 **0.2.3-alpha.1 ~ 0.3.0-alpha.1**）· Node.js **≥ 22.19**

## 兼容性

| 项目 | 要求 | 说明 |
|---|---|---|
| DSH | 不限（不声明 `engines.dsh`） | 只在 `dsh.compatibility.dshReleases` 里记录**已测试**的版本（`0.2.3-alpha.1` ~ `0.3.0-alpha.1`），它只是说明，不是加载门槛：DSH 升到清单外的版本也照常加载 |
| Node.js | `>= 22.19` | 见 `engines.node` |
| Profile | `desktop`、`web` | 需要宿主提供 `typertGateway`、`connection`、`webServer`；没有 `webServer` 时只是配置页不可用，消息通道照常工作 |

DSH 0.2.3-alpha.4 把模型目录从 `session/modelCatalog` 搬到了 `models/catalog`（`ModelController`）；0.3.0-alpha.1 彻底不再导出 `session/modelCatalog`。插件从 0.11.1 起先走新入口，宿主回报「端点不存在」时才自动回落旧入口，所以在 `0.2.3-alpha.1` ~ `0.3.0-alpha.1` 上都不需要改配置；配置页的「默认模型」下拉、聊天里的 `/models`、模型异常自动切换共用同一份模型目录。

0.3.0-alpha.1 的破坏性变更已逐项核对：`sessionActivities` 改名 `sessionPanelActivities`、投影缓存读取门面（`cachedPredecessorTitle`）与 `evaluateState` 删除、模型目录端点收敛到 `models/catalog`、`connection.createPeer({ principal, interactions })` 签名不变。插件只用到 `slots`、`models/catalog` 与 `session` 命名空间的 `create/state/events/projections/rename/list/prompt/selectModel`，以及自带降级的 `sessionTitle`/`sessions` 服务，因此 0.11.6 无需改业务代码；同时不再声明 `engines.dsh`，以后 DSH 升级不需要再改版本范围，只需在 `dshReleases` 里追加实测结果。

升级 DSH 后如果模型列表为空或提示加载失败，先看 `~/.dsh/integrations/dsh-im/host-events.jsonl` 最新的 `catalog` / `catalog-error` 记录，再对照上表的已测试版本（清单外的新版本先实测，再补进 `dshReleases`）。

## 工作原理

| 通道 | 连接方式 | 需要的凭据 |
|---|---|---|
| 微信 | 腾讯 iLink bot（`ilinkai.weixin.qq.com`）HTTPS 长轮询，出站即可，无需公网 | 扫码后得到的 `bot_token` |
| 企业微信 | 智能机器人长连接（`wss://openws.work.weixin.qq.com`），出站即可；长任务先开**流式进度气泡**，最终回复走**主动推送**（`aibot_send_msg`），不受被动回复的时间窗限制 | 后台机器人 ID + `secret` |

## 企业微信为什么没有扫码登录

微信通道能做成扫码登录，是因为 iLink bot 的授权协议本身就是「手机扫码确认 → 服务端下发 `bot_token`」；企业微信智能机器人则是**服务端凭据**模式：`botId` 与 `secret` 由企业管理员在管理后台创建机器人时直接生成，企业微信官方没有提供「扫码换取机器人凭据」的接口（企微的扫码登录 OAuth 面向第三方网站的用户身份验证，拿不到机器人 secret），所以企微通道做不了微信式的扫码登录——这是协议决定的，不是插件功能缺失。

作为补偿，配置页的企微卡提供：获取凭据的三步向导（在工作台的「智能机器人」里创建机器人）、保存后实时轮询连接结果——绿点「已连接」、红点显示失败原因、橙点连接中（约 30 秒内出结果），凭据填错能立刻看到。

每个 IM 聊天对应一个 DSH 会话（首次消息时创建，之后复用）；回复通过 `session/event` 事件收集。
新会话通过宿主的 `session.create` 带 `workspaceId` 创建，所以和界面新建的会话一样归在配置 `cwd` 对应的工作区，而不是「未分组」。
回复默认不带前缀图标（需要时在配置里设 `messageIcon: true`，会加 🟢 微信 / 🔵 企业微信）。
渠道图标写在**会话标题里**（`🟢 问候` / `🔵 …`）：侧栏行内左侧那个 16px 格会被运行转圈、完成/未读标记占用，所以改用标题前缀，永远不被覆盖。
插件在每轮回复结束后、/s 关联时、每次加载时、以及之后每 60 秒给已登记会话补齐前缀（已有 🟢/🔵 就跳过；会话正忙改不了会等下一轮重试）；配置 `titleIcon: false` 可关。
聊天与会话的绑定写在 `~/.dsh/integrations/dsh-im/sessions.json`，插件重载后继续复用同一个会话，图标也随之保留。
对话正在运行时发消息，按 DSH 自己的「忙碌时回车」设置决定**插话**还是**排队**（`busyMode: follow`，默认跟随 `ui-conversation.busyEnter`）。
`/new` 创建会话后，插件会让 AI 自动回一句确认语（配置 `newSessionGreeting: false` 可关）。
这既让微信里马上有反馈，也让会话真正跑过一轮，避免 DSH 的「新建会话」把它当成可复用的空白会话（`isBlank` 只认有没有 `turn/start`）。
新会话的标题直接固定为「新会话」（按 `titleIcon` 加 🟢/🔵 前缀），不会被问候消息带成「（系统自动消息…」这类自动标题；用户来源的标题会钉住会话，DSH 之后不再自动改写。
插件每 15 秒重读一次配置，启停通道不需要重启 DSH；改代码才需要重启（或等一次 profile 重组把插件替换掉）。

## 正在输入 / 进度气泡

**微信**：收到消息后立刻显示「对方正在输入」，长任务期间每 4 秒续一次，回复发出后取消（iLink 的 `getconfig` 拿 `typing_ticket` + `sendtyping` 1/2）。配置 `typingIndicator: false` 可关。

**企业微信**：机器人协议没有输入状态，改用**流式进度气泡**——处理超过 400ms 就先回一个 `⏳ 正在处理…（已 N 秒）` 的气泡，之后每 `progressIntervalSec` 秒（默认 20）原地刷新成「已 N 分钟」，任务结束用最终回复把这个气泡收尾（`finish=true`）。命令这类秒回的不会闪气泡。
配置 `progressBubble: false` 可关；`progressIntervalSec` 调刷新间隔（最小 5 秒）。气泡刷新失败（流式窗口过期/断连）会自动退回主动推送，最终回复不会丢。

## 发送失败兜底

微信主动消息有配额，`-2` 是服务端明确拒绝。最终回复第一次被拒时会去掉过期的 `context_token` 再发一次主动消息，仍被拒则按 2 秒、8 秒退避重试；仍然发不出去的内容写入 `~/.dsh/integrations/dsh-im/pending-sends.json`（最多 20 条、12 小时内有效），下次这个聊天收到消息时自动补投。补投同样失败会留到下一条消息，不会静默丢掉。

## 聊天命令

| 命令 | 作用 |
|---|---|
| `/help` | 列出可用命令 |
| `/status` | 通道、会话、运行状态、模型、上下文占用、累计 token、工作区、Preset、忙碌发送方式 |
| `/models` | 列出宿主的可用模型（★ 标当前） |
| `/models <序号>` 或 `/models <provider/model>` | 切换当前会话的模型 |
| `/history` | 会话总结：状态（是否在跑、已跑多久、排队几条）、模型与上下文、最近三轮完整问答（每轮带助手结论，最多 300 字）、正在跑时的本轮动作 |
| `/sessions` 或 `/s` | 列出所有会话（序号、标题、id、更新时间、是否运行） |
| `/s <序号>` 或 `/sessions <序号>` | 把这个聊天关联到列表里对应会话（立刻补标题图标）；该会话正在跑时，这一轮结束会把结果补发到聊天（期间发新消息则取消补发） |
| `/new`（`/reset` 同义） | 立刻新开一个会话并重新绑定，标题默认是「新会话」；随后 AI 自动回一句确认语（`newSessionGreeting: false` 可关） |
| `/new <标题>` | 同上，但把会话标题设成后面这段文字，例如 `/new 历史研究` → 标题「历史研究」（微信/企微渠道仍按 `titleIcon` 加 🟢/🔵 前缀） |

## 通道默认模型

两个通道可以各配一个默认模型，只对**之后新建的会话**生效（已有会话不覆盖，想换用聊天里的 `/models`）：

- `weixin.model` / `wecom.model`，支持 `"provider/model"` 字符串，或 `{ "provider": "...", "model": "...", "reasoningEffort": "..." }`；
- 配置页每个通道卡片下有「默认模型」下拉，选完点「保存模型」；
- 命令行：`node bin/cli.mjs set-model weixin deepseek/deepseek-flash`（`off` 恢复沿用 DSH 默认）。

## 安装

### 本地目录安装（`file:` 依赖）

装完重启一次 DSH：

```powershell
dsh plugin --profile desktop add "file:<插件目录>"
```

- 依赖 `@wecom/aibot-node-sdk`、`qrcode` 从当前 npm 源安装。
- 装完在「插件」页确认 `dsh-im` 已启用；改代码需要重启 DSH，改配置不需要（插件每 15 秒重读）。
- 开发时可以不走安装：把文件同步到 `<profile>\node_modules\dsh-im`（保留 node_modules），再重载插件。

### 从 GitHub 安装 / 升级（commit pin）

```powershell
dsh plugin --profile desktop add "github:jiaosenvip/dsh-im#<40 位 commit>"
```

- 用完整 40 位哈希固定版本（profile 的 `package.json` 里就是这种 pin），装完重启 DSH；升级时改 pin 后重新 `pnpm install`。
- 手工改 profile 的 `package.json` 后必须确认能正常解析：写坏它会让 DSH 启动时 `JSON.parse` 失败、直接起不来。改完用 `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" <文件>` 验一遍。

## 配置

两种方式，保存后每 15 秒内自动生效，不需要重启 DSH。

### 配置页

侧栏「消息」：微信扫码登录 + 企业微信 Bot ID/Secret 表单；两张卡片各带「默认模型」下拉（只对新建会话生效）。页面通过 `POST /plugins/dsh-im/api` 调用宿主（`state`、`weixin.qr`、`weixin.poll`、`weixin.verify`、`weixin.disable`、`wecom.save`、`wecom.disable`、`models`、`channel.model`）。

### 命令行

在插件目录运行：

```powershell
node bin/cli.mjs status                    # 查看配置（凭据脱敏）
node bin/cli.mjs login-weixin              # 扫码登录微信
node bin/cli.mjs set-wecom <botId> <secret>
node bin/cli.mjs set-model weixin deepseek/deepseek-flash
node bin/cli.mjs set-model wecom off
node bin/cli.mjs set-workspace C:\path\to\workspace
node bin/cli.mjs set-preset <preset>
node bin/cli.mjs enable weixin
node bin/cli.mjs disable wecom
```

插件安装后 `<profile>\node_modules\.bin` 下有 `dsh-im`，PATH 命中时可直接用 `dsh-im status`。

全部配置在 `~/.dsh/integrations/dsh-im/config.json`（0600）。字段说明见 [docs/DETAIL.md](docs/DETAIL.md)；配置文件损坏时会自动改名为 `config.json.corrupt-<时间戳>` 并从默认值继续。

## 代码结构

```
src/plugin.mjs            插件入口：配置、通道启停、命令分发、回复图标与补发
src/session.mjs           聊天 -> DSH 会话映射、prompt/state/投影、模型切换、会话列表
src/api.mjs               配置页接口（POST /plugins/dsh-im/api）
src/config.mjs            配置与 sessions.json 读写、模型/忙碌模式解析
src/channels/weixin.mjs   微信 iLink：扫码、长轮询、文本/文件发送
src/channels/wecom.mjs    企业微信：长连接、流式进度气泡、主动推送降级
client/client.js          浏览器侧：侧栏入口 + 配置页（含聊天命令列表）
bin/cli.mjs               命令行（status / login-weixin / set-* / enable / disable）
test/check.mjs            零依赖自检（客户端契约、命令解析、状态助手、配置与路由）
```
## 自检

```powershell
node test/check.mjs
```

插件每次真正加载都会往 `~/.dsh/integrations/dsh-im/host-events.jsonl` 追加 apply + 模型目录自检结果，用来判断宿主侧是否已换成新代码。

其中 `catalog` 记录的 `groups` 为 0 通常只是插件加载早于模型供应商注册完成，不代表失败；真正的失败会以 `catalog-error` / `catalog-retry` 出现，并带上宿主返回的错误原文。

## 已知限制

- 一个 DSH 会话只记录最后绑定它的聊天；两个聊天用 `/s` 指向同一会话时，重载后只有最后那个聊天恢复绑定。
- 入站只处理文字（语音用平台侧转写文本）；图片、文件暂不转发。出站支持文件（`/file <路径>`、回复里独占一行的 `[[file:路径]]`，或指向允许目录内真实文件的 markdown 链接 `[名字](绝对路径)`），单文件上限 50MB；行内示例、代码块与占位符不会触发发送。
- 出站文件默认只允许**工作区目录**（`config.json` 的 `cwd`）内的文件；桌面等常用归档目录可用 `extraSendDirs` 追加（绝对路径数组），例如 `"extraSendDirs": ["C:\\Users\\<用户名>\\Downloads"]`。该项只放宽「能否发送」，不会改变会话工作目录。
- 微信仅单聊；微信 token 失效（`-14`）需要重新扫码，配置页会提示「令牌已失效」。
- 企业微信群聊只在被 @ 时投递；@ 前缀按显示名剥离，显示名含空格时可能剥不干净。
- 微信按聊天串行处理：一条长任务运行期间，同一聊天的消息会排队等它结束（其他聊天不受影响）。
- 微信长轮询游标在进程内复用（换 token、断线重连不再从空开始）；DSH 重启后游标从空开始，若服务端重放历史消息，仍可能出现重复回复（待确认 iLink 语义）。
- 模型异常自动切换只覆盖「没开始处理」与「快速异常结束」；跑一半卡死仍由 `replyTimeoutMs` 占位 + 补发兜底。
- 插件热重载/重启会中断正在等待的轮次：新实例启动后按 `pending-turns.json` 接管最近 6 小时内未送达的轮次，等它在会话里跑完再补发最后一条回复（没有可补发内容时提示重发）；网关调用另加硬超时，避免切换模型时无限挂起。

## 版本记录

- **0.11.6**：去掉 `engines.dsh` 版本限制——DSH 的版本门槛会让整个插件在升级后被整块跳过（0.11.4 就是这么被 0.3.0-alpha.1 拒掉的）。现在只在 `dsh.compatibility.dshReleases` 里记录已测试的版本（目前 `0.2.3-alpha.1` ~ `0.3.0-alpha.1`），不参与加载判定，DSH 升级后无需再改范围。
- **0.11.5**：适配 DSH 0.3.0-alpha.1（`engines.dsh` 从 `^0.2.3-alpha.2` 放宽为 `>=0.2.3-alpha.2 <0.4.0-0`，`dsh.compatibility` 与 `dshReleases` 登记 0.3.0-alpha.1）；逐项核对 0.3.0-alpha.1 的破坏性变更后确认业务代码无需修改。同版本还包含两项聊天体验改进：`/history` 改为按轮次输出最近三轮完整问答（`/history 5` 可指定轮数，上限 6，并显示已跑时长、模型与上下文占用、本轮正在做的动作）；`/s` 绑定到正在运行的会话时，这一轮结束后把结果补发到聊天（期间发新消息、换绑或 `/new` 会取消补发），且 `/s` 回执不再被补发阻塞。
- **0.11.4**：可靠性修复（2026-12-09 排查）：分段发送失败时记录已发进度，微信/企微补投只发剩余部分，不再整段重发；超时占位后 pending 记录保留到真回复送达（重载可接管）；queue 模式等新一轮 turn/start 再收回复，避免接住上一轮尾巴；模型异常结束（turn-error）只切模型不重发原文；企微失败回复进 outbox 并每 60 秒巡检补投；realpath 校验失败直接拒绝发送。文件链接支持括号文件名、markdown title、%20；围栏按开启长度与列表缩进解析；Windows 路径大小写统一。企微凭据 UI 支持只换 Secret，掩码不再被当真实 Bot ID 写回；sessions.json/config.json 损坏先备份再用默认值；CLI 版本改为读取 package.json。新增 4 组回归测试。
- **0.11.3**：修复「成果只写成 markdown 链接时，微信/企微里收到一条打不开的本地路径」：新增通道侧兜底 `src/filelinks.mjs`，把指向允许目录内真实文件的 `[名字](绝对路径)` 自动转成文件消息（校验真实路径、扩展名白名单、单文件 50MB、单轮上限与去重；围栏代码块和行内代码里的示例不处理），正文里的链接替换成名字；同时清理行内残留的 `[[file:...]]` 并转成附件，用户侧不再出现 `[[]]` 标记。补 6 组回归用例。
- **0.11.2**：修复会话标题永远停在「新会话」：`/new` 写入的占位标题会让 DSH 钉住标题、跳过自动生成；现在真实用户消息后调用 `sessionTitle.refresh()` 解除钉住并重新生成，用户自己起的名字不会被覆盖，刷新后自动补渠道图标。
- **0.11.1**：适配 DSH 0.2.3-alpha.4 的模型目录迁移（`models/catalog`），保留对旧 `session/modelCatalog` 的回落；补回归用例。
- **0.11.0**：企业微信引导模式、后台任务主动推送与心跳优化。
