#!/usr/bin/env node
// 零依赖自检：不启动 DSH，验证客户端包契约、命令解析、状态/图表助手与宿主 API 处理器。
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

process.env.DSH_IM_DIR = await mkdtemp(join(tmpdir(), 'dsh-im-smoke-'))

// 1. 客户端包：注册 id 必须是包名，factory 只允许 require('react')。
let registration
const fakeReact = {
  createElement: (...args) => ({ args }),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
}
const sandbox = {
  window: { __ModuleLoader__: { load: (r) => { registration = r } } },
  fetch: async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) }),
}
vm.runInNewContext(readFileSync(new URL('../client/client.js', import.meta.url), 'utf8'), sandbox)
assert.ok(registration, 'client bundle 没有调用 __ModuleLoader__.load')
assert.equal(registration.id, 'dsh-im')
const clientExports = registration.factory((specifier) => {
  if (specifier === 'react') return fakeReact
  throw new Error('客户端包不允许 require: ' + specifier)
})
assert.equal(typeof clientExports.apply, 'function')
assert.deepEqual([...clientExports.inject], ['slots'])

// 2. 客户端注册的槽位：左侧栏图标 + main 面板，id 必须一致。
const registrations = []
const fakeCtx = {
  slots: {
    inject: (name, register) => register(),
    register: (options) => { registrations.push({ name: options.name, id: options.id, key: options.key, label: options.label }); return () => {} },
  },
}
clientExports.apply(fakeCtx)
const sidebar = registrations.find((r) => r.name === 'sidebar.panellist')
const main = registrations.find((r) => r.name === 'main')
assert.ok(sidebar && main, '缺少 sidebar.panellist 或 main 注册')
assert.equal(sidebar.id, 'dsh-im')
assert.equal(main.key, 'dsh-im')
assert.equal(sidebar.label, '消息')
// 会话行不再占 leading 槽（会被状态点覆盖），改由标题前缀承担。
assert.equal(registrations.some((r) => r.name === 'sidebar.session.row.leading'), false)

// 3. 斜杠命令解析。
const { parseCommand, formatTokens, contextPercent, applyChannelIcon, titleWithIcon, newSessionTitle, newSessionTitleArg, eventText, oneLine, historySummary } = await import('../src/plugin.mjs')
assert.deepEqual({ ...parseCommand('/help') }, { name: 'help', args: '' })
assert.deepEqual({ ...parseCommand('  /NEW ') }, { name: 'new', args: '' })
assert.deepEqual({ ...parseCommand('/status  看看') }, { name: 'status', args: '看看' })
assert.deepEqual({ ...parseCommand('/models 2') }, { name: 'models', args: '2' })
assert.deepEqual({ ...parseCommand('/s') }, { name: 's', args: '' })
assert.deepEqual({ ...parseCommand('/s 3') }, { name: 's', args: '3' })
assert.deepEqual({ ...parseCommand('/sessions 2') }, { name: 'sessions', args: '2' })
assert.deepEqual({ ...parseCommand('/history') }, { name: 'history', args: '' })
// /new 之后标题固定为「新会话」，带渠道图标由 titleIcon 决定。
assert.equal(newSessionTitle('weixin', true), '🟢 新会话')
assert.equal(newSessionTitle('wecom', true), '🔵 新会话')
assert.equal(newSessionTitle('weixin', false), '新会话')
// /new 带参数：参数就是标题；空白等于没带，仍用「新会话」。
assert.equal(newSessionTitle('weixin', true, '历史研究'), '🟢 历史研究')
assert.equal(newSessionTitle('weixin', false, '历史研究'), '历史研究')
assert.equal(newSessionTitle('wecom', true, '  历史 研究  '), '🔵 历史 研究')
assert.equal(newSessionTitle('weixin', true, '   '), '🟢 新会话')
assert.equal(newSessionTitleArg('a\nb\tc'), 'a b c')
assert.equal(newSessionTitleArg('x'.repeat(200)).length, 80)
assert.equal(parseCommand('你好'), null)

// 4. 展示助手。
assert.equal(formatTokens(999), '999')
assert.equal(formatTokens(12345), '12.3k')
assert.equal(formatTokens(1_500_000), '1.5M')
assert.equal(contextPercent({ pressureTokens: 16000, contextWindow: 32000 }), 50)
assert.equal(contextPercent({ projectedTokens: 8000, contextWindow: 32000 }), 25)
assert.equal(contextPercent({}), undefined)
assert.equal(applyChannelIcon('weixin', 'hi', true), '🟢 hi')
assert.equal(applyChannelIcon('wecom', 'hi', true), '🔵 hi')
assert.equal(applyChannelIcon('weixin', 'hi', false), 'hi')
assert.equal(titleWithIcon('weixin', '问候'), '🟢 问候')
assert.equal(titleWithIcon('wecom', '  开会  '), '🔵 开会')
assert.equal(titleWithIcon('weixin', '🟢 问候'), undefined)
assert.equal(titleWithIcon('weixin', '🔵 x'), undefined)
assert.equal(titleWithIcon('weixin', ''), undefined)
assert.equal(titleWithIcon('telegram', 'x'), undefined)

// 5. 历史事件取文本。
assert.equal(eventText({ type: 'user/message', data: { content: [{ type: 'text', text: '你好' }] } }), '你好')
assert.equal(eventText({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '在' }, { type: 'text', text: '的' }] } } }), '在的')
assert.equal(eventText({ type: 'assistant/message', data: { message: { content: [{ type: 'tool_call' }] } } }), '')
assert.equal(eventText({ type: 'turn/start', data: { turn: 1 } }), '')
assert.equal(oneLine('  a\n\n b  '), 'a b')
assert.equal(oneLine('x'.repeat(10), 5), 'xxxx…')

// 5. 忙碌时发送模式读取 DSH 设置（profile patch 的 ui-conversation.busyEnter）。
const { dsBusyEnter } = await import('../src/config.mjs')
assert.ok(['queue', 'steer'].includes(dsBusyEnter()))

// 5b. /history 总结视图：按轮次配对，给最近三轮的完整问答 + 本轮进度。
//     旧版只取 3 条话题和 1 句回复摘要，用户反馈「看了跟没看一样」（2026-12-11）。
const { clipText, humanDuration } = await import('../src/plugin.mjs')
assert.equal(humanDuration(45), '45 秒')
assert.equal(humanDuration(200), '3 分 20 秒')
assert.equal(humanDuration(3900), '1 小时 5 分')
assert.equal(clipText('a'.repeat(10), 5), 'aaaa…')
assert.equal(clipText('第一行\n\n\n第二行'), '第一行\n\n第二行')

const digest = historySummary({ title: '问候', running: true, queued: 1, messages: [
  { role: '我', text: '帮我看看天气', time: Date.parse('2026-11-26T23:40:00+08:00') },
  { role: '助手', text: '今天晴，最高 30 度', time: Date.parse('2026-11-26T23:41:00+08:00') },
], model: 'deepseek/deepseek-flash', percent: 18, actions: ['Bash：查天气'], now: Date.parse('2026-11-26T23:42:00+08:00') })
assert.ok(digest.includes('会话：问候'))
assert.ok(digest.includes('状态：进行中 · 排队 1 条 · 已跑 2 分 0 秒'))
assert.ok(digest.includes('模型：deepseek/deepseek-flash · 上下文 18%'))
assert.ok(digest.includes('本轮正在做：'))
assert.ok(digest.includes('Bash：查天气'))
assert.ok(digest.includes('最近 1 轮：'))
assert.ok(digest.includes('你：帮我看看天气'))
assert.ok(digest.includes('助手：今天晴，最高 30 度'))
assert.ok(digest.includes('进度：正在执行'))
// 多轮配对：只保留最近三轮，每轮配自己的最后一条助手回复。
const multi = historySummary({ messages: [
  { role: '我', text: '第一问', time: 1 }, { role: '助手', text: '第一答', time: 2 },
  { role: '我', text: '第二问', time: 3 }, { role: '助手', text: '第二答', time: 4 },
  { role: '我', text: '第三问', time: 5 }, { role: '助手', text: '中间过程', time: 6 },
  { role: '助手', text: '第三答', time: 7 },
  { role: '我', text: '第四问', time: 8 }, { role: '助手', text: '第四答', time: 9 },
] })
assert.ok(!multi.includes('第一问'), '超过三轮的旧对话不该再出现')
assert.ok(multi.includes('第四问') && multi.includes('第四答'))
assert.ok(multi.includes('第三问') && multi.includes('第三答') && !multi.includes('中间过程'), '多轮配对取错了助手消息')
assert.ok(historySummary({ messages: [] }).includes('还没有对话记录'))
// /history 5：可指定轮数，上限 6，避免一条消息刷屏。
const sixRounds = []
for (let i = 1; i <= 6; i += 1) {
  sixRounds.push({ role: '我', text: '问' + i, time: i * 2 })
  sixRounds.push({ role: '助手', text: '答' + i, time: i * 2 + 1 })
}
const fiveRounds = historySummary({ messages: sixRounds, maxTurns: 5 })
assert.ok(fiveRounds.includes('最近 5 轮：'))
assert.ok(fiveRounds.includes('问2') && !fiveRounds.includes('问1'), '轮数参数没生效，或者多带了更早的轮次')
assert.ok(historySummary({ messages: sixRounds, maxTurns: 99 }).includes('最近 6 轮：'), '轮数上限应被夹到 6')

// 6. 通道默认模型的配置解析。
const { parseModelSpec } = await import('../src/config.mjs')
assert.deepEqual(parseModelSpec('deepseek/deepseek-flash'), { provider: 'deepseek', model: 'deepseek-flash' })
assert.deepEqual(parseModelSpec({ provider: 'lobsterai', model: 'deepseek-flash', reasoningEffort: 'high' }), { provider: 'lobsterai', model: 'deepseek-flash', reasoningEffort: 'high' })
assert.equal(parseModelSpec(''), undefined)
assert.equal(parseModelSpec('foo'), undefined)
assert.equal(parseModelSpec({ provider: 'x' }), undefined)

// 7. 企微分段：按 UTF-8 字节切，超长才切。
const { splitUtf8, progressText, elapsedLabel, isSelfNote } = await import('../src/channels/wecom.mjs')
assert.deepEqual(splitUtf8('hello'), ['hello'])
// 进度气泡：随时长变成「已 N 秒 / N 分钟 / N 小时 M 分钟」。
assert.equal(elapsedLabel(45_000), '45 秒')
assert.equal(elapsedLabel(300_000), '5 分钟')
assert.equal(elapsedLabel(3_700_000), '1 小时 1 分钟')
assert.equal(progressText(300_000), '⏳ **正在处理…**（已 5 分钟）')
assert.equal(splitUtf8('').length, 0)
const parts = splitUtf8('界'.repeat(10), 9)
assert.ok(parts.length > 1)
assert.ok(parts.every((part) => Buffer.byteLength(part, 'utf8') <= 9))
assert.equal(parts.join(''), '界'.repeat(10))
// 机器人自己的系统文案被回推成入站消息时必须认出来丢掉，不能当成用户提问。
assert.equal(isSelfNote('（本轮已结束）'), true)
assert.equal(isSelfNote('  （本轮已结束）  '), true)
assert.equal(isSelfNote('（处理出现异常，请重发一次）'), true)
assert.equal(isSelfNote('本轮已结束'), false)
assert.equal(isSelfNote('/new'), false)

// 7. 宿主 API 处理器：state 在空配置下也能返回结构。
const { createHandler } = await import('../src/api.mjs')
const savedModels = []
const handler = createHandler({
  onChange: () => {},
  logger: console,
  getCatalog: async () => ({ default: { provider: 'p', model: 'm' }, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }], failures: [] }),
  saveChannelModel: async (channel, model) => { savedModels.push({ channel, model }) },
})
const state = await handler('state', {})
assert.equal(state.weixin.loggedIn, false)
assert.equal(state.wecom.configured, false)

// 7. 会话归属记录：客户端靠它画标题前的渠道图标。
const { recordSession, loadSessions } = await import('../src/config.mjs')
await recordSession('session-smoke-1', 'weixin:chat-1')
assert.equal(loadSessions()['session-smoke-1'].channel, 'weixin')

// 8. 模型目录与通道模型保存接口。
const catalogValue = await handler('models', {})
assert.equal(catalogValue.groups[0].models[0].id, 'm')
await handler('channel.model', { channel: 'weixin', model: 'p/m' })
assert.deepEqual(savedModels.at(-1), { channel: 'weixin', model: 'p/m' })


// 7. 路由与客户端调用点必须一致。
const route = readFileSync(new URL('../src/api.mjs', import.meta.url), 'utf8').match(/const ROUTE = '([^']+)'/)?.[1]
const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
assert.ok(route, '宿主缺少 ROUTE')
assert.ok(clientSource.includes("fetch('" + route + "'"), '客户端没有调用宿主路由 ' + route)

// 配置页的命令清单由 state 下发；Host 的 /help 与页面共用同一份。
const commandState = await handler('state', {})
for (const command of ['/help', '/status', '/history', '/sessions', '/new', '/models', '/file ', '/restart']) {
  assert.ok(commandState.commands.some((item) => item.cmd.startsWith(command)), '缺少命令 ' + command)
}
assert.ok(clientSource.includes('value?.commands'), '配置页没有使用 state.commands')

// 9. 回归：慢启动只能「提示」，不能结算等待者、更不能重发消息。
//    历史 bug 一：collectReply 返回的 promise 上漏挂 finishIfUnstarted，
//      120 秒后定时器回调抛 TypeError，整个 Host 进程 exit 1。
//    历史 bug 二：它把 prompt 已提交成功的那一轮判死，上层再 ask 一次，
//      会话里出现两条相同的用户消息，原轮次的回复被丢弃。
const { createHarness } = await import('../src/session.mjs')
const calls = []
const fakeGateway = {
  invoke: async ({ method, args }) => {
    calls.push(method)
    const request = args?.request ?? {}
    if (method === 'create') return { sessionId: 'session-timeout-smoke' }
    if (method === 'state') return { running: false }
    if (method === 'prompt') return { ok: true, request }
    if (method === 'events') return { records: [] }
    return {}
  },
}
const silent = { info() {}, warn() {}, error() {} }
const timeoutHarness = createHarness(
  { typertGateway: fakeGateway, connection: { createPeer: () => ({ dispose() {} }) } },
  { logger: silent, resolveFailoverStartTimeout: () => 40, minStartTimeoutMs: 40, resolveReplyTimeout: () => 400 },
)
let slowStarts = 0
const slowResult = await timeoutHarness.ask({
  chatKey: 'weixin:timeout-smoke',
  text: '你好',
  onSlowStart: () => { slowStarts += 1 },
})
assert.equal(slowStarts, 1, '慢启动没有提示，或提示了不止一次')
assert.equal(slowResult.reason, 'timeout', '慢启动后应继续等，最终以 timeout 收尾')
assert.equal(calls.filter((name) => name === 'prompt').length, 1, '慢启动后消息被重发，会话里会出现两条相同的用户消息')

// 9b. 回归：会话正在运行时插话，不算「没开始处理」，不能走模型切换。
//     历史上这种情况会在 120 秒后被判成 start-timeout，先崩溃、修复后又连切 10 个模型。
const busyCalls = []
const busyGateway = {
  invoke: async ({ method, args }) => {
    busyCalls.push(method)
    const request = args?.request ?? {}
    if (method === 'create') return { sessionId: 'session-busy-smoke' }
    if (method === 'state') return { running: true }
    if (method === 'prompt') return { ok: true, request }
    if (method === 'events') return { records: [] }
    return {}
  },
}
const busyHarness = createHarness(
  { typertGateway: busyGateway, connection: { createPeer: () => ({ dispose() {} }) } },
  { logger: silent, resolveFailoverStartTimeout: () => 40, minStartTimeoutMs: 40, resolveReplyTimeout: () => 600 },
)
let busySlow = 0
const busyResult = await busyHarness.ask({ chatKey: 'weixin:busy-smoke', text: '在吗', onSlowStart: () => { busySlow += 1 } })
assert.equal(busySlow, 0, '会话运行中插话不该触发慢启动提示——那种情况根本不会有新一轮 turn/start')
assert.equal(busyResult.reason, 'timeout', '会话运行中插话应交给回复超时机制')
assert.ok(busyCalls.includes('prompt'), '运行中插话没有送进会话')

// 9c. 回归：/s 绑定到正在运行的会话后，要接续这一轮并在结束时补发结果。
//     历史上绑定只切绑定，跑完的回复谁也收不到（2026-12-10 实测：绑定后 turn/end 零推送）。
const oldReply = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '上一轮的旧回复' }] } } }
const newReply = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '这一轮的新回复' }] } } }
let followStates = 0
let followHistory = 0
const followHarness = createHarness(
  {
    typertGateway: {
      invoke: async ({ method }) => {
        if (method === 'state') { followStates += 1; return { running: followStates <= 1 } }
        if (method === 'events') {
          followHistory += 1
          return { records: followHistory === 1 ? [{ seq: 1, event: oldReply }] : [{ seq: 1, event: oldReply }, { seq: 2, event: newReply }] }
        }
        return {}
      },
    },
    connection: { createPeer: () => ({ dispose() {} }) },
  },
  { logger: silent },
)
const followed = await followHarness.watchCurrentTurn('session-follow-smoke', { pollMs: 5, capMs: 2_000 })
assert.equal(followed.reason, 'ended', '运行中的会话没有接续到结束')
assert.equal(followed.text, '这一轮的新回复', '补发拿错了文本（把上一轮的旧回复当成了本轮结果）')

// 9d. 空闲会话不需要接续，也不能把历史里的旧回复当成新结果发出去。
const idleHarness = createHarness(
  { typertGateway: { invoke: async ({ method }) => (method === 'state' ? { running: false } : {}) }, connection: { createPeer: () => ({ dispose() {} }) } },
  { logger: silent },
)
assert.equal((await idleHarness.watchCurrentTurn('session-idle-smoke')).reason, 'idle')

// 9e. 用户绑定后又自己发消息：接续必须能取消，否则同一段回复会发两次。
const cancelHarness = createHarness(
  { typertGateway: { invoke: async ({ method }) => (method === 'state' ? { running: true } : {}) }, connection: { createPeer: () => ({ dispose() {} }) } },
  { logger: silent },
)
assert.equal((await cancelHarness.watchCurrentTurn('session-cancel-smoke', { pollMs: 5, capMs: 1_000, isCancelled: () => true })).reason, 'cancelled')
assert.equal((await cancelHarness.watchCurrentTurn('session-timeout-smoke', { pollMs: 5, capMs: 20 })).reason, 'timeout')

// 9f. 回归：绑定到正在跑的会话不能阻塞 /s 回执。
//     2026-12-11 实测 /s 1 十多分钟没应答：async 函数直接 return 补发 promise 会被 await 展开。
//     必须包成 { late, cancel }，回执只等一次 state 查询。
const { startFollowTurn } = await import('../src/plugin.mjs')
let resolveLate
const followIm = {
  state: async () => ({ running: true }),
  status: () => ({ sessionId: 'session-follow-s' }),
  watchCurrentTurn: () => new Promise((resolve) => { resolveLate = resolve }),
}
const startedFollow = await Promise.race([
  startFollowTurn(followIm, 'weixin:follow-s', 'session-follow-s'),
  new Promise((resolve) => setTimeout(() => resolve('BLOCKED'), 300)),
])
assert.notEqual(startedFollow, 'BLOCKED', '绑定到在跑的会话把 /s 回执阻塞了')
assert.equal(typeof startedFollow?.late?.then, 'function')
resolveLate({ text: '补发结果', reason: 'ended' })
assert.equal(await startedFollow.late, '补发结果')
// 空闲会话不启动接续，也不该去读历史。
assert.equal(await startFollowTurn({
  state: async () => ({ running: false }),
  status: () => null,
  watchCurrentTurn: () => { throw new Error('空闲会话不该启动接续') },
}, 'weixin:idle-s', 'session-idle-s'), null)

// 10. 回归：微信文本切分不能切坏 emoji（UTF-16 下标切分会把代理对劈成两个 U+FFFD）。
const { splitText } = await import('../src/channels/weixin.mjs')
const emojiHeavy = 'a'.repeat(1799) + '😀' + 'b'.repeat(10)
const emojiChunks = splitText(emojiHeavy)
assert.equal(emojiChunks.join(''), emojiHeavy, '切分后拼不回原文，说明丢字了')
// join('') 会把两个孤立代理重新拼回一个字符，看不出问题；必须逐片检查。
assert.ok(emojiChunks.every((chunk) => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(chunk)), '切点落在代理对中间，每片各自发出去会变成乱码')
assert.ok(!emojiChunks.some((chunk) => chunk.includes('\uFFFD')), '切出了 U+FFFD 替换字符')
assert.ok(emojiChunks.every((chunk) => Array.from(chunk).length <= 1800), '分片超长')

// 11. 回归：企微分片必须 O(n) 且不切断代理对，同时在字节上限内。
const { splitUtf8: splitBytes } = await import('../src/channels/wecom.mjs')
const longText = '中文abc😀'.repeat(4000)
const byteChunks = splitBytes(longText, 1000)
assert.equal(byteChunks.join(''), longText, '企微切分丢字')
assert.ok(byteChunks.every((chunk) => Buffer.byteLength(chunk, 'utf8') <= 1000), '企微分片超过字节上限')
assert.ok(byteChunks.every((chunk) => !chunk.includes('\uFFFD')), '企微切出了替换字符')

// 12. 回归：会话记录淘汰必须按「最后活动时间」，不能按对象键的插入顺序。
const { recordSession: recordAgain, loadSessions: loadAgain } = await import('../src/config.mjs')
await recordAgain('session-old-but-active', 'weixin:chat-active')
for (let i = 0; i < 210; i += 1) await recordAgain('session-filler-' + i, 'weixin:chat-' + i)
await recordAgain('session-old-but-active', 'weixin:chat-active')
assert.ok(loadAgain()['session-old-but-active'], '一直在用的绑定被当成最老的淘汰掉了')

// 13. 回归：插件重载会释放旧 peer，在途请求报「Peer has been disposed」。
//     这种情况必须重建 peer 重试，不能当成用户可见的「处理失败」。
let peerSerial = 0
const disposedPeers = new Set()
const reconnectGateway = {
  invoke: async ({ method, args, peer }) => {
    if (!peer || disposedPeers.has(peer.id)) {
      const error = new Error('typert gateway: session/' + method + ': the calling Peer has been disposed')
      throw error
    }
    const request = args?.request ?? {}
    if (method === 'create') return { sessionId: 'session-reconnect-smoke' }
    if (method === 'state') return { running: false }
    if (method === 'prompt') {
      // 第一次调用时模拟「上游刚好在这一刻释放了 peer」。
      if (!reconnectGateway.__killed) { reconnectGateway.__killed = true; disposedPeers.add(peer.id) }
      return { ok: true, request }
    }
    if (method === 'events') return { records: [] }
    return {}
  },
}
const reconnectHarness = createHarness(
  {
    typertGateway: reconnectGateway,
    connection: { createPeer: () => ({ id: ++peerSerial, dispose() { disposedPeers.add(this.id) } }) },
  },
  { logger: silent, resolveReplyTimeout: () => 400, minStartTimeoutMs: 10_000 },
)
const reconnectResult = await reconnectHarness.ask({ chatKey: 'weixin:reconnect-smoke', text: '还在吗' })
assert.equal(reconnectResult.reason, 'timeout', 'peer 失效后没能自愈，整条消息被判成失败')

// 14. 回归：慢启动定时器必须随 ask 一起收掉。
//     否则它会挂满 120 秒：既拖着事件循环，又会在用户早已收到回复之后
//     突然补一条「这一轮还没开始跑」的假提示。
const leakGateway = {
  invoke: async ({ method, args }) => {
    if (method === 'create') return { sessionId: 'session-leak-smoke' }
    if (method === 'state') return { running: false }
    if (method === 'prompt') return { ok: true, request: args?.request ?? {} }
    if (method === 'events') return { records: [] }
    return {}
  },
}
const leakHarness = createHarness(
  { typertGateway: leakGateway, connection: { createPeer: () => ({ dispose() {} }) } },
  // 回复 200 毫秒就收尾，慢启动阈值设在 400 毫秒：若定时器没被清掉，
  // 它会在 ask 已经返回之后才响，正好能被下面的等待窗口抓到。
  // 慢启动阈值的实际取值是 max(minStartTimeoutMs, resolveFailoverStartTimeout())，两个都要压小。
  { logger: silent, resolveReplyTimeout: () => 200, minStartTimeoutMs: 400, resolveFailoverStartTimeout: () => 400 },
)
let leakedSlowStart = 0
await leakHarness.ask({ chatKey: 'weixin:leak-smoke', text: '在吗', onSlowStart: () => { leakedSlowStart += 1 } })
await new Promise((resolve) => setTimeout(resolve, 500))
assert.equal(leakedSlowStart, 0, 'ask 早已返回，慢启动定时器却还在，会给用户补发一条假提示')

console.log('progress  route=' + route + ' slots=' + registrations.map((r) => r.name).join(',') + ' busy=' + dsBusyEnter())


// 10. 文件投递路径校验：工作区 + extraSendDirs 都应放行，工作区外的其它目录应拦截。
{
  const pluginSource = readFileSync(new URL('../src/plugin.mjs', import.meta.url), 'utf8')
  assert.ok(pluginSource.includes('extraSendDirs'), 'plugin.mjs 未处理 extraSendDirs')
  assert.ok(pluginSource.includes('allowedRoots'), 'plugin.mjs 未构造 allowedRoots')
  // 旧的单根校验必须已经不存在，否则额外目录不会生效
  assert.ok(!pluginSource.includes("if (!insidePath(root, filePath))"), '仍只按工作区校验，extraSendDirs 不生效')

  const configSource = readFileSync(new URL('../src/config.mjs', import.meta.url), 'utf8')
  assert.ok(configSource.includes('extraSendDirs'), 'config.mjs 未声明 extraSendDirs 默认项')

  // 用与插件一致的判定逻辑做一遍行为验证
  const { resolve, sep } = await import('node:path')
  const insidePath = (base, target) => target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)
  const allowed = (roots, file) => roots.some((base) => insidePath(resolve(base), resolve(file)))

  const ws = 'C:\\work\\my-workspace'
  const desktop = 'C:\\archive\\desktop'
  assert.equal(allowed([ws], ws + '\\a.md'), true, '工作区内文件应放行')
  assert.equal(allowed([ws], desktop + '\\a.md'), false, '工作区外文件应被拦截')
  assert.equal(allowed([ws, desktop], desktop + '\\a.md'), true, '配置 extraSendDirs 后应放行')
  // 前缀相同但不在目录内：'...\\my-workspaceX' 不应被当成工作区内的文件
  assert.equal(allowed([ws], ws + 'X\\a.md'), false, '目录前缀相同但不在目录内时不应放行')
  assert.equal(allowed([ws, desktop], 'C:\\protected\\a.md'), false, '系统目录不应被放行')
}

// 11. file 标记解析：只认独占一行的真实路径，语法示例与占位符一律忽略。
{
  const { extractFileMarkers } = await import('../src/filemarks.mjs')
  // 用拼接拼出标记，避免本文件里出现会被误认的完整标记。
  const marker = (p) => '[[' + 'file:' + p + ']]'
  const real = marker('今日新闻简报_2026-12-01.md')

  const out1 = extractFileMarkers('正文一\n\n' + real + '\n\n正文二')
  assert.deepEqual(out1.targets, ['今日新闻简报_2026-12-01.md'], '独占一行的真实路径应被识别')
  assert.equal(out1.content, '正文一\n\n正文二', '标记行应从正文中移除')

  // 行内说明：这正是 2026-12-01 线上事故的形态，绝不能再被当成指令。
  const inline = '要在末尾写 ' + marker('<绝对路径>') + ' 才会发文件'
  const out2 = extractFileMarkers(inline)
  assert.deepEqual(out2.targets, [], '行内的语法示例不应触发发送')
  assert.equal(out2.content, inline, '示例文字应原样保留')

  const out3 = extractFileMarkers(marker('<绝对路径>'))
  assert.deepEqual(out3.targets, [], '独占一行的占位符也不应触发发送')
  assert.equal(out3.content, marker('<绝对路径>'))

  const out3b = extractFileMarkers(marker('$HOME/a.md'))
  assert.deepEqual(out3b.targets, [], '含 $ 的占位符不应触发发送')

  const fenced = '\u0060\u0060\u0060\n' + real + '\n\u0060\u0060\u0060'
  const out4 = extractFileMarkers(fenced)
  assert.deepEqual(out4.targets, [], '代码块里的标记不应触发发送')
  assert.equal(out4.content, fenced, '代码块内容应原样保留')

  const out5 = extractFileMarkers('- ' + real)
  assert.deepEqual(out5.targets, ['今日新闻简报_2026-12-01.md'], '列表项形式的标记应被识别')

  const out6 = extractFileMarkers(real + '\n' + real)
  assert.deepEqual(out6.targets, ['今日新闻简报_2026-12-01.md'], '同一文件重复标记只发一次')
  assert.equal(out6.content, '')

  const quoted = '\u0060' + real + '\u0060'
  const out7 = extractFileMarkers(quoted)
  assert.deepEqual(out7.targets, [], '反引号包裹的整行示例不应触发发送')

  // 插件必须使用这个解析器，而不是旧的全文正则。
  const pluginSource = readFileSync(new URL('../src/plugin.mjs', import.meta.url), 'utf8')
  assert.ok(pluginSource.includes('extractFileMarkers'), 'plugin.mjs 未使用 extractFileMarkers')
  assert.ok(!pluginSource.includes('file:([^'), 'plugin.mjs 仍保留旧的全文正则提取')
}

// 12. 插件热重载接管：待回复记录落盘、去重、清理，以及补发内容的挑选。
{
  const { markPendingTurn, loadPendingTurns, clearPendingTurn, pickRecoveredReply } = await import('../src/plugin.mjs')
  markPendingTurn({ chatKey: 'weixin:pending-1', channel: 'weixin' })
  markPendingTurn({ chatKey: 'weixin:pending-1', channel: 'weixin' })
  const tracked = loadPendingTurns().filter((item) => item.chatKey === 'weixin:pending-1')
  assert.equal(tracked.length, 1, '同一聊天只应保留一条待回复记录')
  assert.equal(tracked[0].channel, 'weixin')
  assert.ok(Number.isFinite(Date.parse(tracked[0].at)), '待回复记录必须带可解析的时间')
  clearPendingTurn('weixin:pending-1')
  assert.equal(loadPendingTurns().some((item) => item.chatKey === 'weixin:pending-1'), false, '清理后不应再残留')

  // 只补发「本轮开始之后」的最后一条助手回复；之前的旧回复不能被当成这次的结果。
  const since = Date.parse('2026-12-01T05:53:56.000Z')
  const reply = (time, text) => ({ event: { type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text }] } } } })
  const records = [reply(since - 1000, '上一轮的旧回复'), reply(since + 1000, '本轮回复'), reply(since + 2000, '')]
  assert.equal(pickRecoveredReply(records, since), '本轮回复')
  assert.equal(pickRecoveredReply([], since), '')
  assert.equal(pickRecoveredReply(records, Date.parse('2026-12-02T00:00:00.000Z')), '', '晚于所有回复的时间点不应补发')

  const pluginSource = readFileSync(new URL('../src/plugin.mjs', import.meta.url), 'utf8')
  assert.ok(pluginSource.includes('recoverPendingTurns'), 'plugin.mjs 缺少热重载接管逻辑')
  const sessionSource = readFileSync(new URL('../src/session.mjs', import.meta.url), 'utf8')
  assert.ok(sessionSource.includes("'网关 ' + method"), '网关调用缺少硬超时兜底')
}

// 13. /new 问候：必须真的开一轮（turn/start），且普通消息要等问候结束再提交。
//     DSH 的 createSession 会复用「没有 turn/start」的空白会话（isBlank），
//     微信 /new 之后不说话，会话就可能被电脑端「新建会话」复用。问候至少跑一轮可以避免。
{
  const handlers = []
  const prompts = []
  const emit = (event) => { for (const fn of handlers) fn({ id: 'session-greet-smoke' }, event) }
  const greetGateway = {
    invoke: async ({ method, args }) => {
      if (method === 'create') return { sessionId: 'session-greet-smoke' }
      if (method === 'state') return { running: false }
      if (method === 'prompt') {
        const request = args?.request ?? {}
        const text = (request.content ?? []).filter((part) => part && part.type === 'text').map((part) => part.text).join('')
        prompts.push(text)
        const isGreeting = prompts.length === 1
        // 宿主异步开一轮：turn/start -> assistant/message -> turn/end。
        setTimeout(() => {
          emit({ type: 'turn/start', data: { turn: prompts.length } })
          setTimeout(() => {
            emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: isGreeting ? '新会话已就绪，请说需求。' : '用户回复' }] } } })
            emit({ type: 'turn/end', data: { reason: 'end' } })
          }, 5)
        }, 5)
        return { ok: true }
      }
      if (method === 'events') return { records: [] }
      return {}
    },
  }
  const greetCtx = {
    typertGateway: greetGateway,
    connection: { createPeer: () => ({ dispose() {} }) },
    on: (name, fn) => { if (name === 'session/event') handlers.push(fn) },
  }
  const greetHarness = createHarness(greetCtx, {
    logger: silent,
    resolveReplyTimeout: () => 1000,
    resolveGreetingTimeout: () => 1500,
  })
  const greeting = greetHarness.greet('weixin:greet-smoke', '（系统问候）')
  const userAsk = greetHarness.ask({ chatKey: 'weixin:greet-smoke', text: '用户消息' })
  const greetResult = await greeting
  assert.equal(greetResult.text, '新会话已就绪，请说需求。', '问候没有拿到 AI 回复')
  assert.equal(prompts[0], '（系统问候）', '问候不是第一条提交的消息')
  const userResult = await userAsk
  assert.equal(userResult.text, '用户回复', '用户消息没有等到自己的回复')
  assert.equal(prompts[1], '用户消息', '用户消息在问候结束前就提交了，两个等待者会抢同一轮 turn/start')
  assert.equal(prompts.length, 2, '问候或用户消息被重复提交')

  // 默认开启：用户没有改配置时 /new 也应该自动问候。
  const { loadConfig } = await import('../src/config.mjs')
  const defaultConfig = await loadConfig()
  assert.equal(defaultConfig.newSessionGreeting, true, 'newSessionGreeting 默认应为 true')

  const pluginSource = readFileSync(new URL('../src/plugin.mjs', import.meta.url), 'utf8')
  assert.ok(pluginSource.includes('new-session-greeted'), 'plugin.mjs 没有记录问候成功的事件')
  assert.ok(pluginSource.includes('GREETING_PROMPT'), 'plugin.mjs 没有发起 /new 问候')
  assert.ok(pluginSource.includes('new-session-title'), 'plugin.mjs 没有在 /new 后固定「新会话」标题')
  assert.ok(pluginSource.includes('fix-greeting-title'), 'plugin.mjs 没有清理旧问候留下的别扭标题')
}

// 15. 回归：DSH 0.2.3-alpha.4 把模型目录从 session/modelCatalog 搬到了 models/catalog。
//     新版必须走新入口（否则 /models 与模型故障转移全部报
//     "no active Remote method exports this endpoint"），旧宿主必须回落到旧入口。
{
  const catalogValue = {
    default: { provider: 'demo', model: 'm1' },
    routableProviders: ['demo'],
    groups: [{ id: 'demo', name: 'Demo', models: [{ id: 'm1', name: 'Model 1', reasoning: { defaultEffort: 'high' } }] }],
    failures: [],
  }
  const endpointError = (namespace, method) => new Error('typert gateway: ' + namespace + '/' + method + ': no active Remote method exports this endpoint')
  const harnessFor = (invoke) => createHarness(
    { typertGateway: { invoke }, connection: { createPeer: () => ({ dispose() {} }) } },
    { logger: silent },
  )

  const seen = []
  const modern = harnessFor(async ({ namespace, method }) => {
    seen.push(namespace + '/' + method)
    if (namespace === 'models' && method === 'catalog') return catalogValue
    throw endpointError(namespace, method)
  })
  const modernCatalog = await modern.modelCatalog()
  assert.deepEqual(seen, ['models/catalog'], '新版宿主应优先走 models/catalog，不应再打已移除的 session/modelCatalog')
  assert.equal(modernCatalog.groups[0].models[0].reasoning.defaultEffort, 'high', '模型思考强度元数据丢失')

  const legacySeen = []
  const legacy = harnessFor(async ({ namespace, method }) => {
    legacySeen.push(namespace + '/' + method)
    if (namespace === 'session' && method === 'modelCatalog') return catalogValue
    throw endpointError(namespace, method)
  })
  const legacyCatalog = await legacy.modelCatalog()
  assert.deepEqual(legacySeen.slice(0, 2), ['models/catalog', 'session/modelCatalog'], '旧宿主不认识 models/catalog 时必须回落到 session/modelCatalog')
  assert.equal(legacyCatalog.groups[0].id, 'demo')

  // 业务失败（不是端点不存在）必须原样抛出，不能被当成版本差异回退重试。
  const failing = harnessFor(async () => { throw new Error('models/catalog: provider exploded') })
  await assert.rejects(() => failing.modelCatalog(), /provider exploded/, '业务失败被错误地当成端点缺失回退了')
}

// 16. 自动标题：/new 写下的「新会话」是一次用户来源的 rename，DSH 会钉住标题、永久跳过
//     自动生成。真实用户消息提交后必须调用 sessionTitle.refresh() 解除钉住，否则标题
//     永远停在「新会话」；用户自己起的名字（/new 带参数、或在别的界面改过名）不能覆盖。
{
  const makeTitleCtx = (initialTitle) => {
    const state = { title: initialTitle, source: { kind: 'user' } }
    const calls = { refresh: 0 }
    const ctx = {
      typertGateway: {
        invoke: async ({ method }) => {
          if (method === 'create') return { sessionId: 'session-title-smoke' }
          if (method === 'state') return { running: false }
          if (method === 'prompt') return { ok: true }
          if (method === 'events') return { records: [] }
          return {}
        },
      },
      connection: { createPeer: () => ({ dispose() {} }) },
      get: (name) => {
        if (name === 'sessions') return { get: (id) => (id === 'session-title-smoke' ? { id } : undefined) }
        if (name === 'sessionTitle') {
          return {
            get: () => ({ title: state.title, source: state.source }),
            refresh: async () => {
              calls.refresh += 1
              state.title = '美团评论抓取'
              state.source = { kind: 'provider' }
              return { title: state.title, source: state.source }
            },
          }
        }
        return undefined
      },
    }
    return { ctx, state, calls }
  }
  const makeHarness = (ctx, options = {}) => createHarness(ctx, {
    logger: silent,
    replyTimeoutMs: 200,
    resolveReplyTimeout: () => 200,
    minStartTimeoutMs: 10_000,
    titleRefreshDelayMs: 10,
    ...options,
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

  // 16a. 「新会话」占位：真实消息后解除钉住、生成真实标题，并把新标题回报给上层。
  const first = makeTitleCtx('🟢 新会话')
  const reports = []
  const firstHarness = makeHarness(first.ctx, { onTitleRefreshed: (info) => reports.push(info) })
  await firstHarness.ask({ chatKey: 'weixin:title-smoke', text: '帮我抓一下美团评论' })
  await settle()
  assert.equal(first.calls.refresh, 1, '真实消息后没有解除 /new 写下的标题钉住，标题会永远停在「新会话」')
  assert.equal(reports[0]?.title, '美团评论抓取', '刷新后的标题没有回报给插件层（图标不会补上）')

  // 16b. /new 带参数由用户起名：不能被自动标题覆盖。
  const named = makeTitleCtx('🟢 每月报表')
  const namedHarness = makeHarness(named.ctx)
  namedHarness.recordTitle('session-title-smoke', '🟢 每月报表', { userNamed: true })
  await namedHarness.ask({ chatKey: 'weixin:title-named', text: '再加一列环比' })
  await settle()
  assert.equal(named.calls.refresh, 0, '用户用 /new 起的名字被自动标题覆盖了')

  // 16c. 用户在别的界面改过名（来源 user、不是「新会话」占位）：同样不能覆盖。
  const renamed = makeTitleCtx('我的美团任务')
  const renamedHarness = makeHarness(renamed.ctx)
  await renamedHarness.ask({ chatKey: 'weixin:title-renamed', text: '继续' })
  await settle()
  assert.equal(renamed.calls.refresh, 0, '用户在别处改的名字被 IM 的自动标题覆盖了')
}

// 17. 文件链接兜底：模型没写 [[file:]]、只把成果写成 markdown 链接时，插件也要发文件消息。
{
  const { extractFileLinks } = await import('../src/filelinks.mjs')
  const { mkdir, writeFile } = await import('node:fs/promises')

  const work = await mkdtemp(join(tmpdir(), 'dsh-im-links-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-im-outside-'))
  await mkdir(join(work, 'out'), { recursive: true })
  await writeFile(join(work, 'out', '报表.xlsx'), 'x')
  await writeFile(join(work, 'out', 'note.log'), 'x')
  await writeFile(join(outside, 'secret.xlsx'), 'x')
  const link = (name) => join(work, 'out', name)

  // 17a. 正常链接：提取成附件，正文里的链接换成文字。
  const normal = await extractFileLinks('表做好了：\n[报表](' + link('报表.xlsx') + ')\n直接打开即可。', { roots: [work] })
  assert.deepEqual(normal.targets, [link('报表.xlsx')], 'markdown 链接没有被提取')
  assert.equal(normal.content.includes(']('), false, '正文里仍残留 markdown 链接')
  assert.ok(normal.content.includes('报表'), '链接文字被整个删掉了')

  // 17b. 围栏代码块与行内代码里的链接不处理（那通常是文档示例）。
  const fenced = await extractFileLinks('```\n[报表](' + link('报表.xlsx') + ')\n```\n行内：`[报表](' + link('报表.xlsx') + ')`')
  assert.deepEqual(fenced.targets, [], '代码块里的示例被当成真实文件')
  assert.ok(fenced.content.includes(']('), '代码块里的示例被改写了')

  // 17c. 不存在 / 工作区外 / 扩展名不在白名单：跳过并给出原因。
  const skipped = await extractFileLinks(
    '[没了](' + link('nope.xlsx') + ') [外面](' + join(outside, 'secret.xlsx') + ') [日志](' + link('note.log') + ')',
    { roots: [work] },
  )
  assert.deepEqual(skipped.targets, [])
  assert.deepEqual(skipped.skipped.map((item) => item.reason), ['missing', 'outside', 'extension'])

  // 17d. 同一文件出现两次：附件只发一份，正文两处都换成文字。
  const dup = await extractFileLinks('[报表](' + link('报表.xlsx') + ') 又见 [报表](' + link('报表.xlsx') + ')', { roots: [work] })
  assert.deepEqual(dup.targets, [link('报表.xlsx')])
  assert.equal(dup.content.includes(']('), false)

  // 17e. 单轮上限：超额链接不发送，正文里的链接原样保留。
  for (const name of ['a.xlsx', 'b.xlsx', 'c.xlsx']) await writeFile(link(name), 'x')
  const many = ['a.xlsx', 'b.xlsx', 'c.xlsx'].map((name) => '[' + name + '](' + link(name) + ')').join(' ')
  const limited = await extractFileLinks(many, { roots: [work], limit: 1 })
  assert.equal(limited.targets.length, 1, 'limit 没有生效')
  assert.ok(limited.content.includes(']('), '超额链接不该被改写')

  // 17f. 行内残留的 [[file:...]] 不能原样发给用户；围栏代码块里的示例保留。
  const { extractLooseFileMarkers } = await import('../src/filemarks.mjs')
  const loose = extractLooseFileMarkers('文件见下 [[file:' + link('报表.xlsx') + ']] 以及 [[file:' + link('a.xlsx') + ']]')
  assert.deepEqual(loose.targets, [link('报表.xlsx'), link('a.xlsx')])
  assert.equal(loose.content.includes('[['), false, '行内标记残留在了正文里')
  const fencedLoose = extractLooseFileMarkers('```\n[[file:' + link('报表.xlsx') + ']]\n```')
  assert.deepEqual(fencedLoose.targets, [], '代码块里的示例不该被当成附件')
  assert.ok(fencedLoose.content.includes('[[file:'), '代码块里的示例被误删')
}

// 18. 回归：文件边界的四类失效（2026-12-09 排查）。
{
  const { extractFileLinks } = await import('../src/filelinks.mjs')
  const { extractFileMarkers, extractLooseFileMarkers } = await import('../src/filemarks.mjs')
  const { mkdir, writeFile } = await import('node:fs/promises')
  const work = await mkdtemp(join(tmpdir(), 'dsh-im-boundary-'))
  await mkdir(join(work, 'sub (1)'), { recursive: true })
  const paren = join(work, 'sub (1)', '报表 (1).xlsx')
  const space = join(work, '带 空格.xlsx')
  await writeFile(paren, 'x')
  await writeFile(space, 'x')
  const tick = String.fromCharCode(96)

  // 18a. 文件名含括号（Windows 下载副本很常见）。
  const p1 = await extractFileLinks('[报表](' + paren + ')', { roots: [work] })
  assert.deepEqual(p1.targets, [paren], '含括号的文件名应被识别')

  // 18b. markdown title 后缀不是路径。
  const p2 = await extractFileLinks('[报表](' + space + ' "标题")', { roots: [work] })
  assert.deepEqual(p2.targets, [space], '链接 title 不应被当成路径')

  // 18c. 裸路径里的 %20 解码。
  const encoded = join(work, '带%20空格.xlsx')
  const p3 = await extractFileLinks('[报表](' + encoded + ')', { roots: [work] })
  assert.deepEqual(p3.targets, [space], '%20 应解码后再校验')

  // 18d. 列表内 4 空格缩进的围栏：围栏内链接不提取，围栏外提取。
  const fenceCase = '- 示例：\n    ' + tick.repeat(3) + '\n    [a](' + space + ')\n    ' + tick.repeat(3) + '\n[b](' + paren + ')'
  const p4 = await extractFileLinks(fenceCase, { roots: [work] })
  assert.deepEqual(p4.targets, [paren], '围栏内的链接不该被发送')

  // 18e. 未闭合围栏里的 [[file:]] 不能原样发给用户。
  const unclosed = tick.repeat(3) + '\n[[file:' + space + ']]'
  const loose = extractLooseFileMarkers(unclosed)
  assert.equal(loose.content.includes('[['), false, '未闭合围栏里的标记不能原样发给用户')
  assert.deepEqual(loose.targets, [], '未闭合围栏里的标记不应当成真实文件')
  const strict = extractFileMarkers(unclosed)
  assert.equal(strict.content.includes('[['), false, '未闭合围栏里的标记行应被移除')

  // 18f. Windows 大小写：同一文件用小写盘符/目录也应识别。
  if (process.platform === 'win32') {
    const lower = join(work.toLowerCase(), '带 空格.xlsx')
    const p5 = await extractFileLinks('[报表](<' + lower + '>)', { roots: [work] })
    assert.equal(p5.targets.length, 1, '小写盘符路径应被识别')
  }
}

// 19. 回归：pending 记录带令牌，并发轮次不会互相清掉。
{
  const { markPendingTurn, clearPendingTurn, loadPendingTurns } = await import('../src/plugin.mjs')
  const token = markPendingTurn({ chatKey: 'weixin:token-smoke', channel: 'weixin' })
  assert.ok(token, 'markPendingTurn 应返回令牌')
  clearPendingTurn('weixin:token-smoke', 'other-token')
  assert.equal(loadPendingTurns().some((item) => item.chatKey === 'weixin:token-smoke'), true, '令牌不匹配不应删除')
  clearPendingTurn('weixin:token-smoke', token)
  assert.equal(loadPendingTurns().some((item) => item.chatKey === 'weixin:token-smoke'), false, '令牌匹配应删除')
}

// 20. 回归：配置页接口的入参校验与 CLI 版本一致性。
{
  const { createHandler } = await import('../src/api.mjs')
  let saved = null
  const handler = createHandler({ saveChannelModel: async (channel, model) => { saved = { channel, model } } })
  await assert.rejects(() => handler('channel.model', { channel: 'weixin', model: 'not-a-model' }), /provider\/model/)
  await handler('channel.model', { channel: 'weixin', model: 'deepseek/deepseek-flash' })
  assert.deepEqual(saved, { channel: 'weixin', model: 'deepseek/deepseek-flash' })
  await assert.rejects(() => handler('wecom.save', { botId: 'abcd****x', secret: 's' }), /掩码/)

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const cli = readFileSync(new URL('../bin/cli.mjs', import.meta.url), 'utf8')
  assert.ok(cli.includes("require('../package.json').version"), 'CLI 版本应读取 package.json')
  assert.equal(pkg.name, 'dsh-im')
  // 兼容声明：DSH 拒绝加载插件时先看 engines.dsh；范围写窄了（例如漏掉新版）插件会被整块跳过。
  // 实测版本必须登记在 compatibility.dshReleases，且 engines.dsh 必须覆盖到它。
  assert.equal(pkg.engines.dsh, '>=0.2.3-alpha.2 <0.4.0-0', 'engines.dsh 应覆盖 0.2.3-alpha.2 ~ 0.3.x')
  assert.equal(pkg.dsh.compatibility.dsh, '0.3.0-alpha.1', 'compatibility.dsh 应指向当前实测的 DSH 版本')
  assert.equal(pkg.dsh.compatibility.dshReleases['0.3.0-alpha.1'], 'compatible', '0.3.0-alpha.1 必须登记为 compatible')
  // 逐版本登记表标 compatible 的版本都必须在 engines.dsh 范围内：0.2.3-alpha.1 只是历史登记，
  // 引擎下限一直从 0.2.3-alpha.2 起，其余版本都必须被当前范围接受。
  const covered = Object.keys(pkg.dsh.compatibility.dshReleases)
    .filter((version) => pkg.dsh.compatibility.dshReleases[version] === 'compatible' && version !== '0.2.3-alpha.1')
  assert.deepEqual(covered.sort(), ['0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1'], '登记表与 engines.dsh 覆盖的版本不一致')
}

console.log('ok  all tests passed')
