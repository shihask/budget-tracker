import { supabase } from '@/lib/supabase'
import { withTimeout } from '@/lib/utils'

const EDGE_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/ai-categorize`

// `ai_requests_used` and `ai_requests_reset_at` are a PAIR and must be written
// together. The edge function increments the counter on every call but only
// rewrites the reset timestamp on the first call of a new UTC day, and it does
// so straight to the database — the client never sees that write.
//
// SettingsPage's quota card derives its number as
// `isToday(reset_at) ? used : 0`. So a client that mirrors only `used` leaves
// its local `reset_at` on yesterday's date, and the card renders 0/100 for the
// rest of the day no matter how many requests are made — fixed only by a page
// reload that refetches settings. That was the "x/100 never updates" bug.
//
// Any `used` value returned by the edge function is by definition the server's
// count FOR TODAY, so stamping the timestamp alongside it is always correct.
// Use this rather than writing `{ ai_requests_used: n }` by hand.
export function aiUsagePatch(
  used: number,
  usagePct?: number,
  enforcing?: boolean,
): { ai_requests_used: number; ai_requests_reset_at: string; ai_usage_pct?: number; ai_usage_enforcing?: boolean } {
  return {
    ai_requests_used: used,
    ai_requests_reset_at: new Date().toISOString(),
    ...(usagePct != null ? { ai_usage_pct: usagePct } : {}),
    ...(enforcing != null ? { ai_usage_enforcing: enforcing } : {}),
  }
}

// Every AI helper reports usage through this callback. `pct` is the server's
// token-derived percentage (mp_ai_usage_today) — never computed here, and never
// derived from the request count. Optional second arg so existing one-argument
// callbacks keep type-checking.
export type OnAiUsed = (used: number, pct?: number, enforcing?: boolean) => void

export type AIParsedExpense = {
  description: string | null
  amount: number | null
  account: string | null
  category: string | null
  /** Shop / place / person the text names ("UL Cyber Park"), never part of
   *  `description`. null when none, or from an Edge Function that predates it. */
  merchant: string | null
}

export async function parseExpenseWithAI(
  text: string,
  categoryNames: string[],
  accountNames: string[],
  groupNames: string[],
  onUsed?: OnAiUsed
): Promise<AIParsedExpense | null> {
  if (!text.trim()) return null
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ mode: 'parse', feature: 'parse', text, categoryNames, accountNames, groupNames }),
    })

    if (res.status === 429) { console.warn('Mint AI usage limit reached'); return null }
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return {
      description: data.description ?? null,
      amount: data.amount ?? null,
      account: data.account ?? null,
      category: data.category ?? null,
      merchant: typeof data.merchant === 'string' && data.merchant.trim() ? data.merchant.trim() : null,
    }
  } catch (e) {
    console.error('[AI] parse failed:', e)
    return null
  }
}

/** One row sent to event detection: index, description, category name, amount,
 *  date. Short keys because up to 60 of these go into every prompt. */
export type AIEventDetectRow = { i: number; d: string; c: string; a: number; dt: string }

export type AIEventDetection = {
  is_event: boolean
  name: string
  icon: string
  indices: unknown[]
  /** 85, "85" or 0.85 — normalised by validateAiResult. */
  confidence: number | string
}

/** Asks whether recent untagged spending forms one real-life occasion. The raw
 *  answer is returned unvalidated — `validateAiResult` in event-suggestions.ts
 *  maps indices back to rows and applies every threshold. */
export async function detectLifeEventWithAI(
  expenses: AIEventDetectRow[],
  eventNames: string[],
  iconKeys: string[],
  onUsed?: OnAiUsed
): Promise<AIEventDetection | null> {
  if (expenses.length < 2) return null
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ mode: 'event-detect', feature: 'event-detect', expenses, eventNames, iconKeys }),
    })

    if (res.status === 429) { console.warn('Mint AI usage limit reached'); return null }
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return {
      is_event: data.is_event === true,
      name: typeof data.name === 'string' ? data.name : '',
      icon: typeof data.icon === 'string' ? data.icon : '',
      indices: Array.isArray(data.indices) ? data.indices : [],
      confidence: typeof data.confidence === 'number' || typeof data.confidence === 'string' ? data.confidence : 0,
    }
  } catch (e) {
    console.error('[AI] event detect failed:', e)
    return null
  }
}

/** One spending category sent to `kakeibo-classify`. `i` must equal its array index. */
export type AIKakeiboCategory = { i: number; name: string; group: string | null; bucket: 'needs' | 'wants' | 'savings' | 'none'; samples: string[] }
export type AIKakeiboSuggestion = { i: number; pillar: string; confidence: unknown }

/** Suggests a Kakeibo pillar per category. Returned unvalidated — the caller
 *  runs `validatePillarSuggestions` (features/kakeibo/lib/pillars.ts), the one
 *  place thresholds live. null on any failure: Kakeibo then simply has no AI
 *  suggestion and the category stays at its seed or "Needs review". */
export async function classifyKakeiboPillarsWithAI(
  categories: AIKakeiboCategory[],
  onUsed?: OnAiUsed
): Promise<AIKakeiboSuggestion[] | null> {
  if (categories.length === 0) return []
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null
    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'kakeibo-classify', feature: 'kakeibo-classify', kakeiboCategories: categories }),
    })
    if (res.status === 429) { console.warn('Mint AI usage limit reached'); return null }
    if (!res.ok) return null
    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return Array.isArray(data.items) ? data.items : []
  } catch (e) {
    console.error('[AI] kakeibo classify failed:', e)
    return null
  }
}

/** A ≤ 3-sentence explanation of numbers the app already computed. Returned
 *  unchecked — the caller drops it unless `insightNumbersAreGrounded` passes. */
export async function kakeiboInsightWithAI(
  facts: Record<string, number | string>,
  onUsed?: OnAiUsed
): Promise<string | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null
    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'kakeibo-insight', feature: 'kakeibo-insight', kakeiboFacts: facts }),
    })
    if (res.status === 429) { console.warn('Mint AI usage limit reached'); return null }
    if (!res.ok) return null
    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return typeof data.insight === 'string' && data.insight.trim() ? data.insight.trim() : null
  } catch (e) {
    console.error('[AI] kakeibo insight failed:', e)
    return null
  }
}

export type AIReceiptExtraction = {
  /** The shop / payee name (the Edge Function's original field; older builds used it as the description). */
  description: string | null
  /** Same value as `description` — the shop, for Who / where. */
  merchant: string | null
  /** What was bought, as printed. Quick Add builds the description from these (`receiptDescription`). */
  items: string[]
  amount: number | null
  transaction_date: string | null
  /** 24-hour HH:MM, or null when the receipt prints none. */
  time: string | null
  category: string | null
  confidence: 'high' | 'low'
  suggestion: { name: string; group: string } | null
}

const RECEIPT_EXTRACT_TIMEOUT_MS = 25_000   // vision completions run slower than plain text categorize

export async function extractReceiptWithAI(
  blob: Blob,
  categoryNames: string[],
  groupNames: string[],
  onUsed?: OnAiUsed
): Promise<AIReceiptExtraction | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const base64 = await blobToBase64(blob)
    const mimeType = blob.type || 'image/jpeg'

    const res = await withTimeout(fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'receipt-extract', feature: 'receipt-extract', imageBase64: base64, mimeType, categoryNames, groupNames }),
    }), RECEIPT_EXTRACT_TIMEOUT_MS, 'Receipt scan timed out')

    if (res.status === 429) { console.warn('Mint AI usage limit reached'); return null }
    if (!res.ok) return null

    const data = await res.json()
    console.debug('[AI][receipt-extract]', data)
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return {
      description: data.description ?? null,
      merchant: data.merchant ?? null,
      // Absent until the Edge Function is redeployed — degrade to "no items".
      items: Array.isArray(data.items) ? data.items.filter((i: unknown): i is string => typeof i === 'string') : [],
      amount: data.amount ?? null,
      transaction_date: data.transaction_date ?? null,
      time: typeof data.time === 'string' && /^\d{2}:\d{2}$/.test(data.time) ? data.time : null,
      category: data.category ?? null,
      confidence: data.confidence === 'high' ? 'high' : 'low',
      suggestion: data.suggestion ?? null,
    }
  } catch (e) {
    console.error('[AI] receipt extraction failed:', e)
    return null
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read image'))
    reader.onload = () => {
      const result = reader.result as string
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(blob)
  })
}

export type AICategorizationResult =
  | { type: 'category'; name: string }
  | { type: 'suggestion'; name: string; group: string }

export interface AffordabilityContext {
  freeMoney: number
  safePurchasingPower: number
  daysUntilSalary: number | null
  incomePatternLabel?: string
  weeklyBudget: number
  weeklySpent: number
  spendingByGroup: Record<string, number>
  totalSpent30d: number
  forecastVerdict?: string
  forecastLowest?: number
  forecastLowestDate?: string
  forecastRecoveryDate?: string
  forecastDrivers?: { title: string; amount: number }[]
}

export async function affordabilityInsightWithAI(
  item: string,
  amount: number,
  ctx: AffordabilityContext,
  onUsed?: OnAiUsed
): Promise<string | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const groupLines = Object.entries(ctx.spendingByGroup)
      .sort((a, b) => b[1] - a[1])
      .map(([g, v]) => `  ${g}: ₹${Math.round(v).toLocaleString('en-IN')}`)
      .join('\n')

    const forecastLines = [
      ctx.forecastVerdict ? `Forecast verdict: ${ctx.forecastVerdict}` : null,
      ctx.forecastLowest != null ? `Projected lowest balance after purchase: ₹${Math.round(ctx.forecastLowest).toLocaleString('en-IN')}${ctx.forecastLowestDate ? ` on ${ctx.forecastLowestDate}` : ''}` : null,
      ctx.forecastRecoveryDate ? `Balance recovers on ${ctx.forecastRecoveryDate}` : null,
      ctx.forecastDrivers?.length ? `Main upcoming obligations:\n${ctx.forecastDrivers.map(d => `  ${d.title}: ₹${Math.round(d.amount).toLocaleString('en-IN')}`).join('\n')}` : null,
    ].filter(Boolean)

    const context = [
      `Real Free Money: ₹${Math.round(ctx.freeMoney).toLocaleString('en-IN')}`,
      `Safe Purchasing Power: ₹${Math.round(ctx.safePurchasingPower).toLocaleString('en-IN')}`,
      ctx.daysUntilSalary != null ? `Days until next ${ctx.incomePatternLabel ?? 'salary'}: ${ctx.daysUntilSalary}` : null,
      `Weekly budget: ₹${Math.round(ctx.weeklyBudget).toLocaleString('en-IN')}, this week spent: ₹${Math.round(ctx.weeklySpent).toLocaleString('en-IN')}`,
      `Last 30-day expense breakdown:\n${groupLines || '  (no data)'}`,
      `Total 30-day spend: ₹${Math.round(ctx.totalSpent30d).toLocaleString('en-IN')}`,
      ...forecastLines,
    ].filter(Boolean).join('\n')

    const itemLabel = item.trim() || 'this item'
    const incomeWord = ctx.incomePatternLabel ?? 'income'
    const message = `Should I buy ${itemLabel} for ₹${amount.toLocaleString('en-IN')}? Give me a direct, honest opinion based on my spending patterns, free money, and days until next ${incomeWord}. 2-3 sentences max.`

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ mode: 'chat', once: true, feature: 'affordability', message, context, history: [] }),
    })

    if (res.status === 429) return 'Mint daily limit reached (100/day). Try again next month.'
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return data.reply ?? null
  } catch (e) {
    console.error('[AI] affordability insight failed:', e)
    return null
  }
}

export interface AnalyticsInsightContext {
  totalLast7Days: number
  peakDay: { label: string; value: number }
  weekBars: { label: string; value: number }[]
  topCategories: { name: string; value: number }[]
  totalThisMonth: number
  weeklyBudget: number
  weeklySpent: number
}

export async function analyticsInsightWithAI(ctx: AnalyticsInsightContext, onUsed?: OnAiUsed): Promise<string | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const prev = ctx.weekBars[ctx.weekBars.length - 2]?.value ?? 0
    const curr = ctx.weekBars[ctx.weekBars.length - 1]?.value ?? 0
    const weekChange = prev > 0 ? Math.round(((curr - prev) / prev) * 100) : null

    const catLines = ctx.topCategories
      .map(c => `${c.name}: ₹${Math.round(c.value).toLocaleString('en-IN')} (${ctx.totalThisMonth > 0 ? Math.round((c.value / ctx.totalThisMonth) * 100) : 0}%)`)
      .join(', ')

    const context = [
      `Last 7 days total: ₹${Math.round(ctx.totalLast7Days).toLocaleString('en-IN')}`,
      `Peak day: ${ctx.peakDay.label} at ₹${Math.round(ctx.peakDay.value).toLocaleString('en-IN')}`,
      weekChange != null ? `Week-over-week: ${weekChange > 0 ? '+' : ''}${weekChange}%` : null,
      `This week — budget: ₹${Math.round(ctx.weeklyBudget).toLocaleString('en-IN')}, spent: ₹${Math.round(ctx.weeklySpent).toLocaleString('en-IN')}`,
      `Top categories this month: ${catLines}`,
      `Total this month: ₹${Math.round(ctx.totalThisMonth).toLocaleString('en-IN')}`,
    ].filter(Boolean).join('\n')

    const message = `Analyse my spending and give me a concise, actionable insight. Highlight what's notable — peaks, trends, where my money is going. 2-3 sentences only.`

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'chat', once: true, feature: 'analytics', message, context, history: [] }),
    })

    if (res.status === 429) return 'Mint daily limit reached (100/day). Try again next month.'
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return data.reply ?? null
  } catch {
    return null
  }
}

export interface GoalPlanContext {
  item: string
  goalAmount: number
  currentSavings: number
  required: number
  monthlyCapacity: number
  monthsNeeded: number
  targetDate: string        // e.g. "December 2026"
  reductions: { group: string; suggestion: number }[]
}

export async function goalPlanAdviceWithAI(
  ctx: GoalPlanContext,
  onUsed?: OnAiUsed
): Promise<string | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const reductionLines = ctx.reductions
      .map(r => `${r.group}: reduce by ₹${r.suggestion.toLocaleString('en-IN')}/month`)
      .join(', ')

    const context = [
      `Goal: ${ctx.item || 'purchase'} worth ₹${ctx.goalAmount.toLocaleString('en-IN')}`,
      `Currently available: ₹${ctx.currentSavings.toLocaleString('en-IN')}`,
      `Still needed: ₹${ctx.required.toLocaleString('en-IN')}`,
      `Monthly saving capacity: ₹${ctx.monthlyCapacity.toLocaleString('en-IN')}`,
      `Months to goal: ${ctx.monthsNeeded}`,
      `Target date: ${ctx.targetDate}`,
      reductionLines ? `Spending reduction opportunities: ${reductionLines}` : null,
    ].filter(Boolean).join('\n')

    const message = `Give me a 2-3 sentence coaching message as Mint (a personal finance coach). Reference the target date and one specific action they can take. Be direct and encouraging. No emojis.`

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'chat', once: true, feature: 'goal-plan', message, context, history: [] }),
    })

    if (res.status === 429) return 'Mint daily limit reached (100/day). Try again tomorrow.'
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return data.reply ?? null
  } catch {
    return null
  }
}

export interface GoalProgressContext {
  name: string
  goalType: 'purchase' | 'savings' | 'event'
  goalAmount: number
  currentSaved: number
  monthlyTarget: number
  targetDate: string
  pct: number
  daysAhead?: number
  daysBehind?: number
  extraNeeded?: number
}

export async function goalProgressInsightWithAI(
  ctx: GoalProgressContext,
  onUsed?: OnAiUsed
): Promise<string | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const status = ctx.daysAhead != null
      ? `ahead of schedule by ${ctx.daysAhead} days`
      : ctx.daysBehind != null
      ? `behind schedule by ${ctx.daysBehind} days — needs ₹${(ctx.extraNeeded ?? 0).toLocaleString('en-IN')}/month extra to catch up`
      : 'on track'

    const context = [
      `Goal: "${ctx.name}" (${ctx.goalType})`,
      `Target: ₹${ctx.goalAmount.toLocaleString('en-IN')} by ${ctx.targetDate}`,
      `Saved so far: ₹${ctx.currentSaved.toLocaleString('en-IN')} (${ctx.pct}%)`,
      `Monthly target: ₹${ctx.monthlyTarget.toLocaleString('en-IN')}`,
      `Progress status: ${status}`,
    ].join('\n')

    const message = ctx.daysAhead != null
      ? `Give me a 1-2 sentence motivational coaching message as Mint. Acknowledge I'm ahead of schedule. No emojis.`
      : `Give me a 1-2 sentence honest coaching message as Mint. Acknowledge I'm behind and suggest a specific action to get back on track. No emojis.`

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'chat', once: true, feature: 'goal-progress', message, context, history: [] }),
    })

    if (res.status === 429) return 'Mint daily limit reached. Try again next month.'
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return data.reply ?? null
  } catch {
    return null
  }
}

// Same one-shot mode:'chat', once:true shape as affordabilityInsightWithAI /
// analyticsInsightWithAI / goalPlanAdviceWithAI / goalProgressInsightWithAI above —
// message/context are fully pre-built by mint-coach-prompt.ts, this is just the fetch.
// Deliberately returns null (not a "limit reached" string) on 429: Coach generates
// automatically/silently, unlike those four which respond to an explicit user tap, so a
// quota miss should just mean no Coach card this load rather than an apology text where
// a coaching paragraph was expected.
export async function mintCoachWithAI(
  message: string,
  context: string,
  onUsed?: OnAiUsed
): Promise<string | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
      body: JSON.stringify({ mode: 'chat', once: true, feature: 'coach', message, context, history: [] }),
    })

    if (res.status === 429) return null
    if (!res.ok) return null

    const data = await res.json()
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)
    return data.reply ?? null
  } catch {
    return null
  }
}

// The autopilot path — fired from QuickAdd on every debounced keystroke of 4+
// chars, so the highest-frequency AI caller in the app. It was the only helper
// with no onUsed, which meant the usage card silently under-reported by exactly
// the traffic that matters most.
export async function categorizeWithAI(
  description: string,
  categoryNames: string[],
  groupNames: string[],
  onUsed?: OnAiUsed
): Promise<AICategorizationResult | null> {
  if (!description.trim()) return null
  try {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return null

    const res = await fetch(EDGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ description, categoryNames, groupNames, feature: 'categorize' }),
    })

    if (res.status === 429) { console.warn('Mint AI usage limit reached'); return null }
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.error('[AI] edge function error', res.status, errText)
      return null
    }

    const data = await res.json()
    console.log('[AI] raw response:', data)
    if (data.used != null) onUsed?.(data.used, data.usage_pct, data.enforcing)

    if (data.suggestion?.name) {
      return { type: 'suggestion', name: data.suggestion.name, group: data.suggestion.group }
    }
    if (data.result) {
      const match = categoryNames.find(c => c.toLowerCase() === data.result.toLowerCase())
      if (match) return { type: 'category', name: match }
      console.warn('[AI] returned unknown category:', data.result)
    }
    return null
  } catch (e) {
    console.error('[AI] fetch failed:', e)
    return null
  }
}
