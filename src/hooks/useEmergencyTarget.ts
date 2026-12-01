import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  computeMonthlyEssentials, emergencyTarget, essentialsWindow, recentEmergencyUse, recentUseSince,
  type EmergencyTarget, type RecentEmergencyUse,
} from '@/lib/emergency-fund'
import type { AppState, EmergencyFundEntry, Transaction } from '@/types'

type Fetched = { rows: Transaction[]; firstTxnDate: string | null }
type UseRow = Pick<EmergencyFundEntry, 'transaction_id' | 'delta' | 'entry_date'>

/** The emergency-fund target and coverage — one source for the dashboard tile,
 *  the Emergency Fund page and the rebuild Savings Suggestion. The spend rows are
 *  fetched once per session (they span complete past months, so they don't
 *  change as you add today's expenses); everything else — reserve, target
 *  months, categories, events, commitments — is read live, so the numbers follow
 *  edits immediately. `target` is null until the first fetch answers (or if it
 *  fails). `recentUse` is re-read whenever the reserve moves (every use, untoggle
 *  or delete changes it); null on failure, since it's only a nudge. */
export function useEmergencyTarget(
  state: AppState,
  fetchEssentialSpend: (sinceDate: string) => Promise<Fetched>,
  fetchRecentEmergencyUse: (sinceDate: string) => Promise<UseRow[]>,
  enabled: boolean,
): { target: EmergencyTarget | null; error: boolean; reload: () => void; recentUse: RecentEmergencyUse | null } {
  const [fetched, setFetched] = useState<Fetched | null>(null)
  const [error, setError] = useState(false)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick(t => t + 1), [])
  const reserve = state.settings.emergency_fund ?? 0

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

  const [useRows, setUseRows] = useState<UseRow[] | null>(null)
  useEffect(() => {
    if (!enabled) return
    let alive = true
    fetchRecentEmergencyUse(recentUseSince(new Date()))
      .then(r => { if (alive) setUseRows(r) })
      .catch(() => { if (alive) setUseRows(null) })
    return () => { alive = false }
  }, [enabled, fetchRecentEmergencyUse, reserve])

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
    return emergencyTarget(reserve, essentials, state.settings.emergency_target_months)
  }, [fetched, state.categories, state.groups, state.events, state.commitments, reserve, state.settings.emergency_target_months])

  const recentUse = useMemo(() => (useRows ? recentEmergencyUse(useRows, new Date()) : null), [useRows])

  return { target, error, reload, recentUse }
}
