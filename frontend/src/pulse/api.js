import { apiJson } from '@/shared/client'

const root = '/api/pulse'

function read(path, params, signal) {
  const query = new URLSearchParams(Object.entries(params ?? {}).filter(([, value]) => value !== '' && value != null))
  return apiJson(root + path + (query.size ? '?' + query : ''), { signal })
}

function write(path, method, payload) {
  return apiJson(root + path, { method, body: payload === undefined ? undefined : JSON.stringify(payload) })
}

export const pulseApi = {
  servers: (params, signal) => read('/servers', params, signal),
  server: (id, signal) => read('/servers/' + id, null, signal),
  saveServer: (id, payload) => id ? write('/servers/' + id, 'PUT', payload) : write('/servers', 'POST', payload),
  deleteServer: id => write('/servers/' + id, 'DELETE'),
  endpoints: (params, signal) => read('/endpoints', params, signal),
  endpoint: (id, signal) => read('/endpoints/' + id, null, signal),
  saveEndpoint: (serverId, id, payload) => id
    ? write('/endpoints/' + id, 'PUT', payload)
    : write('/servers/' + serverId + '/endpoints', 'POST', payload),
  deleteEndpoint: id => write('/endpoints/' + id, 'DELETE'),
  probe: id => write('/endpoints/' + id + '/probe', 'POST'),
  history: (id, hours, signal) => read('/endpoints/' + id + '/history', { hours }, signal),
  stats: (id, signal) => read('/endpoints/' + id + '/stats', null, signal),
  incidents: (params, signal) => read('/incidents', params, signal),
  health: signal => read('/health/ready', null, signal),
}
