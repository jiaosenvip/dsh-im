import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com/'
const require = createRequire(import.meta.url)
const PKG_VERSION = (() => {
  try { return String(require('../package.json').version) } catch { return '0.11.0' }
})()
const BOT_TYPE = '3'
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 6)
const PROTOCOL_VERSION = '2.4.6'
const MAX_CHARS = 1800
/** iLink 媒体 CDN：文件/图片都先加密上传到这里。 */
const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
/** iLink 媒体类型：图片 1 / 视频 2 / 文件 3 / 语音 4。 */
const MEDIA_TYPE = { image: 1, video: 2, file: 3, voice: 4 }

function authHeaders(token) {
  const headers = {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': CLIENT_VERSION,
    'content-type': 'application/json',
  }
  if (token) {
    headers.Authorization = 'Bearer ' + token
    headers.AuthorizationType = 'ilink_bot_token'
    headers['X-WECHAT-UIN'] = Buffer.from(String(Math.floor(Math.random() * 0xffffffff))).toString('base64')
  }
  return headers
}

async function call(baseUrl, endpoint, { method = 'POST', body, token, timeoutMs = 15_000, signal } = {}) {
  const url = new URL(endpoint, baseUrl || DEFAULT_BASE_URL)
  const timeout = AbortSignal.timeout(timeoutMs)
  // 必须把调用方的 signal 接进来：只用 AbortSignal.timeout 的话，
  // abort 之后在途的 getupdates 仍会挂满 40 秒，旧实例还会照着处理这批消息。
  const init = { method, headers: authHeaders(token), signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  if (method !== 'GET') {
    init.body = JSON.stringify({ ...(body ?? {}), base_info: { channel_version: PROTOCOL_VERSION, bot_agent: 'dsh-im/0.10.0' } })
  }
  const response = await fetch(url, init)
  if (!response.ok) {
    const error = new Error('微信服务返回 HTTP ' + response.status)
    // 401/403 是凭据问题，重试不会自愈；不标 fatal 的话外层会无限重建通道。
    if (response.status === 401 || response.status === 403) {
      error.fatal = true
      error.code = 'TOKEN_INVALID'
    }
    throw error
  }
  // 长轮询超时时服务端常回空 body；这是「本轮没有消息」，不是错误。
  const raw = await response.text()
  if (!raw.trim()) return {}
  let payload
  try { payload = JSON.parse(raw) } catch {
    throw new Error('微信服务返回非 JSON 响应（' + raw.slice(0, 80) + '）')
  }
  const code = payload?.errcode ?? payload?.ret
  if (code !== undefined && Number(code) !== 0) {
    const error = new Error('微信服务拒绝请求（' + code + '）')
    error.code = String(code)
    throw error
  }
  return payload
}

/** 申请登录二维码。 */
export async function beginLogin() {
  const started = await call(undefined, 'ilink/bot/get_bot_qrcode?bot_type=' + BOT_TYPE, { body: { local_token_list: [] }, timeoutMs: 10_000 })
  const qrcode = started?.qrcode
  if (!qrcode) throw new Error('微信服务没有返回二维码令牌')
  return { qrcode, url: started?.qrcode_img_content ?? '' }
}

/** 轮询一次扫码状态；成功后返回凭据。 */
export async function pollLogin({ qrcode, verifyCode }) {
  const suffix = verifyCode ? '&verify_code=' + encodeURIComponent(verifyCode) : ''
  const status = await call(undefined, 'ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode) + suffix, { method: 'GET', timeoutMs: 40_000 })
  const state = String(status?.status ?? 'wait')
  if (state === 'confirmed') {
    if (!status?.bot_token) throw new Error('微信登录成功但没有返回 token')
    return {
      status: 'confirmed',
      credentials: {
        token: status.bot_token,
        baseUrl: status?.baseurl || DEFAULT_BASE_URL,
        botId: status?.ilink_bot_id ?? '',
        userId: status?.ilink_user_id ?? '',
      },
    }
  }
  return { status: state }
}

function textOf(message) {
  const items = Array.isArray(message?.item_list) ? message.item_list : []
  const parts = []
  for (const item of items) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') parts.push(item.text_item.text)
    else if (item?.type === 3 && typeof item.voice_item?.text === 'string') parts.push(item.voice_item.text)
  }
  return parts.join('\n').trim()
}

/**
 * 按字符数切段（iLink 单条约 1800 字）；优先在换行处断开。
 * 用 Array.from 按码点切，而不是 slice 的 UTF-16 下标：
 * 下标切在 emoji 代理对中间会把两端都变成 U+FFFD，是真实丢字。
 */
export function splitText(text, max = MAX_CHARS) {
  const source = String(text ?? '').trim()
  const points = Array.from(source)
  // 公开函数：max 传 0/负数/NaN 时不能退化成死循环。
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_CHARS
  if (points.length <= limit) return points.length ? [source] : []
  const chunks = []
  let start = 0
  while (points.length - start > limit) {
    let width = limit
    // 在窗口内从后往前找换行，找不到就硬切。
    for (let i = start + limit; i > start + Math.floor(limit * 0.6); i -= 1) {
      if (points[i - 1] === '\n') { width = i - start; break }
    }
    chunks.push(points.slice(start, start + width).join(''))
    start += width
    while (start < points.length && points[start] === '\n') start += 1
  }
  if (start < points.length) chunks.push(points.slice(start).join(''))
  return chunks
}

export async function send({ token, baseUrl, to, text, contextToken }) {
  const chunks = splitText(text)
  // 每条发送一个唯一 id，重试期间复用（服务端幂等）；不同消息即使文本相同也不会互相去重。
  const messageId = 'dsh-im-' + randomUUID()
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    const clientId = messageId + '-' + index
    let lastError = null
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await call(baseUrl, 'ilink/bot/sendmessage', {
          token,
          body: {
            msg: {
              from_user_id: '',
              to_user_id: to,
              client_id: clientId,
              message_type: 2,
              message_state: 2,
              item_list: [{ type: 1, text_item: { text: chunk } }],
              ...(contextToken ? { context_token: contextToken } : {}),
            },
          },
        })
        lastError = null
        break
      } catch (error) {
        lastError = error
        // 告诉调用方已经成功发出前 index 片：补投时只发剩余部分，避免整段重发。
        if (error && typeof error === 'object') error.sentChars = chunks.slice(0, index).join('').length
        // 令牌失效/参数错误重试没用，直接抛给上层。
        if (error?.fatal === true || String(error?.code) === '-14' || String(error?.code) === '-1') throw error
        // -2 是限流 / 主动消息配额拒绝：立刻重试只会继续撞墙，交给上层长退避并落盘补投。
        if (String(error?.code) === '-2') throw error
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
      }
    }
    if (lastError) throw lastError
    // 分片之间留一点间隔：连续十几条请求很容易自己触发 -2 限流。
    if (index < chunks.length - 1) await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

/** AES-128-ECB + PKCS#7，微信 CDN 要求的加密方式。 */
function encryptMedia(plaintext, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/**
 * 上传媒体：随机 AES key 加密 → getuploadurl 拿地址 → POST 密文 → 取 x-encrypted-param。
 * @returns sendmessage 可用的 CDNMedia 与原始大小/md5。
 */
export async function uploadMedia({ token, baseUrl, to, data, mediaType = 'file' }) {
  const key = randomBytes(16)
  const ciphertext = encryptMedia(data, key)
  const filekey = randomBytes(16).toString('hex')
  const md5 = createHash('md5').update(data).digest('hex')
  const prepared = await call(baseUrl, 'ilink/bot/getuploadurl', {
    token,
    body: {
      filekey,
      media_type: MEDIA_TYPE[mediaType] ?? MEDIA_TYPE.file,
      to_user_id: to,
      rawsize: data.length,
      rawfilemd5: md5,
      filesize: ciphertext.length,
      no_need_thumb: true,
      aeskey: key.toString('hex'),
    },
    timeoutMs: 20_000,
  })
  const uploadUrl = String(prepared?.upload_full_url ?? '').trim()
    || CDN_BASE_URL + '/upload?encrypted_query_param=' + encodeURIComponent(prepared?.upload_param ?? '') + '&filekey=' + encodeURIComponent(filekey)
  const response = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(ciphertext),
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error('微信 CDN 上传失败：' + (response.headers.get('x-error-message') ?? 'HTTP ' + response.status))
  const encryptedQueryParam = response.headers.get('x-encrypted-param')
  if (!encryptedQueryParam) throw new Error('微信 CDN 上传响应缺少 x-encrypted-param')
  return {
    media: {
      encrypt_query_param: encryptedQueryParam,
      aes_key: Buffer.from(key.toString('hex'), 'utf8').toString('base64'),
      encrypt_type: 1,
    },
    rawSize: data.length,
    md5,
  }
}

/** 发送文件消息（item_list type=4）；返回 { filename, bytes } 与企微侧形状一致。 */
export async function sendFile({ token, baseUrl, to, contextToken, filename, data }) {
  const uploaded = await uploadMedia({ token, baseUrl, to, data, mediaType: 'file' })
  await call(baseUrl, 'ilink/bot/sendmessage', {
    token,
    body: {
      msg: {
        from_user_id: '',
        to_user_id: to,
        client_id: 'dsh-im-' + randomUUID(),
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 4, file_item: { media: uploaded.media, file_name: filename, len: String(uploaded.rawSize) } }],
        ...(contextToken ? { context_token: contextToken } : {}),
      },
    },
    timeoutMs: 30_000,
  })
  return { filename, bytes: uploaded.rawSize }
}

/** 取某用户的 typing_ticket（「正在输入」必需，缓存 24 小时）。 */
export function getConfig({ token, baseUrl, userId, contextToken }) {
  return call(baseUrl, 'ilink/bot/getconfig', {
    token,
    body: { ilink_user_id: userId, ...(contextToken ? { context_token: contextToken } : {}) },
    timeoutMs: 10_000,
  })
}

/** 发送/取消「正在输入」：status 1 = 输入中，2 = 取消。 */
export function sendTyping({ token, baseUrl, userId, typingTicket, status }) {
  return call(baseUrl, 'ilink/bot/sendtyping', {
    token,
    body: { ilink_user_id: userId, typing_ticket: typingTicket, status },
    timeoutMs: 10_000,
  })
}

/** 长轮询主循环；令牌失效（-14）会抛 code=TOKEN_INVALID 的 fatal 错误。 */
export async function start({ token, baseUrl, onMessage, logger, signal, typing = true, onEvent, state, isCommand }) {
  // 游标交给调用方持有：插件重建（换 token、失败重连）后必须接着上次的位置，
  // 否则空游标会让服务端重放同一批消息——同一句指令被 agent 执行两次。
  let cursor = typeof state?.cursor === 'string' ? state.cursor : ''
  let failures = 0
  try { await call(baseUrl, 'ilink/bot/msg/notifystart', { token, timeoutMs: 10_000 }) } catch (error) {
    logger?.warn?.('[dsh-im/weixin] 上线通知失败：' + error.message)
  }
  const typingTickets = new Map()
  // 同一聊天的消息必须一条条跑（回复要按顺序落到对应轮次），不同聊天之间并行。
  // 关键：绝不能 await onMessage 阻塞下面的长轮询——一条跑 30 分钟的长任务
  // 会把整条微信通道堵死，之后所有消息都收不到，直到它结束。
  const chatQueues = new Map()
  // 命令（/new、/status 等）走单独的急件队列：长任务还在跑时也要立刻处理，
  // 否则用户发 /new 会被前一条消息堵住，看起来像「创建新会话很慢」。
  const urgentQueues = new Map()
  const enqueue = (chatId, task, urgent = false) => {
    const queues = urgent ? urgentQueues : chatQueues
    const previous = queues.get(chatId) ?? Promise.resolve()
    const guarded = previous.then(task, task).catch((error) => {
      logger?.error?.('[dsh-im/weixin] 队列任务失败：' + (error?.message ?? error))
    })
    queues.set(chatId, guarded)
    void guarded.then(() => { if (queues.get(chatId) === guarded) queues.delete(chatId) })
  }
  const ticketFor = async (userId, contextToken) => {
    const cached = typingTickets.get(userId)
    if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return cached.ticket
    const config = await getConfig({ token, baseUrl, userId, contextToken })
    const ticket = typeof config?.typing_ticket === 'string' ? config.typing_ticket : undefined
    if (ticket) typingTickets.set(userId, { ticket, at: Date.now() })
    return ticket
  }
  const setTyping = async (userId, status, contextToken) => {
    if (!typing) return
    try {
      const ticket = await ticketFor(userId, contextToken)
      if (!ticket) return
      await sendTyping({ token, baseUrl, userId, typingTicket: ticket, status })
    } catch (error) {
      logger?.debug?.('[dsh-im/weixin] typing 失败：' + (error?.message ?? error))
      onEvent?.({ event: 'weixin-typing-error', message: String(error?.message ?? error) })
    }
  }

  while (!signal?.aborted) {
    let page
    try {
      page = await call(baseUrl, 'ilink/bot/getupdates', { token, body: { get_updates_buf: cursor }, timeoutMs: 40_000, signal })
      failures = 0
    } catch (error) {
      // 插件卸载主动 abort 不算失败，直接退出，别记成错误。
      if (signal?.aborted) return
      // -14 是令牌失效；-1 是未授权的同族错误。重试不会自愈，交给外层停下提示重新扫码。
      if (String(error?.code) === '-14' || String(error?.code) === '-1' || error?.fatal === true) {
        const fatal = new Error('微信令牌已失效，请重新扫码登录')
        fatal.code = 'TOKEN_INVALID'
        fatal.fatal = true
        throw fatal
      }
      // -2 是频率/配额限制：退避等一会儿，但不算失败次数，否则连击会加重限流。
      if (String(error?.code) === '-2') {
        logger?.warn?.('[dsh-im/weixin] 触发频率限制，等待 30 秒后继续')
        onEvent?.({ event: 'weixin-rate-limited', message: String(error?.message ?? error) })
        await new Promise((resolve) => setTimeout(resolve, 30_000))
        continue
      }
      failures += 1
      logger?.warn?.('[dsh-im/weixin] 拉取消息失败（第 ' + failures + ' 次）：' + (error?.message ?? error))
      if (failures >= 3) throw error
      await new Promise((resolve) => setTimeout(resolve, Math.min(2000 * failures, 10_000)))
      continue
    }
    // fetch 返回后立刻复查：abort 可能发生在等待期间，这批消息不能再处理。
    if (signal?.aborted) return
    if (typeof page?.get_updates_buf === 'string') { cursor = page.get_updates_buf; if (state) state.cursor = cursor }
    for (const message of Array.isArray(page?.msgs) ? page.msgs : []) {
      if (message?.message_type === 2) continue
      const text = textOf(message)
      const chatId = message?.from_user_id
      if (!chatId) continue
      // 图片/文件/纯语音没有文字：静默丢弃的话用户永远等不到回复，
      // 在排查时还会被误判成「通道挂了」。明确回一句不支持。
      if (!text) {
        onEvent?.({ event: 'weixin-unsupported', chat: 'weixin:' + chatId, itemTypes: (message?.item_list ?? []).map((item) => item?.type) })
        enqueue(chatId, async () => {
          if (signal?.aborted) return
          try {
            await send({ token, baseUrl, to: chatId, contextToken: message?.context_token, text: '暂时只支持文字消息，图片/文件/语音请用文字描述一下需求。' })
            onEvent?.({ event: 'weixin-reply', channel: 'weixin', bytes: 0, unsupported: true })
          } catch (error) {
            logger?.warn?.('[dsh-im/weixin] 不支持消息的提示发送失败：' + (error?.message ?? error))
          }
        })
        continue
      }
      const contextToken = message?.context_token
      const arrivedAt = Date.now()
      // 斜杠命令走急件队列：长任务还在跑时也能立刻处理 /new，不用排队。
      const urgent = typeof isCommand === 'function' && Boolean(isCommand(text))
      // 急件进来时普通队列里还有任务在跑：回复里带一句说明，让用户知道旧任务没结束。
      const busy = urgent && chatQueues.has(chatId)
      // 只入队，不 await：长轮询要立刻回去拉下一条，否则一条长任务会把通道堵死。
      const runTask = async () => {
        // 插件已卸载就不要再往旧 peer 上发请求了。
        if (signal?.aborted) return
        await setTyping(chatId, 1, contextToken)
        // 长任务期间每 4 秒续一次，让微信顶部一直显示「对方正在输入」。
        // 「正在输入」最多续 5 分钟：再久也没有意义，还会按 4 秒一条的速度空烧接口。
        const typingStartedAt = Date.now()
        const keepTyping = setInterval(() => {
          if (signal?.aborted || Date.now() - typingStartedAt > 5 * 60_000) {
            clearInterval(keepTyping)
            return
          }
          void setTyping(chatId, 1, contextToken)
        }, 4000)
        try {
          await onMessage({ chatId, text, contextToken, arrivedAt, busy })
        } catch (error) {
          logger?.error?.('[dsh-im/weixin] 处理消息失败：' + (error?.message ?? error))
        } finally {
          clearInterval(keepTyping)
          void setTyping(chatId, 2, contextToken)
        }
      }
      // 当前聊天已有任务在跑：普通消息不再排到队尾，立即按引导提交；
      // 命令仍走急件队列，避免 /new 等被长任务挡住。
      if (!urgent && chatQueues.has(chatId)) {
        void runTask()
        continue
      }
      enqueue(chatId, runTask, urgent)
    }
  }
}
