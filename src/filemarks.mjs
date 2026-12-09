/**
 * 回复正文里的文件标记解析。
 *
 * 历史背景（2026-12-01）：标记原先用一条全文正则提取，结果把回复里
 * 「要这样写：[[file:<绝对路径>]]」这种语法示例也当成了真实指令，
 * 拿占位符去 stat，用户那边收到一条「发送文件失败：ENOENT」，
 * 而且示例里的路径还可能被误发出去。
 *
 * 现在收紧成四条规则：
 * 1. 标记必须独占一行（允许行首缩进与列表符号），行内出现的示例不处理；
 * 2. 围栏代码块（``` / ~~~）内的内容一律不处理，那通常是文档与示例；
 * 3. 目标里出现 < > { } $ * ? 等占位符特征时直接忽略，不是真实路径；
 * 4. 同一目标只保留一次，按首次出现顺序。
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const MARKER = /^\s*(?:[-*+]\s+)?\[\[file:([^\]\r\n]+)\]\]\s*$/
const PLACEHOLDER = /[<>{}$*?]/

/**
 * @param {string} text 回复正文
 * @returns {{ content: string, targets: string[] }} content 是去掉标记行后的正文
 */
export function extractFileMarkers(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const targets = []
  const kept = []
  let fence = null
  for (const line of lines) {
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch) {
      const mark = fenceMatch[1][0]
      if (fence === null) fence = mark
      else if (fence === mark) fence = null
      kept.push(line)
      continue
    }
    if (fence !== null) {
      kept.push(line)
      continue
    }
    const matched = MARKER.exec(line)
    if (!matched) {
      kept.push(line)
      continue
    }
    const target = matched[1].trim()
    if (!target || PLACEHOLDER.test(target)) {
      // 占位符示例：保留原文（它本来就是给人看的说明），不发送。
      kept.push(line)
      continue
    }
    if (!targets.includes(target)) targets.push(target)
    // 真实标记行从正文移除，文件随消息一起发出。
  }
  const content = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { content, targets }
}

/**
 * 兜底：正文里残留的 [[file:...]]（多为行内写法，extractFileMarkers 只认独占行）
 * 也不能原样发给用户——用户明确要求对话里不要出现 [[]]。
 * 围栏代码块内的内容视为代码示例，保持原样；其余位置一律移除并收集目标。
 *
 * @param {string} text
 * @returns {{ content: string, targets: string[] }}
 */
export function extractLooseFileMarkers(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const targets = []
  const kept = []
  let fence = null
  for (const line of lines) {
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch) {
      const mark = fenceMatch[1][0]
      if (fence === null) fence = mark
      else if (fence === mark) fence = null
      kept.push(line)
      continue
    }
    if (fence !== null) {
      kept.push(line)
      continue
    }
    const cleaned = line.replace(/\[\[file:([^\]\r\n]+)\]\]/g, (match, raw) => {
      const target = String(raw).trim()
      if (target && !PLACEHOLDER.test(target) && !targets.includes(target)) targets.push(target)
      return ''
    }).trimEnd()
    kept.push(cleaned)
  }
  const content = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { content, targets }
}
