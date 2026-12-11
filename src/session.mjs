import { randomUUID } from 'node:crypto'

function textOfMessage(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
    .trim()
}

/**
 * 把 IM 聊天映射成 DSH 会话，并把回复收集回文本。
 * @param ctx - Host 上下文（需要 typertGateway 与 connection）。
 * @param options - 工作区、模型、超时与回调。
 */
export function createHarness(ctx, {
  logger,
  resolveOptions = () => ({}),
  resolveWorkspaceId,
  resolvePromptMode,
  onSessionCreated,
  onActiveReply = null,
  resolveChannelModel,
  restored = {},
  replyTimeoutMs = 300_000,
  onTitleRefreshed = null,
  // 真实消息提交后多久去刷新标题：等主请求 header 落盘再跑（自检里调小）。
  titleRefreshDelayMs = 4_000,
  resolveReplyTimeout = () => replyTimeoutMs,
  // /new 之后自动问候的回复上限：问候只是一句话，不该让用户的第一条消息等太久。
  resolveGreetingTimeout = () => 60_000,
  resolveFailoverStartTimeout = () => 120_000,
  // 「一直没开始处理」的最短判定窗口；自检里调小以便几毫秒内跑到超时分支。
  minStartTimeoutMs = 30_000,
} = {}) {
  const gateway = ctx.typertGateway
  if (!gateway || typeof gateway.invoke !== 'function') throw new Error('dsh-im 需要 DSH 的 typertGateway 服务')
  // peer 可能因为插件重载被上游释放：这种情况下要能重建，否则用户只会看到
  // 「处理失败：the calling Peer has been disposed」。
  let peer = null
  let peerDisposed = false
  const openPeer = () => {
    peer = ctx.connection?.createPeer?.({ principal: { kind: 'owner' }, interactions: 'none' }) ?? null
    peerDisposed = false
    return peer
  }
  openPeer()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      peerDisposed = true
      try { peer?.dispose?.() } catch { /* 上游可能已经回收 */ }
      peer = null
    })
  }
  const isPeerGone = (error) => /peer has been disposed|peer.*disposed/i.test(String(error?.message ?? error))

  const bindings = new Map()
  // 当前正在等待回复的轮次数。>0 时后续消息按引导提交，避免排队等上一轮结束。
  const inFlight = new Map()
  // 同一会话连发多条时，靠注册序号把轮次按先后分给对应的调用方。
  let nextWaiterOrder = 0
  // 一个会话可以有多个在等的调用方（连发两条、或超时后的补发窗口）。
  const waiters = new Map()
  // /new 之后的自动问候：普通消息要等它结束再提交，
  // 否则两个等待者会抢同一轮 turn/start，回复互相串。
  const greetings = new Map()
  // 本轮最近的动作，进度气泡轮换时用来总结「干了啥」。
  const progressLog = new Map()
  // DSH 把 rename 当成「用户显式改名」，会钉住标题并永久跳过自动生成；/new 为了让新
  // 会话立刻有个像样的名字写的「新会话」正好触发这条规则，于是标题再也不会变。
  // 这里记住我们写过的标题，在真实用户消息进来后调用 sessionTitle.refresh()——DSH
  // 语义里唯一的「解除用户标题钉住并重新生成」入口。
  const TITLE_REFRESH_INTERVAL_MS = 30_000
  const titleRefreshAt = new Map()
  const titleRefreshTimers = new Map()
  const writtenTitles = new Map()
  const userNamedTitles = new Set()
  // 重启/重载后继续复用上次的会话。
  for (const [chatKey, entry] of Object.entries(restored ?? {})) {
    if (chatKey && entry?.sessionId) bindings.set(chatKey, { sessionId: entry.sessionId, createdAt: Date.parse(entry.at ?? '') || Date.now() })
  }

  if (typeof ctx.on === 'function') {
    // 主动轮（无等待者，如后台任务完成/失败通知触发的 turn）的最终回复收集：
    // 轮次结束后由 onActiveReply 主动推送到绑定聊天，不需要用户先发消息。
    const activeTurns = new Map()
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return
      const sid = session?.id
      if (event.type === 'tool/call') {
        const list = progressLog.get(sid) ?? []
        let what = ''
        try { what = String(JSON.parse(event.data?.arguments ?? '{}')?.description ?? '') } catch { /* 参数不是 JSON 就不摘要 */ }
        list.push({ name: String(event.data?.name ?? '工具'), what })
        if (list.length > 10) list.shift()
        progressLog.set(sid, list)
      }
      const data = event.data ?? {}
      if (event.type === 'turn/start') {
        const hasWaiter = (waiters.get(sid)?.size ?? 0) > 0
        activeTurns.set(sid, {
          turn: Number.isSafeInteger(data.turn) ? data.turn : null,
          texts: [],
          push: !hasWaiter,
        })
      } else if (event.type === 'assistant/message') {
        const item = activeTurns.get(sid)
        if (item) {
          const text = textOfMessage(data.message)
          if (text) item.texts.push(text)
        }
      } else if (event.type === 'user/message') {
        // 真实用户从其他入口（如 Web GUI）发来的消息不算主动轮，别重复推到 IM。
        const item = activeTurns.get(sid)
        if (item && data?.source?.kind === 'user') item.push = false
      } else if (event.type === 'turn/end') {
        const item = activeTurns.get(sid)
        if (item) {
          activeTurns.delete(sid)
          // 只推「本轮从一开始就没有等待者」的主动轮；用户消息轮由 ask() 的等待者统一回复，避免重复。
          if (item.push && (!Number.isSafeInteger(item.turn) || !Number.isSafeInteger(data.turn) || item.turn === data.turn)) {
            const text = item.texts.join('\n\n').trim()
            if (text) {
              const chatKey = [...bindings.entries()].find(([, binding]) => binding.sessionId === sid)?.[0]
              if (chatKey) {
                try { onActiveReply?.(chatKey, text) } catch (error) { logger?.warn?.('[dsh-im] 主动推送失败：' + (error?.message ?? error)) }
              }
            }
          }
        }
      }
      const pending = waiters.get(sid)
      if (!pending || pending.size === 0) return
      if (event.type === 'turn/start') {
        // 一轮只归一个等待者：交给最早一个还没认领轮次的，连发两条各得各的回复。
        const free = [...pending].filter((waiter) => waiter.turn === null).sort((a, b) => a.order - b.order)[0]
        if (free) {
          free.bindTurn(Number.isSafeInteger(data.turn) ? data.turn : null)
          free.markStarted()
          // queue 模式先挂的等待者：新的 turn/start 到了才允许收事件（H9）。
          free.arm?.()
          try { free.onStart?.() } catch { /* 回调出错不影响事件分发 */ }
        }
        return
      }
      // 已被别人认领的轮次不能再分给还没认领的等待者，否则两条会收到同一段回复。
      const claimed = new Set()
      for (const waiter of pending) if (Number.isSafeInteger(waiter.turn)) claimed.add(waiter.turn)
      // 拷贝一份再遍历：accept 可能在 turn/end 时把自己从集合里摘掉。
      for (const waiter of [...pending]) {
        if (waiter.accepts(data.turn, claimed)) waiter.accept(event)
      }
    }, { global: true })
  }

  function callGateway(method, args, { signal, timeoutMs = 30_000, namespace = 'session' } = {}) {
    /**
     * 自己管定时器，不用 AbortSignal.timeout：那个信号无法取消，
     * 每次调用都会把一个最长 60 秒的定时器留在事件循环里（自检要等它全部跑完才退出）。
     */
    const attempt = async (target, ms) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error(String(ms) + ' 毫秒无响应')), ms)
      const onAbort = () => controller.abort(signal.reason)
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        // 插件重载/宿主回收 peer 后，gateway.invoke 可能既不返回也未必尊重 AbortSignal；
        // 再 race 一层硬超时，保证 ask 与故障转移不会无限挂起（2026-12-01 实测挂死 16 分钟）。
        return await withHardTimeout(
          gateway.invoke({ namespace, method, args, signal: controller.signal, peer: target }),
          ms + 5_000,
          '网关 ' + method,
        )
      } finally {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
    }
    // 插件重载会把旧 peer 释放掉，在途请求随之失败。重建一次再试，
    // 别把这种可自愈的故障当成「处理失败」抛给用户。
    return attempt(peer, timeoutMs).catch((error) => {
      if (!isPeerGone(error)) throw error
      peerDisposed = true
      openPeer()
      logger?.warn?.('[dsh-im] 会话连接已失效，已重建后重试 ' + method)
      return attempt(peer, timeoutMs)
    })
  }

  function invoke(method, request, options = {}) {
    return callGateway(method, request === undefined ? {} : { request }, options)
  }

  /** 宿主挂起时 promise 可能永不 settle；再 race 一层硬超时，保证 ask 能报错退出。 */
  function withHardTimeout(promise, ms, label) {
    let timer = null
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' ' + ms + ' 毫秒无响应')), ms) })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }

  async function createSession(chatKey = '') {
    const { cwd, agentPreset } = resolveOptions()
    // 只传 workspaceId 或 cwd 之一；带 workspaceId 时会记进该工作区，不会落到「未分组」。
    const workspaceId = cwd ? await resolveWorkspaceId?.(cwd) : undefined
    const created = await invoke('create', {
      ...(workspaceId ? { workspaceId } : cwd ? { cwd } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    }, { timeoutMs: 60_000 })
    const sessionId = created?.sessionId ?? created?.id ?? created?.session?.id
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('创建 DSH 会话失败：网关没有返回 sessionId')
    logger?.info?.('[dsh-im] 新会话 ' + sessionId)
    // 通道默认模型只对新建会话生效，不改已有会话。
    try {
      const chosen = await resolveChannelModel?.(chatKey)
      if (chosen) {
        await invoke('selectModel', { sessionId, ...chosen }, { timeoutMs: 30_000 })
        logger?.info?.('[dsh-im] 新会话 ' + sessionId + ' 使用 ' + chosen.provider + '/' + chosen.model)
      }
    } catch (error) {
      logger?.warn?.('[dsh-im] 设置通道默认模型失败：' + (error?.message ?? error))
    }
    return sessionId
  }

  async function openSession(chatKey) {
    const sessionId = await createSession(chatKey)
    bindings.set(chatKey, { sessionId, createdAt: Date.now() })
    try { await onSessionCreated?.(sessionId, chatKey) } catch (error) { logger?.warn?.('[dsh-im] 记录会话归属失败：' + (error?.message ?? error)) }
    return bindings.get(chatKey)
  }

  // 同一聊天并发首条消息（微信急件队列与普通队列可能并行）只创建一个会话。
  const opening = new Map()
  const ensureSession = (chatKey) => {
    const existing = bindings.get(chatKey)
    if (existing) return existing
    let task = opening.get(chatKey)
    if (!task) {
      task = openSession(chatKey).finally(() => { if (opening.get(chatKey) === task) opening.delete(chatKey) })
      opening.set(chatKey, task)
    }
    return task
  }

  /** 挂一个等待者到会话；返回幂等摘除函数，集合空了连键一起删。 */
  function attachWaiter(sessionId, waiter) {
    let set = waiters.get(sessionId)
    if (!set) { set = new Set(); waiters.set(sessionId, set) }
    set.add(waiter)
    return () => {
      const current = waiters.get(sessionId)
      if (!current) return
      current.delete(waiter)
      if (current.size === 0) waiters.delete(sessionId)
    }
  }

  /**
   * 收集一次回复。
   * @param sessionId - 会话 id。
   * @param capMs - 最多等多久。
   * @param onStart - turn/start 到达时的回调。
   * @param boundTurn - 预绑定的轮次（补发窗口用）。
   */
  function collectReply(sessionId, capMs, onStart = null, boundTurn = null, options = {}) {
    let abort = null
    // executor 里创建的 waiter 要暴露给 ask() 的 start-timeout 定时器。
    let waiterRef = null
    let settledFlag = false
    const promise = new Promise((resolve) => {
      const parts = []
      let turn = Number.isSafeInteger(boundTurn) ? boundTurn : null
      let settled = false
      let detach = () => {}
      const finish = (reason) => {
        if (settled) return
        settled = true
        settledFlag = true
        clearTimeout(timer)
        detach()
        resolve({ text: parts.join('\n\n').trim(), reason, turn })
      }
      const timer = setTimeout(() => finish('timeout'), capMs)
      let started = false
      // queue 模式排队时，旧轮的事件还在路上：等到新 turn/start 再收（H9）。
      let armed = options.waitForStart !== true
      const waiter = {
        order: nextWaiterOrder++,
        turn,
        onStart,
        markStarted() { started = true },
        isStarted() { return started },
        arm() { armed = true },
        finishIfUnstarted(reason) { if (!settled && !started) finish(reason) },
        bindTurn(value) { turn = value; waiter.turn = value },
        /** 已绑定轮次只认自己那一轮；未绑定只接受没人认领的轮次。 */
        accepts(eventTurn, claimed) {
          if (settled) return false
          if (!armed) return false
          if (Number.isSafeInteger(turn)) return !Number.isSafeInteger(eventTurn) || eventTurn === turn
          if (!Number.isSafeInteger(eventTurn)) return true
          return claimed === undefined || !claimed.has(eventTurn)
        },
        accept(event) {
          if (settled) return
          const data = event.data ?? {}
          if (event.type === 'assistant/message') {
            const text = textOfMessage(data.message)
            if (text) parts.push(text)
            return
          }
          if (event.type === 'turn/end') {
            const rawReason = data.reason ?? 'end'
            finish(typeof rawReason === 'string' ? rawReason : JSON.stringify(rawReason))
          }
        },
      }
      waiterRef = waiter
      detach = attachWaiter(sessionId, waiter)
      // 调用方放弃等待（prompt 失败）时把计时器与挂载一起收掉。
      abort = () => finish('cancelled')
    })
    promise.cancel = () => abort?.()
    promise.isSettled = () => settledFlag
    // ask() 的 start-timeout 定时器要靠它结算「一直没开始处理」的等待者；
    // 漏挂会让定时器回调抛 TypeError，直接把宿主进程带崩。
    promise.finishIfUnstarted = (reason) => waiterRef?.finishIfUnstarted(reason)
    // 兜底轮询只在真正开始过这一轮后才有意义：没收到 turn/start 时读历史会拿错上一轮。
    promise.hasStarted = () => waiterRef?.isStarted?.() === true
    return promise
  }

  /**
   * 超时占位后的补发：本轮还在跑就等 turn/end，已结束直接读最近一条助手消息。
   * 绑定原轮次，避免抢走该聊天下一条消息的 turn/start。
   */
  async function awaitLateReply(chatKey, { capMs = 12 * 60 * 60 * 1000, turn = null } = {}) {
    const binding = bindings.get(chatKey)
    if (!binding) return { text: '', reason: 'unbound' }
    const { sessionId } = binding
    try {
      const current = await state(sessionId)
      // state 查询失败返回 undefined：不能当成「已结束」去读历史，否则会把上一轮回复当补发重发。
      if (current === undefined) return { text: '', reason: 'unknown' }
      if (current.running !== true) {
        const page = await history(sessionId, { maxMessages: 10 })
        const texts = (page?.records ?? [])
          .map((record) => record?.event)
          .filter((event) => event?.type === 'assistant/message')
          .map((event) => textOfMessage(event?.data?.message))
          .filter(Boolean)
        return { text: texts.pop() ?? '', reason: 'ended' }
      }
    } catch { return { text: '', reason: 'gone' } }
    const pending = collectReply(sessionId, capMs, null, turn)
    // 注册前这一轮可能刚好结束：再查一次 state，已结束就直接读历史，别白等 12 小时（M15）。
    try {
      const again = await state(sessionId)
      if (again && again.running !== true && !pending.isSettled()) {
        const page = await history(sessionId, { maxMessages: 10 })
        const texts = (page?.records ?? [])
          .map((record) => record?.event)
          .filter((event) => event?.type === 'assistant/message')
          .map((event) => textOfMessage(event?.data?.message))
          .filter(Boolean)
        const text = texts.pop() ?? ''
        if (text) {
          pending.cancel()
          return { text, reason: 'ended', turn }
        }
      }
    } catch { /* 查询失败就继续等事件 */ }
    return pending
  }

  async function state(sessionId) {
    try { return await invoke('state', { sessionId }, { timeoutMs: 10_000 }) } catch { return undefined }
  }

  /** 一轮结束后要补发的文本：按顺序取「带文字」的助手消息。 */
  function assistantTexts(page) {
    return (page?.records ?? [])
      .map((record) => record?.event)
      .filter((event) => event?.type === 'assistant/message')
      .map((event) => textOfMessage(event?.data?.message))
      .filter(Boolean)
  }

  /**
   * 绑定到一个正在运行的会话后，接续这一轮：等 state 变空闲，再取这一轮最后一条助手回复。
   * 不挂事件等待者（否则会和后续消息抢 turn/start），也不接「已经有等待者」的轮次——
   * 那种轮次由 ask() 自己回复，再接一次会让用户收到两条一样的消息。
   * @returns {Promise<{ text: string, reason: string }>}
   */
  async function watchCurrentTurn(sessionId, { capMs = 12 * 60 * 60 * 1000, pollMs = 5_000, isCancelled = () => false } = {}) {
    if ((waiters.get(sessionId)?.size ?? 0) > 0) return { text: '', reason: 'has-waiter' }
    const first = await state(sessionId)
    if (!first) return { text: '', reason: 'unknown' }
    if (first.running !== true) return { text: '', reason: 'idle' }
    // 用条数而不是时间戳判断「有没有新回复」：同文不同时的两条回复也能区分开。
    const before = assistantTexts(await history(sessionId, { maxMessages: 30 }).catch(() => null)).length
    const deadline = Date.now() + capMs
    while (Date.now() < deadline) {
      if (isCancelled()) return { text: '', reason: 'cancelled' }
      await new Promise((resolve) => setTimeout(resolve, pollMs))
      const current = await state(sessionId)
      // 查询失败（undefined）不能当成「已结束」：那样会把上一轮的旧回复当成本轮结果重发。
      if (!current || current.running === true) continue
      const texts = assistantTexts(await history(sessionId, { maxMessages: 30 }).catch(() => null))
      if (texts.length > before) return { text: texts.pop(), reason: 'ended' }
      return { text: '', reason: 'ended-empty' }
    }
    return { text: '', reason: 'timeout' }
  }

  async function projections(sessionId) {
    try { return await invoke('projections', { sessionId }, { timeoutMs: 15_000 }) } catch { return undefined }
  }

  /**
   * 送入一条消息并等待本轮回复；忙碌时按 DSH 的 busyEnter 决定插话还是排队。
   * onSlowStart：消息已提交但迟迟没开新一轮时的回调（只做提示，不打断等待）。
   */
  async function ask({ chatKey, text, onSlowStart, replyTimeoutMs }, retried = false, skipGreeting = false) {
    // 问候先占住这个聊天：等它跑完再提交用户消息。
    // 问候失败/超时也不能挡住用户消息，所以只等不抛。
    if (!skipGreeting) {
      const greeting = greetings.get(chatKey)
      if (greeting) {
        try { await greeting } catch { /* 问候失败不影响用户消息 */ }
      }
    }
    const { sessionId } = await withHardTimeout(ensureSession(chatKey), 90_000, '会话创建')
    progressLog.delete(sessionId)
    // state 可能还没反映刚提交的那一轮（连发消息的竞态），本地在途计数兜底。
    const running = (await state(sessionId))?.running === true || (inFlight.get(sessionId) ?? 0) > 0
    const preferred = running ? await resolvePromptMode?.() : 'queue'
    const mode = preferred === 'steer' ? 'steer' : 'queue'
    // 当前轮还在跑且系统设置为引导：只提交，不再挂等待者。
    // 这一轮的回复由最早那个等待者统一收集，第二条消息不会排在上一轮后面。
    if (running && mode === 'steer') {
      try {
        await withHardTimeout(invoke('prompt', {
          sessionId,
          mode,
          content: [{ type: 'text', text }],
          requestId: 'dsh-im-' + randomUUID(),
        }, { timeoutMs: 30_000 }), 30_000, 'prompt 调用')
        if (!skipGreeting) scheduleTitleRefresh(sessionId)
      } catch (error) {
        const missing = !retried && /not.?found|not found|unknown session/i.test(String(error?.message ?? error))
        if (missing) {
          bindings.delete(chatKey)
          return ask({ chatKey, text, onSlowStart, replyTimeoutMs }, true, skipGreeting)
        }
        const wrapped = new Error(String(error?.message ?? error))
        wrapped.failoverTrigger = 'prompt-error'
        throw wrapped
      }
      return { text: '', reason: 'steered', steered: true, turn: null }
    }
    let startDeadline = null
    // 先挂等待者再发 prompt，避免回复比注册更早到达而漏掉。
    const capMs = Number.isFinite(replyTimeoutMs) && replyTimeoutMs > 0 ? replyTimeoutMs : resolveReplyTimeout()
    const pending = collectReply(sessionId, capMs, () => {
      if (startDeadline) { clearTimeout(startDeadline); startDeadline = null }
    }, null, { waitForStart: running })
    // 会话本来就在跑（消息以 steer/queue 插进当前轮次）时不会再有 turn/start，
    // 用「没开始处理」去判定只会把一次正常的插话误判成模型异常，然后反复切模型。
    // 这种情况交给 replyTimeout 的占位机制，只对真正空闲、等着开新一轮的会话计时。
    if (!running) {
      // 注意：这里只「提示慢」，绝不结算等待者。
      // prompt 已经提交成功，这条用户消息就在会话里了；把它判死再重发一遍，
      // 会话里会多出第二条一模一样的消息，而原轮次的回复因为等待者已摘除被直接丢掉。
      // 所以超时后继续等下去，最后由 replyTimeout 的占位 + 补发机制兜底。
      // 定时器回调里的异常会变成宿主的 uncaught exception，任何情况都不能抛出去。
      startDeadline = setTimeout(() => {
        startDeadline = null
        try { onSlowStart?.() } catch (error) {
          logger?.warn?.('[dsh-im] 慢启动提示失败：' + (error?.message ?? error))
        }
      }, Math.max(minStartTimeoutMs, resolveFailoverStartTimeout()))
      // 这是个「锦上添花」的提示，不该成为进程退出的阻碍。
      startDeadline.unref?.()
    }
    const clearStartDeadline = () => { if (startDeadline) { clearTimeout(startDeadline); startDeadline = null } }
    try {
      await withHardTimeout(invoke('prompt', {
        sessionId,
        mode,
        content: [{ type: 'text', text }],
        requestId: 'dsh-im-' + randomUUID(),
      }, { timeoutMs: 30_000 }), 30_000, 'prompt 调用')
      // 提交成功：这一轮从此刻起算在途，后续消息看到它就走 steer 快速路径。
      inFlight.set(sessionId, (inFlight.get(sessionId) ?? 0) + 1)
      if (!skipGreeting) scheduleTitleRefresh(sessionId)
    } catch (error) {
      clearStartDeadline()
      pending.cancel()
      // 恢复出来的会话可能已被删除：丢掉绑定重新开一个再来一次。
      const missing = !retried && /not.?found|not found|unknown session/i.test(String(error?.message ?? error))
      if (missing) {
        bindings.delete(chatKey)
        return ask({ chatKey, text, onSlowStart, replyTimeoutMs }, true, skipGreeting)
      }
      const wrapped = new Error(String(error?.message ?? error))
      wrapped.failoverTrigger = 'prompt-error'
      throw wrapped
    }
    let result
    let pollTimer = null
    let polling = false
    const askStartedAt = Date.now()
    // 事件兜底：turn/end 丢失或插件重载错过事件时，state 变空闲后主动读最近回复，
    // 避免客户端早就结束、微信却要等满 replyTimeout 才收到占位。
    const pollEnded = new Promise((resolve) => {
      pollTimer = setInterval(async () => {
        if (polling || Date.now() - askStartedAt < 8000) return
        polling = true
        try {
          if (!pending.hasStarted?.()) return
          const current = await state(sessionId)
          if (current && current.running !== true) {
            const page = await history(sessionId, { maxMessages: 20 }).catch(() => null)
            const texts = (page?.records ?? [])
              .map((record) => record?.event)
              .filter((event) => event?.type === 'assistant/message')
              .map((event) => textOfMessage(event?.data?.message))
              .filter(Boolean)
            const text = texts.pop() ?? ''
            if (text) {
              clearInterval(pollTimer)
              pollTimer = null
              resolve({ text, reason: 'state-ended', turn: null })
            }
          }
        } catch { /* 查询失败就下一轮再试 */ } finally { polling = false }
      }, 5000)
      pollTimer.unref?.()
    })
    try {
      // 事件正常时由 pending 先返回；state 兜底只在事件丢失时接管。
      result = await Promise.race([pending, pollEnded])
    } finally {
      if (pollTimer) clearInterval(pollTimer)
      // 兜底先结算时，把事件等待者也摘掉，避免它抢下一条消息的 turn/start。
      pending.cancel()
      // 无论成功、超时还是抛错，慢启动定时器都必须收掉：
      // turn/start 没来时它不会自己清，会一直挂到 120 秒（也是测试进程不退出的原因）。
      clearStartDeadline()
      // 本轮结束，在途计数归还；归零后下一条消息重新开新一轮。
      const left = (inFlight.get(sessionId) ?? 1) - 1
      if (left > 0) inFlight.set(sessionId, left)
      else inFlight.delete(sessionId)
    }
    // 用户主动停止（aborted by user）不是模型异常：直接收尾，别触发自动切模型。
    const reasonText = String(result.reason ?? '')
    const abortedByUser = /"kind"\s*:\s*"aborted"/.test(reasonText)
      && /"reason"\s*:\s*\{\s*"kind"\s*:\s*"user"/.test(reasonText)
    if (abortedByUser) {
      return { text: String(result.text ?? ''), reason: 'aborted', aborted: true, turn: result.turn }
    }
    const abnormalEnd = reasonText !== 'end'
      && reasonText !== 'timeout'
      && reasonText !== 'cancelled'
      && (reasonText.includes('[object Object]')
        || /(^|[^0-9])(4|5)[0-9]{2}([^0-9]|$)/.test(reasonText)
        || /error|fail|abort|invalid|unauthor|overload|limit|reject|quota|throttl|rate|busy|unavailable|too many|受限|限流|余额|超时|异常|失败|不可用/i.test(reasonText))
    if (abnormalEnd) {
      const wrapped = new Error('模型本轮异常结束：' + reasonText.slice(0, 120))
      wrapped.failoverTrigger = 'turn-error'
      // 消息已经提交进这一轮：上层不能拿原文重发，否则会话里会出现多条相同用户消息（H10）。
      wrapped.submitted = true
      throw wrapped
    }
    return result
  }

  /** /new：新开会话并重新绑定。 */
  async function newSession(chatKey) {
    bindings.delete(chatKey)
    opening.delete(chatKey)
    // 连续 /new 时旧会话的问候可能还在跑：清掉登记，让新会话能开始自己的问候；
    // 旧问候迟到的结果由 plugin 层按 sessionId 丢弃，不会当成新会话的回复发出去。
    greetings.delete(chatKey)
    return openSession(chatKey)
  }

  /**
   * /new 之后让 AI 自动说一句，顺带把空白会话变成真正跑过轮次的会话。
   * DSH 的「新建会话」会复用没有 turn/start 的空白会话：微信 /new 之后不说话，
   * 这个会话就可能被电脑端的新会话复用。先跑一轮，DSH 就不会再把它当空白会话。
   * 失败/超时只返回空文本，绝不阻塞后续消息。
   */
  async function greet(chatKey, text) {
    const running = greetings.get(chatKey)
    if (running) return running
    const timeout = Math.max(10_000, Number(resolveGreetingTimeout()) || 60_000)
    const task = ask({ chatKey, text, replyTimeoutMs: timeout }, false, true)
      .catch((error) => ({ text: '', reason: 'error', error: String(error?.message ?? error) }))
    greetings.set(chatKey, task)
    const done = () => { if (greetings.get(chatKey) === task) greetings.delete(chatKey) }
    task.then(done, done)
    return task
  }

  const status = (chatKey) => bindings.get(chatKey) ?? null
  const boundChats = () => [...bindings.entries()].map(([chatKey, binding]) => ({ chatKey, ...binding }))

  /**
   * 宿主不认识这个 Remote 端点时报错长这样（会带上命名空间与端点名）：
   *   typert gateway: session/modelCatalog: no active Remote method exports this endpoint
   * 它只说明「这个版本的宿主没导出该方法」，是可回退的版本差异，不是业务失败。
   */
  function isMissingEndpoint(error) {
    return /no active Remote method|unknown method/i.test(String(error?.message ?? error))
  }

  /**
   * 读取模型目录。
   * DSH 0.2.3-alpha.4 把模型目录从 session 命名空间搬到了 models（ModelController.catalog），
   * session/modelCatalog 不再导出；旧宿主则只有 session/modelCatalog。
   * 先走新入口，端点不存在时回落到旧入口，让同一个插件版本同时服务升级前后的 DSH。
   */
  async function modelCatalog() {
    try {
      return await callGateway('catalog', {}, { timeoutMs: 30_000, namespace: 'models' })
    } catch (error) {
      if (!isMissingEndpoint(error)) throw error
      return callGateway('modelCatalog', {}, { timeoutMs: 30_000 })
    }
  }

  /** 列出宿主会话（按更新时间倒序，最多 3 页）。 */
  async function listSessions() {
    const items = []
    let cursor
    for (let page = 0; page < 3; page += 1) {
      const value = await callGateway('list', { _request: cursor === undefined ? {} : { cursor } }, { timeoutMs: 20_000 })
      items.push(...(value?.items ?? []))
      cursor = value?.cursor
      if (!cursor) break
    }
    return items.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  }

  async function history(sessionId, { maxMessages = 20 } = {}) {
    return invoke('events', { address: { kind: 'session', sessionId }, maxMessages }, { timeoutMs: 20_000 })
  }

  /** 把聊天重新绑定到已有会话并落盘。 */
  async function bind(chatKey, sessionId) {
    const binding = { sessionId, createdAt: Date.now() }
    bindings.set(chatKey, binding)
    try { await onSessionCreated?.(sessionId, chatKey) } catch (error) { logger?.warn?.('[dsh-im] 记录绑定失败：' + (error?.message ?? error)) }
    return binding
  }

  async function title(sessionId) {
    const values = (await projections(sessionId))?.values ?? {}
    return typeof values.title === 'string' ? values.title : undefined
  }

  async function rename(sessionId, text) {
    return invoke('rename', { sessionId, title: text }, { timeoutMs: 20_000 })
  }

  /** DSH 的标题服务；拿不到就说明宿主版本没暴露，静默退回「没有自动标题」。 */
  function titleServices() {
    try {
      const titles = ctx.get?.('sessionTitle')
      const sessions = ctx.get?.('sessions')
      if (!titles || !sessions) return null
      if (typeof titles.refresh !== 'function' || typeof titles.get !== 'function') return null
      return { titles, sessions }
    } catch { return null }
  }

  function titleState(sessionId) {
    const services = titleServices()
    const session = services?.sessions.get?.(sessionId)
    if (!services || !session) return undefined
    try {
      const snapshot = services.titles.get(session)
      if (!snapshot) return undefined
      return { title: String(snapshot.title ?? ''), source: snapshot.source?.kind }
    } catch { return undefined }
  }

  /** 标题是不是 /new 写的占位名（这种允许自动覆盖）。 */
  function placeholderTitle(text) {
    return /^[🟢🔵]?\s*新会话$/u.test(String(text ?? '').trim())
  }

  /** 记下 dsh-im 刚写入的标题；userNamed 表示这是用户 /new 时自己起的名字。 */
  function recordTitle(sessionId, text, options = {}) {
    if (!sessionId || !text) return
    writtenTitles.set(sessionId, String(text))
    if (options.userNamed === true) userNamedTitles.add(sessionId)
  }

  /** dsh-im 最后一次给这个会话写的标题（含图标前缀）；没写过返回 undefined。 */
  function writtenTitle(sessionId) {
    return writtenTitles.get(sessionId)
  }

  /** 只有「我们写的标题」或「新会话占位」才允许自动刷新，用户改过的名字不动。 */
  function shouldRefreshTitle(sessionId) {
    if (!sessionId || userNamedTitles.has(sessionId)) return false
    if (Date.now() - (titleRefreshAt.get(sessionId) ?? 0) < TITLE_REFRESH_INTERVAL_MS) return false
    const state = titleState(sessionId)
    if (!state?.title) return false
    if (placeholderTitle(state.title)) return true
    return state.title === writtenTitles.get(sessionId)
  }

  /** 让 DSH 用会话里的真实对话重新生成标题（解除 rename 造成的钉住）。 */
  async function refreshTitle(sessionId) {
    const services = titleServices()
    const session = services?.sessions.get?.(sessionId)
    if (!services || !session) return { ok: false, reason: 'not-live' }
    const snapshot = await services.titles.refresh(session)
    const title = typeof snapshot?.title === 'string' ? snapshot.title : undefined
    if (title) writtenTitles.set(sessionId, title)
    return { ok: true, title }
  }

  /** 真实用户消息提交后安排一次标题刷新：等主请求 header 落盘再跑，失败只记日志。 */
  function scheduleTitleRefresh(sessionId, { delayMs = titleRefreshDelayMs, force = false } = {}) {
    if (!sessionId || titleRefreshTimers.has(sessionId)) return
    const run = () => {
      titleRefreshTimers.delete(sessionId)
      if (force ? userNamedTitles.has(sessionId) : !shouldRefreshTitle(sessionId)) return
      titleRefreshAt.set(sessionId, Date.now())
      refreshTitle(sessionId).then((result) => {
        if (result?.ok && result.title) onTitleRefreshed?.({ sessionId, title: result.title })
      }).catch((error) => {
        logger?.warn?.('[dsh-im] 自动标题刷新失败：' + (error?.message ?? error))
      })
    }
    const timer = setTimeout(run, Math.max(0, Number(delayMs) || 0))
    timer.unref?.()
    titleRefreshTimers.set(sessionId, timer)
  }

  async function selectModel(sessionId, selection) {
    return invoke('selectModel', { sessionId, ...selection }, { timeoutMs: 30_000 })
  }

  /** 本轮最近几个动作，给进度气泡轮换时总结。 */
  function progressOf(sessionId) {
    const list = progressLog.get(sessionId) ?? []
    return list.slice(-3).map((item) => (item.what ? item.name + '：' + item.what : item.name))
  }

  return {
    ask, greet, awaitLateReply, watchCurrentTurn, newSession, modelCatalog, selectModel, state, projections, status, title, rename, listSessions, history, bind, boundChats, progressOf,
    refreshTitle, recordTitle, shouldRefreshTitle, scheduleTitleRefresh, titleState, placeholderTitle,
    writtenTitle,
  }
}
