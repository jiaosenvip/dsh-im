/**
 * 路径边界判断：Windows 下大小写不敏感。
 * sendLocalFile（工作区放行判断）与 filelinks（真实路径校验）共用这一份，
 * 避免两处实现漂移（2026-12-09 排查：plugin.mjs 曾因大小写敏感误拒合法路径）。
 */
import { sep } from 'node:path'

const fold = (value) => (process.platform === 'win32' ? String(value).toLowerCase() : String(value))

/** target 是否落在 base 目录内（含 base 本身）。 */
export function insidePath(base, target) {
  const b = fold(base)
  const t = fold(target)
  return t === b || t.startsWith(b.endsWith(sep) ? b : b + sep)
}