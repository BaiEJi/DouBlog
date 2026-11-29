export const CHECK_TYPES = {
  tcp: { label: 'TCP 连接', requiresPort: true },
  http: { label: 'HTTP(S)', requiresPort: false },
  icmp: { label: 'ICMP Ping', requiresPort: false },
  redis: { label: 'Redis', requiresPort: true },
  postgres: { label: 'PostgreSQL', requiresPort: true },
  mysql: { label: 'MySQL', requiresPort: true },
}

export const STATUS = {
  up: ['正常', 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'],
  down: ['掉线', 'bg-red-500/10 text-red-700 dark:text-red-400'],
  pending: ['待检测', 'bg-amber-500/10 text-amber-700 dark:text-amber-400'],
  paused: ['已暂停', 'bg-stone-500/10 text-stone-600 dark:text-stone-300'],
}

export const INCIDENT_STATUS = {
  recovered: '已恢复', disabled: '已暂停', config_changed: '配置已变更',
}

export function statusOf(ep) {
  if (ep.status === 'down' && ep.consecutive_successes) {
    return ['恢复中', STATUS.pending[1], '连续成功 ' + ep.consecutive_successes + '/' + ep.success_threshold]
  }
  if (ep.status === 'up' && ep.consecutive_failures) {
    return ['疑似异常', STATUS.pending[1], '连续失败 ' + ep.consecutive_failures + '/' + ep.failure_threshold]
  }
  return STATUS[ep.status] ?? STATUS.pending
}

export function targetOf(ep) {
  const host = ep.server.host
  return ep.port == null ? host : (host.includes(':') ? '[' + host + ']' : host) + ':' + ep.port
}

export function latency(value) {
  return value == null ? '—' : value >= 1000 ? (value / 1000).toFixed(2) + ' s' : value + ' ms'
}

export function percent(value) {
  return value == null ? '—' : (value >= 99.995 ? '100' : value.toFixed(2)) + '%'
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

export function time(value) {
  return value ? timeFormat.format(new Date(value)) : '—'
}

export function duration(start, end, now) {
  const seconds = Math.max(0, Math.floor(((end ? Date.parse(end) : now) - Date.parse(start)) / 1000))
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor(seconds / 3600) % 24
  const minutes = Math.floor(seconds / 60) % 60
  if (days) return days + ' 天 ' + hours + ' 小时'
  if (hours) return hours + ' 小时 ' + minutes + ' 分'
  if (minutes) return minutes + ' 分 ' + seconds % 60 + ' 秒'
  return seconds + ' 秒'
}

export function configuredServer(server, enabled = server.enabled) {
  return { name: server.name, host: server.host, description: server.description, enabled }
}

export function configuredEndpoint(ep, enabled = ep.enabled) {
  return {
    name: ep.name, port: ep.port, enabled,
    interval_seconds: ep.interval_seconds, failure_threshold: ep.failure_threshold, success_threshold: ep.success_threshold,
    checks: ep.checks.map(({ id, name, type, config, timeout_ms }) => ({ id, name, type, config, timeout_ms })),
  }
}
