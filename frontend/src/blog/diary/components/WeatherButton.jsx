import { useEffect, useRef, useState } from 'react'
import { Modal } from '@/shared/ui/kit.jsx'
import { fetchCityWeather, fetchWeather, searchWeatherCities } from '../api-entry'

function CityWeather({ onClose, onChange }) {
  const [query, setQuery] = useState('')
  const [cities, setCities] = useState([])
  const [status, setStatus] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef(null)
  useEffect(() => () => request.current?.abort(), [])

  async function run(action) {
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setStatus('')
    try {
      await action(AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]))
    } catch (error) {
      if (!controller.signal.aborted) setStatus(error.name === 'TimeoutError' ? '天气服务响应超时，请重试' : error.message)
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }

  return <Modal title="选择城市获取天气" open onClose={onClose}>
    <form className="flex gap-2" onSubmit={event => {
      event.preventDefault()
      setCities([])
      void run(async signal => {
        const found = await searchWeatherCities(query.trim(), signal)
        setCities(found)
        if (!found.length) setStatus('没有找到城市，请换个关键词')
      })
    }}>
      <input aria-label="城市名称" autoFocus value={query} placeholder="输入城市或地区"
        onChange={event => setQuery(event.target.value)}
        className="min-w-0 flex-1 rounded-lg border border-black/10 bg-transparent px-3 py-2 text-sm dark:border-white/10" />
      <button disabled={loading || !query.trim()} className="rounded-lg bg-rose-600 px-3 py-2 text-sm text-white disabled:opacity-45">搜索</button>
    </form>
    {status && <p role="status" className="mt-3 text-sm text-stone-500">{status}</p>}
    {cities.length > 0 && <ul className="mt-3 divide-y divide-black/10 dark:divide-white/10">
      {cities.map(city => <li key={city.id}>
        <button type="button" disabled={loading} onClick={() => run(async signal => {
          onChange(await fetchCityWeather(city, signal))
          onClose()
        })} className="w-full rounded-lg px-2 py-2.5 text-left text-sm hover:bg-black/5 dark:hover:bg-white/10">
          {city.name}<span className="ml-2 text-xs text-stone-500">{[city.admin1, city.country].filter(Boolean).join(' · ')}</span>
        </button>
      </li>)}
    </ul>}
  </Modal>
}

export default function WeatherButton({ weather, onChange, className }) {
  const [loading, setLoading] = useState(false)
  const [manual, setManual] = useState(false)
  async function selectWeather() {
    setLoading(true)
    const result = await fetchWeather()
    setLoading(false)
    if (result) onChange(result)
    else setManual(true)
  }
  return <>
    <button type="button" title="记录天气与位置" disabled={loading} onClick={selectWeather} className={className}>
      {loading ? '定位中…' : weather?.temp != null ? `${weather.text || ''} ${Math.round(weather.temp)}°` : '🌤️ 天气'}
    </button>
    {manual && <CityWeather onClose={() => setManual(false)} onChange={onChange} />}
  </>
}
