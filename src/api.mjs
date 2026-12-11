import QRCode from 'qrcode'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dataDir, loadConfig, mutateConfig, parseModelSpec } from './config.mjs'
import * as weixin from './channels/weixin.mjs'

const ROUTE = '/plugins/dsh-im/api'

/** 聊天命令：Host 的 /help 与配置页共用这一份清单。 */
export const COMMANDS = [
  { cmd: '/help', desc: '查看命令列表' },
  { cmd: '/status', desc: '通道、会话、模型、上下文、工作区' },
  { cmd: '/history [轮数]', desc: '按轮次总结会话；/history 5 看最近 5 轮' },
  { cmd: '/sessions', desc: '列出会话；/s <序号> 关联到该会话' },
  { cmd: '/new [标题]', desc: '立刻新开会话（/reset 同义）；带标题则用它（如 /new 历史研究）' },
  { cmd: '/models', desc: '列出模型；/models <序号> 或 <provider/model> 切换' },
  { cmd: '/file <路径>', desc: '把工作区里的文件发给你' },
  { cmd: '/restart', desc: '重启 DSH，完成后回一条消息' },
]

const CLIENT_EVENTS_MAX_BYTES = 2 * 1024 * 1024

async function logEvent(entry) {
  try {
    const file = join(dataDir(), 'client-events.jsonl')
    await mkdir(dirname(file), { recursive: true })
    // 这个文件以前没有上限：扫码期间客户端每 2 秒一次 poll，一天就是几万行，无限增长。
    try {
      const info = await stat(file)
      if (info.size > CLIENT_EVENTS_MAX_BYTES) await rename(file, file + '.old')
    } catch { /* 首次写入或文件不可读 */ }
    // 字段在前、时间在后：调用方不能伪造 at。日志含请求动作，首次创建时收紧权限。
    await appendFile(file, JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n', { mode: 0o600 })
  } catch { /* 诊断写入失败不影响主流程 */ }
}

/** 把模型配置压成 "provider/model" 文本；对象或字符串都接受。 */
function modelText(value) {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object' && typeof value.provider === 'string' && typeof value.model === 'string') return value.provider + '/' + value.model
  return ''
}

/** 配置页统一掩码：前 4 位 + ****，短 id 全掩（微信 userId 与企微 botId 同规则）。 */
function maskId(value) {
  const text = value ? String(value) : ''
  return text ? (text.length > 4 ? text.slice(0, 4) + '****' : '****') : ''
}

/**
 * 配置页的宿主侧处理器：一个方法一个动作，全部走 POST /plugins/dsh-im/api。
 * @param options - onChange/getCatalog/saveChannelModel/isTokenInvalid 回调。
 * @returns (method, payload) => 结果 的函数。
 */
export function createHandler({ onChange, logger, getCatalog, saveChannelModel, isTokenInvalid, getWecomStatus }) {
  let login = null

  async function state() {
    const config = await loadConfig()
    const botId = config.wecom?.botId ? String(config.wecom.botId) : ''
    const wecomStatus = typeof getWecomStatus === 'function' ? getWecomStatus() : null
    return {
      commands: COMMANDS,
      weixin: {
        enabled: config.weixin?.enabled === true,
        loggedIn: Boolean(config.weixin?.token),
        // 令牌失效后通道会停下并置这个标记，配置页据此提示重新扫码。
        tokenInvalid: typeof isTokenInvalid === 'function' && isTokenInvalid() === true,
        userId: maskId(config.weixin?.userId),
        model: modelText(config.weixin?.model),
      },
      wecom: {
        enabled: config.wecom?.enabled === true,
        // 手工改过的配置里 botId 可能是数字：maskId 里统一包 String()，state 不会在这里抛。
        // 短于 4 位的 id 不能「前 4 位 + ****」等于明文，所以短 id 全掩。
        botId: maskId(botId),
        configured: Boolean(config.wecom?.botId && config.wecom?.secret),
        model: modelText(config.wecom?.model),
        // 连接状态由通道的 wecom-connected/wecom-error 事件实时维护。企微没有扫码授权，
        // 配置页保存凭据后轮询这两个字段，把「正在连接…」变成「已连接」或失败原因。
        connected: wecomStatus?.connected === true,
        error: String(wecomStatus?.error ?? ''),
      },
    }
  }

  /** 读配置 → 改 → 原子写 → 通知通道重连 → 返回新状态；六个写动作共用。 */
  async function applyChange(mutate, changed) {
    await mutateConfig(mutate)
    onChange?.(changed)
    return state()
  }

  return async function handle(method, payload) {
    if (method === 'state') return state()

    if (method === 'weixin.qr') {
      const started = await weixin.beginLogin()
      if (!started?.url) throw new Error('微信服务没有返回二维码内容')
      // 先渲染成功再登记 login：渲染失败不能留下一个没人扫的二维码会话。
      const image = await QRCode.toDataURL(started.url, { margin: 1, width: 260 })
      login = { qrcode: started.qrcode, verifyCode: '' }
      return { url: started.url, image }
    }

    if (method === 'weixin.poll') {
      if (!login) return { status: 'no-login' }
      const result = await weixin.pollLogin({ qrcode: login.qrcode, verifyCode: login.verifyCode })
      if (result.status === 'confirmed') {
        await applyChange((config) => ({ ...config, weixin: { ...config.weixin, enabled: true, ...result.credentials } }), 'weixin')
        login = null
        return { status: 'confirmed' }
      }
      if (result.status === 'expired' || result.status === 'verify_code_blocked') login = null
      return { status: result.status }
    }

    if (method === 'weixin.verify') {
      if (!login) return { status: 'no-login' }
      login.verifyCode = String(payload?.code ?? '').trim()
      return { ok: true }
    }

    if (method === 'weixin.disable') {
      login = null
      // 退出登录：清掉 token，保留通道默认模型等其它设置。
      return applyChange((config) => ({ ...config, weixin: { ...config.weixin, enabled: false, token: undefined } }), 'weixin')
    }

    if (method === 'wecom.save') {
      // botId 可以省略（客户端只重填了 secret）：沿用已保存的真实 botId。
      // 客户端输入框默认显示的是掩码，掩码不是真 id，绝不能当 botId 存回去。
      const nextBotId = String(payload?.botId ?? '').trim()
      const secret = String(payload?.secret ?? '').trim()
      // 掩码只用于展示，绝不能当真实 botId 写回（2026-12-09 修复：UI 曾把 abcd**** 当输入提交）。
      if (nextBotId && nextBotId.includes('****')) throw new Error('Bot ID 不能包含掩码，请填写完整 Bot ID')
      if (!secret) throw new Error('secret 需要填写')
      return applyChange((config) => {
        const previous = config.wecom ?? {}
        const botId = nextBotId || previous.botId
        if (!botId) throw new Error('botId 需要填写')
        return { ...config, wecom: { ...previous, enabled: true, botId: String(botId), secret } }
      }, 'wecom')
    }

    if (method === 'wecom.disable') {
      // 停用但保留 botId/secret/模型，方便随时再启用。
      return applyChange((config) => ({ ...config, wecom: { ...config.wecom, enabled: false } }), 'wecom')
    }

    if (method === 'wecom.enable') {
      // 重新登录：凭据已在配置里，不需要重填，直接打开开关让通道重连。
      return applyChange((config) => ({ ...config, wecom: { ...config.wecom, enabled: true } }), 'wecom')
    }

    if (method === 'models') {
      if (typeof getCatalog !== 'function') throw new Error('模型目录不可用')
      const catalog = await getCatalog()
      return {
        default: catalog?.default ?? null,
        groups: (catalog?.groups ?? []).map((group) => ({
          id: group.id,
          name: group.name,
          models: (group.models ?? []).map((model) => ({ id: model.id, name: model.name })),
        })),
        failures: (catalog?.failures ?? []).map((failure) => ({ id: failure.id, message: failure.message })),
      }
    }

    if (method === 'channel.model') {
      if (typeof saveChannelModel !== 'function') throw new Error('保存模型不可用')
      const model = payload?.model ? String(payload.model) : ''
      // 与命令行同一口径：空串/off 表示清除，其余必须是 provider/model。
      if (model && model !== 'off' && !parseModelSpec(model)) throw new Error('模型格式应为 provider/model 或 off')
      await saveChannelModel(String(payload?.channel ?? ''), model === 'off' ? '' : model)
      return state()
    }

    if (method === 'client-event') {
      // 只接受固定形状的事件名，避免任意字段被原样写进日志。
      const event = String(payload?.event ?? '').trim()
      if (!/^[a-z][a-z0-9:_-]{0,40}$/i.test(event)) throw new Error('client-event 名称不合法')
      await logEvent({ event })
      return { ok: true }
    }

    throw new Error('unknown method: ' + method)
  }
}

/**
 * 把处理器挂到 DSH 的 webServer 上；需要 webServer 服务，没有就只记一条警告。
 * @param ctx - Host 插件上下文。
 * @param options - 见 createHandler。
 */
export function installApi(ctx, options) {
  const register = (webCtx) => {
    const webServer = webCtx?.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      warn(webCtx)?.warn?.('[dsh-im] 缺少 webServer，配置页接口不可用')
      return undefined
    }
    const handle = createHandler(options)
    // 宿主没有 effect 时不能直接调用，否则 register 阶段就 TypeError，整条路由都挂不上。
    const manage = (fn) => (typeof webCtx.effect === 'function' ? webCtx.effect(fn) : fn())
    return manage(() => webServer.register({
      kind: 'exact',
      path: ROUTE,
      handler: async (request, response) => {
       if (request.method !== 'POST') {
         response.writeHead(405, { allow: 'POST' })
         response.end()
         return
       }
        // 插件路由自身没有宿主级 CSRF 保护：只接受 JSON（跨站简单请求设置不了这个类型，
        // 必先预检而本路由不返回 CORS 头），并拒绝跨源 Origin / Sec-Fetch-Site。
        const contentType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
        if (contentType !== 'application/json') {
          response.writeHead(415, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ ok: false, error: 'content-type 必须是 application/json' }))
          return
        }
        const origin = request.headers.origin
        if (origin) {
          let sameOrigin = false
          try { sameOrigin = new URL(origin).host === String(request.headers.host ?? '') } catch { sameOrigin = false }
          if (!sameOrigin) {
            response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ ok: false, error: '跨源请求被拒绝' }))
            return
          }
        }
        const fetchSite = request.headers['sec-fetch-site']
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ ok: false, error: '跨站请求被拒绝' }))
          return
        }
        // 请求体必须有上限：配置页只发几十字节 JSON，没有上限时超大 body 会吃光内存。
        const MAX_BODY = 256 * 1024
        let body = {}
        try {
          const chunks = []
          let size = 0
          for await (const chunk of request) {
            size += chunk.length
            if (size > MAX_BODY) {
              response.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
              response.end(JSON.stringify({ ok: false, error: 'request body too large' }))
              return
            }
            chunks.push(Buffer.from(chunk))
          }
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch { body = null }
        // 请求体解析失败说明调用方发错了东西，回 400 比 200 + unknown method 好排查。
        if (!body || typeof body !== 'object') {
          if (!response.writableEnded && !response.destroyed) {
            response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ ok: false, error: '请求体不是合法的 JSON' }))
          }
          return
        }
        await logEvent({ event: 'request', method: body?.method })
        let payload
        try {
          payload = { ok: true, value: await handle(body?.method, body?.payload ?? {}) }
        } catch (error) {
          options.logger?.warn?.('[dsh-im] 配置页动作失败：' + (error?.message ?? error))
          // 内部错误里的 URL（含票据）不外传，完整原文只进宿主日志。
          payload = { ok: false, error: String(error?.message ?? error).replace(/https?:\/\/\S+/g, '<url>').slice(0, 300) }
        }
        // 客户端可能中途断开：往已销毁的响应上写头会抛 ERR_STREAM_WRITE_AFTER_END。
        if (response.writableEnded || response.destroyed) return
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify(payload))
      },
    }), 'dsh-im: api')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], register)
    return
  }
  register(ctx)
}

function warn(ctx) {
  return typeof ctx.logger === 'function' ? ctx.logger('dsh-im') : ctx.logger
}
