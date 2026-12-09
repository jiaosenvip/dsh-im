import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { WSClient, generateReqId } from '@wecom/aibot-node-sdk'

// 企微主动推送单条约 15KB；流式回复上限更高，但统一按更小的推送上限切，
// 这样同一段回复无论走流式收尾还是主动推送都不会超限。
const MAX_PUSH_BYTES = 15_000
// 命令回复通常几十毫秒出结果，先等一小会儿再开气泡，避免闪一下。
const FIRST_BUBBLE_DELAY_MS = 400

// 机器人自己发出的系统文案。它们不属于任何一轮对话，偶尔还会被通道原样回推成
// 一条入站消息（2026-12-03 /new 之后就这样来过一次「（本轮已结束）」），
// 当成用户输入就会凭空开一轮对话，所以统一登记、入站时直接丢弃。
const SELF_NOTES = {
  closed: '（本轮已结束）',
  orphan: '（处理出现异常，请重发一次）',
  empty: '（本轮没有内容）',
  unsupported: '暂时只支持文字消息，图片/文件请用文字描述一下需求。',
}
const SELF_NOTE_TEXTS = new Set(Object.values(SELF_NOTES))

/** 入站文本是不是机器人自己发出去的系统文案（用于过滤回推）。 */
export function isSelfNote(text) {
  return SELF_NOTE_TEXTS.has(String(text ?? '').trim())
}

/** 把处理时长压成人话：45 秒 / 3 分钟 / 1 小时 20 分钟。 */
export function elapsedLabel(ms) {
  const seconds = Math.max(1, Math.round((Number(ms) || 0) / 1000))
  if (seconds < 60) return seconds + ' 秒'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + ' 分钟'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? hours + ' 小时 ' + rest + ' 分钟' : hours + ' 小时'
}

/** 进度气泡文案：同一个气泡按时间刷新，看起来就是「还在跑」。 */
export function progressText(ms) {
  return '⏳ **正在处理…**（已 ' + elapsedLabel(ms) + '）'
}

/** 气泡轮换时的进度总结：已 N 分钟 + 最近几个动作。 */
export function summaryText(ms, detail) {
  const body = String(detail ?? '').trim()
  return '⏳ **已 ' + elapsedLabel(ms) + '**，还在跑。\n\n' + (body ? '最近动作：\n' + body : '（暂时没有可汇报的动作，继续等结果）')
}

function textOf(body) {
  const type = body?.msgtype
  if (type === 'text') return String(body?.text?.content ?? '').trim()
  if (type === 'voice') return String(body?.voice?.content ?? '').trim()
  if (type === 'mixed') {
    const items = Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : []
    return items.map((item) => item?.text?.content ?? '').filter(Boolean).join('\n').trim()
  }
  return ''
}

/** 按 UTF-8 字节数切段，避免单条消息超过企业微信上限。 */
export function splitUtf8(text, max = MAX_PUSH_BYTES) {
  const source = String(text ?? '').trim()
  if (!source) return []
  if (Buffer.byteLength(source, 'utf8') <= max) return [source]
  const chunks = []
  let current = ''
  let bytes = 0
  // 累计字节而不是每次重算 current+char：原实现是 O(n²) 的同步计算，
  // 长报告要扫几千次整串，会卡住事件循环、撞上企微 5 秒首答窗口。
  for (const char of source) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > max && current) {
      chunks.push(current)
      current = ''
      bytes = 0
    }
    current += char
    bytes += size
  }
  if (current) chunks.push(current)
  return chunks
}

function ackInfo(ack) {
  return { ackErrcode: ack?.errcode ?? null, reqId: ack?.headers?.req_id ?? null }
}

/** SDK 在 errcode 非 0 时 reject 的是裸 frame（没有 message），统一转成人能读的错误。 */
function describeError(error) {
  if (error && typeof error === 'object' && error.errcode !== undefined) {
    const detail = error.errmsg ?? error.message
    return 'errcode=' + error.errcode + (detail ? ' ' + detail : '')
  }
  return describeError(error)
}

/**
 * 企业微信智能机器人：长连接收发、流式进度气泡、主动推送/被动回复降级。
 * @param options - 凭据、消息回调、进度与轮换配置。
 * @returns { client, disconnect, exhausted } 供外层判断通道是否已放弃重连。
 */
export function start({ botId, secret, onMessage, logger, onEvent, progress = true, progressIntervalMs = 20_000, rotateIntervalMs = 180_000, resolveProgress, skipProgress }) {
  // 同一聊天的消息必须一条一条跑：进度气泡一帧一个流，并发会交叉写入；
  // 不同聊天之间仍并行。
  const chatQueues = new Map()
  const enqueue = (chatId, task) => {
    const previous = chatQueues.get(chatId) ?? Promise.resolve()
    const guarded = previous.then(task, task).catch(() => {})
    chatQueues.set(chatId, guarded)
    void guarded.then(() => { if (chatQueues.get(chatId) === guarded) chatQueues.delete(chatId) })
    return guarded
  }
  // 连接已彻底放弃（重连次数用尽）；外层据此把整条通道重建。
  let exhausted = false
  const client = new WSClient({ botId, secret, maxReconnectAttempts: 10 })
  client.on('authenticated', () => {
    logger?.info?.('[dsh-im/wecom] 已连接')
    // 连接生命周期上报给配置页：authenticated → 已连接。企微没有扫码授权，
    // 凭据对不对只能靠连接结果验证，UI 轮询该状态把「正在连接…」变成明确结果。
    onEvent?.({ event: 'wecom-connected' })
  })
  client.on('disconnected', () => logger?.warn?.('[dsh-im/wecom] 连接断开'))
  client.on('error', (error) => {
    logger?.error?.('[dsh-im/wecom] ' + (error?.message ?? error))
    // 所有连接错误（secret 错误、断线重连失败等）都上报：配置页能看到失败原因，
    // 而不是保存凭据后一直停在「正在连接…」。
    onEvent?.({ event: 'wecom-error', message: describeError(error) })
    // SDK 重连达到上限后只会抛这一种错误，之后不再自己重连。
    // 认证失败（secret 错/机器人被解绑）也会永久停止重连，只认 ReconnectExhausted 会让通道静默死亡。
    if (error?.name === 'WSReconnectExhaustedError' || error?.name === 'WSAuthFailureError') {
      const event = error?.name === 'WSAuthFailureError' ? 'wecom-auth-failed' : 'wecom-reconnect-exhausted'
      onEvent?.({ event, message: describeError(error) })
      exhausted = true
    }
  })

  /** 主动推送（aibot_send_msg）：不依赖回调帧，也不受被动回复窗口限制。 */
  /** 主动推送：返回已成功发送的分片数；失败时抛带 sent/sentChars 的错误，供上层只补剩余部分。 */
  async function push(channel, chunks) {
    let sent = 0
    for (const chunk of chunks) {
      try {
        const ack = await client.sendMessage(channel, { msgtype: 'markdown', markdown: { content: chunk } })
        sent += 1
        onEvent?.({ event: 'wecom-reply', via: 'push', bytes: Buffer.byteLength(chunk), chat: 'wecom:' + channel, ...ackInfo(ack) })
      } catch (error) {
        const wrapped = new Error(describeError(error))
        wrapped.sent = sent
        wrapped.sentChars = chunks.slice(0, sent).join('').length
        throw wrapped
      }
    }
    return sent
  }

  client.on('message', (frame) => {
    const body = frame?.body ?? {}
    const chatId = body.chattype === 'group' ? body.chatid : body.from?.userid
    // 群聊回调保留触发时 @机器人 的前缀，这里剥掉。
    // 群里可能先 @ 了别人再 @ 机器人：连续剥所有前导 @token（名字含空格仍需平台侧显示名，暂保留已知限制）。
    const text = (body.chattype === 'group' ? textOf(body).replace(/^(?:\s*@[^\s@]+(?:\s+|$))+/u, '') : textOf(body)).trim()
    if (!chatId) return
    // 图片/文件/视频没有文字：静默 return 的话用户永远等不到回复，
    // 排查时还会被误判成「通道挂了」。明确回一句不支持。
    if (!text) {
      onEvent?.({ event: 'wecom-unsupported', chat: 'wecom:' + chatId, msgtype: body?.msgtype })
      void enqueue(chatId, async () => {
        try {
          await client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: SELF_NOTES.unsupported } })
        } catch (error) {
          logger?.warn?.('[dsh-im/wecom] 不支持消息的提示发送失败：' + (error?.message ?? error))
        }
      })
      return
    }
    // 回推回来的系统文案不能当成用户提问：否则机器人会对着自己的收尾提示
    // 再跑一整轮，用户看到的就是「刚开新会话就自己冒了一句」。
    if (isSelfNote(text)) {
      onEvent?.({ event: 'wecom-self-echo', chat: 'wecom:' + chatId, chars: text.length, msgtype: body?.msgtype, msgid: body?.msgid, from: body?.from?.userid })
      return
    }
    onEvent?.({ event: 'wecom-incoming', chat: 'wecom:' + chatId, chars: text.length })

    const startedAt = Date.now()
    // 当前聊天是否已有任务在跑：有则本条普通消息按引导（steer）提交，不再排队。
    const busyAtArrival = chatQueues.has(chatId)
    let streamId = generateReqId('stream')
    let streamOpen = false
    let done = false
    let rotating = false
    let openTimer
    let ticker
    let rotTimer
    // 轮换是唯一会改写 streamId 的异步路径，reply 必须能等到它收尾再发答案。
    let rotateTask = null
    const trackRotate = () => {
      const task = rotateBubble().catch(() => {})
      rotateTask = task
      void task.finally(() => { if (rotateTask === task) rotateTask = null })
    }

    const stopTicker = () => { if (ticker) { clearInterval(ticker); ticker = undefined } }
    const startTicker = () => {
      stopTicker()
      if (!done && progressIntervalMs > 0) ticker = setInterval(() => { void refreshBubble() }, progressIntervalMs)
    }
    const stopTimers = () => {
      done = true
      if (openTimer) { clearTimeout(openTimer); openTimer = undefined }
      stopTicker()
      if (rotTimer) { clearInterval(rotTimer); rotTimer = undefined }
    }

    /** 刷新同一个进度气泡（流式未结束时反复更新，客户端原地变化）。 */
    const refreshBubble = async () => {
      if (done || rotating || !streamOpen) return
      try {
        await client.replyStream(frame, streamId, progressText(Date.now() - startedAt), false)
        onEvent?.({ event: 'wecom-progress', elapsedMs: Date.now() - startedAt })
      } catch (error) {
        streamOpen = false
        stopTicker()
        logger?.warn?.('[dsh-im/wecom] 进度气泡刷新失败：' + (error?.message ?? error))
        onEvent?.({ event: 'wecom-progress-error', message: describeError(error) })
      }
    }

    /** 开一个占位气泡：企微被动回复要求 5 秒内先答，这里在 400ms 时开出。 */
    const openBubble = async () => {
      if (done || streamOpen) return
      try {
        await client.replyStream(frame, streamId, progressText(Date.now() - startedAt), false)
        // 开气泡的请求可能很慢；回来时若已收尾，这条气泡永远不会被 finish，
        // 屏幕上就多一条「⏳ 正在处理…」挂到用户手动清屏为止。主动关掉它。
        if (done) {
          await client.replyStream(frame, streamId, SELF_NOTES.closed, true).catch(() => {})
          return
        }
        streamOpen = true
        onEvent?.({ event: 'wecom-progress-start' })
        startTicker()
        if (!done && rotateIntervalMs > 0) rotTimer = setInterval(trackRotate, rotateIntervalMs)
      } catch (error) {
        streamOpen = false
        logger?.warn?.('[dsh-im/wecom] 进度气泡开启失败：' + (error?.message ?? error))
        onEvent?.({ event: 'wecom-progress-error', message: describeError(error) })
      }
    }

    /** 气泡轮换：旧气泡收成「已 N 分钟 + 最近动作」总结，再开新气泡继续转。 */
    const rotateBubble = async () => {
      if (done || rotating) return
      rotating = true
      try {
        let detail = ''
        try { detail = String((await resolveProgress?.(chatId)) ?? '') } catch { /* 拿不到动作就不摘要 */ }
        // 这个 await 可能停几秒；期间 agent 可能已经跑完并发出最终回复。
        // 不复查就继续换 streamId，会把已经发出去的答案重新 finish 成进度总结。
        if (done) return
        const summary = summaryText(Date.now() - startedAt, detail)
        const previous = streamId
        const next = generateReqId('stream')
        try {
          await client.replyStream(frame, next, progressText(Date.now() - startedAt), false)
          // 开新气泡的请求也可能很慢；回来时若已收尾，立刻把它关掉，绝不碰旧气泡。
          if (done) {
            await client.replyStream(frame, next, SELF_NOTES.closed, true).catch(() => {})
            return
          }
          streamId = next
          streamOpen = true
          // 之前刷新失败会停掉 ticker，轮换成功后必须重新拉起来，否则进度不再刷新。
          startTicker()
          onEvent?.({ event: 'wecom-bubble-rotate', mode: 'stream', elapsedMs: Date.now() - startedAt })
          if (previous) {
            try {
              await client.replyStream(frame, previous, summary, true)
              onEvent?.({ event: 'wecom-bubble-summary', via: 'stream', elapsedMs: Date.now() - startedAt })
            } catch (error) {
              logger?.warn?.('[dsh-im/wecom] 旧气泡收尾为总结失败：' + (error?.message ?? error))
            }
          }
        } catch (error) {
          // 新气泡开不出来时旧气泡通常还活着，继续刷新它，只把总结推过去。
          logger?.warn?.('[dsh-im/wecom] 新气泡开启失败，改推送总结：' + (error?.message ?? error))
          await push(chatId, splitUtf8(summary, MAX_PUSH_BYTES))
          onEvent?.({ event: 'wecom-bubble-rotate', mode: 'push', elapsedMs: Date.now() - startedAt })
        }
      } catch (error) {
        onEvent?.({ event: 'wecom-bubble-rotate-error', message: describeError(error) })
      } finally {
        rotating = false
      }
    }

    const finishBubble = async (content) => {
      const ack = await client.replyStream(frame, streamId, content, true)
      onEvent?.({ event: 'wecom-reply', via: 'stream', bytes: Buffer.byteLength(content), chat: 'wecom:' + chatId, ...ackInfo(ack) })
    }

    // 一条回调帧只允许收尾一次流式气泡；之后的补发必须走主动推送。
    let finished = false
    const reply = async (content) => {
      stopTimers()
      // 轮换可能正在改写 streamId：等它收尾再发最终回复，否则答案会被覆盖成进度总结。
      if (rotateTask) await rotateTask.catch(() => {})
      const chunks = splitUtf8(String(content ?? '').trim() || SELF_NOTES.empty, MAX_PUSH_BYTES)
      if (finished) { await push(chatId, chunks); return }
      finished = true
      if (streamOpen) {
        try {
          await finishBubble(chunks[0])
          if (chunks.length > 1) await push(chatId, chunks.slice(1))
          return
        } catch (error) {
          streamOpen = false
          logger?.warn?.('[dsh-im/wecom] 流式结束失败，改走主动推送：' + describeError(error))
          onEvent?.({ event: 'wecom-stream-error', message: describeError(error) })
        }
      }
      // 主动推送到第几片：失败时只补剩下的，绝不把已发出去的重复发一遍。
      let sent = 0
      try {
        sent = await push(chatId, chunks)
        return
      } catch (error) {
        sent = Number(error?.sent) || 0
        logger?.warn?.('[dsh-im/wecom] 主动推送失败，改走被动回复：' + describeError(error))
      }
      for (const chunk of chunks.slice(sent)) {
        try {
          const ack = await client.reply(frame, { msgtype: 'markdown', markdown: { content: chunk } })
          sent += 1
          onEvent?.({ event: 'wecom-reply', via: 'reply', bytes: Buffer.byteLength(chunk), chat: 'wecom:' + chatId, ...ackInfo(ack) })
        } catch (error) {
          // 一条回调帧只保证一条被动回复；失败就停，剩余部分交给 outbox 补投。
          const wrapped = new Error(describeError(error))
          wrapped.sentChars = chunks.slice(0, sent).join('').length
          throw wrapped
        }
      }
    }

    /** 把本地文件作为文件消息发到这个聊天（上传临时素材 → 主动发送）。 */
    const sendFile = async (filePath) => {
      const buffer = await readFile(filePath)
      const filename = basename(filePath)
      const media = await client.uploadMedia(buffer, { type: 'file', filename })
      const mediaId = media?.media_id
      if (!mediaId) throw new Error('文件上传没有返回 media_id')
      const ack = await client.sendMessage(chatId, { msgtype: 'file', file: { media_id: mediaId } })
      onEvent?.({ event: 'wecom-file', chat: 'wecom:' + chatId, filename, bytes: buffer.length, ...ackInfo(ack) })
      return { filename, bytes: buffer.length }
    }

    // 气泡要等这条消息真正轮到它再开：排队期间开会显示成「两条同时处理」。
    const runTask = async () => {
      // 斜杠命令几十毫秒就能答完，再开占位气泡只会多出一条「（本轮已结束）」：
      // 气泡开出来的回执回来时本轮已经结束，只能立刻把它关掉，用户那边就是一句噪音。
      const skipBubble = typeof skipProgress === 'function' && skipProgress(text)
      // 忙碌插话不新开气泡：旧任务的流还在写，再开一条会交叉。
      if (progress && !skipBubble && !busyAtArrival) openTimer = setTimeout(() => { void openBubble() }, FIRST_BUBBLE_DELAY_MS)
      try {
        await onMessage({ chatId, text, reply, sendFile, busy: busyAtArrival, arrivedAt: startedAt })
      } catch (error) {
        logger?.error?.('[dsh-im/wecom] 处理消息失败：' + (error?.message ?? error))
      } finally {
        // 判据必须是「还有没被收尾的流」，不能用 done：reply 一进来就把 done 置真了，
        // 它自己发送失败时气泡会永远停在「正在处理」。
        const orphan = streamOpen && !finished
        stopTimers()
        if (orphan) void finishBubble(SELF_NOTES.orphan).catch(() => {})
      }
    }
    // 与微信通道一致：当前聊天已有任务在跑时，普通消息不再排队等待，立即按引导（steer）提交；
    // 任务执行与用户插话并行，互不阻塞。
    if (busyAtArrival) {
      void runTask()
    } else {
      void enqueue(chatId, runTask)
    }
  })

  client.connect()
  return {
    client,
    // 断开时先把在跑的排队任务清掉，再关连接：否则旧任务还在每 N 秒调
    // replyStream，对着一个已经断开的连接空转，直到 agent 那一轮自己结束。
    async disconnect() {
      chatQueues.clear()
      try { client.removeAllListeners?.() } catch { /* 已解绑 */ }
      try { await client.disconnect?.() } catch { /* 已断开 */ }
    },
    exhausted: () => exhausted,
  }
}
