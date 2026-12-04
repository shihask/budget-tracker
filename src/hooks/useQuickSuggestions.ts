import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppState, Category } from '@/types'
import { INCOME_GROUP, TRANSFER_GROUP } from '@/lib/constants'
import {
  buildSuggestionIndex, captionFor, contextualSuggestions, localNow, matchDescriptions, mergeHistory,
  type LocalNow, type SuggestionRow, type SuggestKind, type Suggestion, type SuggestionCaption,
} from '@/lib/quick-suggest'

interface Args {
  open: boolean
  txType: 'expense' | 'income' | 'transfer'
  state: AppState
  /** Categories the sheet can select (visible, visible group). */
  cats: Category[]
  offline: boolean
  loadSuggestionHistory?: () => Promise<Map<string, SuggestionRow> | null>
}

export interface QuickSuggestions {
  chips: Suggestion[]
  caption: SuggestionCaption
  match: (query: string) => Suggestion[]
}

const NONE: QuickSuggestions = { chips: [], caption: null, match: () => [] }

/** Smart Quick Add suggestions for the open sheet (docs/claude/quick-add-suggestions.md).
 *  Starts on the loaded 200 rows and upgrades silently when the session's
 *  one-time history fetch lands; nothing here ever blocks the sheet. */
export function useQuickSuggestions({ open, txType, state, cats, offline, loadSuggestionHistory }: Args): QuickSuggestions {
  // Frozen per open, so chips don't reshuffle under the user's finger.
  const [now, setNow] = useState<LocalNow>(() => localNow())
  const [history, setHistory] = useState<{ rows: Map<string, SuggestionRow> | null }>({ rows: null })
  // Re-read the clock on each open, during render (React's "adjust state when a
  // prop changes" pattern) so the first open frame already ranks for now.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setNow(localNow())
  }

  useEffect(() => {
    if (!open || offline || !loadSuggestionHistory) return
    let alive = true
    // A fresh wrapper object each time: the Map is mutated in place by
    // reconcileHistory, so its identity alone wouldn't re-run the memo below.
    loadSuggestionHistory().then(rows => { if (alive && rows) setHistory({ rows }) }).catch(() => {})
    return () => { alive = false }
  }, [open, offline, loadSuggestionHistory])

  const kind: SuggestKind | null = txType === 'transfer' ? null : txType

  // Selectable ids as strings, so the index rebuilds when what's selectable
  // changes — not on every render (the sheet recomputes `cats` each render).
  const catKey = cats
    .filter(c => kind === 'income' ? c.group_name === INCOME_GROUP : c.group_name !== INCOME_GROUP && c.group_name !== TRANSFER_GROUP)
    .map(c => c.id).join(',')
  const accKey = [
    ...state.accounts.filter(a => a.is_active).map(a => a.id),
    // Cards fund expenses only — the income select doesn't offer them.
    ...(kind === 'expense' ? (state.credit_cards ?? []).map(cc => cc.id) : []),
  ].join(',')
  const masterKey = state.masters.map(m => m.id).join(',')

  const index = useMemo(() => {
    if (!open || !kind) return null
    const rows = mergeHistory(state.transactions, history.rows)
    return buildSuggestionIndex(rows, kind, now, {
      validCategoryIds: new Set(catKey ? catKey.split(',') : []),
      validAccountIds: new Set(accKey ? accKey.split(',') : []),
      liveMasterIds: new Set(masterKey ? masterKey.split(',') : []),
    })
  }, [open, kind, state.transactions, history, now, catKey, accKey, masterKey])

  const match = useCallback((q: string) => (index ? matchDescriptions(index, q) : []), [index])

  return useMemo(() => {
    if (!index) return NONE
    const chips = contextualSuggestions(index)
    return { chips, caption: captionFor(chips), match }
  }, [index, match])
}
