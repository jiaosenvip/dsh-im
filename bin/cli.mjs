#!/usr/bin/env node
/** dsh-im 的命令行：所有配置都能在配置页里改，这里用于无界面环境或脚本化。 */
import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { configPath, loadConfig, mutateConfig, parseModelSpec } from '../src/config.mjs'
import { beginLogin, pollLogin } from '../src/channels/weixin.mjs'

const require = createRequire(import.meta.url)
const VERSION = (() => {
  try { return String(require('../package.json').version) } catch { return '0.0.0' }
})()

function usage() {
  console.log([
    'dsh-im ' + VERSION,
    '',
    '用法：',
    '  dsh-im status                          查看当前配置（凭据脱敏）',
    '  dsh-im login-weixin                    扫码登录微信，保存 token',
    '  dsh-im set-wecom <botId> <secret>      填写企业微信智能机器人凭据',
    '  dsh-im set-model <weixin|wecom> <provider/model|off>',
    '                                         设置通道默认模型（只对新会话生效）',
    '  dsh-im set-workspace <目录>            指定新会话的默认工作目录',
    '  dsh-im set-preset <名称>               指定新会话的 agent preset',
    '  dsh-im enable <weixin|wecom>           启用通道（15 秒内自动生效）',
    '  dsh-im disable <weixin|wecom>          停用通道',
    '',
    '配置文件：' + configPath(),
  ].join('\n'))
}
const mask = (value) => (typeof value === 'string' && value.length > 8 ? value.slice(0, 4) + '••••' + value.slice(-4) : value ? '••••' : '')
const fail = (message) => { console.error(message); process.exit(1) }

const [command, ...args] = process.argv.slice(2)
if (command === '--help' || command === '-h' || command === 'help') { usage(); process.exit(0) }
if (command === '--version' || command === '-v') { console.log(VERSION); process.exit(0) }
const config = await loadConfig()

if (command === 'status' || !command) {
  console.log(JSON.stringify({
    configPath: configPath(),
    cwd: config.cwd ?? '(未设置)',
    agentPreset: config.agentPreset ?? '(默认)',
    weixin: { enabled: config.weixin?.enabled === true, token: mask(config.weixin?.token), baseUrl: config.weixin?.baseUrl ?? '', model: config.weixin?.model ?? '' },
    wecom: { enabled: config.wecom?.enabled === true, botId: mask(config.wecom?.botId), secret: mask(config.wecom?.secret), model: config.wecom?.model ?? '' },
  }, null, 2))
  process.exit(0)
}

if (command === 'login-weixin') {
  const qrcode = await import('qrcode')
  const started = await beginLogin()
  console.log('请用微信扫描下面的二维码，或在手机微信里打开链接：')
  console.log(started.url)
  try { console.log(await qrcode.toString(started.url, { type: 'terminal', small: true })) } catch { /* 终端不支持图形就只显示链接 */ }
  const { createInterface } = await import('node:readline/promises')
  let verifyCode = ''
  for (;;) {
    const result = await pollLogin({ qrcode: started.qrcode, verifyCode })
      if (result.status === 'confirmed') {
      await mutateConfig((current) => ({ ...current, weixin: { ...current.weixin, enabled: true, ...result.credentials } }))
      console.log('登录成功，已保存到 ' + configPath())
      process.exit(0)
    }
    if (result.status === 'need_verifycode') {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      verifyCode = (await rl.question('请输入手机上的关联码：')).trim()
      rl.close()
      continue
    }
    if (result.status === 'expired' || result.status === 'verify_code_blocked') {
      console.error('二维码已失效，请重新运行 login-weixin')
      process.exit(1)
    }
  }
}

if (command === 'set-wecom') {
  const [botId, secret] = args
  if (!botId || !secret) fail('用法：dsh-im set-wecom <botId> <secret>')
  await mutateConfig((current) => ({ ...current, wecom: { ...current.wecom, enabled: true, botId, secret } }))
  console.log('已保存企业微信凭据；机器人会在 15 秒内连接')
  process.exit(0)
}

if (command === 'set-model') {
  const [channel, spec] = args
  if (!['weixin', 'wecom'].includes(channel) || !spec) fail('用法：dsh-im set-model <weixin|wecom> <provider/model|off>')
  if (spec !== 'off' && !parseModelSpec(spec)) fail('模型格式应为 provider/model（例如 deepseek/deepseek-flash），或 off')
  await mutateConfig((current) => ({ ...current, [channel]: { ...current[channel], model: spec === 'off' ? undefined : spec } }))
  console.log(channel + ' 默认模型：' + (spec === 'off' ? '（沿用 DSH 默认）' : spec) + '；只对新建会话生效')
  process.exit(0)
}

if (command === 'set-workspace' || command === 'set-preset') {
  const [value] = args
  if (!value) fail('缺少参数')
  let workspacePath
  if (command === 'set-workspace') {
    if (!existsSync(value)) fail('目录不存在：' + value)
    if (!statSync(value).isDirectory()) fail('不是目录：' + value)
    workspacePath = resolve(value)
  } else {
    if (!value.trim()) fail('Preset 不能为空')
  }
  await mutateConfig((current) => command === 'set-workspace'
    ? { ...current, cwd: workspacePath }
    : { ...current, agentPreset: value })
  console.log('已保存')
  process.exit(0)
}

if (command === 'enable' || command === 'disable') {
  const channel = args[0]
  if (!['weixin', 'wecom'].includes(channel)) fail('通道只能是 weixin 或 wecom')
  if (command === 'enable' && channel === 'weixin' && !config.weixin?.token) fail('微信还没有登录 token，先运行 login-weixin 或扫码登录')
  await mutateConfig((current) => ({ ...current, [channel]: { ...current[channel], enabled: command === 'enable' } }))
  console.log(channel + ' 已' + (command === 'enable' ? '启用' : '停用') + '；插件每 15 秒重读配置，无需重启')
  process.exit(0)
}

usage()
process.exit(1)
