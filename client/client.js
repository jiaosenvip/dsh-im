window.__ModuleLoader__.load({
  id: 'dsh-im',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let call = async () => { throw new Error('not ready') }

    const PANEL_ID = 'dsh-im'
    const LABEL = '消息'
    const muted = { color: 'var(--dsw-alias-label-secondary, #666)', fontSize: 12, lineHeight: 1.6 }
    const mono = { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 }
    const card = { border: '0.5px solid var(--dsw-alias-border-l2, #ddd)', borderRadius: 12, padding: 16, marginBottom: 14 }
    const row = { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }
    const button = { padding: '5px 12px', borderRadius: 8, cursor: 'pointer', fontSize: 13, border: '1px solid var(--dsw-alias-border-l2, #ccc)', background: 'transparent', color: 'inherit' }
    const input = { flex: '1 1 160px', minWidth: 140, padding: '6px 10px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2, #ccc)', background: 'transparent', color: 'inherit' }
    const dot = (on) => h('span', { style: { width: 8, height: 8, borderRadius: 4, display: 'inline-block', background: on ? '#2ea043' : '#bbb' } })

    // 渠道图标：微信绿 / 企微蓝的圆角方块 + 白色对话气泡。
    function ChannelIcon({ color, size = 18 }) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, style: { display: 'block' } },
        h('rect', { x: 1, y: 1, width: 22, height: 22, rx: 6, fill: color }),
        h('path', { d: 'M7.5 8.2h9a1.6 1.6 0 0 1 1.6 1.6v4.2a1.6 1.6 0 0 1-1.6 1.6h-4.7l-2.9 2.3v-2.3H7.5a1.6 1.6 0 0 1-1.6-1.6V9.8a1.6 1.6 0 0 1 1.6-1.6Z', fill: '#fff' }),
        h('circle', { cx: 9.6, cy: 11.7, r: 0.9, fill: color }),
        h('circle', { cx: 12, cy: 11.7, r: 0.9, fill: color }),
        h('circle', { cx: 14.4, cy: 11.7, r: 0.9, fill: color }))
    }

    /** 通道默认模型选择：保存到 config.json 的 weixin.model / wecom.model。 */
    function ModelPicker({ channel, current }) {
      const [catalog, setCatalog] = React.useState(null)
      const [value, setValue] = React.useState(current ?? '')
      const [message, setMessage] = React.useState('')
      React.useEffect(() => {
        call('models').then(setCatalog).catch((error) => setMessage('模型列表加载失败：' + String(error?.message ?? error)))
      }, [])
      React.useEffect(() => { setValue(current ?? '') }, [current])
      const save = async () => {
        setMessage('')
        try {
          await call('channel.model', { channel, model: value })
          setMessage('已保存，新建会话时生效')
        } catch (error) { setMessage(String(error?.message ?? error)) }
      }
      const groups = (catalog?.groups ?? []).map((group) => h('optgroup', { key: group.id, label: group.name + '（' + group.id + '）' },
        group.models.map((model) => h('option', { key: group.id + '/' + model.id, value: group.id + '/' + model.id }, model.id + ' — ' + model.name))))
      return h('div', { style: { ...row, marginTop: 4 } },
        h('span', { style: muted }, '默认模型'),
        h('select', { style: { ...input, minWidth: 240 }, value, onChange: (event) => setValue(event.target.value) },
          h('option', { value: '' }, '沿用 DSH 默认'),
          groups),
        h('button', { style: button, onClick: save }, '保存模型'),
        message ? h('span', { style: muted }, message) : null)
    }

    function WeixinCard() {
      const [state, setState] = React.useState(null)
      const [qr, setQr] = React.useState(null)
      const [status, setStatus] = React.useState('')
      const [verify, setVerify] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      React.useEffect(() => { call('state').then(setState).catch((e) => setError(String(e?.message ?? e))) }, [])

      // 二维码轮询：拿到 confirmed/expired 就停。
      // 用递归 setTimeout 而不是 setInterval：单次 poll 在宿主侧最长要 40 秒，
      // setInterval 会堆出几十个并发请求，而且响应乱序时会把「已连接」刷回「等待扫码」。
      React.useEffect(() => {
        if (!qr) return undefined
        let stopped = false
        let timer = null
        let failures = 0
        const stop = () => { stopped = true; if (timer) { clearTimeout(timer); timer = null } }
        const tick = async () => {
          if (stopped) return
          setError('')
          try {
            const result = await call('weixin.poll')
            if (stopped) return
            if (result.status === 'confirmed') {
              stop()
              setQr(null)
              setStatus('已连接')
              setState(await call('state'))
              return
            }
            if (result.status === 'need_verifycode') {
              setStatus('请在手机上确认后输入关联码')
            } else if (result.status === 'expired' || result.status === 'verify_code_blocked') {
              stop()
              setQr(null)
              setStatus('二维码已失效，请重新登录')
              return
            } else if (result.status === 'no-login') {
              // 宿主重启过或登录态已丢：继续轮询只会每 2 秒报一次错，直接收摊让用户重新扫码。
              stop()
              setQr(null)
              setStatus('登录流程已失效，请重新获取二维码')
              return
            } else {
              setStatus(result.status === 'scaned' ? '已扫码，请在手机上确认' : '等待扫码…')
            }
          } catch (e) {
            failures += 1
            if (!stopped) setError(String(e?.message ?? e))
            if (failures >= 3) {
              stop()
              setQr(null)
              setStatus('查询登录状态失败，请重新获取二维码')
              return
            }
          }
          if (!stopped) timer = setTimeout(tick, 2000)
        }
        timer = setTimeout(tick, 2000)
        return stop
      }, [qr])

      const start = async () => {
        setBusy(true); setError(''); setStatus('')
        try { setQr(await call('weixin.qr')) } catch (e) { setError(String(e?.message ?? e)) } finally { setBusy(false) }
      }
      const submitVerify = async () => {
        try { await call('weixin.verify', { code: verify }); setVerify('') } catch (e) { setError(String(e?.message ?? e)) }
      }
      const logout = async () => {
        try { setState(await call('weixin.disable')); setStatus('已退出登录') } catch (e) { setError(String(e?.message ?? e)) }
      }

      const loggedIn = state?.weixin?.loggedIn === true
      const enabled = state?.weixin?.enabled === true
      // 令牌失效时 Host 会停下通道并置 tokenInvalid；停用但保留 token 时也要如实显示，
      // 否则会「看着在线却不收消息」。
      const invalid = state?.weixin?.tokenInvalid === true
      const statusText = invalid
        ? '令牌已失效，请重新扫码'
        : !enabled
          ? (loggedIn ? '已停用（仍保留登录凭据）' : '已停用')
          : loggedIn ? ('已登录' + (state?.weixin?.userId ? ' ' + state.weixin.userId : '')) : '未登录'
      return h('div', { style: card },
        h('div', { style: row }, h(ChannelIcon, { color: '#07C160' }), h('strong', null, '微信'), dot(enabled && loggedIn && !invalid), h('span', { style: muted }, statusText)),
        h('div', { style: muted }, '扫码授权后，在微信里给机器人发消息就会交给 DSH 处理；回复发回同一个聊天。'),
        h('div', { style: { ...row, marginTop: 10 } },
          loggedIn && !invalid
            ? h('button', { style: button, onClick: logout }, '退出登录')
            : h('button', { style: button, onClick: start, disabled: busy }, busy ? '获取二维码…' : invalid ? '重新登录' : '扫码登录')),
        h(ModelPicker, { channel: 'weixin', current: state?.weixin?.model }),
        qr ? h('div', null,
          h('img', { src: qr.image, width: 240, height: 240, alt: '微信登录二维码' }),
          h('div', { style: muted }, qr.url),
          status ? h('div', { style: muted }, status) : null,
          h('div', { style: row },
            h('input', { style: input, value: verify, placeholder: '手机上显示的关联码', onChange: (event) => setVerify(event.target.value) }),
            h('button', { style: button, onClick: submitVerify }, '提交')),
        ) : (status ? h('div', { style: muted }, status) : null),
        error ? h('div', { style: { ...muted, color: '#d1242f' } }, error) : null)
    }

    function WecomCard() {
      const [state, setState] = React.useState(null)
      const [botId, setBotId] = React.useState('')
      const [secret, setSecret] = React.useState('')
      const [message, setMessage] = React.useState('')
      const [error, setError] = React.useState('')
      const [guideOpen, setGuideOpen] = React.useState(false)
      const [timedOut, setTimedOut] = React.useState(false)

      React.useEffect(() => { call('state').then(setState).catch((e) => setError(String(e?.message ?? e))) }, [])

      const configured = state?.wecom?.configured === true
      const enabled = state?.wecom?.enabled === true
      const connected = state?.wecom?.connected === true
      const connectError = state?.wecom?.error ?? ''
      // 掩码格式的已保存 botId；输入框默认显示它，用户重填后才算「换凭据」。
      const savedBotId = state?.wecom?.botId ?? ''
      const editing = Boolean((botId && botId !== savedBotId) || secret)
      // 已配置、已启用、还没连上也没有失败原因：就是「连接中」（换凭据编辑中不算）。
      const connecting = configured && enabled && !connected && !connectError && !editing

      // 保存凭据后轮询连接结果：企微没有扫码授权，凭据对不对只能靠连接验证。
      // 轮询最多约 30 秒，把「正在连接…」变成明确的「已连接」或失败原因。
      React.useEffect(() => {
        if (!connecting) { setTimedOut(false); return undefined }
        let stopped = false
        let timer = null
        let round = 0
        const tick = async () => {
          if (stopped) return
          round += 1
          try {
            const next = await call('state')
            if (stopped) return
            setState(next)
            if (next?.wecom?.connected || next?.wecom?.error) return
          } catch { /* 下一轮再试 */ }
          if (round >= 15) { setTimedOut(true); return }
          timer = setTimeout(tick, 2000)
        }
        timer = setTimeout(tick, 2000)
        return () => { stopped = true; if (timer) clearTimeout(timer) }
      }, [connecting])

      // 连接结果落地后，把保存时的「正在连接…」更新成结论。
      React.useEffect(() => {
        if (connected) setMessage('已连接 ✓ 现在可以在企业微信里给机器人发消息了')
        else if (connectError) setMessage('')
      }, [connected, connectError])

      const save = async () => {
        setError(''); setMessage('')
        try {
          // botId 没重填时不传：宿主沿用已保存的真实 botId（掩码不是真 id，不能回传）。
          setState(await call('wecom.save', { botId: botId || undefined, secret: secret || undefined }))
          setBotId(''); setSecret('')
          setMessage('已保存，正在连接…')
        } catch (e) { setError(String(e?.message ?? e)) }
      }
      const stop = async () => {
        // 退出登录：断开通道但保留凭据，输入框回到掩码占位，随时「重新登录」。
        try { setState(await call('wecom.disable')); setMessage('已退出登录') } catch (e) { setError(String(e?.message ?? e)) }
      }
      const enable = async () => {
        // 重新登录：凭据已在配置里，不用重填，直接打开开关让通道重连。
        try { setState(await call('wecom.enable')); setMessage('正在连接…') } catch (e) { setError(String(e?.message ?? e)) }
      }

      // 三态状态点：绿=已连接，红=连接失败，橙=连接中，灰=未配置/已停用。
      const statusKind = !configured ? 'off' : !enabled ? 'paused' : connected ? 'ok' : connectError ? 'err' : 'wait'
      const statusText = !configured
        ? '未配置'
        : !enabled
          ? '已退出登录'
          : connected
            ? ('已连接' + (state?.wecom?.botId ? ' ' + state.wecom.botId : ''))
            : connectError
              ? '连接失败'
              : '连接中…'
      const statusDot = (kind) => h('span', {
        style: {
          width: 8, height: 8, borderRadius: 4, display: 'inline-block',
          background: kind === 'ok' ? '#2ea043' : kind === 'err' ? '#d1242f' : kind === 'wait' ? '#d29922' : '#bbb',
        },
      })
      return h('div', { style: card },
        h('div', { style: row }, h(ChannelIcon, { color: '#0082EF' }), h('strong', null, '企业微信'), statusDot(statusKind), h('span', { style: muted }, statusText)),
        h('div', { style: muted }, '填智能机器人的 Bot ID 与 Secret；单聊直接回复，群里需要 @机器人。'),
        // 企微机器人是服务端凭据模式，没有微信那样的扫码授权流程；把获取凭据的路径给全。
        h('div', { style: { ...row, marginTop: 4 } },
          h('button', { style: button, onClick: () => setGuideOpen(!guideOpen) }, guideOpen ? '收起获取步骤' : '如何获取 Bot ID 和 Secret')),
        guideOpen ? h('ol', { style: { ...muted, margin: '4px 0 0', paddingLeft: 20 } },
          h('li', null, '打开企业微信工作台-智能机器人，创建机器人；'),
          h('li', null, '在机器人详情里复制 Bot ID（机器人 ID）和 Secret；'),
          h('li', null, '回到本页填入并点「保存并连接」，状态点变绿、显示「已连接」即接入成功。')) : null,
        h('div', { style: { ...row, marginTop: 10 } },
        // 已配置时 Bot ID 默认显示掩码占位；用户重填才覆盖（掩码不是真 id，不会被提交）。
          h('input', { style: input, placeholder: savedBotId ? savedBotId + '（已保存，留空沿用）' : 'Bot ID', value: botId, onChange: (event) => setBotId(event.target.value) }),
          h('input', { style: input, placeholder: configured ? 'Secret 已保存，输入可更换' : 'Secret', type: 'password', value: secret, onChange: (event) => setSecret(event.target.value) })),
        // 微信式单一主按钮：连接中显示「退出登录」；退出后凭据仍在，输入框显示掩码、按钮变「重新登录」；
        // 用户在输入框重填凭据时按钮变「保存并连接」。三种状态不并列出现。
        h('div', { style: row },
          editing || !configured
            ? h('button', { style: button, onClick: save, disabled: !secret || (!configured && !botId) }, '保存并连接')
            : enabled
              ? h('button', { style: button, onClick: stop }, '退出登录')
              : h('button', { style: button, onClick: enable }, '重新登录')),
        h(ModelPicker, { channel: 'wecom', current: state?.wecom?.model }),
        connecting && timedOut ? h('div', { style: { ...muted, color: '#d29922' } }, '仍未连接：请检查 Bot ID / Secret 是否正确；修改后重新「保存并连接」会立刻重试。') : null,
        message ? h('div', { style: muted }, message) : null,
        connectError ? h('div', { style: { ...muted, color: '#d1242f' } }, '连接失败：' + connectError) : null,
        error ? h('div', { style: { ...muted, color: '#d1242f' } }, error) : null)
    }

    function ImPanel() {
      // 命令清单由 Host 的 state 接口下发，和 /help 共用一份，不在客户端另存一份。
      const [commands, setCommands] = React.useState([])
      React.useEffect(() => {
        call('state')
          .then((value) => setCommands(Array.isArray(value?.commands) ? value.commands : []))
          .catch(() => {})
      }, [])
      const commandRows = commands.flatMap((item) => [
        h('code', { key: item.cmd, style: mono }, item.cmd),
        h('span', { key: item.cmd + ':desc', style: muted }, item.desc),
      ])
      return h('div', { style: { height: '100%', overflowY: 'auto', padding: '28px 32px' } },
        h('div', { style: { maxWidth: 760 } },
          h('h2', { style: { fontSize: 20, margin: '0 0 6px' } }, LABEL),
          h('div', { style: { ...muted, marginBottom: 18 } },
            '在微信或企业微信里发消息，由当前 DSH 的 agent 处理；每个聊天对应一个会话，默认归到配置里指定的工作区。两个通道可以各设一个默认模型，只对之后新建的会话生效。'),
          h(WeixinCard),
          h(WecomCard),
          h('div', { style: { ...muted, marginTop: 6, marginBottom: 8 } }, '聊天里可用的命令（发消息时直接输入）：'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 16px', alignItems: 'baseline' } }, commandRows)))
    }

    function ImIcon({ size = 20 }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none', color: 'inherit', opacity: 0.75 },
      },
      h('path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H9l-4 3.2V16H6.5A2.5 2.5 0 0 1 4 13.5v-8Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' }),
      h('circle', { cx: 8.5, cy: 9.5, r: 1.2, fill: 'currentColor' }),
      h('circle', { cx: 12.5, cy: 9.5, r: 1.2, fill: 'currentColor' }),
      h('circle', { cx: 16.5, cy: 9.5, r: 1.2, fill: 'currentColor' }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        call = async (method, payload) => {
          const response = await fetch('/plugins/dsh-im/api', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ method, payload }),
          })
          const data = await response.json().catch(() => ({ ok: false, error: 'HTTP ' + response.status }))
          if (!data.ok) throw new Error(data.error ?? '请求失败')
          return data.value
        }
        call('client-event', { event: 'apply' }).catch(() => {})
        // 左侧栏图标 + main 面板共用同一个 id：点图标切到本插件的设置页。
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, ImPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: LABEL }, ImIcon))
      },
    }
  },
})
