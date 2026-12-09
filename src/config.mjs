import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { readFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function dataDir() {
  return process.env.DSH_IM_DIR
    ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'integrations', 'dsh-im')
}

export function configPath() {
  return join(dataDir(), 'config.json')
}

const DEFAULTS = Object.freeze({
  // 单轮回复硬上限（毫秒）。超时先发占位，本轮结束后补发。
  replyTimeoutMs: 1_800_000,
  // follow = 跟随 DSH 的 busyEnter；也可强制 queue / steer。
  busyMode: 'follow',
  messageIcon: false,
  titleIcon: true,
  typingIndicator: true,
  progressBubble: true,
  progressIntervalSec: 20,
  // 企微气泡轮换：每 N 秒收成一条进度总结再开新气泡（0 关闭）。
  bubbleRotateSec: 360,
  // 模型异常自动切换：多久没 turn/start 算没开始处理、最多连续切几个。
  failoverStartTimeoutMs: 120_000,
  failoverMaxSwitches: 10,
  failoverEnabled: true,
  // /new 之后让 AI 自动回一句确认语。同时让会话真正跑过一轮，
  // 避免 DSH 把「还没说过话」的空会话当成电脑端「新建会话」的可复用会话。
  newSessionGreeting: true,
  weixin: {
    enabled: false,
    // 微信 iLink 对同一会话的主动消息有配额；进度默认三分钟首条、五分钟间隔、最多两条。
    progress: true,
    progressThresholdSec: 180,
    progressIntervalSec: 300,
    progressMax: 2,
  },
  wecom: { enabled: false },
  // 除工作区外，还允许发送文件的额外目录（绝对路径数组）。
  // 桌面等常用归档目录常常在会话工作区之外，没有这一项时 [[file:...]] 会被静默拦截。
  // 注意：只放宽「能否发送」，不会改变会话的工作目录。
  extraSendDirs: [],
})

// 本实例是否成功读过一次好配置：运行期损坏时保留上次快照，别用默认值把通道停掉（M16）。
let sawGoodConfig = false

export async function loadConfig() {
  const path = configPath()
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    sawGoodConfig = true
    return {
      ...structuredClone(DEFAULTS),
      ...parsed,
      // 通道对象单独合并：老配置里只有 enabled/token，直接展开会丢默认字段。
      weixin: { ...DEFAULTS.weixin, ...(parsed?.weixin ?? {}) },
      wecom: { ...DEFAULTS.wecom, ...(parsed?.wecom ?? {}) },
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return structuredClone(DEFAULTS)
    // 只有「文件确实写坏了」（JSON 解析失败）才把它挪走留证。
    // 读文件本身出错（Windows 上 rename/占用导致的 EPERM、EBUSY 很常见）必须原样保留：
    // 那时候内容还是好的，挪走等于把用户的 token 和配置弄丢。
    if (error instanceof SyntaxError) {
      // 运行期损坏：抛错让 reconcile 保留上一次成功配置；首次加载才改名并用默认值继续。
      if (sawGoodConfig) throw new Error('config.json 解析失败，已保留上次配置：' + path)
      try { await rename(path, path + '.corrupt-' + Date.now()) } catch { /* 原文件可能已不可读 */ }
      return structuredClone(DEFAULTS)
    }
    // 读取失败就抛出，交给调用方决定：不能用默认值顶替，
    // 否则 reconcile 会以为「微信被关掉了」，把正在工作的通道停掉。
    throw error
  }
}

// 「读整份 → 改 → 整份写回」必须串行：扫码确认与配置页同时保存时，
// 后写的会拿旧快照覆盖前一个，用户的改动就丢了。
let configWrites = Promise.resolve()

/** 串行化的读-改-写；mutate 返回 undefined 表示沿用原配置。 */
export function mutateConfig(mutate) {
  const task = configWrites.then(async () => {
    const current = await loadConfig()
    const next = (await mutate(current)) ?? current
    await saveConfig(next)
    return next
  })
  // 队列本身永不 reject，否则一次失败会让后续写入全瘫。
  configWrites = task.then(() => {}, () => {})
  return task
}

export async function saveConfig(config) {
  const path = configPath()
  await mkdir(dirname(path), { recursive: true })
  // 先写临时文件再改名：直接覆盖若在写一半退出，会留下半截 JSON。
  const temp = path + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  await rename(temp, path)
  return path
}

export function sessionsPath() {
  return join(dataDir(), 'sessions.json')
}

/** 会话 id -> 渠道，供客户端/标题图标使用。 */
export function loadSessions() {
  try {
    const parsed = JSON.parse(readFileSync(sessionsPath(), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // 文件损坏时先备份再返回空表，避免 recordSession 静默覆盖历史绑定（M17）。
      try { renameSync(sessionsPath(), sessionsPath() + '.corrupt-' + Date.now()) } catch { /* 备份失败也要继续 */ }
    }
    return {}
  }
}

// 「读整份 → 改一条 → 整份写回」：多个聊天同时发第一条消息时会丢绑定，
// 这里用一个 promise 链串行化。
let sessionWrites = Promise.resolve()

/** 记录一条 IM 会话归属（幂等覆盖），只保留最近 200 条。 */
export async function recordSession(sessionId, chatKey) {
  const channel = channelOf(chatKey)
  if (!sessionId || !channel) return undefined
  const task = sessionWrites.then(async () => {
    // 必须在队列内读，才能拿到上一个写入者的结果。
    const all = { ...loadSessions() }
    // 先删再插：JS 对象的键按首次插入顺序排列，不先删的话，
    // 一直在用的老聊天会永远排在最前面，被下面的淘汰逻辑最先删掉。
    delete all[sessionId]
    all[sessionId] = { channel, chat: String(chatKey), at: new Date().toISOString() }
    // 淘汰按「上次活动时间」而不是键顺序，防止活跃绑定被误删。
    const ids = Object.keys(all)
    if (ids.length > 200) {
      ids
        .sort((a, b) => (Date.parse(all[a]?.at ?? '') || 0) - (Date.parse(all[b]?.at ?? '') || 0))
        .slice(0, ids.length - 200)
        .forEach((id) => { delete all[id] })
    }
    await mkdir(dataDir(), { recursive: true })
    const target = sessionsPath()
    const temp = target + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
    await writeFile(temp, JSON.stringify(all) + '\n', { mode: 0o600 })
    await rename(temp, target)
    return all
  })
  // 队列本身永不 reject，否则一次失败会让后续写入全瘫。
  sessionWrites = task.then(() => {}, () => {})
  return task
}

/** "weixin:chatId" -> weixin；空或格式不对返回空串。 */
export function channelOf(chatKey) {
  const text = String(chatKey ?? '')
  const at = text.indexOf(':')
  return at > 0 ? text.slice(0, at) : ''
}

/** "weixin:chatId" -> chatId（无冒号时返回原串）。 */
export function chatIdOf(chatKey) {
  const text = String(chatKey ?? '')
  const at = text.indexOf(':')
  return at >= 0 ? text.slice(at + 1) : text
}

/** 解析模型配置："provider/model" 或 { provider, model, reasoningEffort? }。 */
export function parseModelSpec(value) {
  if (value && typeof value === 'object') {
    if (typeof value.provider !== 'string' || typeof value.model !== 'string') return undefined
    const provider = value.provider.trim()
    const model = value.model.trim()
    if (!provider || !model) return undefined
    const effort = typeof value.reasoningEffort === 'string' && value.reasoningEffort.trim() ? value.reasoningEffort.trim() : undefined
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) return undefined
  return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
}

/**
 * 读 DSH 的「忙碌时回车」设置（ui-conversation 的 busyEnter），
 * 由设置页写进 active profile 的 cordis.patch.yml；读不到按 queue。
 */
export function dsBusyEnter() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE ?? 'desktop'
  try {
    const lines = readFileSync(join(home, 'profiles', profile, 'cordis.patch.yml'), 'utf8').split(/\r?\n/)
    let inBlock = false
    for (const line of lines) {
      // id 可能带引号（id: 'ui-conversation'），不剥掉引号会永远匹配不到，始终回落到 queue。
      const id = /^\s*-\s+id:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line)
      if (id) { inBlock = id[1] === 'ui-conversation'; continue }
      if (!inBlock) continue
      const value = /^\s+busyEnter:\s*['"]?(queue|steer)['"]?\s*$/.exec(line)
      if (value) return value[1]
    }
  } catch { /* 读不到就按 DSH 默认值 */ }
  return 'queue'
}
