# Life Events

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Life Events — one-off event tagging
A wedding/trip/house-build is **a tag on real transactions**, not a separate ledger and not a
category. `transactions.event_id` is a nullable grouping key (same shape as `savings_id` /
`borrowing_id`), so the money still leaves the real account and still hits cash flow — it just
gets its own total and stays out of the running averages.

Deliberately *not* built on Shared Projects: `project_transactions` never reaches
`transactions`, balances or the forecast, which is wrong for money you actually spent.
Deliberately *not* a category either: the event is orthogonal — a wedding expense is still Food
or Clothing and needs both labels.

| File | Purpose |
|------|---------|
| `src/lib/events.ts` | `ringFencedEventIds` / `countsTowardBudget` — the one shared exclusion predicate; `eventSpent` / `eventTransactions` |
| `src/features/events/lib/eventIcons.tsx` | `EVENT_ICONS` map + `EventIcon`. `events.icon` stores a **key string** (`'ring'`), never a glyph — no emoji anywhere in the UI |
| `src/features/events/components/` | `EventsCard` (dashboard), `EventsListPage` (the feature's home), `EventDetailPage` (a full **page**, nested in the list), `EventFormSheet` (2-step create), `LinkExpensesSheet` (retroactive bulk-link) |
| `src/components/QuickAmountSheet.tsx` | The one-tap amount+account+category+description capture, shared by the event card and QuickAdd's long-press chip |
| `src/features/events/components/EventTile.tsx` | The one tile the dashboard card and the list page both render; past events take a variant that drops the progress bar and shrinks quick-add to a header `+` |
| `src/features/events/components/EventExpenseSheet.tsx` | Add-an-expense-to-this-event sheet (wraps `QuickAmountSheet`), shared by the dashboard card, list page tiles and the detail page's "+ Add expense" |
| `src/components/CreateMenuSheet.tsx` | NavMenu → Create new — the feature's discovery surface |


### Data-driven, never settings-driven (v1.58)
There is **no `track_events` flag** — it was removed because a toggle that can hide a feature the
user already has data in is only a way to lose track of it, and it made the feature undiscoverable
(off by default, surfaced once on page 6 of 7 of a signup carousel that pre-v1.57 users never see).

| Surface | Shown when |
|---|---|
| NavMenu → **Create new** → Life Event | **always** — this is the discovery path, do not gate it |
| NavMenu → Life Events | `state.events.length > 0` |
| Dashboard card | at least one **active** event (not merely `length > 0` — the card can only show active ones, and a card that is all call-to-action is the nag this replaced) |
| Transaction event chip | any expense, even with zero events |

The FAB deliberately still opens Quick Add directly. A chooser in front of it would tax the most
common action in the app forever; Create lives in NavMenu instead.

`EventsListPage` owns `EventDetailPage` beneath it (the `ProjectsListPage` → `ProjectDetailPage`
shape), so the back stack is Dashboard → List → Detail however you entered. The dashboard tile
passes `initialEventId` to keep its one-tap open. Detail takes **no** `onSwipeProgress`: swiping it
away reveals the opaque list page, not the dashboard, so dimming App's scrim would be wrong.
### The exclusion — the part that's easy to break
`excluded_from_budget` (default **true**) keeps tagged spend out of exactly four analytics
readers, and out of nothing else. Balances, cash flow, net worth and history read raw
transactions and must never consult it.

| File | Site |
|---|---|
| `src/lib/data.ts` | `makeScopeFilter` — **both** branches, incl. the default Lifestyle-only one |
| `src/lib/budget-strategy.ts` | `computeStrategyData` |
| `src/features/forecast/lib/lifestyleForecast.ts` | `isBehavioralSpending` (optional 4th arg) |
| `src/lib/challenge.ts` | filtered once at `computeChallenge`'s entry, not at its six spend reads |

Totals are always **derived** by summing tagged rows, so toggling exclusion takes effect on the
next render — no backfill, no recompute.

**Event totals never read `state.transactions` directly.** That is only the latest 200 rows; a
wedding's spend scrolls out of it within weeks and the event reads as its last expense. App builds
`eventLedger = useEventLedger(...)` (loaded window + every event-tagged row and every
reimbursement from `fetchEventLedger`, merged by `mergeEventLedger`, loaded row wins) and passes
it to `EventsCard`, `EventsListPage` → `EventDetailPage` / `exportEventCsv`, and Mint's context.
Any new event total must take `eventLedger` too.

### Gotchas
- `updateTransaction` treats an **absent** `event_id` as "leave unchanged"; only an explicit
  `null` clears it. Callers that don't know about events (AI chat editor, quick-category popup)
  would otherwise silently untag a wedding expense.
- `addTransaction` tags in a **follow-up update**, not through `mp_execute_transaction` — that
  RPC owns the atomic balance deltas and shouldn't grow a column that doesn't affect them.
- FK is `ON DELETE SET NULL`, never CASCADE: deleting an event must never delete real spending.
- `event_linked_at` is stamped by **trigger** (two of them — `OLD` isn't available in an INSERT
  trigger's `WHEN`), because four paths write `event_id` including the implicit `SET NULL`.
- A partial unique index on `(user_id, lower(name)) WHERE status != 'archived'` makes duplicate
  live names a `23505`; `addEvent`/`updateEvent` translate it into a readable message.
- `LinkExpensesSheet` skips split legs — same reasoning as the daily-challenge exclusion toast.

### Suggestions — "Mint noticed a life event" (v1.71)
The second discovery path: when untagged spending looks like one occasion ("tea ooty trip",
"lunch ooty trip", "petrol ooty trip"), Mint proposes it with a toast that then waits in the notification bell.
**Nothing is ever auto-linked.** Flow (v1.73): toast/bell → **Review** (`EventSuggestionSheet`:
name, dates, total, the detected expenses) → Create Event → `EventFormSheet` prefilled →
`LinkExpensesSheet` with the rows ticked (`preselectedIds`) → the user taps Link.
A match on an existing live event (by `eventSlug`) skips the form: "Link to Ooty Trip".

**AI starts with the toast; Review never waits (v1.74).** The toast comes from the free local
check. When it appears (Autopilot on, cache miss — `needsAnalysis`), App calls `analyze()` in the
background, so Review normally opens on a cached answer. Opening from the bell (no toast that
time) starts it there instead; the sheet shows the local result immediately and updates in place.
`analyze()` dedupes per signal, so it is still one request per fingerprint — but note it now runs
for every *toasted* suggestion, not only opened ones.

`public/mint-thinking-loop.svg` (Mint's breathing leaf) means exactly "AI is running right now":
in the toast label (held ≥ 0.8 s, `SUGGESTION_MIN_LEAF_MS`, so a fast answer doesn't flicker)
and in the Review header while AI is still going. Otherwise the static `mint-ai-logo.svg`. Never
a blocking loader, never decoration — with two deliberate exceptions: the header of the guest
"Meet Mint AI" sheet (`GuestMintSheet`) and the onboarding Mint AI hero (`MintHeroArt`), intros
where no AI request can be pending. The toast's identity is `toastId` (the signal key), which
stays stable when the AI answer renames the suggestion — keying it on `txIds` restarts the toast.

**Surfaces (v1.72):** a toast (`EventSuggestionToast`) slides down from the top once per
suggestion, only on a clear dashboard (App's `overlayOpen`), stays 12 s (paused while touched),
then shrinks into the header bell (`[data-notification-bell]`) — where the suggestion waits as a
NotificationsSheet item and adds 1 to the badge. There is no dashboard card (removed in v1.72.1 — it was easy to scroll past and duplicated the bell). "Seen" is
`mp_event_suggest_toast_seen_<uid>`, same tx-id majority rule as dismissal, stamped when the toast
*finishes* so a reload mid-toast replays it.

| File | Purpose |
|---|---|
| `src/lib/event-suggestions.ts` | Pure detection: pool, tokenizer, phrase clusters, novelty, merchant rejection, burst, `validateAiResult`, `isSuppressed`. Constants documented at the top |
| `src/features/events/hooks/useEventSuggestion.ts` | Novelty-history fetch, AI call, cache, dismissals |
| `src/features/events/components/EventSuggestionToast.tsx` | The top toast that flies into the bell; its button is **Review** |
| `src/features/events/components/EventSuggestionSheet.tsx` | Review: Mint thinking (AI running) → result or "Looks like everyday spending" |
| `src/components/UndoSnackbar.tsx` | "Suggestion dismissed · Undo" |

**30 days discovers the event; 7 days decides whether it surfaces (v1.80).** `SUGGESTION_WINDOW_DAYS`
is cluster assembly — trips span two weekends, weddings spread over weeks, people log late.
`SUGGESTION_FRESHNESS_DAYS = 7` is a **surfacing** gate: a candidate reaches local output, an AI
signal, a toast or the bell only while its newest matched row is `>= shiftIso(today, -7)`. Calendar
dates, never timestamps (today 09-18 → 09-11 fresh, 09-10 stale, in every timezone). Never shrink
the 30 to "fix" staleness — that turns 30-day detection into 7-day detection, which the
"assembles a cluster from the full 30 days" test exists to catch.

Order matters: the cheap gate runs **first**, so a stale candidate never pays for a merchant check,
a novelty check, a 90-day median or an AI call.
```
pool → findPhraseClusters → isFresh → merchant → novelty ─┬→ AI signal: ≥2 rows, ≤21d span
                                                          └→ local: ≥3 rows, ≥2 categories, ≥₹500, not a category name
pool → findBurstCandidate (≥3 rows/5d, ≥₹500) → isFresh → baselineDailySpend → ≥3× median → burst
```
**Autopilot off** → local suggestion only. **Autopilot on** → the same, plus a **burst** offered as
generic "Mint found related expenses" (`burstSuggestion`, `generic: true`) for AI to name. Toast
wording: phrase → "Mint noticed a possible life event"; burst → "Mint found related expenses" —
never "hospital"/"wedding" before AI has actually read the expenses.

The AI phrase signal deliberately does **not** require ≥2 categories (a one-category occasion is
real: "Hotel Kodai Trip" + "Taxi Kodai Trip" are both Travel). What protects the quota is that a
bare signal surfaces nothing, and App only calls `analyze()` for something it shows — if AI is ever
triggered from a signal alone, the category guard must come back.

Lifecycle: fresh + not dismissed → toast (once) → bell → newest row passes 7 days → hidden → a new
matching row → eligible again. **Stale ≠ dismissed:** going stale only hides it, and the tx-id
majority rule still suppresses a re-freshened cluster (dismissed A B C D vs. new A B C D E is 4/5).

Gotchas:
- **Novelty is token-based on both sides, never `ILIKE`** — "goa" must not match "goal". When the
  200 loaded rows don't reach 90 days back, the hook fetches that range — but only when
  `needsHistory(pool, today)` says a **fresh** candidate still needs it (a fresh phrase cluster for
  novelty, or a fresh burst candidate for the baseline — separate questions, one shared query,
  since it already selects description *and* amount). No fresh candidate ⇒ no network request.
- Only dates **strictly before** the cluster's own start count against novelty; a row inside or
  after it carrying the same phrase doesn't make the phrase old.
- The burst baseline is measured before the **candidate's** first day, not before today: a window
  that included the burst itself would make a heavy week look ordinary.
- The burst baseline is `null` (no burst) when history doesn't reach 90 days: an unknown day is
  not a zero-spend day, or every new user's ordinary week reads as a burst.
- The phrase signal dropped its ≥2-categories rule in v1.80 (it existed so a new user's chai —
  no history ⇒ novel — couldn't re-ask AI daily). Safe only because a bare signal surfaces
  nothing and App calls `analyze()` only for what it shows. See the note above before changing
  where AI is triggered.
- The AI cache (`mp_event_suggest_<uid>`) is keyed on the **signal rows'** fingerprint
  (`id:date:tokens`), not the whole pool, so an unrelated coffee doesn't re-ask. "Not an event"
  is cached too; an AI failure is not. **AI never vetoes** — on "no", failure or an invalid
  answer the local suggestion still shows. `validateAiResult` accepts confidence as 85, "85" or
  0.85: small models write all three, and a strict integer check hid real suggestions (v1.72.2).
  The **burst** is the exception: it is shown only while AI can still name it. AI failure retires
  it like a "no" — a burst is every row of the heaviest 5 days, unrelated until AI says otherwise.
- Merchant rule C (shared first word) only rejects when that word is written as a shop somewhere
  in the cluster ("Lulu Hypermarket", "Hotel Maharaja") — "Ooty entry fee / Ooty boating" is a trip.
- Dismissal (`mp_event_suggest_dismissed_<uid>`) is by tx id with a majority rule, not by name —
  AI may rename the same trip.
