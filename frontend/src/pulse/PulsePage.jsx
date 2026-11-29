import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { useModuleNavigation } from '@/shared/module-navigation'
import { Card, Modal, Toast, btn } from '@/shared/ui/kit'
import { pulseApi } from './api'
import { configuredEndpoint, configuredServer, latency } from './format'
import { EndpointForm, ServerForm } from './forms'
import { Dashboard, ServerList, ServerDetail, IncidentPage } from './views'
import EndpointDetail from './EndpointDetail'

function DeleteDialog({ entry, close, remove }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const server = entry.kind === 'server'
  async function confirm() {
    setBusy(true)
    try {
      await remove()
      close()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }
  return <Modal title={server ? '删除服务器' : '删除端点'} open onClose={busy ? undefined : close} footer={<>
    <button type="button" className={btn.plain} onClick={close} disabled={busy}>取消</button>
    <button type="button" className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
      onClick={confirm} disabled={busy}>{busy ? '删除中…' : '确认删除'}</button>
  </>}>
    <p className="text-sm leading-6">删除「{entry.item.name}」后，{server ? '该服务器的端点、' : ''}探测记录和掉线事件也会被删除。</p>
    {error && <p className="mt-2 text-sm text-red-700 dark:text-red-400" role="alert">{error}</p>}
  </Modal>
}

export default function PulsePage() {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const cache = useQueryClient()
  const [dialog, setDialog] = useState(null)
  const [toast, setToast] = useState({})
  const [working, setWorking] = useState({})
  useModuleNavigation({ activeKey: pathname.startsWith('/pulse/incidents') ? 'incidents'
    : /^\/pulse\/(servers|endpoints)/.test(pathname) ? 'servers' : 'overview' })

  useEffect(() => {
    if (!toast.msg) return
    const timer = setTimeout(() => setToast({}), 3500)
    return () => clearTimeout(timer)
  }, [toast])

  const refresh = () => cache.invalidateQueries({ queryKey: ['pulse'] })
  const close = () => setDialog(null)
  function notify(msg, kind) { setToast({ msg, kind }) }

  async function run(key, action) {
    if (working[key]) return
    setWorking(current => ({ ...current, [key]: true }))
    try {
      await action()
      await refresh()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setWorking(current => ({ ...current, [key]: false }))
    }
  }

  const actions = {
    addServer: () => setDialog({ kind: 'server' }),
    editServer: item => setDialog({ kind: 'server', item }),
    addEndpoint: server => setDialog({ kind: 'endpoint', server }),
    editEndpoint: item => {
      if (item.checks) {
        setDialog({ kind: 'endpoint', item, server: item.server })
      } else {
        run('endpoint-' + item.id, async () => {
          const full = await pulseApi.endpoint(item.id)
          setDialog({ kind: 'endpoint', item: full, server: full.server })
        })
      }
    },
    deleteServer: (item, back) => setDialog({ kind: 'delete', entry: { item, back, kind: 'server' } }),
    deleteEndpoint: (item, back) => setDialog({ kind: 'delete', entry: { item, back, kind: 'endpoint' } }),
    isProbing: id => !!working['probe-' + id],
    isUpdatingEndpoint: id => !!working['endpoint-' + id],
    isUpdatingServer: id => !!working['server-' + id],
    refresh,
    toggleServer: item => run('server-' + item.id, async () => {
      await pulseApi.saveServer(item.id, configuredServer(item, !item.enabled))
      notify(item.enabled ? '服务器已暂停' : '服务器已启用')
    }),
    toggleEndpoint: item => run('endpoint-' + item.id, async () => {
      const full = item.checks ? item : await pulseApi.endpoint(item.id)
      await pulseApi.saveEndpoint(item.server_id, item.id, configuredEndpoint(full, !full.enabled))
      notify(full.enabled ? '端点已暂停' : '端点已启用')
    }),
    probe: id => run('probe-' + id, async () => {
      const { result } = await pulseApi.probe(id)
      notify(result.ok ? '探测成功 · ' + latency(result.latency_ms) : '探测失败 · ' + result.message,
        result.ok ? undefined : 'error')
    }),
  }

  return <>
    <Routes>
      <Route index element={<Dashboard actions={actions} />} />
      <Route path="servers" element={<ServerList actions={actions} />} />
      <Route path="servers/:id" element={<ServerDetail actions={actions} />} />
      <Route path="endpoints/:id" element={<EndpointDetail actions={actions} />} />
      <Route path="incidents" element={<IncidentPage />} />
      <Route path="*" element={<Card title="页面不存在"><Link to="/pulse" className={btn.plain}>返回监控总览</Link></Card>} />
    </Routes>
    {dialog?.kind === 'server' && <ServerForm server={dialog.item} close={close} save={async payload => {
      await pulseApi.saveServer(dialog.item?.id, payload)
      await refresh()
      notify(dialog.item ? '服务器已更新' : '服务器已新增')
    }} />}
    {dialog?.kind === 'endpoint' && <EndpointForm endpoint={dialog.item} server={dialog.server} close={close} save={async payload => {
      await pulseApi.saveEndpoint(dialog.server.id, dialog.item?.id, payload)
      await refresh()
      notify(dialog.item ? '端点已更新' : '端点已新增')
    }} />}
    {dialog?.kind === 'delete' && <DeleteDialog entry={dialog.entry} close={close} remove={async () => {
      const { item, kind, back } = dialog.entry
      await (kind === 'server' ? pulseApi.deleteServer(item.id) : pulseApi.deleteEndpoint(item.id))
      if (back) navigate(back)
      await refresh()
      notify('已删除')
    }} />}
    <Toast {...toast} />
  </>
}
