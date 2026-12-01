import { useCallback, useEffect, useRef, useState } from 'react'

/** A flag that `flash` turns on for `ms` milliseconds; flashing again restarts the time. */
export function useTimedFlag(ms: number): [boolean, () => void] {
  const [on, setOn] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flash = useCallback((): void => {
    setOn(true)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setOn(false), ms)
  }, [ms])
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  return [on, flash]
}
