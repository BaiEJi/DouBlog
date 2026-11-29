async function openMeteo(url, signal) {
  const response = await fetch(url, { credentials: 'omit', signal })
  if (!response.ok) throw new Error('天气服务暂时不可用')
  return response.json()
}

export async function searchWeatherCities(name, signal) {
  const params = new URLSearchParams({ name, count: '8', language: 'zh' })
  const data = await openMeteo('https://geocoding-api.open-meteo.com/v1/search?' + params, signal)
  return data.results ?? []
}

export async function fetchCityWeather({ latitude, longitude, name }, signal) {
  const lat = +latitude.toFixed(3), lon = +longitude.toFixed(3)
  const data = await openMeteo(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true`, signal)
  const current = data.current_weather
  if (!Number.isFinite(current?.temperature)) throw new Error('天气数据暂时不可用')
  const weather = { temp: current.temperature, code: current.weathercode, wind: current.windspeed }
  return { weather, location: { lat, lon, ...(name ? { place: name } : {}) } }
}

export async function fetchWeather() {
  if (!globalThis.isSecureContext || !navigator.geolocation) return null
  const pos = await new Promise(resolve =>
    navigator.geolocation.getCurrentPosition(p => resolve(p), () => resolve(null),
      { timeout: 6000, maximumAge: 600000 }))
  if (!pos) return null
  try {
    return await fetchCityWeather(pos.coords, AbortSignal.timeout(8000))
  } catch {
    return null
  }
}
