/** 后端存的 [[200,399], [404,404]] → 输入框里的 ["200-399", "404"] */
export function rangesToTags(ranges) {
  return (ranges ?? []).map((r) =>
    Array.isArray(r) ? (r[0] === r[1] ? String(r[0]) : `${r[0]}-${r[1]}`) : String(r),
  )
}

/** 后端 config → 表单初始值 */
export function configToFormValues(type, config) {
  const c = config ?? {}
  if (type === 'http') {
    return {
      scheme: c.scheme ?? 'http',
      method: c.method ?? 'GET',
      path: c.path ?? '/',
      host_header: c.host_header ?? '',
      expected_statuses: rangesToTags(c.expected_statuses),
      contains: c.contains ?? '',
      verify_tls: c.verify_tls ?? true,
    }
  }
  if (type === 'redis') return { password: c.password ?? '' }
  if (type === 'postgres') {
    return { user: c.user ?? 'postgres', password: c.password ?? '', database: c.database ?? 'postgres' }
  }
  if (type === 'mysql') return { user: c.user ?? 'root', password: c.password ?? '', database: c.database ?? '' }
  return {}
}

/** 表单值 → 后端 config：只保留该类型认识的字段；等于默认值 / 为空的不下发（后端对未知字段会直接拒绝）。 */
export function buildCheckConfig(type, raw) {
  const c = raw ?? {}
  const out = {}
  if (type === 'http') {
    out.scheme = c.scheme || 'http'
    out.method = c.method || 'GET'
    if (c.path?.trim() && c.path.trim() !== '/') out.path = c.path.trim()
    if (c.host_header?.trim()) out.host_header = c.host_header.trim()
    const statuses = (c.expected_statuses ?? []).map((s) => String(s).trim()).filter(Boolean)
    if (statuses.length && !(statuses.length === 1 && statuses[0] === '200-399')) {
      out.expected_statuses = statuses
    }
    if (c.contains?.trim()) out.contains = c.contains.trim()
    if (c.verify_tls === false) out.verify_tls = false
  } else if (type === 'redis') {
    if (c.password) out.password = c.password
  } else if (type === 'postgres') {
    out.user = c.user?.trim() || 'postgres'
    out.database = c.database?.trim() || 'postgres'
    if (c.password) out.password = c.password
  } else if (type === 'mysql') {
    out.user = c.user?.trim() || 'root'
    if (c.database?.trim()) out.database = c.database.trim()
    if (c.password) out.password = c.password
  }
  return out
}
