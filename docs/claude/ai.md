# Auto-categorize & AI Edge Function

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Auto-categorize in QuickAdd (four-tier)
0. **History match** (`findHistoricalCategory`) — same description used before (exact, case-insensitive) → same category as the most recent matching transaction
1. **Name match** (`findCategoryMatches`) — word-overlap against category names  
2. **Keyword fallback** (`guessCategory`) — hardcoded `KEYWORD_CATS` table  
3. **AI** (`parseExpenseWithAI`) — Groq via Edge Function, min 4 chars + 1200 ms debounce, only when `autopilotEnabled === true`. (`categorizeWithAI` is dead code — see AI usage metering below.)

Uses `catsRef` (not `cats` state) inside the effect to avoid re-triggering when a new category is added.

None of the tiers run once the user has picked a category by hand (`categoryTouchedRef`), and the AI parse does not replace a picked account either. See `docs/claude/quick-add-suggestions.md`.

## AI Edge Function
- File: `supabase/functions/ai-categorize/index.ts`
- Models: `MODEL_TEXT_LARGE` (`openai/gpt-oss-120b`, chat), `MODEL_TEXT_SMALL` (`openai/gpt-oss-20b`), `MODEL_VISION` (`qwen/qwen3.6-27b`, Preview tier). All reasoning models — `reasoning_effort: 'low'` and generous `max_tokens`, or they spend the budget thinking and return an empty string.
- Response format: exact category name **or** `NEW: <name> | <group>`
- `receipt-extract` mode (`MODEL_VISION`) returns `{ description, merchant, items, amount, transaction_date, time, category, confidence, suggestion }`. `description` and `merchant` are both the shop name (kept so older clients still work). `items` is ≤ 8 short names, and `time` is `HH:MM` or null; both are validated server-side and again in `extractReceiptWithAI`. The client builds the description from `items`. See "Receipt scan" in `docs/claude/quick-add-suggestions.md`.
- `parse` mode returns `{ description, amount, account, category, merchant }`. `merchant` is the shop or person the text names, or null. It's untrusted, and the client only sets it when it matches a saved master; otherwise it's offered. See `docs/claude/quick-add-suggestions.md`.

### AI usage metering
Two limits, neither shown to the user — the card says only `Mint AI · 23% used today`.

| Limit | Purpose | Where |
|---|---|---|
| `mp_daily_ai_request_limit()` = 100/day | Abuse cap, **always enforced** | reserved atomically by `mp_try_start_ai_request` |
| `mp_daily_ai_token_budget()` = 10,000/day | Cost budget, **measured only in v1** | `ENFORCE_TOKEN_LIMIT = false` until calibrated |

- **The displayed percentage is always token-derived**, in both phases. Never derive it from request count.
- `mp_ai_usage_today()` is authoritative. `settings.ai_usage_pct` / `ai_usage_enforcing` are display caches that go stale across midnight — apply the `isToday` guard before reading.
- `usageDate` is stamped once per request and reused for every write, so a stream crossing midnight can't corrupt the new day (`mp_bump_ai_usage` drops late flushes).
- `ai_call_log` records every upstream call with `feature` (allowlisted) and the model that *actually* answered — six features share `mode: 'chat'`, so `feature` is what makes calibration possible. 30-day retention via pg_cron.
- `event-detect` (`MODEL_TEXT_SMALL`) — Life Event suggestion; runs only when the user opens Review on a cache miss (cached per signal fingerprint), so it runs rarely. Output is untrusted: `validateAiResult` maps indices back to the rows sent.
- `categorizeWithAI` in `src/lib/gemini.ts` is **dead code** — exported, never imported. QuickAdd's autopilot uses `parseExpenseWithAI`.
