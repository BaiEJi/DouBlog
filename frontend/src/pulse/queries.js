import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

export function usePulseQuery(key, loader, options) {
  return useQuery({
    queryKey: ['pulse', ...key],
    queryFn: ({ signal }) => loader(signal),
    refetchInterval: 5000,
    ...options,
  })
}

export function useClock(ms) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}
