import { Suspense, lazy, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Card, Empty, Segmented, Spinner, StatTile } from '@/shared/ui/kit'
import { pulseApi } from './api'
import { CHECK_TYPES, STATUS, latency, percent, targetOf, time } from './format'
import { Badge, QueryState, TableCard, link, muted } from './ui'
import { EndpointActions, EndpointBadge, IncidentRows } from './views'
import { useClock, usePulseQuery } from './queries'

const HistoryChart = lazy(() => import('./HistoryChart'))
const historyOptions = [
  { value: 6, label: '6 小时' }, { value: 24, label: '24 小时' }, { value: 168, label: '7 天' },
]
const DAY = 86400000

function Availability({ daily }) {
  const byDate = new Map(daily.map(day => [day.date, day]))
  const count = daily.reduce((result, day) => ({ total: result.total + day.total, up: result.up + day.up }), { up: 0, total: 0 })
  const today = useClock(DAY / 24)
  const days = Array.from({ length: 90 }, (_, index) => new Date(today - (89 - index) * DAY).toISOString().slice(0, 10))
  return <>
    <div className={'flex justify-between gap-3 text-xs ' + muted}>
      <span>按 UTC 日期统计</span><span>{count.total ? percent(count.up / count.total * 100) + ' · ' + count.total + ' 次探测' : '暂无数据'}</span>
    </div>
    <div className="mt-3 flex gap-[3px]" role="img" aria-label="过去 90 天每日可用率">
      {days.map(date => {
        const item = byDate.get(date)
        const tone = !item ? 'bg-black/[0.07] dark:bg-white/[0.09]'
          : item.uptime >= 99 ? 'bg-emerald-500' : item.uptime >= 90 ? 'bg-amber-500' : 'bg-red-500'
        return <span key={date} className={'h-7 min-w-0 flex-1 rounded-sm ' + tone}
          title={date + ' · ' + (item ? percent(item.uptime) + '（' + item.up + '/' + item.total + '）' : '无数据')} />
      })}
    </div>
    <div className={'mt-1.5 flex justify-between text-xs ' + muted}><span>90 天前</span><span>今天</span></div>
  </>
}

function CheckTable({ checks }) {
  return <TableCard labels={['验活方式', '目标', '结果', '耗时', '最近探测', '结果说明']} empty={!checks.length && '暂无检查'}>
    {checks.map(check => <tr key={check.id}>
      <td>
        <span className="font-medium">{check.name || CHECK_TYPES[check.type]?.label || check.type}</span>
        {check.name && <div className={'mt-0.5 text-xs ' + muted}>{CHECK_TYPES[check.type]?.label}</div>}
      </td>
      <td className="max-w-72 truncate font-mono text-xs" title={check.target}>{check.target}</td>
      <td>{check.last_ok == null ? <Badge name="待检测" tone={STATUS.pending[1]} />
        : <Badge name={check.last_ok ? '通过' : '失败'} tone={STATUS[check.last_ok ? 'up' : 'down'][1]} />}</td>
      <td className="whitespace-nowrap tabular-nums">{latency(check.last_latency_ms)}</td>
      <td className={'text-xs whitespace-nowrap ' + muted}>{time(check.last_checked_at)}</td>
      <td><span title={check.last_message} className={'block max-w-56 truncate text-xs ' + muted}>{check.last_message || '—'}</span></td>
    </tr>)}
  </TableCard>
}

export default function EndpointDetail({ actions }) {
  const { id } = useParams()
  const [hours, setHours] = useState(24)
  const query = usePulseQuery(['endpoint', id], signal => pulseApi.endpoint(id, signal))
  const exists = !!query.data
  const history = usePulseQuery(['history', id, hours], signal => pulseApi.history(id, hours, signal), { enabled: exists })
  const stats = usePulseQuery(['stats', id], signal => pulseApi.stats(id, signal), { enabled: exists })
  const incidents = usePulseQuery(['incidents', { endpoint_id: id, status: 'all', page_size: 8 }],
    signal => pulseApi.incidents({ endpoint_id: id, status: 'all', page_size: 8 }, signal), { enabled: exists })
  const endpoint = query.data
  const incidentItems = incidents.data?.items ?? []

  return <QueryState query={query}>
    {endpoint && <div className="space-y-4">
      <Link className={link + ' text-sm'} to={'/pulse/servers/' + endpoint.server_id}>← {endpoint.server.name}</Link>
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{endpoint.name}</h1>
            <EndpointBadge endpoint={endpoint} />
          </div>
          <p className={'mt-1 font-mono text-xs ' + muted}>{targetOf(endpoint)} · 最近探测 {time(endpoint.last_checked_at)}</p>
          {endpoint.last_message && <p className="mt-1.5 text-sm text-red-700 dark:text-red-400">{endpoint.last_message}</p>}
        </div>
        <EndpointActions endpoint={endpoint} actions={actions} full />
      </div>
      <QueryState query={stats}>
        <div className="grid grid-cols-4 gap-3">
          {[
            ['24 小时可用率', stats.data?.h24],
            ['7 天可用率', stats.data?.d7],
            ['30 天可用率', stats.data?.d30],
          ].map(([label, window]) => <StatTile key={label} title={label} value={percent(window?.uptime)}
            suffix={window?.total ? window.up + '/' + window.total + ' 次' : undefined} />)}
          <StatTile title="24 小时平均延迟" value={latency(stats.data?.h24.avg_latency_ms)} />
        </div>
      </QueryState>
      <Card title="探测延迟" className="[&_h3]:text-base"
        extra={<Segmented options={historyOptions} value={hours} onChange={setHours} />}>
        <QueryState query={history}>
          {history.data?.length ? <Suspense fallback={<Spinner />}>
            <HistoryChart records={history.data} />
          </Suspense> : <Empty text="暂无探测记录" />}
        </QueryState>
      </Card>
      <Card title="90 天可用率" className="[&_h3]:text-base">
        <QueryState query={stats}><Availability daily={stats.data?.daily ?? []} /></QueryState>
      </Card>
      <section className="space-y-2.5" aria-label="验活检查">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-base font-semibold">验活检查</h2>
          <span className={'text-xs ' + muted}>间隔 {endpoint.interval_seconds} 秒 · 失败阈值 {endpoint.failure_threshold} · 恢复阈值 {endpoint.success_threshold}</span>
        </div>
        <CheckTable checks={endpoint.checks ?? []} />
      </section>
      <section className="space-y-2.5" aria-label="掉线历史">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold">掉线历史</h2>
          <Link className={link + ' text-xs'} to={'/pulse/incidents?status=all&server=' + endpoint.server_id + '&endpoint=' + id}>查看全部 →</Link>
        </div>
        <QueryState query={incidents}>
          <TableCard labels={['状态', '开始时间', '结束时间', '持续时间', '失败原因']} empty={!incidentItems.length && '暂无掉线事件'}>
            <IncidentRows incidents={incidentItems} includeTarget={false} />
          </TableCard>
        </QueryState>
      </section>
    </div>}
  </QueryState>
}
