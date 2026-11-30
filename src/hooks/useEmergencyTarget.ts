import { useCallback, useEffect, useMemo, useState } from 'react'
import { computeMonthlyEssentials, emergencyTarget, essentialsWindow, type EmergencyTarget } from '@/lib/emergency-fund'
import type { AppState, Transaction } from '@/types'

type Fetched = { rows: Transaction[]; firstTxnDate: string | null }

/** The emergency-fund target and coverage — one source for the dashboard tile
 *  and the Emergency Fund page. The spend rows are fetched once per session
 *  (they span complete past months, so they don't change as you add today's
 *  expenses); everything else — reserve, target months, categories, events,
 *  commitments — is read live, so the numbers follow edits immediately.
 *  `target` is null until the first fetch answers (or if it fails). */
export function useEmergencyTarget(
  state: AppState,
  fetchEssentialSpend: (sinceDate: string) => Promise<Fetched>,
  enabled: boolean,
): { target: EmergencyTarget | null; error: boolean; reload: () => void } {
  const [fetched, setFetched] = useState<Fetched | null>(null)
  const [error, setError] = useState(false)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick(t => t + 1), [])

  useEffect(() => {
    if (!enabled) return
    // The earliest month the average could ever use; the first-transaction date
    // then trims it (essentialsWindow).
    const since = essentialsWindow(new Date(), '0000-01-01')[0]?.start
    if (!since) return
    let alive = true
    fetchEssentialSpend(since)
      .then(r => { if (alive) { setFetched(r); setError(false) } })
      .catch(() => { if (alive) setError(true) })
    return () => { alive = false }
  }, [enabled, fetchEssentialSpend, tick])

  const target = useMemo(() => {
    if (!fetched) return null
    const essentials = computeMonthlyEssentials({
      rows: fetched.rows,
      categories: state.categories,
      groups: state.groups,
      events: state.events,
      commitments: state.commitments,
      firstTxnDate: fetched.firstTxnDate,
      today: new Date(),
    })
    return emergencyTarget(state.settings.emergency_fund ?? 0, essentials, state.settings.emergency_target_months)
  }, [fetched, state.categories, state.groups, state.events, state.commitments, state.settings.emergency_fund, state.settings.emergency_target_months])

  return { target, error, reload }
}
