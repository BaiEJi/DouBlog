import { useId, useState } from 'react'
import Select from '@/shared/ui/Select'
import { Modal, btn, inputCls } from '@/shared/ui/kit'
import { buildCheckConfig, configToFormValues } from './check-config'
import { CHECK_TYPES, configuredEndpoint, configuredServer } from './format'
import { muted, primary } from './ui'

const fieldLabel = 'block text-xs font-medium mb-1.5 ' + muted
const checkTypes = Object.entries(CHECK_TYPES).map(([value, { label }]) => ({ value, label }))
const intervalPresets = [
  { value: 5, label: '5 秒' }, { value: 10, label: '10 秒' }, { value: 30, label: '30 秒' },
  { value: 60, label: '1 分钟' }, { value: 300, label: '5 分钟' }, { value: 600, label: '10 分钟' },
  { value: 1800, label: '30 分钟' }, { value: 3600, label: '1 小时' },
]

function TextField({ label, value, onChange, ...props }) {
  return <label className="block">
    <span className={fieldLabel}>{label}</span>
    <input className={inputCls} value={value} onChange={event => onChange(event.target.value)} {...props} />
  </label>
}

function Choice({ label, ...props }) {
  const id = useId()
  return <div>
    <label htmlFor={id} className={fieldLabel}>{label}</label>
    <Select id={id} aria-label={label} className="w-full" {...props} />
  </div>
}

function Checkbox({ label, checked, onChange }) {
  return <label className="inline-flex items-center gap-2 text-sm">
    <input type="checkbox" className="size-4 accent-cyan-700" checked={checked}
      onChange={event => onChange(event.target.checked)} />{label}
  </label>
}

function FormDialog({ title, close, save, payload, width, children }) {
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await save(payload())
      close()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }
  return <Modal open title={title} width={width} onClose={busy ? undefined : close} footer={<>
    <button type="button" className={btn.plain} onClick={close} disabled={busy}>取消</button>
    <button form={id} type="submit" className={primary} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
  </>}>
    <form id={id} className="space-y-4" onSubmit={submit}>
      {children}
      {error && <p role="alert" className="rounded-lg bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-400">{error}</p>}
    </form>
  </Modal>
}

export function ServerForm({ server, close, save }) {
  const [form, setForm] = useState(() => server ? configuredServer(server) : { name: '', host: '', description: '', enabled: true })
  const set = (key, value) => setForm(current => ({ ...current, [key]: value }))
  return <FormDialog title={server ? '编辑服务器' : '新增服务器'} close={close} save={save} payload={() => form}>
    <div className="grid grid-cols-2 gap-3">
      <TextField label="服务器名称" value={form.name} onChange={value => set('name', value)} required maxLength={100}
        placeholder="例如 Web 服务" autoFocus />
      <TextField label="IP 或域名" value={form.host} onChange={value => set('host', value)} required maxLength={253}
        placeholder="例如 192.168.1.10" />
    </div>
    <label className="block">
      <span className={fieldLabel}>描述（选填）</span>
      <textarea rows={3} className={inputCls.replace('h-9', 'py-2')} value={form.description} maxLength={500}
        onChange={event => set('description', event.target.value)} />
    </label>
    <Checkbox label="启用服务器探活" checked={form.enabled} onChange={value => set('enabled', value)} />
  </FormDialog>
}

function CheckOptions({ type, config, set }) {
  if (type === 'http') return <>
    <div className="grid grid-cols-3 gap-3">
      <Choice label="协议" options={[{ value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' }]}
        value={config.scheme} onChange={value => set('scheme', value)} />
      <Choice label="请求方法" options={['GET', 'HEAD']} value={config.method}
        onChange={value => set('method', value)} />
      <TextField label="请求路径" value={config.path} maxLength={2048} onChange={value => set('path', value)} placeholder="/" />
    </div>
    <div className="grid grid-cols-2 gap-3">
      <TextField label="预期状态码" value={config.statusText} placeholder="200-399，404"
        onChange={value => set('statusText', value)} />
      <TextField label="Host 请求头（选填）" value={config.host_header}
        onChange={value => set('host_header', value)} />
    </div>
    {config.method === 'GET' && <TextField label="响应应包含（选填）" value={config.contains}
      onChange={value => set('contains', value)} placeholder="响应正文关键字" />}
    {config.scheme === 'https' && <Checkbox label="校验 TLS 证书" checked={config.verify_tls}
      onChange={value => set('verify_tls', value)} />}
  </>
  if (type === 'redis') return <TextField label="Redis 密码（选填）" type="password" autoComplete="new-password"
    value={config.password} onChange={value => set('password', value)} />
  if (type === 'postgres' || type === 'mysql') return <div className="grid grid-cols-3 gap-3">
    <TextField label="用户名" value={config.user} required onChange={value => set('user', value)} />
    <TextField label="密码（选填）" value={config.password} type="password" autoComplete="new-password"
      onChange={value => set('password', value)} />
    <TextField label={type === 'mysql' ? '数据库（选填）' : '数据库'} value={config.database}
      onChange={value => set('database', value)} />
  </div>
  return null
}

function editableCheck(check) {
  const config = configToFormValues(check.type, check.config)
  return {
    ...check,
    config: check.type === 'http' ? { ...config, statusText: config.expected_statuses.join(', ') } : config,
  }
}

function EndpointCheck({ check, index, change, remove, canRemove }) {
  const { type, name, timeout_ms, config } = check
  return <fieldset className="space-y-3 rounded-xl border border-black/[0.08] bg-stone-50 p-4 dark:border-white/[0.08] dark:bg-white/[0.025]">
    <legend className="px-1.5 text-xs font-medium">检查 {index + 1}</legend>
    <div className="grid grid-cols-[1fr_1.1fr_130px_auto] items-end gap-3">
      <Choice label={'验活方式 ' + (index + 1)} value={type} options={checkTypes}
        onChange={value => change(editableCheck({ ...check, type: value, config: {} }))} />
      <TextField label="检查名称（选填）" value={name} maxLength={100} onChange={value => change({ ...check, name: value })} />
      <TextField label="超时（毫秒）" type="number" min={100} max={120000} required
        value={timeout_ms} onChange={value => change({ ...check, timeout_ms: value })} />
      <button type="button" className={btn.danger + ' mb-1 disabled:opacity-30'} disabled={!canRemove}
        aria-label={'移除检查 ' + (index + 1)} onClick={remove}>移除</button>
    </div>
    <CheckOptions type={type} config={config} set={(key, value) => change({ ...check, config: { ...config, [key]: value } })} />
  </fieldset>
}

export function EndpointForm({ server, endpoint, close, save }) {
  const [nextKey, setNextKey] = useState(20)
  const [form, setForm] = useState(() => {
    const base = endpoint ? configuredEndpoint(endpoint) : {
      name: '', port: '', enabled: true, interval_seconds: 30, failure_threshold: 3, success_threshold: 1,
      checks: [{ name: '', type: 'tcp', timeout_ms: 5000 }],
    }
    return { ...base, port: base.port ?? '', checks: base.checks.map((check, index) => editableCheck({ ...check, formKey: index })) }
  })
  const set = (key, value) => setForm(current => ({ ...current, [key]: value }))
  const setCheck = (index, value) => setForm(current => ({
    ...current, checks: current.checks.map((check, i) => i === index ? value : check),
  }))
  const required = form.checks.some(check => CHECK_TYPES[check.type]?.requiresPort)
  const preset = intervalPresets.find(option => Number(form.interval_seconds) === option.value)?.value ?? 'custom'
  function payload() {
    return {
      name: form.name, port: form.port === '' ? null : Number(form.port), enabled: form.enabled,
      interval_seconds: Number(form.interval_seconds), failure_threshold: Number(form.failure_threshold),
      success_threshold: Number(form.success_threshold),
      checks: form.checks.map(({ id, name, type, timeout_ms, config }) => ({
        id, name, type, timeout_ms: Number(timeout_ms), config: buildCheckConfig(type, type === 'http' ? {
          ...config, expected_statuses: config.statusText.split(/[,，\s]+/),
          contains: config.method === 'HEAD' ? '' : config.contains,
        } : config),
      })),
    }
  }

  return <FormDialog title={endpoint ? '编辑端点' : '新增端点'} width="max-w-3xl" close={close} save={save} payload={payload}>
    <div className={'text-xs ' + muted}>{server.name} <span className="ml-1.5 font-mono">{server.host}</span></div>
    <div className="grid grid-cols-2 gap-3">
      <TextField label="端点名称" value={form.name} onChange={value => set('name', value)} required maxLength={100}
        placeholder="例如 Web 健康检查" autoFocus />
      <TextField label={required ? '端口' : '端口（选填）'} value={form.port} onChange={value => set('port', value)}
        type="number" min={1} max={65535} required={required} />
    </div>
    <div className="grid grid-cols-4 gap-3">
      <Choice label="探测间隔预设" options={[...intervalPresets, { value: 'custom', label: '自定义' }]} value={preset}
        onChange={value => set('interval_seconds', value === 'custom' ? '' : value)} />
      <TextField label="探测间隔（秒）" type="number" min={5} max={86400} required
        value={form.interval_seconds} onChange={value => set('interval_seconds', value)} />
      <TextField label="连续失败阈值" type="number" min={1} max={100} required
        value={form.failure_threshold} onChange={value => set('failure_threshold', value)} />
      <TextField label="连续成功阈值" type="number" min={1} max={100} required
        value={form.success_threshold} onChange={value => set('success_threshold', value)} />
    </div>
    <Checkbox label="启用端点探活" checked={form.enabled} onChange={value => set('enabled', value)} />
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">验活检查</h3>
        <button type="button" className={btn.mini} disabled={form.checks.length >= 20} onClick={() => {
          set('checks', [...form.checks, editableCheck({ name: '', type: 'tcp', timeout_ms: 5000, formKey: nextKey })])
          setNextKey(nextKey + 1)
        }}>＋ 添加检查</button>
      </div>
      {form.checks.map((check, index) => <EndpointCheck key={check.formKey} check={check} index={index}
        change={value => setCheck(index, value)} canRemove={form.checks.length > 1}
        remove={() => set('checks', form.checks.filter(item => item.formKey !== check.formKey))} />)}
    </div>
  </FormDialog>
}
