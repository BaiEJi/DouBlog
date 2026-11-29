import { useEffect, useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import Select from '@/shared/ui/Select'
import { Card, Empty, Segmented, StatTile, btn } from '@/shared/ui/kit'
import { pulseApi } from './api'
import { useClock, usePulseQuery } from './queries'
import { INCIDENT_STATUS, STATUS, duration, latency, percent, statusOf, targetOf, time } from './format'
import { Badge, Pagination, QueryState, Search, TableCard, head, link, muted, primary, rows, table } from './ui'

const PAGE_SIZE = 20
const ALL_SERVERS = { page_size: 500 }
const statusOptions = [{ value: 'all', label: '全部' }, ...Object.entries(STATUS).map(([value, [label]]) => ({ value, label }))]
const incidentOptions = [
  { value: 'active', label: '进行中' }, { value: 'resolved', label: '已结束' }, { value: 'all', label: '全部' },
]

function useSearch() {
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 220)
    return () => clearTimeout(timer)
  }, [text])
  return [text, setText, query]
}

export function EndpointBadge({ endpoint }) {
  const [name, tone, hint] = statusOf(endpoint)
  return <Badge name={name} tone={tone} hint={hint} />
}

export function EndpointActions({ endpoint, actions, full = false }) {
  const busy = actions.isProbing(endpoint.id) || actions.isUpdatingEndpoint(endpoint.id)
  return <div className="flex items-center gap-1.5 whitespace-nowrap">
    <button type="button" className={btn.mini} disabled={busy || endpoint.status === 'paused'}
      onClick={() => actions.probe(endpoint.id)}>{actions.isProbing(endpoint.id) ? '探测中…' : '立即探测'}</button>
    {full && <button type="button" className={btn.mini} disabled={busy}
      onClick={() => actions.editEndpoint(endpoint)}>编辑</button>}
    <button type="button" className={btn.mini} disabled={busy}
      onClick={() => actions.toggleEndpoint(endpoint)}>{endpoint.enabled ? '暂停' : '启用'}</button>
    {full && <button type="button" className={btn.danger} disabled={busy}
      onClick={() => actions.deleteEndpoint(endpoint, '/pulse/servers/' + endpoint.server_id)}>删除</button>}
  </div>
}

function EndpointRow({ endpoint, actions, full }) {
  return <tr>
    <td><Link to={'/pulse/endpoints/' + endpoint.id} className={link + ' block truncate font-medium'} title={endpoint.name}>{endpoint.name}</Link>
      <p className={'mt-0.5 font-mono text-xs ' + muted}>{targetOf(endpoint)}</p></td>
    <td><EndpointBadge endpoint={endpoint} /></td>
    <td className="tabular-nums whitespace-nowrap">{latency(endpoint.latency_ms)}</td>
    <td className="tabular-nums">{percent(endpoint.uptime_24h)}</td>
    <td className={'text-xs whitespace-nowrap ' + muted}>{time(endpoint.last_checked_at)}</td>
    <td><span className={'block max-w-52 truncate text-xs ' + muted} title={endpoint.last_message}>{endpoint.last_message || '—'}</span></td>
    <td><EndpointActions endpoint={endpoint} actions={actions} full={full} /></td>
  </tr>
}

const endpointLabels = ['端点', '状态', '延迟', '24 小时可用率', '最近探测', '最近消息', '操作']

function Group({ server, endpoints, actions }) {
  return <Card className="overflow-hidden !p-0">
    <div className="flex items-center justify-between gap-4 px-5 py-3.5">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Link className={link + ' truncate text-[15px] font-semibold'} to={'/pulse/servers/' + server.id}>{server.name}</Link>
          {!server.enabled && <Badge name={STATUS.paused[0]} tone={STATUS.paused[1]} />}
        </div>
        <div className={'mt-1 flex items-center gap-2 text-xs ' + muted}><span className="font-mono">{server.host}</span>
          <span>{endpoints.length} 个端点</span></div>
      </div>
      <button type="button" className={btn.mini} onClick={() => actions.addEndpoint(server)}>＋ 新增端点</button>
    </div>
    {endpoints.length ? <div className="overflow-x-auto"><table className={table + ' table-fixed min-w-[850px]'}>
      <thead className={head}><tr>{endpointLabels.map((label, index) => <th className={index === 6 ? 'w-48' : undefined}
        key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody className={rows}>{endpoints.map(endpoint => <EndpointRow key={endpoint.id} endpoint={endpoint} actions={actions} />)}</tbody>
    </table></div> : <div className={'px-5 py-3 border-t border-black/[0.06] dark:border-white/[0.06] text-xs ' + muted}>暂无端点</div>}
  </Card>
}

const stateRank = { down: 0, pending: 1, up: 2, paused: 3 }
const isTrouble = endpoint => endpoint.status === 'down' || (endpoint.status === 'up' && endpoint.consecutive_failures > 0)

export function Dashboard({ actions }) {
  const [search, setSearch, q] = useSearch()
  const [status, setStatus] = useState('all')
  const endpointQuery = usePulseQuery(['endpoints', {}], signal => pulseApi.endpoints({}, signal))
  const serverQuery = usePulseQuery(['servers', ALL_SERVERS], signal => pulseApi.servers(ALL_SERVERS, signal))
  const healthQuery = usePulseQuery(['health'], pulseApi.health, { refetchInterval: 15000, retry: false })
  const all = endpointQuery.data ?? []
  const totals = all.reduce((result, endpoint) => {
    result[endpoint.status]++
    if (isTrouble(endpoint)) result.trouble++
    return result
  }, { up: 0, down: 0, pending: 0, paused: 0, trouble: 0 })
  const groups = useMemo(() => {
    const byServer = new Map((serverQuery.data?.items ?? []).map(server => [server.id, { server, endpoints: [] }]))
    const searchFor = q.toLowerCase()
    for (const endpoint of endpointQuery.data ?? []) {
      const matchState = status === 'all' || (status === 'down' ? isTrouble(endpoint) : endpoint.status === status)
      const matchText = [endpoint.name, endpoint.server.name, targetOf(endpoint)].some(value => value.toLowerCase().includes(searchFor))
      if (!matchState || !matchText) continue
      const group = byServer.get(endpoint.server_id) ?? { server: endpoint.server, endpoints: [] }
      group.endpoints.push(endpoint)
      byServer.set(endpoint.server_id, group)
    }
    return [...byServer.values()].filter(({ server, endpoints }) => endpoints.length > 0 ||
      (status === 'all' && [server.name, server.host].some(value => value.toLowerCase().includes(searchFor))))
      .map(group => ({ ...group, endpoints: group.endpoints.sort((a, b) => stateRank[a.status] - stateRank[b.status] || a.name.localeCompare(b.name, 'zh')) }))
      .sort((a, b) => Number(b.endpoints.some(isTrouble)) - Number(a.endpoints.some(isTrouble)) ||
        a.server.name.localeCompare(b.server.name, 'zh'))
  }, [endpointQuery.data, serverQuery.data, q, status])

  return <div className="space-y-4">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2.5">
        <Search value={search} onChange={setSearch} label="搜索端点、端口或服务器" />
        <button className={btn.plain} type="button" onClick={actions.refresh}>刷新</button>
      </div>
      <button className={primary} onClick={actions.addServer}>＋ 新增服务器</button>
    </div>
    {healthQuery.isError && <div className="rounded-lg bg-amber-500/10 px-4 py-2.5 text-sm text-amber-800 dark:text-amber-300" role="status">监控服务暂未就绪，请检查日志查询中的 Pulse 记录。</div>}
    <div className="grid grid-cols-4 gap-3">
      <StatTile title="监控端点" value={all.length} suffix={(serverQuery.data?.total ?? 0) + ' 台服务器'} />
      <StatTile title="正常" value={totals.up} tone="text-emerald-700 dark:text-emerald-400" />
      <StatTile title="掉线" value={totals.down} tone="text-red-700 dark:text-red-400"
        suffix={totals.trouble > totals.down ? '疑似异常 ' + (totals.trouble - totals.down) : undefined} />
      <StatTile title="待检测 / 暂停" value={totals.pending + totals.paused} suffix={'待检测 ' + totals.pending + ' · 暂停 ' + totals.paused} />
    </div>
    {totals.trouble > 0 && <div className="flex items-center justify-between gap-3 rounded-xl border border-red-500/15 bg-red-500/[0.06] px-4 py-2.5 text-sm text-red-700 dark:text-red-300">
      <span>{totals.trouble} 个端点异常</span>
      <Link className="font-medium hover:underline" to="/pulse/incidents">查看掉线事件 →</Link>
    </div>}
    <div className="flex items-center justify-between gap-3">
      <Segmented value={status} onChange={setStatus} options={statusOptions.map(option => option.value === 'down'
        ? { ...option, label: '异常' } : option)} />
      <span className={'text-xs ' + muted}>每 5 秒刷新</span>
    </div>
    <QueryState query={serverQuery}><QueryState query={endpointQuery}>
      {groups.length ? <div className="space-y-3">{groups.map(group => <Group key={group.server.id}
        {...group} actions={actions} />)}</div> : <Card><Empty text={serverQuery.data?.total
          ? '没有符合条件的监控端点' : '暂无服务器，添加服务器后即可配置端点。'} /></Card>}
    </QueryState></QueryState>
  </div>
}

function ServerActions({ server, actions, full }) {
  const busy = actions.isUpdatingServer(server.id)
  return <div className="flex items-center gap-1.5 whitespace-nowrap">
    <button type="button" className={btn.mini} disabled={busy} onClick={() => actions.editServer(server)}>编辑</button>
    <button type="button" className={btn.mini} disabled={busy}
      onClick={() => actions.toggleServer(server)}>{server.enabled ? '暂停' : '启用'}</button>
    <button type="button" className={btn.danger} disabled={busy}
      onClick={() => actions.deleteServer(server, full ? '/pulse/servers' : undefined)}>删除</button>
  </div>
}

export function ServerList({ actions }) {
  const [text, setText, q] = useSearch()
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(PAGE_SIZE)
  const params = { q, page, page_size: pageSize }
  const query = usePulseQuery(['servers', params], signal => pulseApi.servers(params, signal))
  const items = query.data?.items ?? []
  const total = query.data?.total ?? 0
  return <div className="space-y-4">
    <div className="flex items-center justify-between gap-3">
      <Search value={text} onChange={value => { setText(value); setPage(1) }} label="搜索服务器、地址或描述" />
      <button className={primary} onClick={actions.addServer}>＋ 新增服务器</button>
    </div>
    <QueryState query={query}>
      <TableCard labels={['服务器', '地址', '状态', '端点', '操作']} empty={!items.length && '没有符合条件的服务器'}>
        {items.map(server => <tr key={server.id}>
          <td><Link className={link + ' font-medium'} to={'/pulse/servers/' + server.id}>{server.name}</Link>
            {server.description && <div className={'mt-1 max-w-72 truncate text-xs ' + muted} title={server.description}>{server.description}</div>}</td>
          <td className="font-mono text-xs">{server.host}</td>
          <td>{server.enabled ? <Badge name="已启用" tone={STATUS.up[1]} /> : <Badge name={STATUS.paused[0]} tone={STATUS.paused[1]} />}</td>
          <td><div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
            <span className="font-medium">{server.endpoints_total} 个</span>
            <span className="text-emerald-700 dark:text-emerald-400">正常 {server.endpoints_up}</span>
            <span className="text-red-700 dark:text-red-400">掉线 {server.endpoints_down}</span>
            <span className={muted}>待检测 {server.endpoints_pending} / 暂停 {server.endpoints_paused}</span>
          </div></td>
          <td><ServerActions server={server} actions={actions} /></td>
        </tr>)}
      </TableCard>
      <Pagination page={page} pageSize={pageSize} total={total} onChange={setPage}
        onPageSize={value => { setPageSize(value); setPage(1) }} />
    </QueryState>
  </div>
}

export function ServerDetail({ actions }) {
  const { id } = useParams()
  const [status, setStatus] = useState('all')
  const [text, setText, q] = useSearch()
  const params = { server_id: id, q, status: status === 'all' ? null : status }
  const query = usePulseQuery(['server', id], signal => pulseApi.server(id, signal))
  const endpointQuery = usePulseQuery(['endpoints', params], signal => pulseApi.endpoints(params, signal))
  const server = query.data
  const endpoints = endpointQuery.data ?? []
  const [page, setPage] = useState(1)
  const visiblePage = Math.min(page, Math.max(1, Math.ceil(endpoints.length / PAGE_SIZE)))
  const visibleEndpoints = endpoints.slice((visiblePage - 1) * PAGE_SIZE, visiblePage * PAGE_SIZE)
  return <div className="space-y-4">
    <Link className={link + ' text-sm'} to="/pulse/servers">← 服务器</Link>
    <QueryState query={query}>
      {server && <>
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-semibold tracking-tight">{server.name}</h1>
              {server.enabled
                ? <Badge name="已启用" tone={STATUS.up[1]} />
                : <Badge name={STATUS.paused[0]} tone={STATUS.paused[1]} />}
            </div>
            <p className={'mt-1 flex items-center gap-2 text-sm ' + muted}>
              <span className="font-mono">{server.host}</span>{server.description && <span>· {server.description}</span>}
            </p>
          </div>
          <ServerActions server={server} actions={actions} full />
        </div>
        <div className="grid grid-cols-4 gap-3">
          <StatTile title="监控端点" value={server.endpoints_total} />
          <StatTile title="正常" value={server.endpoints_up} tone="text-emerald-700 dark:text-emerald-400" />
          <StatTile title="掉线" value={server.endpoints_down} tone="text-red-700 dark:text-red-400" />
          <StatTile title="待检测 / 暂停" value={server.endpoints_pending + server.endpoints_paused} />
        </div>
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5">
            <Search value={text} onChange={value => { setText(value); setPage(1) }} label="搜索端点或端口" />
            <Select aria-label="端点状态" className="w-32" value={status} options={statusOptions}
              onChange={value => { setStatus(value); setPage(1) }} />
          </div>
          <button className={primary} onClick={() => actions.addEndpoint(server)}>＋ 新增端点</button>
        </div>
        <QueryState query={endpointQuery}>
          <TableCard labels={endpointLabels} empty={!endpoints.length && '没有符合条件的端点'}>
            {visibleEndpoints.map(endpoint => <EndpointRow key={endpoint.id} endpoint={endpoint} actions={actions} full />)}
          </TableCard>
          {endpoints.length > PAGE_SIZE && <div className="mt-3">
            <Pagination page={visiblePage} pageSize={PAGE_SIZE} total={endpoints.length} onChange={setPage} />
          </div>}
        </QueryState>
      </>}
    </QueryState>
  </div>
}

export function IncidentRows({ incidents, includeTarget = true }) {
  const now = useClock(5000)
  if (!incidents.length) return null
  return incidents.map(incident => <tr key={incident.id}>
    <td>{incident.ended_at ? <Badge name={INCIDENT_STATUS[incident.close_reason] ?? '已结束'}
      tone={STATUS[incident.close_reason === 'recovered' ? 'up' : 'paused'][1]} />
      : <Badge name="进行中" tone={STATUS.down[1]} />}</td>
    {includeTarget && <td><Link to={'/pulse/endpoints/' + incident.endpoint_id} className={link + ' font-medium'}>{incident.endpoint.name}</Link>
      <div className={'mt-0.5 text-xs ' + muted}>{incident.server.name} · <span className="font-mono">{targetOf({ server: incident.server, port: incident.endpoint.port })}</span></div></td>}
    <td className="whitespace-nowrap tabular-nums">{time(incident.started_at)}</td>
    <td className="whitespace-nowrap tabular-nums">{time(incident.ended_at)}</td>
    <td className="whitespace-nowrap tabular-nums">{duration(incident.started_at, incident.ended_at, now)}</td>
    <td><span className={'block max-w-72 truncate text-xs ' + muted} title={incident.message}>{incident.message || '—'}</span></td>
  </tr>)
}

export function IncidentPage() {
  const [url, setUrl] = useSearchParams()
  const status = url.get('status') ?? 'active'
  const serverId = url.get('server')
  const endpointId = url.get('endpoint')
  const page = Math.max(1, Number(url.get('page')) || 1)
  const pageSize = [10, 20, 50, 100].includes(Number(url.get('size'))) ? Number(url.get('size')) : PAGE_SIZE
  const endpointFilter = serverId ? { server_id: serverId } : {}
  const params = { status, server_id: serverId, endpoint_id: endpointId, page, page_size: pageSize }
  const query = usePulseQuery(['incidents', params], signal => pulseApi.incidents(params, signal))
  const servers = usePulseQuery(['servers', ALL_SERVERS], signal => pulseApi.servers(ALL_SERVERS, signal))
  const endpoints = usePulseQuery(['endpoints', endpointFilter], signal => pulseApi.endpoints(endpointFilter, signal))
  function update(changes) {
    const next = new URLSearchParams(url)
    Object.entries(changes).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key))
    setUrl(next, { replace: true })
  }
  const items = query.data?.items ?? []
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <Segmented value={status} onChange={value => update({ status: value, page: null })} options={incidentOptions} />
      <Select className="w-48" aria-label="按服务器筛选" value={serverId ?? undefined}
        placeholder="全部服务器" allowClear showSearch options={(servers.data?.items ?? []).map(server => ({ value: server.id, label: server.name }))}
        onChange={value => update({ server: value, endpoint: null, page: null })} />
      <Select className="w-48" aria-label="按端点筛选" value={endpointId ?? undefined} placeholder="全部端点" allowClear showSearch
        options={(endpoints.data ?? []).map(endpoint => ({ value: endpoint.id, label: serverId ? endpoint.name : endpoint.server.name + ' / ' + endpoint.name }))}
        onChange={value => update({ endpoint: value, page: null })} />
      {(serverId || endpointId) && <button type="button" className={btn.plain}
        onClick={() => update({ server: null, endpoint: null, page: null })}>清除筛选</button>}
    </div>
    <QueryState query={query}>
      <TableCard labels={['状态', '端点', '开始时间', '结束时间', '持续时间', '失败原因']} empty={!items.length && '当前筛选条件下暂无事件'}>
        <IncidentRows incidents={items} />
      </TableCard>
      <Pagination page={page} pageSize={pageSize} total={query.data?.total ?? 0} onChange={value => update({ page: value })}
        onPageSize={value => update({ size: value, page: null })} />
    </QueryState>
  </div>
}
