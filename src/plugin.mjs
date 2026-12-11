/**
 * dsh-im 的 Host 入口：微信与企业微信两条通道、斜杠命令、标题渠道图标、
 * 模型异常自动切换，以及超时占位后的补发。
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { channelOf, chatIdOf, dataDir, dsBusyEnter, loadConfig, loadSessions, mutateConfig, parseModelSpec, recordSession } from './config.mjs'
import { extractFileMarkers, extractLooseFileMarkers } from './filemarks.mjs'
import { extractFileLinks } from './filelinks.mjs'
import { COMMANDS, installApi } from './api.mjs'
import { createHarness } from './session.mjs'
import * as weixin from './channels/weixin.mjs'
import { splitUtf8, start as startWecom } from './channels/wecom.mjs'
import { insidePath } from './paths.mjs'

export const name = 'dsh-im'
export const inject = ['typertGateway', 'connection']

const RECONCILE_MS = 15_000
const HOST_EVENTS_MAX_BYTES = 4 * 1024 * 1024
const OUTBOX_MAX = 20
// 微信 -2 是限流 / 主动消息配额拒绝；退避后仍失败就落盘，等下一次入站消息补投。
const WEIXIN_RETRY_DELAYS = [2_000, 8_000]
const LABEL = { weixin: '微信', wecom: '企业微信' }
const ICON = { weixin: '🟢', wecom: '🔵' }
const BUSY = { queue: '排队', steer: '插话' }

// /new 之后发给模型的系统提示：让 AI 主动说一句，同时把会话从 DSH 眼里的
// 「空白会话」变成真正跑过轮次的会话，避免它被电脑端「新建会话」复用。
const GREETING_PROMPT = '（系统自动消息，不是用户输入：微信用户刚通过 /new 新建了当前会话。请用一句简短的中文确认新会话已就绪，并邀请用户直接说需求；不要调用工具，不要输出标题或多余内容。）'

const HELP = ['可用命令：', ...COMMANDS.map((item) => item.cmd.padEnd(22) + item.desc), '', '直接发文字则交给 DSH agent 处理。'].join('\n')

/** 给会话标题加渠道图标前缀；已有图标或没有标题时返回 undefined。 */
export function titleWithIcon(channel, title) {
  const icon = ICON[channel]
  const text = String(title ?? '').trim()
  if (!icon || !text || text.startsWith('🟢') || text.startsWith('🔵')) return undefined
  return (icon + ' ' + text).slice(0, 200)
}

// /new 标题里不允许出现换行等控制字符：标题是单行文本，换行会把宿主侧展示搞乱。
const TITLE_MAX = 80

/** /new 后面的参数就是标题：压成一行、去掉控制字符，超长截断。 */
export function newSessionTitleArg(args) {
  const flat = String(args ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!flat) return ''
  return flat.length > TITLE_MAX ? flat.slice(0, TITLE_MAX - 1) + '…' : flat
}

/** /new 创建的会话标题：没带标题时写「新会话」，带了就用它；按配置决定是否带渠道图标。 */
export function newSessionTitle(channel, titleIcon, args) {
  const title = newSessionTitleArg(args) || '新会话'
  if (titleIcon === false) return title
  return titleWithIcon(channel, title) ?? title
}

export function parseCommand(text) {
  const matched = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(String(text ?? '').trim())
  if (!matched) return null
  return { name: matched[1].toLowerCase(), args: (matched[2] ?? '').trim() }
}

/** 从一条会话事件里取纯文本（user/message 与 assistant/message）。 */
export function eventText(event) {
  const data = event?.data ?? {}
  const content = event?.type === 'assistant/message' ? data.message?.content : data.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
    .trim()
}

/** 从会话事件里挑出「本轮开始之后」最后一条助手回复；重载接管与补发用。 */
export function pickRecoveredReply(records, since) {
  const cutoff = Number(since) || 0
  const texts = (Array.isArray(records) ? records : [])
    .filter((record) => record?.event?.type === 'assistant/message' && (Number(record.event.time) || 0) > cutoff)
    .map((record) => eventText(record.event))
    .filter(Boolean)
  return texts.pop() ?? ''
}

/** 压成一行，超出长度截断。 */
export function oneLine(text, max = 120) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

/**
 * 绑定到正在运行的会话后接续这一轮；返回 { late, cancel } 或 null（当时没在跑）。
 * late 必须包在对象里返回：async 函数直接 return promise 会被调用方的 await 展开，
 * /s 的回执就会一直压到这一轮跑完才发（2026-12-11 实测：/s 1 十多分钟没回执）。
 */
export async function startFollowTurn(im, chatKey, sessionId, trace = () => {}) {
  const current = await im.state(sessionId).catch(() => undefined)
  if (!current || current.running !== true) return null
  const token = { cancelled: false }
  const late = im.watchCurrentTurn(sessionId, {
    isCancelled: () => token.cancelled || im.status(chatKey)?.sessionId !== sessionId,
  }).then((result) => {
    const reason = String(result?.reason ?? '')
    const text = String(result?.text ?? '').trim()
    trace({ event: 'follow-turn', chat: chatKey, sessionId, reason, chars: text.length })
    if (token.cancelled) return ''
    if (reason === 'ended' && text) return text
    if (reason === 'ended-empty') return '（这一轮已结束，没有新的文字回复）'
    if (reason === 'timeout') return '（这一轮超过 12 小时还没结束，可以发 /history 看进度）'
    return ''
  })
  return { late, cancel: () => { token.cancelled = true } }
}

const PENDING_TURNS_MAX = 20
const pendingTurnsFile = () => join(dataDir(), 'pending-turns.json')

/**
 * 正在等回复的聊天：插件热重载会把内存里的等待者一并丢掉，
 * 落盘后新实例启动时接手续发，避免用户那边永远等不到回复。
 */
export function loadPendingTurns() {
  try {
    const parsed = JSON.parse(readFileSync(pendingTurnsFile(), 'utf8'))
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.chatKey === 'string' && Number.isFinite(Date.parse(item.at ?? '')))
      : []
  } catch { return [] }
}

export function savePendingTurns(list) {
  try {
    mkdirSync(dataDir(), { recursive: true })
    const temp = pendingTurnsFile() + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
    writeFileSync(temp, JSON.stringify(list.slice(-PENDING_TURNS_MAX)), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, pendingTurnsFile())
  } catch { /* 落盘失败不影响主流程 */ }
}

/**
 * 记录一条待接管轮次，返回本轮令牌。
 * 同聊天并发（busy 时插话 / queue 排队）时，先完成的一轮不能清掉后一轮的记录：
 * clearPendingTurn 只有拿到同一令牌才删。
 */
export function markPendingTurn(entry) {
  if (!entry?.chatKey) return ''
  const token = String(entry.token ?? (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)))
  const list = loadPendingTurns().filter((item) => item.chatKey !== entry.chatKey)
  list.push({ chatKey: entry.chatKey, channel: entry.channel, at: new Date().toISOString(), token })
  savePendingTurns(list)
  return token
}

/** 不带 token 时清掉该聊天的全部记录（失效清理）；带 token 只清匹配的那一条。 */
export function clearPendingTurn(chatKey, token) {
  const list = loadPendingTurns()
  const next = list.filter((item) => {
    if (item.chatKey !== chatKey) return true
    if (token === undefined) return false
    // 旧格式（无 token）视为同一条记录，一并清掉，避免永久残留。
    return item.token !== undefined && item.token !== token
  })
  if (next.length !== list.length) savePendingTurns(next)
}

function timeLabel(ms) {
  if (typeof ms !== 'number') return ''
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/** 保留换行的截断：助手回复里的列表/标题别被压成一坨。 */
export function clipText(text, max = 300) {
  const flat = String(text ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (flat.length <= max) return flat
  return flat.slice(0, Math.max(0, max - 1)) + '…'
}

/** 秒数说成人话：45 秒 / 3 分 20 秒 / 1 小时 5 分。 */
export function humanDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  if (total < 60) return total + ' 秒'
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return minutes + ' 分 ' + (total % 60) + ' 秒'
  return Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分'
}

function clockLabel(ms) {
  if (typeof ms !== 'number') return ''
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
}

/**
 * /history 的总结视图：按「一轮用户消息 + 这一轮的助手结论」配对，给最近三轮的完整问答，
 * 正在跑的轮次再补上已跑时长和刚做过的动作。只做本地摘要，不调模型，稳定不花钱。
 */
export function historySummary({ title, running = false, queued = 0, messages = [], model, percent, actions = [], maxTurns = 3, now = Date.now() }) {
  const lines = []
  if (title) lines.push('会话：' + title)
  // 一条用户消息开一轮，后面跟着的助手消息都算这一轮的过程/结论。
  const rounds = []
  for (const message of messages) {
    if (message.role === '我') rounds.push({ ask: message, replies: [] })
    else if (rounds.length) rounds[rounds.length - 1].replies.push(message)
  }
  const lastTurn = rounds[rounds.length - 1]
  let elapsed = ''
  if (running && typeof lastTurn?.ask?.time === 'number') {
    elapsed = ' · 已跑 ' + humanDuration((now - lastTurn.ask.time) / 1000)
  }
  lines.push('状态：' + (running ? '进行中' + (queued > 0 ? ' · 排队 ' + queued + ' 条' : '') : '空闲') + elapsed)
  if (model) lines.push('模型：' + model + (typeof percent === 'number' ? ' · 上下文 ' + percent + '%' : ''))
  if (!messages.length) {
    lines.push('消息：还没有对话记录')
    return lines.join('\n')
  }
  const mine = messages.filter((message) => message.role === '我').length
  const assistant = messages.filter((message) => message.role === '助手').length
  const lastTime = messages[messages.length - 1]?.time
  lines.push('消息：最近 ' + messages.length + ' 条（我 ' + mine + ' / 助手 ' + assistant + '）' + (typeof lastTime === 'number' ? ' · 最后活动 ' + clockLabel(lastTime) : ''))
  // 本轮刚做过的动作（只有本次插件运行期间收集得到，重载后为空）。
  const recentActions = actions.slice(-4).filter(Boolean)
  if (running && recentActions.length) {
    lines.push('', '本轮正在做：')
    for (const action of recentActions) lines.push('  · ' + clipText(action, 100))
  }
  const limit = Math.max(1, Math.min(6, Number(maxTurns) || 3))
  const recent = rounds.slice(-limit)
  if (recent.length) {
    lines.push('', '最近 ' + recent.length + ' 轮：')
    recent.forEach((turn, index) => {
      const at = clockLabel(turn.ask.time)
      lines.push((index + 1) + ') ' + (at ? at + ' ' : '') + '你：' + clipText(turn.ask.text, 80))
      const reply = turn.replies[turn.replies.length - 1]
      if (reply) lines.push('   助手：' + clipText(reply.text, 300))
      else if (running && turn === lastTurn) lines.push('   （还在跑，没有回复）')
    })
  }
  if (running) lines.push('', '进度：正在执行，结束后会自动把结果发过来。')
  return lines.join('\n')
}

export function formatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(1) + 'M'
  if (value >= 1000) return (value / 1000).toFixed(1) + 'k'
  return String(Math.round(value))
}

/** 上下文占用百分比（0-100，一位小数），拿不到返回 undefined。 */
export function contextPercent(pressure) {
  const used = pressure?.pressureTokens ?? pressure?.projectedTokens
  const window = pressure?.contextWindow
  if (typeof used !== 'number' || typeof window !== 'number' || window <= 0) return undefined
  return Math.min(100, Math.round((used / window) * 1000) / 10)
}

export function applyChannelIcon(channel, text, enabled) {
  if (!enabled) return text
  const icon = ICON[channel]
  return icon ? icon + ' ' + text : text
}

function projectionValues(value) {
  return value && typeof value === 'object' ? (value.values ?? {}) : {}
}

function describeModel(selection) {
  if (!selection) return '未知（该会话还没跑过模型步）'
  const effort = selection.reasoningEffort ? '（思考强度 ' + selection.reasoningEffort + '）' : ''
  return selection.provider + '/' + selection.model + effort
}

export function apply(ctx) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-im') : (ctx.logger ?? console)
  /** 诊断事件；文件超过 4MB 整份换掉，只保留最近一段。 */
  const trace = (entry) => {
    try {
      mkdirSync(dataDir(), { recursive: true })
      const file = join(dataDir(), 'host-events.jsonl')
      try { if (statSync(file).size > HOST_EVENTS_MAX_BYTES) unlinkSync(file) } catch { /* 首次写入或文件不可读 */ }
      appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
    } catch { /* 诊断写入失败不影响主流程 */ }
  }
  trace({ event: 'apply' })

  /**
   * 所有「起个后台任务就不管了」的地方都走这里。
   * 裸的 `void asyncFn()` 一旦 reject 就是 unhandledRejection，
   * Node 默认把未处理的 rejection 当成致命错误，直接终止宿主进程。
   */
  const spawn = (label, fn) => {
    const task = Promise.resolve()
      .then(fn)
      .catch((error) => {
        const message = String(error?.message ?? error).slice(0, 300)
        logger.error?.('[dsh-im] ' + label + ' 失败：' + message)
        trace({ event: 'background-error', label, message })
      })
    return task
  }

  const controller = new AbortController()
  if (typeof ctx.effect === 'function') ctx.effect(() => () => controller.abort())

  // 企微连接状态：由通道的 wecom-connected / wecom-error 事件维护，配置页 state() 轮询读取。
  // 企微没有扫码授权，凭据是否有效只能看连接结果，所以这个状态必须让 UI 看得见。
  let wecomStatus = { connected: false, error: '', at: 0 }
  let current = { weixin: null, wecom: null, weixinLoop: null }
  // 微信长轮询游标由插件持有：换 token / 断线重连复用同一游标，避免服务端重放已处理消息。
  const weixinState = { cursor: '' }
  let snapshot = {}
  let harness
  // 本实例正在正常处理的聊天：防止「未送达回复巡检」把进行中的轮次当成重载遗留去补发（会重复回复）。
  // chatKey -> 并发在途数：同聊天两条消息并行时，先结束的一条不能把另一条从集合里删掉。
  const inFlightChats = new Map()

  installApi(ctx, {
    logger,
    onChange: () => { spawn('配置热更新', () => reconcile()) },
    getCatalog: async () => getHarness().modelCatalog(),
    isTokenInvalid: () => current.weixinTokenInvalid === true,
    getWecomStatus: () => ({ ...wecomStatus }),
    saveChannelModel: async (channel, model) => {
      if (channel !== 'weixin' && channel !== 'wecom') throw new Error('channel 只能是 weixin 或 wecom')
      // 走串行化的读-改-写：和配置页的其它保存动作同时发生时，不会各自拿旧快照互相覆盖。
      const config = await mutateConfig((current) => ({
        ...current,
        [channel]: { ...(current[channel] ?? {}), ...(model ? { model: String(model) } : { model: undefined }) },
      }))
      snapshot = config
      return { channel, model: model ? String(model) : '' }
    },
  })

  const workspaceRegistry = () => ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
  const resolveWorkspaceId = async (cwd) => {
    const registry = workspaceRegistry()
    if (!registry || typeof registry.resolveByPath !== 'function' || !cwd) return undefined
    try {
      const existing = await registry.resolveByPath(cwd)
      if (existing) return existing.id
      // 目录还没登记成工作区时建一个，让 IM 会话和界面新建的会话一样被归组。
      const created = await registry.create(cwd)
      return created?.id
    } catch (error) {
      logger.warn?.('[dsh-im] 解析工作区失败：' + (error?.message ?? error))
      return undefined
    }
  }

  /** 通道默认模型（新建会话时套用）。 */
  const resolveChannelModel = async (chatKey) => parseModelSpec(snapshot?.[channelOf(chatKey)]?.model)
  /** 跟随 DSH 的 busyEnter 设置；config.busyMode 可强制 queue / steer。 */
  const resolvePromptMode = () => {
    const mode = snapshot.busyMode ?? 'follow'
    return mode === 'queue' || mode === 'steer' ? mode : dsBusyEnter()
  }

  /** 从 sessions.json 还原每个聊天最近一次绑定的会话。 */
  const restoredBindings = () => {
    const latest = new Map()
    for (const [sessionId, entry] of Object.entries(loadSessions())) {
      if (!sessionId || !entry?.chat) continue
      const at = Date.parse(entry.at ?? '') || 0
      const previous = latest.get(entry.chat)
      if (!previous || at > previous.at) latest.set(entry.chat, { sessionId, at })
    }
    return Object.fromEntries([...latest].map(([chat, value]) => [chat, {
      sessionId: value.sessionId,
      at: new Date(value.at || Date.now()).toISOString(),
    }]))
  }

  /**
   * 主动轮（无等待者，例如后台任务完成/失败通知触发的 turn）的最终回复：
   * 直接推到绑定聊天，不依赖用户先发消息。
   */
  const pushActiveReply = (chatKey, text) => {
    const channel = channelOf(chatKey)
    const chatId = chatIdOf(chatKey)
    const body = String(text ?? '').trim()
    if (!body) return
    if (channel === 'weixin') {
      const config = snapshot?.weixin
      if (!config?.token) return
      void sendWeixinText({ token: config.token, baseUrl: config.baseUrl, to: chatId, text: body })
        .then(() => trace({ event: 'weixin-active-push', chat: chatKey, chars: body.length }))
        .catch((error) => {
          trace({ event: 'weixin-active-push-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 200) })
          // 主动推送失败不能静默丢掉：落盘，等下一次入站消息补投。
          if (String(error?.code) !== '-14' && String(error?.code) !== '-1') pushOutbox({ channel, chatId, text: body })
        })
    } else if (channel === 'wecom') {
      const client = current.wecom?.client
      if (!client) return
      void client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: body } })
        .then(() => trace({ event: 'wecom-active-push', chat: chatKey, chars: body.length }))
        .catch((error) => trace({ event: 'wecom-active-push-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 200) }))
    }
  }

  const getHarness = () => {
    harness ??= createHarness(ctx, {
      logger,
      resolveOptions: () => ({ cwd: snapshot.cwd, agentPreset: snapshot.agentPreset }),
      resolveWorkspaceId,
      resolvePromptMode,
      onSessionCreated: (sessionId, chatKey) => recordSession(sessionId, chatKey),
      onActiveReply: pushActiveReply,
      onTitleRefreshed: ({ sessionId, title }) => {
        trace({ event: 'title-refreshed', sessionId, title })
        const chatKey = getHarness().boundChats().find((item) => item.sessionId === sessionId)?.chatKey
        if (chatKey) spawn('补会话图标', () => ensureTitlePrefix(sessionId, channelOf(chatKey)))
      },
      resolveChannelModel,
      restored: restoredBindings(),
      resolveReplyTimeout: () => Math.max(60_000, Number(snapshot.replyTimeoutMs) || 1_800_000),
      resolveFailoverStartTimeout: () => Math.max(30_000, Number(snapshot.failoverStartTimeoutMs) || 120_000),
    })
    return harness
  }

  function flattenCatalog(catalog) {
    const flat = []
    for (const group of catalog?.groups ?? []) {
      for (const model of group.models ?? []) flat.push({ provider: group.id, providerName: group.name, id: model.id, name: model.name, effort: model.reasoning?.defaultEffort })
    }
    return flat
  }

  /**
   * 故障转移：一次消息处理里最多连续切换 N 个模型；每次切换都通知当前通道。
   * 从所有供应商的模型里随机挑没试过的，不整家拉黑。
   */
  async function askWithFailover(chatKey, text, send) {
    const channel = channelOf(chatKey)
    if (snapshot.failoverEnabled === false) return getHarness().ask({ chatKey, text })
    const maxSwitches = Math.max(0, Number(snapshot.failoverMaxSwitches) || 0)
    if (maxSwitches === 0) return getHarness().ask({ chatKey, text })
    let switches = 0
    let flat = null
    let currentIndex = -1
    const tried = new Set()
    const pickNext = () => {
      if (!flat?.length) return null
      const key = (model) => model.provider + '/' + model.id
      if (currentIndex >= 0 && currentIndex < flat.length) tried.add(key(flat[currentIndex]))
      const usable = flat.filter((model) => !tried.has(key(model)))
      if (!usable.length) return null
      const next = usable[Math.floor(Math.random() * usable.length)]
      tried.add(key(next))
      currentIndex = flat.findIndex((model) => model.provider === next.provider && model.id === next.id)
      return next
    }
    const locate = async () => {
      try {
        // 目录只在第一次切换时拉：失败重试时目录通常已有值，不必再等两个 30 秒超时
        // （2026-12-01 实测：重载后这两个超时叠加把一次切换拖到 16 分钟）。
        if (!flat?.length) {
          // gateway 刚启动时 modelCatalog 可能瞬时不可用，重试一次再放弃。
          let catalog = null
          for (let attempt = 0; attempt < 2 && !catalog; attempt += 1) {
            try { catalog = await getHarness().modelCatalog() } catch { await new Promise((resolve) => setTimeout(resolve, 2000)) }
          }
          // 不能用 ??=：flattenCatalog(null) 返回 []，而 [] 是真值，
          // 启动早期目录拉失败一次就会把它钉死成空表，此后故障转移永久失效，直到重启宿主。
          const list = flattenCatalog(catalog)
          if (list.length) flat = list
        }
        if (!flat?.length) return -1
        const binding = getHarness().status(chatKey)
        const values = binding ? projectionValues(await getHarness().projections(binding.sessionId)) : {}
        const route = values.modelSelection?.next ?? values.modelSelection?.lastUsed
        if (!route) return -1
        const found = flat.findIndex((model) => model.provider === route.provider && model.id === route.model)
        return found
      } catch { return -1 }
    }
    // 消息迟迟不开新一轮时只提示一句，不动等待者：prompt 已经提交，
    // 这条消息就在会话里，重发会变成两条、并丢掉原轮次的回复。
    let slowNotified = false
    const onSlowStart = () => {
      if (slowNotified) return
      slowNotified = true
      trace({ event: 'slow-start', chat: chatKey })
      spawn('慢启动提示', () => send(applyChannelIcon(channel, '⏳ 消息已送到，但这一轮还没开始跑。继续等结果，结束后会自动回复。', snapshot.messageIcon !== false)))
    }
    while (true) {
      try {
        const result = await getHarness().ask({ chatKey, text, onSlowStart })
        return result
      } catch (error) {
        // 消息已经提交进失败的那一轮：只切模型、请用户重发，绝不能把原文再提交一遍（H10）。
        if (error?.submitted) {
          try {
            currentIndex = await locate()
            const next = flat?.length ? pickNext() : null
            if (next) {
              switches += 1
              const label = next.provider + '/' + next.id
              trace({ event: 'model-failover', chat: chatKey, from: switches, reason: String(error.message).slice(0, 80), to: label, resend: false })
              const binding = getHarness().status(chatKey)
              if (binding) {
                await Promise.race([
                  getHarness().selectModel(binding.sessionId, { provider: next.provider, model: next.id, ...(next.effort ? { reasoningEffort: next.effort } : {}) }),
                  new Promise((_, reject) => setTimeout(() => reject(new Error('切换模型 30 秒无响应')), 30_000)),
                ])
              }
              try { await send(applyChannelIcon(channel, '⚠️ 本轮被模型异常中断，已切到 ' + label + '。消息没有重发，请再发一次刚才的内容。', snapshot.messageIcon !== false)) } catch { /* 通知失败不影响收尾 */ }
              error.notified = true
            }
          } catch (switchError) {
            trace({ event: 'model-failover-switch-error', chat: chatKey, message: String(switchError).slice(0, 200) })
          }
          error.switched = switches
          throw error
        }
        if (!error?.failoverTrigger || switches >= maxSwitches) {
          // 把真实切换次数带出去，供上层文案与诊断使用。
          error.switched = switches
          throw error
        }
        // locate 返回 -1 表示「当前模型未知」：只表示没东西可排除，不是失败。
        currentIndex = await locate()
        if (!flat?.length) throw error
        const next = pickNext()
        if (!next) throw error
        switches += 1
        const label = next.provider + '/' + next.id
        const reason = String(error.message).slice(0, 80)
        trace({ event: 'model-failover', chat: chatKey, from: switches, reason, to: label })
        // 只发第一条通知：默认上限 10 次，逐条发会把微信主动消息配额打光。
        if (switches === 1) {
          try { await send(applyChannelIcon(channel, '⚠️ 模型异常（' + reason + '），自动切换到 ' + label + '（最多尝试 ' + maxSwitches + ' 个模型）…', snapshot.messageIcon !== false)) } catch { /* 通知失败不影响重试 */ }
        } else {
          trace({ event: 'model-failover-quiet', chat: chatKey, n: switches, to: label })
        }
        try {
          const binding = getHarness().status(chatKey)
          if (!binding) throw new Error('会话不存在，无法切换模型')
          await Promise.race([
            getHarness().selectModel(binding.sessionId, { provider: next.provider, model: next.id, ...(next.effort ? { reasoningEffort: next.effort } : {}) }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('切换模型 30 秒无响应')), 30_000)),
          ])
        } catch (switchError) {
          trace({ event: 'model-failover-switch-error', chat: chatKey, message: String(switchError).slice(0, 200) })
          try { await send(applyChannelIcon(channel, '⚠️ 切换模型失败：' + (switchError.message ?? switchError), snapshot.messageIcon !== false)) } catch { /* ignore */ }
          throw switchError
        }
      }
    }
  }

  /** 返回 { content, late? }：超时先发占位，late 是补发真正回复的 promise。 */
  const answer = async (chatKey, text, send) => {
    let result
    try {
      result = await askWithFailover(chatKey, text, send)
    } catch (error) {
      if (error?.failoverTrigger) {
        // 文案用真实切换次数，不是配置上限：可能一个模型都没切就提前放弃了。
        const tried = Number(error.switched) || 0
        const trigger = tried > 0
          ? '已连续尝试 ' + tried + ' 个模型都失败：' + error.message
          : '本轮处理失败：' + error.message
        try { await send(applyChannelIcon(channelOf(chatKey), '❌ ' + trigger + '，已停止自动切换。请手动处理或发 /models 选模型。', snapshot.messageIcon !== false)) } catch { /* ignore */ }
        trace({ event: 'model-failover-exhausted', chat: chatKey, tries: tried, message: trigger })
        // 已经明确通知过用户，外层不要再补一条「处理失败」造成两条重复提示。
        error.notified = true
      }
      throw error
    }
    // 忙碌时作为引导提交的消息没有独立回复：当前轮的等待者会统一发出最终结果。
    if (result.steered) return { content: '', steered: true }
    // 用户主动停止：给一句明确回执，不再自动切模型重试。
    if (result.aborted) return { content: '（已停止本轮）' }
    if (result.text) return { content: result.text }
    if (result.reason !== 'timeout') return { content: '（本轮没有可发送的内容：' + result.reason + '）' }
    const minutes = Math.max(1, Math.round((snapshot.replyTimeoutMs ?? 1_800_000) / 60_000))
    const content = '（本轮 ' + minutes + ' 分钟还没跑出结果，先占位的；真回复出来后我会补发，也可以发 /history 看进度）'
    // 轮次未知时绝不挂补发等待者：未绑定轮次的等待者会抢走这个聊天下一条消息的
    // turn/start，把本该回给新消息的内容当作补发送出去，新消息就只能等到超时。
    let late
    if (Number.isSafeInteger(result.turn)) {
      late = getHarness()
        .awaitLateReply(chatKey, { turn: result.turn })
        .then((reply) => (reply?.text ?? '').trim())
        .catch(() => '')
    } else {
      trace({ event: 'late-reply-untracked', chat: chatKey })
    }
    return { content, late }
  }

  /** 给会话标题补渠道图标；返回 applied / skipped / failed。 */
  async function ensureTitlePrefix(sessionId, channel) {
    if (!sessionId || snapshot.titleIcon === false) return 'skipped'
    try {
      const im = getHarness()
      const current = await im.title(sessionId)
      const state = im.titleState(sessionId)
      // 用户在别的界面改过名（来源 user、不是我们写的、也不是「新会话」占位）：保留原样，
      // 不抢标题，也不加图标——加图标本身会再 rename 一次，等于把用户改的名字钉死。
      if (state?.source === 'user' && current && !im.placeholderTitle(current) && current !== im.writtenTitle(sessionId)) {
        return 'skipped'
      }
      const next = titleWithIcon(channel, current)
      if (!next) return 'skipped'
      await im.rename(sessionId, next)
      im.recordTitle(sessionId, next)
      trace({ event: 'title-prefixed', sessionId, title: next })
      return 'applied'
    } catch (error) {
      logger.warn?.('[dsh-im] 标题加图标失败：' + (error?.message ?? error))
      return 'failed'
    }
  }

  /** 旧版 /new 问候留下的「（系统自动消息…」标题改回「新会话」；命中返回 true。 */
  async function fixStaleGreetingTitle(sessionId, channel) {
    try {
      const plain = String(await getHarness().title(sessionId) ?? '').replace(/^[🟢🔵]\s*/, '')
      if (!plain.startsWith('（系统自动消息')) return false
      const next = newSessionTitle(channel, snapshot.titleIcon)
      await getHarness().rename(sessionId, next)
      getHarness().recordTitle(sessionId, next)
      trace({ event: 'fix-greeting-title', sessionId, title: next })
      return true
    } catch { return false }
  }

  /** 定时把所有已绑定聊天的会话标题补齐图标。 */
  let titleSyncing = false
  async function syncBoundTitles() {
    // 网关慢时一轮同步可能超过 60 秒的调度间隔，不挡一下会并发跑好几份。
    if (titleSyncing) return
    titleSyncing = true
    try {
      for (const { chatKey, sessionId } of getHarness().boundChats()) await ensureTitlePrefix(sessionId, channelOf(chatKey))
    } finally {
      titleSyncing = false
    }
  }

  const summaryTitle = (summary) => {
    const title = summary?.projections?.values?.title
    return typeof title === 'string' && title.trim() ? title : '(无标题)'
  }

  // /s 绑定到正在运行的会话后，这一轮结束要把结果补发回聊天。
  // 用户紧接着又发消息时取消：那批结果由 ask() 自己回，避免同一段回复发两次。
  const followCancels = new Map()

  function cancelFollow(chatKey) {
    const cancel = followCancels.get(chatKey)
    if (!cancel) return
    cancel()
    followCancels.delete(chatKey)
  }

  /**
   * 绑定到正在运行的会话后接续这一轮；返回 null 表示当时不在跑。
   * 这里只 await 一次 state 查询，补发 promise 原样交给调用方当 late，绝不阻塞回执。
   */
  async function followRunningTurn(chatKey, sessionId) {
    const started = await startFollowTurn(getHarness(), chatKey, sessionId, trace)
    if (!started) return null
    followCancels.set(chatKey, started.cancel)
    started.late.finally(() => {
      if (followCancels.get(chatKey) === started.cancel) followCancels.delete(chatKey)
    }).catch(() => {})
    return started
  }

  /** /sessions：列会话；带序号时把当前聊天关联过去。 */
  async function sessionsText(chatKey, args) {
    const im = getHarness()
    const items = (await im.listSessions()).filter((item) => item.origin !== 'subagent')
    if (items.length === 0) return '宿主里还没有会话。'
    const binding = im.status(chatKey)
    const shown = items.slice(0, 30)
    if (!args) {
      const lines = ['会话（共 ' + items.length + ' 个，最近更新在前）：']
      shown.forEach((item, index) => {
        const marks = (item.running ? ' · 运行中' : '') + (binding?.sessionId === item.sessionId ? ' · 当前' : '')
        lines.push('  ' + (index + 1) + '. ' + oneLine(summaryTitle(item), 40) + marks)
        lines.push('     ' + item.sessionId + '  ' + timeLabel(item.updatedAt))
      })
      if (items.length > shown.length) lines.push('  …… 还有 ' + (items.length - shown.length) + ' 个未列出')
      lines.push('', '发送 /s <序号> 把这个聊天关联到该会话（/sessions <序号> 同义）。')
      return lines.join('\n')
    }
    const index = Number(args)
    if (!Number.isInteger(index) || index < 1 || index > shown.length) return '没有第 ' + args + ' 个会话；先发 /s 看列表。'
    const target = shown[index - 1]
    // 换绑会打断上一个会话的接续补发。
    cancelFollow(chatKey)
    await im.bind(chatKey, target.sessionId)
    const iconResult = await ensureTitlePrefix(target.sessionId, channelOf(chatKey))
    const iconNote = iconResult === 'applied'
      ? ''
      : iconResult === 'failed'
        ? '\n图标这次没加上（会话可能正在运行），后台每 60 秒会重试。'
        : '\n这个会话还没有标题，产生标题后会自动补上渠道图标。'
    const follow = await followRunningTurn(chatKey, target.sessionId)
    const followNote = follow ? '\n这一轮跑完后会把结果补发到这里；期间你发新消息会取消补发。' : ''
    return {
      content: ['已关联：' + oneLine(summaryTitle(target), 60), '会话：' + target.sessionId, '接下来的消息会发给它；/status 看模型与上下文，/history 看最近对话。' + iconNote + followNote].join('\n'),
      ...(follow ? { late: follow.late } : {}),
    }
  }

  /** /history [轮数]：按轮次总结会话；正在跑的轮次带已跑时长和刚做过的动作。 */
  async function historyText(chatKey, args) {
    const im = getHarness()
    const binding = im.status(chatKey)
    if (!binding) return '这个聊天还没有绑定会话；先发一条普通消息，或用 /s <序号> 选一个已有会话。'
    const requested = Number(args)
    const maxTurns = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 6) : 3
    // 标题/模型/上下文都在 projections 里，一次取回，不要为标题再打一次网关。
    const [state, projections] = await Promise.all([
      im.state(binding.sessionId),
      im.projections(binding.sessionId).catch(() => undefined),
    ])
    const queued = Array.isArray(state?.queue) ? state.queue.length : 0
    let page
    try {
      // 一轮里夹着很多工具步骤，40 条常常只够一轮；给到 120 条，最近三轮才配得齐。
      page = await im.history(binding.sessionId, { maxMessages: 120 })
    } catch (error) {
      return '读取会话失败：' + (error?.message ?? error)
    }
    const messages = (page?.records ?? [])
      .map((record) => record?.event)
      .filter((event) => event && (event.type === 'user/message' || event.type === 'assistant/message'))
      .map((event) => ({
        role: event.type === 'assistant/message' ? '助手' : event.data?.source?.kind === 'user' ? '我' : '',
        text: eventText(event),
        time: event.time,
      }))
      .filter((message) => message.role && message.text)
    const values = projectionValues(projections)
    const title = typeof values.title === 'string' && values.title.trim() ? values.title : undefined
    return historySummary({
      title,
      running: state?.running === true,
      queued,
      messages,
      model: describeModel(values.modelSelection?.next ?? values.modelSelection?.lastUsed),
      percent: contextPercent(values.contextPressure),
      actions: state?.running === true ? im.progressOf(binding.sessionId) : [],
      maxTurns,
    })
  }

  async function statusText(chatKey) {
    const channel = channelOf(chatKey)
    const im = getHarness()
    const binding = im.status(chatKey)
    const lines = ['通道：' + (LABEL[channel] ?? channel)]
    if (!binding) {
      lines.push('会话：尚未开始（下一条消息会自动创建）')
    } else {
      // 恢复出来的绑定时间可能被写脏（历史数据里出现过非法值），
      // 直接 toLocaleString 会渲染成「Invalid Date」。
      const stamp = Number(binding.createdAt)
      const at = Number.isFinite(stamp) && stamp > 0 ? new Date(stamp).toLocaleString('zh-CN') : '时间未知'
      lines.push('会话：' + binding.sessionId + '（' + at + ' 创建）')
      const [state, projections] = await Promise.all([im.state(binding.sessionId), im.projections(binding.sessionId)])
      const queued = Array.isArray(state?.queue) ? state.queue.length : 0
      lines.push(state === undefined
        ? '运行：未知（会话可能已被删除或归档）'
        : '运行：' + (state.running === true ? '进行中' + (queued > 0 ? ' · 排队 ' + queued + ' 条' : '') : '空闲'))
      const values = projectionValues(projections)
      lines.push('模型：' + describeModel(values.modelSelection?.next ?? values.modelSelection?.lastUsed))
      const percent = contextPercent(values.contextPressure)
      lines.push(percent === undefined
        ? '上下文：未知（还没跑过模型步）'
        : '上下文：' + percent + '%（' + formatTokens(values.contextPressure?.pressureTokens ?? values.contextPressure?.projectedTokens) + ' / ' + formatTokens(values.contextPressure?.contextWindow) + '）')
      const usage = values.tokenUsage?.totals ?? values.tokenUsage
      if (usage) lines.push('累计：输入 ' + formatTokens(usage.uncachedInputTokens) + ' · 输出 ' + formatTokens(usage.outputTokens) + ' · 缓存读 ' + formatTokens(usage.cacheReadTokens))
    }
    lines.push('工作区：' + (snapshot.cwd ?? '（未设置）'))
    lines.push('Preset：' + (snapshot.agentPreset ?? '默认'))
    const channelModel = parseModelSpec(snapshot?.[channel]?.model)
    lines.push('通道默认模型：' + (channelModel ? channelModel.provider + '/' + channelModel.model : '未设置（沿用 DSH 默认）'))
    const busy = resolvePromptMode()
    lines.push('忙碌时发送：' + (BUSY[busy] ?? busy) + ((snapshot.busyMode ?? 'follow') === 'follow' ? '（跟随 DSH 设置）' : '（插件配置指定）'))
    lines.push('回复超时：' + Math.round((snapshot.replyTimeoutMs ?? 1_800_000) / 1000) + ' 秒')
    return lines.join('\n')
  }

  async function modelsText(chatKey, args) {
    const im = getHarness()
    const catalog = await im.modelCatalog()
    const flat = flattenCatalog(catalog)
    const binding = im.status(chatKey)
    const current = binding ? (projectionValues(await im.projections(binding.sessionId)).modelSelection ?? undefined) : undefined
    const currentRoute = current?.next ?? current?.lastUsed
    if (!args) {
      if (flat.length === 0) return '宿主没有可用模型（模型目录为空）。'
      const lines = ['可用模型（★ 当前会话）：']
      flat.forEach((item, index) => {
        const star = currentRoute && currentRoute.provider === item.provider && currentRoute.model === item.id ? ' ★' : ''
        lines.push('  ' + (index + 1) + '. ' + item.provider + '/' + item.id + ' — ' + item.name + star)
      })
      for (const failure of catalog?.failures ?? []) lines.push('  ! ' + (failure.name || failure.id) + '：' + failure.message)
      lines.push('', '发送 /models <序号> 或 /models <provider/model> 切换。')
      return lines.join('\n')
    }
    if (!binding) return '这个聊天还没有会话：先发一条普通消息，再用 /models 切换模型。'
    let picked
    if (/^\d+$/.test(args)) {
      picked = flat[Number(args) - 1]
      if (!picked) return '没有第 ' + args + ' 个模型；先发 /models 看列表。'
    } else {
      const wanted = args.includes('/') ? args.split('/').slice(-2).join('/') : args
      picked = flat.find((item) => item.provider + '/' + item.id === wanted) ?? flat.find((item) => item.id === wanted)
      if (!picked) return '没有找到模型：' + args + '；先发 /models 看列表。'
    }
    const selected = await im.selectModel(binding.sessionId, {
      provider: picked.provider,
      model: picked.id,
      ...(picked.effort ? { reasoningEffort: picked.effort } : {}),
    })
    const applied = selected?.selected ?? { provider: picked.provider, model: picked.id }
    return '已切换模型：' + applied.provider + '/' + applied.model + (applied.reasoningEffort ? '（思考强度 ' + applied.reasoningEffort + '）' : '') + '\n下一条消息生效。'
  }

  async function runCommand(chatKey, command) {
    if (command.name === 'help') return HELP
    if (command.name === 'status') return statusText(chatKey)
    if (command.name === 'models') return modelsText(chatKey, command.args)
    if (command.name === 'sessions' || command.name === 's') return sessionsText(chatKey, command.args)
    if (command.name === 'history') return historyText(chatKey, command.args)
    if (command.name === 'new' || command.name === 'reset') {
      cancelFollow(chatKey)
      const binding = await getHarness().newSession(chatKey)
      // 自动标题会被问候消息带成「（系统自动消息…」这类别扭文本，所以先写「新会话」占位。
      // 这是用户来源的 rename，DSH 会钉住标题；真实用户消息到达后 session.mjs 会调用
      // sessionTitle.refresh() 解除钉住、用真实对话重新生成。/new 带参数的标题是用户
      // 自己起的名字，标记成 userNamed，永远不会被自动标题覆盖。
      const fixedTitle = newSessionTitle(channelOf(chatKey), snapshot.titleIcon, command.args)
      const userNamed = newSessionTitleArg(command.args) !== ''
      try {
        await getHarness().rename(binding.sessionId, fixedTitle)
        getHarness().recordTitle(binding.sessionId, fixedTitle, { userNamed })
        trace({ event: 'new-session-title', chat: chatKey, sessionId: binding.sessionId, title: fixedTitle })
      } catch (error) {
        trace({ event: 'new-session-title-error', chat: chatKey, sessionId: binding.sessionId, message: String(error?.message ?? error).slice(0, 200) })
      }
      const lines = ['已新开会话：' + binding.sessionId, '工作区：' + (snapshot.cwd ?? '（未设置）'), '下一条消息直接发给它。']
      if (snapshot.newSessionGreeting === false) return { content: lines.join('\n') }
      // 问候走 late 补发：先让「已新开会话」立刻送达，AI 那句慢一点也不挡命令本身。
      const greeting = getHarness().greet(chatKey, GREETING_PROMPT).then((result) => {
        const text = String(result?.text ?? '').trim()
        // 连续 /new 时旧问候可能迟到：绑定已经换了就丢掉，别把旧会话的回复发到新会话里。
        const current = getHarness().status(chatKey)?.sessionId
        if (current !== binding.sessionId) {
          trace({ event: 'new-session-greeting-stale', chat: chatKey, sessionId: binding.sessionId, current })
          return ''
        }
        if (text) {
          trace({ event: 'new-session-greeted', chat: chatKey, sessionId: binding.sessionId, chars: text.length })
          return text
        }
        trace({ event: 'new-session-greeting-empty', chat: chatKey, sessionId: binding.sessionId, reason: String(result?.reason ?? '') })
        return ''
      })
      return { content: lines.join('\n'), late: greeting }
    }
    return '未识别的命令：/' + command.name + '\n\n' + HELP
  }

  /** 允许发送文件的根目录：工作区 + 配置里的额外放行目录。 */
  function sendRoots() {
    const root = resolve(snapshot.cwd ?? process.cwd())
    const extra = (Array.isArray(snapshot.extraSendDirs) ? snapshot.extraSendDirs : [])
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => resolve(item.trim()))
    return [root, ...extra]
  }

  /**
   * /file <路径>：把工作区内的文件通过当前通道发出去。
   * options.quiet = true 时只记日志、不往聊天里发提示（自动附件用），
   * 避免「模型写错路径」这类小事在用户那边变成一条报错消息。
   */
  /**
   * 发送一个本地文件；返回是否真的发出去（自动附件用它决定要不要提示失败）。
   * quiet = true 时只记日志、不往聊天里发提示（自动附件用）。
   */
  async function sendLocalFile(chatKey, args, sendFile, send, options = {}) {
    const channel = channelOf(chatKey)
    const icon = (value) => applyChannelIcon(channel, value, snapshot.messageIcon !== false)
    const quiet = options.quiet === true
    const notify = async (text) => { if (!quiet) await send(icon(text)) }
    if (!args) {
      await notify('用法：/file <相对或绝对路径>\n例如：/file 今日新闻简报_2026-11-26.md')
      return false
    }
    if (typeof sendFile !== 'function') {
      await notify('当前通道不支持发送文件。')
      return false
    }
    try {
      const root = resolve(snapshot.cwd ?? process.cwd())
      const filePath = resolve(root, args)
      // 目标必须落在工作区（或配置允许的额外目录）内：
      // resolve 会折叠 ../，../../ 能跳出去。
      // 工作区之外的常用归档目录（桌面等）常常是成果文件真正的落点，
      // 只认工作区会让这些文件发不出去，因此在配置里额外放行若干目录。
      const allowedRoots = sendRoots()
      if (!allowedRoots.some((base) => insidePath(base, filePath))) {
        trace({ event: 'file-blocked', chat: chatKey, target: String(args).slice(0, 200) })
        await notify('只能发送工作区内的文件。')
        return false
      }
      const info = await stat(filePath)
      // resolve 只做字符串折叠，挡不住工作区里指向外部的符号链接/junction：
      // 拿真实路径再比一次，否则 /file link/.ssh/id_rsa 能读到工作区外的私钥。
      try {
        const realFile = await realpath(filePath)
        const realAllowed = await Promise.all(allowedRoots.map((base) => realpath(base).catch(() => base)))
        if (!realAllowed.some((base) => insidePath(base, realFile))) {
          trace({ event: 'file-blocked-link', chat: chatKey, target: String(args).slice(0, 200) })
          await notify('这个文件通过链接指向了工作区外，不能发送。')
          return false
        }
      } catch (error) {
        // 校验不了就不放行：以前这里静默跳过，等于把「无法校验」当成「校验通过」。
        trace({ event: 'file-blocked-realpath', chat: chatKey, target: String(args).slice(0, 200), message: String(error?.message ?? error).slice(0, 200) })
        await notify('无法解析文件真实路径，已拒绝发送：' + (error?.message ?? error))
        return false
      }
      if (!info.isFile()) {
        await notify('不是文件：' + args)
        return false
      }
      if (info.size > 50 * 1024 * 1024) {
        await notify('文件超过 50MB（企微上传上限约 50MB），先压缩一下。')
        return false
      }
      const sent = await sendFile(filePath)
      const size = sent.bytes > 1024 * 1024 ? (sent.bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(sent.bytes / 1024)) + ' KB'
      trace({ event: 'file-sent', chat: chatKey, name: sent.filename, bytes: sent.bytes })
      await notify('已发送：' + sent.filename + '（' + size + '）')
      return true
    } catch (error) {
      trace({ event: 'file-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 300) })
      await notify('发送文件失败：' + (error?.message ?? error))
      return false
    }
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const pendingRestartFile = () => join(dataDir(), 'pending-restart.json')

  const outboxFile = () => join(dataDir(), 'pending-sends.json')
  /** 未被微信接收的回复：通道恢复（下一次收到消息）后补投，避免 -2 时整条回复消失。 */
  const loadOutbox = () => {
    try {
      const parsed = JSON.parse(readFileSync(outboxFile(), 'utf8'))
      return Array.isArray(parsed) ? parsed.filter((item) => item && item.channel && item.chatId && item.text) : []
    } catch { return [] }
  }
  const saveOutbox = (list) => {
    try {
      mkdirSync(dataDir(), { recursive: true })
      const temp = outboxFile() + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
      writeFileSync(temp, JSON.stringify(list), { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, outboxFile())
    } catch { /* 落盘失败不影响主流程 */ }
  }
  const pushOutbox = (entry) => {
    const text = String(entry?.text ?? '')
    if (!entry?.channel || !entry?.chatId || !text) return
    // offset：分片中途失败时已经发出去多少字符，补投只发剩下的部分，避免整段重发。
    const offset = Math.max(0, Number(entry?.offset) || 0)
    // 同通道同聊天同内容只留一条：重试成功前的失败记录不会在补投时发两遍。
    const list = loadOutbox().filter((item) => !(item.channel === entry.channel && String(item.chatId) === String(entry.chatId) && item.text === text))
    list.push({ channel: entry.channel, chatId: String(entry.chatId), text, offset, at: new Date().toISOString() })
    saveOutbox(list.slice(-OUTBOX_MAX))
    trace({ event: 'reply-outbox', channel: entry.channel, chat: entry.chatId, chars: text.length, offset })
  }
  let flushingOutbox = false
  /**
   * 补投 outbox：微信与企微都走这里；一条失败只保留它自己，不阻塞其它聊天。
   * 补投窗口与超时补发一致：超过 12 小时的旧回复不再补投。
   */
  async function flushOutbox() {
    if (flushingOutbox) return
    const list = loadOutbox()
    if (!list.length) return
    flushingOutbox = true
    const keep = []
    const expiredBefore = Date.now() - 12 * 60 * 60 * 1000
    try {
      for (const item of list) {
        if ((Date.parse(item.at ?? '') || 0) < expiredBefore) {
          trace({ event: 'outbox-expired', channel: item.channel, chat: item.chatId })
          continue
        }
        const rest = String(item.text ?? '').slice(Math.max(0, Number(item.offset) || 0))
        if (!rest.trim()) continue
        try {
          if (item.channel === 'weixin') {
            const config = snapshot?.weixin
            if (!config?.token) { keep.push(item); continue }
            await weixin.send({ token: config.token, baseUrl: config.baseUrl, to: item.chatId, text: rest })
          } else if (item.channel === 'wecom') {
            const client = current.wecom?.client
            if (!client) { keep.push(item); continue }
            for (const chunk of splitUtf8(rest)) {
              await withTimeout(client.sendMessage(item.chatId, { msgtype: 'markdown', markdown: { content: chunk } }), 15_000, '企微发送超时')
            }
          } else {
            continue
          }
          trace({ event: 'outbox-sent', channel: item.channel, chat: item.chatId, chars: rest.length })
        } catch (error) {
          keep.push(item)
          trace({ event: 'outbox-failed', channel: item.channel, chat: item.chatId, message: String(error?.message ?? error).slice(0, 200) })
        }
      }
    } finally {
      flushingOutbox = false
    }
    if (keep.length !== list.length) saveOutbox(keep)
  }
  /**
   * 微信文本发送：context_token 会随长任务过期，第一次被拒后去掉它再发一次主动消息；
   * -2（限流 / 配额）按 2s、8s 退避。仍然失败就抛给上层落盘补投。
   */
  async function sendWeixinText({ token, baseUrl, to, contextToken, text }) {
    let lastError = null
    for (let attempt = 0; attempt <= WEIXIN_RETRY_DELAYS.length; attempt += 1) {
      const useToken = attempt === 0 ? contextToken : undefined
      try {
        await weixin.send({ token, baseUrl, to, text, ...(useToken ? { contextToken: useToken } : {}) })
        if (attempt > 0) trace({ event: 'weixin-send-recovered', attempt: attempt + 1, droppedContextToken: Boolean(contextToken) })
        return
      } catch (error) {
        lastError = error
        if (String(error?.code) !== '-2' || attempt === WEIXIN_RETRY_DELAYS.length) break
        trace({ event: 'weixin-send-retry', attempt: attempt + 1, code: '-2', message: String(error?.message ?? error).slice(0, 160) })
        await sleep(WEIXIN_RETRY_DELAYS[attempt])
      }
    }
    throw lastError
  }

  /** 给一次发送加超时，通道没连上时不至于无限等。 */
  async function withTimeout(promise, ms, message) {
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
    try { return await Promise.race([promise, timeout]) } finally { clearTimeout(timer) }
  }

  /** 重启成功后的回报：新宿主启动时按上次记录的通道和聊天补发一条。 */
  async function notifyRestartResult() {
    const file = pendingRestartFile()
    let pending
    try { pending = JSON.parse(readFileSync(file, 'utf8')) } catch { return }
    const age = Date.now() - Number(pending?.at)
    // 只认最近 10 分钟内的重启；更早的是残留，别在很久以后突然补一条。
    if (!pending?.channel || !pending?.chatId || !Number.isFinite(age) || age < 0 || age > 10 * 60_000) {
      try { unlinkSync(file) } catch { /* 文件可能已被清理 */ }
      return
    }
    const text = '✅ DSH 已重启完成（' + Math.max(1, Math.round(age / 1000)) + ' 秒前提交的重启）。我回来了，直接发消息即可。'
    let sent = false
    let lastError = ''
    // 机器人连上（企微）或配置就绪（微信）需要几秒，重试到成功或约 40 秒。
    for (let attempt = 1; attempt <= 20 && !sent; attempt += 1) {
      try {
        if (pending.channel === 'wecom') {
          const client = current.wecom?.client
          if (!client) { await sleep(1500); continue }
          await withTimeout(client.sendMessage(pending.chatId, { msgtype: 'markdown', markdown: { content: text } }), 15_000, '企微发送超时')
          sent = true
        } else if (pending.channel === 'weixin') {
          const config = snapshot?.weixin
          if (!config?.token) { await sleep(1500); continue }
          // context_token 有效期很短，重启往往已经超过；第一次失败后去掉它再试，
          // 否则 20 次重试每次都带着同一个过期 token，永远发不出去。
          const useToken = attempt <= 2 ? pending.contextToken ?? undefined : undefined
          await withTimeout(weixin.send({
            token: config.token,
            baseUrl: config.baseUrl,
            to: pending.chatId,
            text,
            contextToken: useToken,
          }), 15_000, '微信发送超时')
          sent = true
        } else {
          break
        }
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 200)
        trace({ event: 'restart-notify-retry', chat: pending.chatKey, attempt, message: lastError })
        await sleep(2000)
      }
    }
    try { unlinkSync(file) } catch { /* 已清理 */ }
    trace({ event: 'restart-notified', chat: pending.chatKey, channel: pending.channel, ok: sent, error: sent ? undefined : lastError })
  }

  /** 按记录的通道把接管到的回复重新发出去；通道没就绪时抛错，交给调用方重试。 */
  async function sendRecovered(channel, chatKey, text) {
    const body = applyChannelIcon(channel, text, snapshot.messageIcon !== false)
    const chatId = chatIdOf(chatKey)
    if (channel === 'weixin') {
      const config = snapshot.weixin ?? {}
      if (!config.token) throw new Error('微信通道未就绪')
      await sendWeixinText({ token: config.token, baseUrl: config.baseUrl, to: chatId, text: body })
      trace({ event: 'weixin-reply', channel: 'weixin', bytes: Buffer.byteLength(body), recovered: true })
      return
    }
    if (channel === 'wecom') {
      const client = current.wecom?.client
      if (!client) throw new Error('企微通道未就绪')
      await withTimeout(client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: body } }), 15_000, '企微发送超时')
      trace({ event: 'wecom-reply', channel: 'wecom', recovered: true })
      return
    }
    throw new Error('未知通道：' + channel)
  }

  /**
   * 插件热重载会带走内存里的等待者：新实例启动后按 pending-turns 记录等这一轮在会话里跑完，
   * 再把最后的助手回复补发到原聊天。没有可补发内容时给一条明确提示，避免用户干等。
   */
  let recoveringTurns = false
  async function recoverPendingTurns() {
    if (recoveringTurns) return
    const list = loadPendingTurns()
    if (!list.length) return
    recoveringTurns = true
    try {
      for (const item of list) {
        if (controller.signal.aborted) return
        // 本实例正在正常处理的聊天不要抢：只在插件重载/重启后接管失主轮次，避免重复回复。
        if (inFlightChats.has(item.chatKey)) continue
        const since = Date.parse(item.at ?? '') || 0
        // 只接管最近 6 小时的；更早的是残留，补发出来只会让人困惑。
        if (!since || Date.now() - since > 6 * 60 * 60 * 1000) { clearPendingTurn(item.chatKey); continue }
        const binding = getHarness().status(item.chatKey)
        if (!binding?.sessionId) { clearPendingTurn(item.chatKey); continue }
        // 重载时这一轮往往还在跑：等它在会话里结束，最多两小时。
        for (let i = 0; i < 1440; i += 1) {
          if (controller.signal.aborted) return
          const current = await getHarness().state(binding.sessionId)
          if (current === undefined) { await sleep(5000); continue }
          if (current.running !== true) break
          await sleep(5000)
        }
        // 等待期间同聊天又来新消息，就以新记录为准，不补发旧轮次。
        const latest = loadPendingTurns().find((entry) => entry.chatKey === item.chatKey)
        if (!latest || latest.at !== item.at) continue
        let text = ''
        try {
          const page = await getHarness().history(binding.sessionId, { maxMessages: 30 })
          text = pickRecoveredReply(page?.records, since)
        } catch (error) {
          trace({ event: 'recover-history-error', chat: item.chatKey, message: String(error?.message ?? error).slice(0, 200) })
        }
        const notice = text || '⚠️ 上一轮在插件重载时中断，没有产生可补发的回复。请重发一次，或发 /history 查看会话进度。'
        let sent = false
        for (let attempt = 1; attempt <= 3 && !sent; attempt += 1) {
          try {
            await sendRecovered(item.channel, item.chatKey, notice)
            sent = true
            trace({ event: 'recover-sent', chat: item.chatKey, channel: item.channel, recovered: Boolean(text), chars: notice.length })
          } catch (error) {
            trace({ event: 'recover-send-error', chat: item.chatKey, attempt, message: String(error?.message ?? error).slice(0, 200) })
            await sleep(5000)
          }
        }
        if (sent) clearPendingTurn(item.chatKey)
      }
    } finally {
      recoveringTurns = false
    }
  }

  /** /restart：调用 dsh-menu 暴露的重启服务，与侧栏菜单的「重启」走同一条路。 */
  async function restartFromMenu(chatKey, send, contextToken) {
    const channel = channelOf(chatKey)
    const icon = (value) => applyChannelIcon(channel, value, snapshot.messageIcon !== false)
    const menu = ctx.get?.('dshMenu')
    if (!menu || typeof menu.restart !== 'function') {
      await send(icon('重启不可用：没有找到「菜单」插件提供的重启服务，确认 dsh-menu 已启用。'))
      return
    }
    // 宿主会随重启被替换：先把「重启完成后回哪条消息」落盘，新宿主启动时补发。
    try {
      // 诊断目录可能被清理过：先保证目录存在，否则这里 ENOENT 会静默降级成「重启完不回消息」。
      mkdirSync(dataDir(), { recursive: true })
      writeFileSync(pendingRestartFile(), JSON.stringify({
        channel,
        chatKey,
        chatId: chatIdOf(chatKey),
        contextToken: contextToken ?? null,
        at: Date.now(),
      }), 'utf8')
    } catch (error) {
      logger.warn?.('[dsh-im] 记录重启通知失败：' + (error?.message ?? error))
    }
    trace({ event: 'restart-requested', chat: chatKey })
    await send(icon('正在重启 DSH…\n重启完成后我会在这里回一条消息。'))
    try {
      const result = await menu.restart()
      if (!result?.ok) {
        // 没拉起来就别留下待通知记录，避免下次启动时误报。
        try { unlinkSync(pendingRestartFile()) } catch { /* 忽略 */ }
        logger.warn?.('[dsh-im] 重启失败：' + (result?.message ?? result?.error ?? 'unknown'))
      }
    } catch (error) {
      try { unlinkSync(pendingRestartFile()) } catch { /* 忽略 */ }
      logger.error?.('[dsh-im] 重启失败：' + (error?.message ?? error))
    }
  }

  /** 微信长任务的阶段性进度（企微由 wecom 的进度气泡负责）。 */
  function startProgressReporter(chatKey, send) {
    const config = snapshot.weixin ?? {}
    if (config.progress === false) return { stop() {} }
    const thresholdMs = Math.max(10, Number(config.progressThresholdSec) || 600) * 1000
    const intervalMs = Math.max(30, Number(config.progressIntervalSec) || 600) * 1000
    const maxSends = Math.max(0, Number(config.progressMax) || 2)
    const started = Date.now()
    let lastSentAt = 0
    let sent = 0
    let stopped = false
    const timer = setInterval(async () => {
      if (stopped) return
      const elapsed = Date.now() - started
      if (elapsed < thresholdMs) return
      // lastSentAt 初始为 0：第一条不能被「距上次发送」的间隔拦住，否则阈值 180 秒会被 interval 600 秒覆盖。
      if (lastSentAt > 0 && elapsed - lastSentAt < intervalMs) return
      if (sent >= maxSends) {
        stopped = true
        clearInterval(timer)
        return
      }
      lastSentAt = elapsed
      const minutes = Math.max(1, Math.round(elapsed / 60_000))
      let detail = ''
      try {
        const binding = getHarness().status(chatKey)
        if (binding) {
          const items = getHarness().progressOf(binding.sessionId)
          if (items.length) detail = '\n最近动作：' + items[items.length - 1]
        }
      } catch { /* 拿不到进度就不带 */ }
      try {
        await send('⏳ 正在处理中…（已 ' + minutes + ' 分钟）' + detail)
        sent += 1
        trace({ event: 'weixin-progress', chat: chatKey, minutes })
      } catch (error) {
        // -2 是 iLink 的拒绝（多为主动消息配额/频率）；再发只会继续撞墙，停掉本轮进度。
        if (String(error?.code) === '-2') {
          stopped = true
          clearInterval(timer)
          trace({ event: 'weixin-progress-quota', chat: chatKey, message: String(error?.message ?? error).slice(0, 200) })
          return
        }
        trace({ event: 'weixin-progress-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 200) })
      }
    }, 10_000)
    return { stop() { stopped = true; clearInterval(timer) } }
  }

  /** 两条通道共用：先处理斜杠命令，否则交给 agent；回复按渠道加图标。 */
  async function handleIncoming(chatKey, text, send, sendFile, contextToken, arrivedAt, busy = false) {
    const channel = channelOf(chatKey)
    const command = parseCommand(text)
    let reply = { content: '' }
    // waitMs：从长轮询拿到消息到真正开始处理。持续偏大说明这条消息在通道里排队。
    const queuedMs = typeof arrivedAt === 'number' ? Math.max(0, Date.now() - arrivedAt) : undefined
    trace({
      event: 'incoming', chat: chatKey, command: command?.name ?? null, chars: text.length,
      ...(queuedMs === undefined ? {} : { waitMs: queuedMs }),
    })
    // 上一次被 -2 拒绝、还没送达的回复：趁这条消息处理时补投（不阻塞本轮）。
    if (loadOutbox().length) spawn('补投未送达回复', () => flushOutbox())
    // 命令分支也要包 try：/file 和 /restart 内部都会二次 send，通道一挂就会
    // 把异常抛回通道层，用户那边什么都收不到。
    if (command && (command.name === 'file' || command.name === 'sendfile')) {
      try {
        await sendLocalFile(chatKey, command.args, sendFile, send)
      } catch (error) {
        trace({ event: 'command-error', chat: chatKey, command: command.name, message: String(error?.message ?? error).slice(0, 300) })
      }
      return
    }
    if (command && (command.name === 'restart' || command.name === 'reboot')) {
      try {
        await restartFromMenu(chatKey, send, contextToken)
      } catch (error) {
        trace({ event: 'command-error', chat: chatKey, command: command.name, message: String(error?.message ?? error).slice(0, 300) })
      }
      return
    }
    let progress = null
    // 外层 try/finally：文件标记解析等任何非预期异常都要回收在途计数与待回复记录（M2）。
    let pendingToken = ''
    try {
      // 记录「这个聊天正在等回复」：插件热重载会杀掉内存里的等待者，新实例靠这条记录接手续发。
      if (!command) {
        // 用户自己发消息了：绑定时挂的接续补发让位给本轮 ask，同一段回复不能发两次。
        cancelFollow(chatKey)
        pendingToken = markPendingTurn({ chatKey, channel })
        inFlightChats.set(chatKey, (inFlightChats.get(chatKey) ?? 0) + 1)
      }
      if (!command && channel === 'weixin') progress = startProgressReporter(chatKey, send)
      try {
        reply = command ? await runCommand(chatKey, command) : await answer(chatKey, text, send)
        if (typeof reply === 'string') reply = { content: reply }
        // 急件插队时普通任务还在跑：明确告诉用户旧回复会晚到，别以为它丢了。
        if (busy && command && (command.name === 'new' || command.name === 'reset')) {
          reply.content += '\n\n（上一条任务仍在运行，它的回复会稍后单独到达）'
        }
      } catch (error) {
      progress?.stop()
      logger.error?.('[dsh-im] ' + chatKey + ' 处理失败：' + (error?.message ?? error))
      trace({ event: 'handle-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 300) })
      // 已经单独通知过用户的错误不再补一条，避免同一件事发两条消息。
      reply = error?.notified === true ? { content: '' } : { content: '（处理失败：' + (error?.message ?? error) + '）' }
    }
    const iconed = (value) => applyChannelIcon(channel, value, snapshot.messageIcon !== false)
    // agent 回复里可以写文件标记，插件会把它换成真正的文件消息发出去。
    // 标记必须独占一行：正文里举例说明用法的文字不会被误当成真实指令；
    // 围栏代码块里的示例、含 <路径> 这类占位符的目标也一律跳过（见 filemarks.mjs）。
    const extracted = command
      ? { content: reply.content, targets: [] }
      : extractFileMarkers(reply.content)
    const attachments = extracted.targets
    let body = extracted.content
    if (!command) {
      // 兜底：行内写法的 [[file:...]] 也不能让用户看到；路径有效的顺带当附件发。
      const loose = extractLooseFileMarkers(body)
      if (loose.targets.length) {
        const uploadRoot = sendRoots()[0]
        const seen = new Set(attachments.map((item) => item.toLowerCase()))
        for (const target of loose.targets) {
          const absolute = resolve(uploadRoot, target)
          const key = absolute.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          attachments.push(absolute)
        }
        body = loose.content
        trace({ event: 'file-inline-markers', chat: chatKey, count: loose.targets.length })
      }
    }
    // 通道侧兜底：模型没写标记、只把成果写成 markdown 链接时，这里也把
    // 链接换成文件消息，免得用户收到点不开的本地路径（只认允许目录内的真实文件）。
    if (!command) {
      try {
        const linked = await extractFileLinks(body, { roots: sendRoots() })
        if (linked.targets.length) {
          const seen = new Set(attachments.map((item) => item.toLowerCase()))
          for (const target of linked.targets) {
            const key = target.toLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            attachments.push(target)
          }
          body = linked.content
          trace({ event: 'file-links', chat: chatKey, count: linked.targets.length })
        }
        for (const item of linked.skipped.slice(0, 5)) {
          trace({ event: 'file-link-skipped', chat: chatKey, target: String(item.target).slice(0, 200), reason: item.reason })
        }
      } catch (error) {
        trace({ event: 'file-links-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 200) })
      }
    }
    const finalContent = attachments.length && !body ? '📎 文件见下' : body
    try {
      // 空内容（比如失败已经单独提示过）就不要发一条空白消息。
      if (finalContent) {
        await send(iconed(finalContent))
        trace({ event: 'replied', chat: chatKey, chars: finalContent.length, preview: oneLine(finalContent, 60) })
      }
    } catch (error) {
      logger.error?.('[dsh-im] ' + chatKey + ' 发送失败：' + (error?.message ?? error))
      trace({ event: 'send-error', chat: chatKey, message: String(error?.message ?? error).slice(0, 300) })
      // -2 是服务端明确拒绝：内容没送出去。占位消息不必留（真回复会经 late 补发），
      // 其余回复落盘，下次这个通道收到消息时补投。
      if (!command && !reply.late && String(error?.code) !== '-14' && String(error?.code) !== '-1') {
        pushOutbox({ channel, chatId: chatIdOf(chatKey), text: iconed(finalContent), offset: Number(error?.sentChars) || 0 })
      }
    }
    // 占位消息发出后不再发进度：把微信主动消息的配额留给最终的补发。
    if (reply.late) progress?.stop()
    let attachmentFailed = 0
    try {
      for (const target of attachments) {
        // 单个附件失败不能连累后面的附件，也不能跳过最后的进度清理。
        // quiet：自动附件失败只记日志，不往聊天里发「发送文件失败」噪音；
        // 文件不存在（模型写错路径）同样静默，用户至少还能收到正文。
        try {
          const ok = await sendLocalFile(chatKey, target, sendFile, send, { quiet: true })
          if (ok === false) attachmentFailed += 1
        } catch (error) {
          attachmentFailed += 1
          trace({ event: 'attach-error', chat: chatKey, target, message: String(error?.message ?? error).slice(0, 200) })
        }
      }
    } finally {
      progress?.stop()
    }
    if (attachmentFailed > 0) {
      // 正文可能已经发出去了，但文件没到；明确告诉用户，别让人以为文件在聊天里。
      try { await send(iconed('⚠️ 有 ' + attachmentFailed + ' 个附件没发出去，可以回复 /file <路径> 重试。')) } catch { /* 提示失败不重试 */ }
    }
    // 超时占位之后，把本轮真正的回复补发出去（长任务跑完也能送到）。
    // 关键：这里绝不能 await —— 补发窗口最长 12 小时，await 会把该聊天的后续消息
    // 全部堵在队列里，表现得就像「插件不回消息」。
    if (reply.late) {
      spawn('超时补发 ' + chatKey, async () => {
        try {
          const lateText = String((await reply.late.catch(() => '')) ?? '').trim()
          if (!lateText) {
            trace({ event: 'late-reply-empty', chat: chatKey })
            return
          }
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
              await send(iconed(lateText))
              trace({ event: 'replied', chat: chatKey, chars: lateText.length, preview: oneLine(lateText, 60), late: true, attempt })
              return
            } catch (error) {
              trace({ event: 'late-reply-error', chat: chatKey, attempt, message: String(error?.message ?? error).slice(0, 300) })
              // 最后一次仍失败就落盘（token 失效除外），等巡检补投；别让长任务的回复凭空消失。
              if (attempt === 2 && String(error?.code) !== '-14' && String(error?.code) !== '-1') {
                pushOutbox({ channel, chatId: chatIdOf(chatKey), text: iconed(lateText), offset: Number(error?.sentChars) || 0 })
              } else if (attempt < 2) {
                await sleep(20_000)
              }
            }
          }
        } finally {
          // 真回复已送达或已落 outbox，这时才清待接管记录；补发窗口内重载仍能接管（H6）。
          if (pendingToken) clearPendingTurn(chatKey, pendingToken)
        }
      })
    }
    // 回复已发出（或已明确失败并落进 outbox），这条待回复记录可以清理了。
    // steer 引导消息没有自己的回复；late 补发要等真回复送达后才清（H6）。
    if (!command && !reply.steered && !reply.late) clearPendingTurn(chatKey, pendingToken)
  } finally {
    // 异常也要回收在途计数，否则这个聊天的巡检会永久跳过（M2）。
    if (!command) {
      const left = (inFlightChats.get(chatKey) ?? 1) - 1
      if (left > 0) inFlightChats.set(chatKey, left)
      else inFlightChats.delete(chatKey)
      if (!reply.late && !reply.steered && pendingToken) clearPendingTurn(chatKey, pendingToken)
      spawn('补会话图标', () => ensureTitlePrefix(getHarness().status(chatKey)?.sessionId, channel))
    }
  }
  }

  /** 停掉微信长轮询，并等旧循环真的退出后才返回。 */
  async function stopWeixin() {
    const loop = current.weixinLoop
    current.weixin?.abort()
    current.weixin = null
    current.weixinLoop = null
    // abort 只让循环在下次判断时退出，在途的 getupdates 还会返回一批消息。
    // 不等它结束就起新循环，两条长轮询会同时拉到同一批消息 → 同一聊天收两份回复。
    if (loop) await loop.catch(() => {})
  }

  function startWeixin(token, baseUrl) {
    const local = new AbortController()
    const signal = AbortSignal.any([controller.signal, local.signal])
    current.weixin = local
    current.weixinTokenInvalid = false
    logger.info?.('[dsh-im/weixin] 启动长轮询')
    current.weixinLoop = spawn('微信长轮询', async () => {
      let delay = 2000
      while (!signal.aborted) {
        try {
            await weixin.start({
              token, baseUrl, logger, signal,
              state: weixinState,
              typing: snapshot.typingIndicator !== false,
              // 斜杠命令走急件队列：长任务期间发 /new 也能立刻开新会话。
              isCommand: (text) => Boolean(parseCommand(text)),
              onEvent: (entry) => trace({ ...entry, channel: 'weixin' }),
              onMessage: async ({ chatId, text, contextToken, arrivedAt, busy }) => {
                const chatKey = 'weixin:' + chatId
                await handleIncoming(chatKey, text, async (content) => {
                  try {
                    await sendWeixinText({ token, baseUrl, to: chatId, contextToken, text: content })
                    trace({ event: 'weixin-reply', channel: 'weixin', bytes: Buffer.byteLength(content) })
                  } catch (error) {
                    trace({ event: 'weixin-reply-error', channel: 'weixin', code: String(error?.code ?? ''), message: String(error?.message ?? error) })
                    throw error
                  }
                }, async (filePath) => {
                  const data = readFileSync(filePath)
                  const sent = await weixin.sendFile({ token, baseUrl, to: chatId, contextToken, filename: basename(filePath), data })
                  trace({ event: 'weixin-file', channel: 'weixin', filename: sent.filename, bytes: sent.bytes })
                  return sent
                }, contextToken, arrivedAt, busy)
              },
          })
          return
        } catch (error) {
          if (signal.aborted) return
          // 令牌失效这类错误重试不会自愈：停下并把原因记到状态里，否则会每 30 秒无限重试。
          if (error?.fatal === true || error?.code === 'TOKEN_INVALID') {
            logger.error?.('[dsh-im/weixin] ' + (error?.message ?? error) + '；已停止重试')
            trace({ event: 'weixin-token-invalid', channel: 'weixin', message: String(error?.message ?? error) })
            // 绝不能清 weixinKey：reconcileOnce 里的 blocked 判断要求它等于当前配置的 key。
            // 清掉之后 blocked 恒为 false，每 15 秒就会重新拉起一次长轮询，无限重连打微信接口。
            current.weixinTokenInvalid = true
            return
          }
          logger.error?.('[dsh-im/weixin] ' + (error?.message ?? error) + '；' + Math.round(delay / 1000) + 's 后重试')
          await new Promise((resolve) => setTimeout(resolve, delay))
          delay = Math.min(delay * 2, 30_000)
        }
      }
    })
  }

  /** 停掉企业微信通道；SDK 的 disconnect 可能是异步的，等它真的关掉再返回。 */
  async function stopWecom() {
    const stopping = current.wecom
    current.wecom = null
    // 通道已停：连接状态一并清掉，配置页不能残留「已连接」。
    wecomStatus = { connected: false, error: '', at: 0 }
    if (!stopping) return
    try { await stopping.disconnect?.() } catch { /* 已断开 */ }
  }

  function startWecomChannel(botId, secret) {
    logger.info?.('[dsh-im/wecom] 连接智能机器人')
    // 先标记为「连接中」：配置页保存后轮询 state，能等到明确的连接结果。
    wecomStatus = { connected: false, error: '', at: Date.now() }
    current.wecom = startWecom({
      botId, secret, logger,
      onEvent: (entry) => {
        // 企微连接生命周期同步给配置页：wecom-connected → 已连接，wecom-error → 失败原因。
        if (entry?.event === 'wecom-connected') wecomStatus = { connected: true, error: '', at: Date.now() }
        else if (entry?.event === 'wecom-error') wecomStatus = { connected: false, error: String(entry?.message ?? '连接失败'), at: Date.now() }
        trace({ ...entry, channel: 'wecom' })
      },
      progress: snapshot.progressBubble !== false,
      // 斜杠命令不配占位气泡：命令几十毫秒就答完，气泡开出来只能立刻关掉，
      // 用户那边反而多一句「（本轮已结束）」，看起来像机器人自己插话。
      skipProgress: (text) => parseCommand(text) !== null,
      progressIntervalMs: Math.max(5, Number(snapshot.progressIntervalSec) || 20) * 1000,
      // 气泡轮换（每 N 秒把气泡收成进度总结再开新的）；配置成 0 关闭。
      rotateIntervalMs: (() => {
        const sec = Number(snapshot.bubbleRotateSec)
        if (!Number.isFinite(sec)) return 360_000
        return sec <= 0 ? 0 : Math.max(60, sec) * 1000
      })(),
      resolveProgress: async (chatId) => {
        const binding = getHarness().status('wecom:' + chatId)
        return binding ? getHarness().progressOf(binding.sessionId).join('\n') : ''
      },
      onMessage: async ({ chatId, text, reply, sendFile, busy, arrivedAt }) => {
        await handleIncoming('wecom:' + chatId, text, (content) => reply(content), sendFile, undefined, arrivedAt, busy)
      },
    })
  }

  let titleSyncAt = 0
  // reconcile 由 15 秒轮询与配置变更回调两处驱动；并发进入会各起一条长轮询，
  // 旧的那条不会 abort，同一个聊天就收到两份回复。这里串行化。
  let reconciling = null
  // 串行化是对的，但第二個调用者拿到的只是上一轮的 promise，它读的是改配置之前的快照。
  // 不补一个「再来一轮」，热更新就会被吞掉，只能等 15 秒轮询。
  let reconcileAgain = false
  const reconcile = () => {
    if (reconciling) { reconcileAgain = true; return reconciling }
    reconciling = reconcileOnce()
      .catch((error) => {
        logger.error?.('[dsh-im] 应用配置失败：' + (error?.message ?? error))
        trace({ event: 'reconcile-error', message: String(error?.message ?? error).slice(0, 300) })
      })
      .finally(() => {
        reconciling = null
        if (reconcileAgain) { reconcileAgain = false; spawn('补跑配置应用', () => reconcile()) }
      })
    return reconciling
  }

  async function reconcileOnce() {
    snapshot = await loadConfig()
    if (Date.now() - titleSyncAt > 60_000) {
      titleSyncAt = Date.now()
      spawn('同步会话标题', () => syncBoundTitles())
    }
    const weixinConfig = snapshot.weixin ?? {}
    if (weixinConfig.enabled && weixinConfig.token) {
      const key = (weixinConfig.token ?? '') + '|' + (weixinConfig.baseUrl ?? '')
      // 令牌已失效时不要每隔 15 秒又拉起来重连；换过 token 才重新尝试。
      const blocked = current.weixinTokenInvalid === true && current.weixinKey === key
      if (!blocked && current.weixinKey !== key) {
        // 必须等旧循环真的退出，否则新旧两条长轮询会同时拉到同一批消息、各回一遍。
        await stopWeixin()
        startWeixin(weixinConfig.token, weixinConfig.baseUrl)
        current.weixinKey = key
      }
    } else if (current.weixin) {
      await stopWeixin()
      current.weixinKey = undefined
    }
    const wecomConfig = snapshot.wecom ?? {}
    if (wecomConfig.enabled && wecomConfig.botId && wecomConfig.secret) {
      const key = wecomConfig.botId + '|' + wecomConfig.secret
      // 凭据没变也要检查连接是否已彻底放弃：SDK 重连用尽后不会再自己重连。
      const dead = current.wecom?.exhausted?.() === true
      if (dead) {
        logger.warn?.('[dsh-im/wecom] 连接已用尽重连次数，重建通道')
        trace({ event: 'wecom-reconnect-rebuild', channel: 'wecom' })
        await stopWecom()
        current.wecomKey = undefined
      }
      if (current.wecomKey !== key) {
        await stopWecom()
        startWecomChannel(wecomConfig.botId, wecomConfig.secret)
        current.wecomKey = key
      }
    } else if (current.wecom) {
      await stopWecom()
      current.wecomKey = undefined
    }
  }

  // 启动自检：确认网关的模型目录可用。插件加载常常早于 session controller
  // 激活，第一次调用会报 invocation-unavailable；重试几次再下结论。
  spawn('模型目录自检', async () => {
    // 网关刚启动时 modelCatalog 可能短暂不可用：持续低频重试，避免 /models 与故障转移永久失效。
    for (let attempt = 1; !controller.signal.aborted; attempt += 1) {
      try {
        const catalog = await getHarness().modelCatalog()
        const groups = catalog?.groups ?? []
        const models = groups.flatMap((group) => (group.models ?? []).map((model) => group.id + '/' + model.id))
        trace({ event: 'catalog', groups: groups.length, models: models.length, sample: models.slice(0, 6), default: catalog?.default, failures: (catalog?.failures ?? []).length })
        return
      } catch (error) {
        // 前 5 次每 3 秒重试；之后每分钟一次，避免刷日志和空转。
        trace({ event: attempt <= 5 ? 'catalog-error' : 'catalog-retry', attempt, message: String(error?.message ?? error).slice(0, 300) })
        await new Promise((resolve) => setTimeout(resolve, attempt < 5 ? 3000 : 60_000))
      }
    }
  })

  spawn('补齐历史会话标题', async () => {
    for (const [sessionId, entry] of Object.entries(loadSessions()).slice(0, 100)) {
      // 旧版 /new 问候把标题带成了「（系统自动消息…」，启动时统一改回「新会话」。
      if (await fixStaleGreetingTitle(sessionId, entry?.channel)) continue
      await ensureTitlePrefix(sessionId, entry?.channel)
    }
  })

  spawn('配置轮询', async () => {
    while (!controller.signal.aborted) {
      try { await reconcile() } catch (error) { logger.error?.('[dsh-im] 读取配置失败：' + (error?.message ?? error)) }
      await new Promise((resolve) => setTimeout(resolve, RECONCILE_MS))
    }
  })

  // 上一次 /restart 就是在这里重启的：等通道连上后回一条「重启完成」。
  spawn('重启结果回执', async () => {
    await sleep(2000)
    await notifyRestartResult()
  })

  // 上一次热重载/重启时没等到回复的轮次：等通道就绪后接手续发。
  spawn('接管未送达回复', async () => {
    await sleep(3000)
    await recoverPendingTurns()
  })

  // 插件经常在回复途中被重载：定期巡检 pending-turns，避免只有启动那一次接管机会。
  spawn('未送达回复巡检', async () => {
    while (!controller.signal.aborted) {
      await sleep(60_000)
      try { await recoverPendingTurns() } catch { /* 下一轮再试 */ }
    }
  })

  if (typeof ctx.effect === 'function') ctx.effect(() => () => { spawn('卸载通道', async () => { await stopWeixin(); await stopWecom() }) })
}
