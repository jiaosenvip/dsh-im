/**
 * Markdown 围栏代码块状态机（filelinks / filemarks 共用）。
 *
 * 旧实现只看首字符、固定 0-3 空格缩进，导致：
 * - 3 个反引号开启、4 个反引号关闭被误判成关闭（示例里的路径被当附件）；
 * - 列表内 4 空格缩进的围栏整体失效。
 * 现在按 CommonMark 语义：记录开启字符与长度，关闭要求同字符且长度不小于开启长度；
 * 缩进上限放宽到 7 空格（覆盖列表项内的围栏）。
 */
const FENCE = /^ {0,7}(`{3,}|~{3,})/

/**
 * 扫描一组行，返回需要跳过的行号集合与未闭合围栏的起始行。
 * @param {string[]} lines
 * @returns {{ skip: Set<number>, openEnd: number | null }}
 */
export function fenceRegions(lines) {
  const skip = new Set()
  let open = null
  let openStart = -1
  for (let index = 0; index < lines.length; index += 1) {
    const matched = FENCE.exec(lines[index])
    if (matched) {
      const mark = matched[1]
      if (!open) {
        open = { char: mark[0], len: mark.length }
        openStart = index
        skip.add(index)
        continue
      }
      if (open.char === mark[0] && mark.length >= open.len) {
        skip.add(index)
        open = null
        openStart = -1
        continue
      }
      // 不同字符或更短：仍是围栏内的内容，不能当作关闭。
      skip.add(index)
      continue
    }
    if (open) skip.add(index)
  }
  return { skip, openEnd: openStart >= 0 ? openStart : null }
}