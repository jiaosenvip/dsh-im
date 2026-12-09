/**
 * 回复正文里的「本地文件链接」解析（通道侧兜底）。
 *
 * 为什么要有它：文件标记 [[file:...]] 要模型主动写，模型偶尔漏写、只把
 * 成果写成 markdown 链接时，用户收到的就是一条点不开的本地路径。这里把
 * 「明确指向允许目录内真实文件」的链接自动转成附件，和标记一样由插件兜底。
 *
 * 边界（刻意保守）：
 * 1. 只认 [名字](绝对路径) / ![名字](绝对路径) 这种显式链接，不猜行内裸路径；
 * 2. 围栏代码块与行内代码里的内容一律不处理，那是文档示例；
 * 3. 目标必须真实存在、是普通文件、扩展名在白名单内、真实路径落在允许目录内；
 * 4. 单轮最多 limit 个，同一文件只发一次；
 * 5. 被接受的链接在正文里替换成链接文字（或文件名），避免「卡片 + 打不开的链接」并存。
 */

import { stat, realpath } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fenceRegions } from './markdown.mjs'
import { insidePath } from './paths.mjs'

const INLINE_CODE = /`[^`\n]*`/g
// 目标允许一层成对括号：Windows 的「报表 (1).xlsx」很常见，旧正则直接漏掉整条链接。
const LINK = /(!?)\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g
const PLACEHOLDER = /[<>{}$*?]/
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\\|\/)/
// markdown 链接的 title 后缀（ "标题" / '标题' / (标题)）不是路径的一部分。
const TITLE_SUFFIX = /\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/

/** 允许自动发送的扩展名：文档、表格、图片、压缩包、常见脚本与网页。 */
export const DEFAULT_EXTS = new Set([
  '.md', '.txt', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml',
  '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.pdf', '.rtf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.zip', '.7z', '.rar', '.gz', '.tar',
  '.py', '.ps1', '.sh', '.js', '.mjs', '.ts', '.sql', '.html', '.htm',
])

const isWindows = () => process.platform === 'win32'

/**
 * 校验一个链接目标。返回 { ok: true, path } 或 { ok: false, reason }。
 * reason 用于 trace，方便事后对账「为什么这条没发」。
 */
async function validate(target, roots, exts, maxBytes) {
  let raw = String(target).trim()
  const angle = /^<(.+)>$/.exec(raw)
  if (angle) raw = angle[1].trim()
  raw = raw.replace(TITLE_SUFFIX, '').trim()
  if (/^file:\/\//i.test(raw)) {
    try { raw = fileURLToPath(raw) } catch { return { ok: false, reason: 'bad-url' } }
  } else if (/%[0-9A-Fa-f]{2}/.test(raw)) {
    // 裸路径里的 %20 等转义：解码后再校验（file:// 已由 fileURLToPath 负责）。
    try { raw = decodeURIComponent(raw) } catch { /* 解码失败按原样处理 */ }
  }
  if (!raw || PLACEHOLDER.test(raw)) return { ok: false, reason: 'placeholder' }
  if (!ABSOLUTE.test(raw)) return { ok: false, reason: 'not-absolute' }
  const filePath = resolve(raw)
  if (exts.size > 0 && !exts.has(extname(filePath).toLowerCase())) return { ok: false, reason: 'extension' }
  if (!roots.length) return { ok: false, reason: 'no-root' }
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return { ok: false, reason: 'not-file' }
    if (info.size > maxBytes) return { ok: false, reason: 'too-large' }
    // resolve 只做字符串折叠，链接可以绕过它指向工作区外：拿真实路径再比一次。
    const realFile = await realpath(filePath).catch(() => filePath)
    const realRoots = await Promise.all(roots.map((base) => realpath(base).catch(() => base)))
    if (!realRoots.some((base) => insidePath(base, realFile))) return { ok: false, reason: 'outside' }
  } catch {
    return { ok: false, reason: 'missing' }
  }
  return { ok: true, path: filePath }
}

/**
 * @param {string} text 回复正文
 * @param {{ roots?: string[], limit?: number, maxBytes?: number, exts?: Set<string> | string[] }} options
 * @returns {Promise<{ content: string, targets: string[], skipped: Array<{ target: string, reason: string }> }>}
 *   targets 是校验通过的绝对路径（去重后的），content 是把已接受链接换成文字后的正文。
 */
export async function extractFileLinks(text, options = {}) {
  const source = String(text ?? '')
  const roots = (Array.isArray(options.roots) ? options.roots : [])
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => resolve(item.trim()))
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 6
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 50 * 1024 * 1024
  const exts = options.exts instanceof Set ? options.exts : new Set(options.exts ?? DEFAULT_EXTS)

  const lines = source.split(/\r?\n/)
  const candidates = []
  const { skip } = fenceRegions(lines)
  for (let index = 0; index < lines.length; index += 1) {
    if (skip.has(index)) continue
    const line = lines[index]
    // 行内代码整体换成等长空格再匹配：链接就在代码里的示例不会被提取，索引仍然可用。
    const masked = line.replace(INLINE_CODE, (match) => ' '.repeat(match.length))
    LINK.lastIndex = 0
    let match = LINK.exec(masked)
    while (match !== null) {
      candidates.push({
        line: index,
        start: match.index,
        end: match.index + match[0].length,
        label: match[2].trim(),
        target: match[3].trim(),
      })
      match = LINK.exec(masked)
    }
  }

  const targets = []
  const skipped = []
  const seen = new Set()
  for (const candidate of candidates) {
    const verdict = await validate(candidate.target, roots, exts, maxBytes)
    if (!verdict.ok) {
      skipped.push({ target: candidate.target, reason: verdict.reason })
      continue
    }
    const key = isWindows() ? verdict.path.toLowerCase() : verdict.path
    candidate.path = verdict.path
    if (seen.has(key)) {
      // 同一文件重复出现：正文里照样换成文字，附件只发一份。
      skipped.push({ target: candidate.target, reason: 'duplicate' })
      candidate.replace = true
      continue
    }
    if (targets.length >= limit) {
      skipped.push({ target: candidate.target, reason: 'limit' })
      continue
    }
    seen.add(key)
    targets.push(verdict.path)
    candidate.replace = true
  }

  const byLine = new Map()
  for (const candidate of candidates) {
    if (!candidate.replace) continue
    const label = candidate.label || basename(candidate.path)
    const edits = byLine.get(candidate.line) ?? []
    edits.push({ start: candidate.start, end: candidate.end, text: label })
    byLine.set(candidate.line, edits)
  }
  const content = lines.map((line, index) => {
    const edits = byLine.get(index)
    if (!edits) return line
    let result = line
    // 从后往前替换，前面的索引不会失效。
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
    }
    return result
  }).join('\n')

  return { content, targets, skipped }
}
