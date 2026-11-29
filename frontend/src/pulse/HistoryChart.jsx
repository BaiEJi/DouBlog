import { CartesianGrid, ComposedChart, Line, ResponsiveContainer, Scatter, Tooltip, XAxis, YAxis } from 'recharts'
import { latency, time } from './format'
import { muted } from './ui'

function HistoryTooltip({ active, payload }) {
  const point = payload?.[0]?.payload
  if (!active || !point) return null
  return <div className="rounded-lg border border-black/10 bg-white px-3 py-2 text-xs shadow-md dark:border-white/10 dark:bg-stone-900">
    <div className={muted}>{time(point.t)}</div>
    <div className="mt-1">{point.ok ? '正常 · ' + latency(point.latency_ms)
      : point.n > 1 ? '含失败探测' : '探测失败 · ' + latency(point.latency_ms)}</div>
    {point.n > 1 && <div className={muted}>统计 {point.n} 次探测</div>}
  </div>
}

export default function HistoryChart({ records }) {
  const points = records.map(point => ({
    ...point, date: Date.parse(point.t), success: point.ok ? point.latency_ms : null,
    failed: point.ok ? null : point.latency_ms,
  }))
  const times = points.map(point => point.date)
  const elapsed = times.at(-1) - times[0]
  const bounds = times.length === 1 ? [times[0] - 1000, times[0] + 1000] : ['dataMin', 'dataMax']
  return <div className="space-y-2">
    <div role="img" aria-label="探测延迟和失败时间" className="h-56 text-xs text-stone-400">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart data={points} margin={{ left: 0, top: 12, right: 22, bottom: 4 }}>
          <CartesianGrid stroke="currentColor" strokeOpacity={0.2} vertical={false} />
          <XAxis dataKey="date" type="number" domain={bounds} ticks={elapsed === 0 ? [times[0]] : undefined}
            tickFormatter={value => elapsed < 60000 ? time(value) : time(value).slice(0, -3)}
            stroke="currentColor" axisLine={false} tickLine={false} minTickGap={28} />
          <YAxis width={60} domain={[0, dataMax => Math.max(5, dataMax)]} tickFormatter={latency}
            stroke="currentColor" axisLine={false} tickLine={false} />
          <Tooltip content={<HistoryTooltip />} />
          <Line dataKey="success" type="monotone" stroke="#0891b2" strokeWidth={2} isAnimationActive={false}
            dot={points.length <= 30} activeDot={{ r: 4 }} />
          <Scatter dataKey="failed" fill="#ef4444" isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
    <div className={'flex justify-center gap-4 text-xs ' + muted}>
      <span><span className="mr-1.5 inline-block h-0.5 w-3 align-middle bg-cyan-600" />成功延迟</span>
      <span><span className="mr-1.5 inline-block size-1.5 rounded-full bg-red-500 align-middle" />失败探测</span>
    </div>
  </div>
}
