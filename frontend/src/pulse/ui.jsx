import Select from '@/shared/ui/Select'
import { Card, Empty, Spinner, btn, inputCls } from '@/shared/ui/kit'

export const primary = 'inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium bg-cyan-700 hover:bg-cyan-800 dark:bg-cyan-600 dark:hover:bg-cyan-500 text-white disabled:opacity-50'
export const muted = 'text-stone-500 dark:text-stone-400'
export const link = 'text-cyan-800 hover:underline dark:text-cyan-300'
export const table = 'w-full text-left text-sm [&_th]:px-4 [&_td]:px-4 [&_th]:py-2.5 [&_td]:py-2.5 [&_th]:font-medium'
export const head = 'border-b border-black/[0.06] dark:border-white/[0.06] bg-stone-50 dark:bg-white/[0.035] text-xs ' + muted
export const rows = 'divide-y divide-black/[0.06] dark:divide-white/[0.06]'

export function Badge({ name, tone, hint }) {
  return <span className={'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs whitespace-nowrap ' + tone} title={hint}>
    <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />{name}
  </span>
}

export function Search({ value, onChange, label, className = 'w-72' }) {
  return <input className={inputCls.replace('w-full', className)} type="search" aria-label={label}
    placeholder={label} value={value} maxLength={100} onChange={event => onChange(event.target.value)} />
}

export function QueryState({ query, children }) {
  if (query.isPending) return <Card><Spinner /></Card>
  if (query.isError) return <Card>
    <p className="text-sm text-red-700 dark:text-red-400" role="alert">{query.error.message}</p>
    <button type="button" className={btn.plain + ' mt-3'} onClick={() => query.refetch()}>重试</button>
  </Card>
  return children
}

const pageSizes = [10, 20, 50, 100].map(value => ({ value, label: value + ' 条/页' }))

export function Pagination({ page, pageSize, total, onChange, onPageSize }) {
  const last = Math.max(1, Math.ceil(total / pageSize))
  return <div className={'flex items-center justify-between gap-3 text-xs ' + muted}>
    <span>共 {total} 条</span>
    {(onPageSize || last > 1 || page > 1) && <div className="flex items-center gap-2">
      <button className={btn.mini} disabled={page <= 1} onClick={() => onChange(page - 1)}>上一页</button>
      <span>{page} / {last}</span>
      <button className={btn.mini} disabled={page >= last} onClick={() => onChange(page + 1)}>下一页</button>
      {onPageSize && <Select size="sm" aria-label="每页条数" className="ml-2 w-24" value={pageSize}
        options={pageSizes} onChange={onPageSize} />}
    </div>}
  </div>
}

export function TableCard({ labels, children, empty }) {
  return <Card className="overflow-x-auto !p-0">
    {empty ? <Empty text={empty} /> : <table className={table}>
      <thead className={head}><tr>{labels.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody className={rows}>{children}</tbody>
    </table>}
  </Card>
}
