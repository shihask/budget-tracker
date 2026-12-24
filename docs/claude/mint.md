# Mint (CFO answers, find)

Moved verbatim from CLAUDE.md (2026-11-26). Read before changing this area.

## Mint CFO answers (v1.75)
Eight core money questions get a **deterministic card** instead of free-form prose. Code owns
every number and the decision; the AI only adds a ≤ 3-sentence insight underneath.

| File | Purpose |
|---|---|
| `src/lib/cfo-snapshot.ts` | `buildCfoSnapshot`, `obligationTier`, `billRunway`, `pickDecision`, `affordVerdict`, `buildMonthStory`, `equationFacts` |
| `src/lib/cfo-intent.ts` | `classifyCfoIntent` — status, gap, liquid, balances, upcoming, free, weekly, afford, changed. Advice/plan/"why"/story questions return `null` and keep the free-form path |
| `src/lib/cfo-history.ts` | "What changed" — per-device localStorage `mp_cfo_snapshots_<uid>` |
| `src/components/mint/CfoCard.tsx` | The card (+ `cfoCardText.ts` for `CfoCardData` / `cfoHeadline`) |

### Mint's equation is not `d.realFreeMoney`
```
Free Money    = Liquid − Emergency − Mandatory bills due before next income
Funding Gap   = max(0, −Free Money)
After savings = Free Money − Flexible savings due before next income
```
`d.realFreeMoney` (forecast low point) still drives the dashboard, challenge, safe-daily and
notifications — **unchanged, by decision**. Mint used to send it as a bare `FreeMoney:₹-109123`,
which the model read as "spending ₹1,09,123 a week". Mint now reads the forecast only for its
dated events, plus `postIncomeRisk` (the low point falls after income and below after-savings).
Before income the two agree; `afterSavings` equals the forecast balance on the eve of income.

- **`obligationTier` is the only home of the mandatory/flexible rule.** card → card; commitment,
  borrowing, **prized** chit → fixed; saving (SIP/gold/RD/unprized chit) and planned → flexible.
  Flexible items never enter Free Money, the bill runway or the decision.
- **Bill runway** walks mandatory bills in due order from `liquid − emergency`; it deliberately
  ignores day-to-day spend, and the UI always says so ("Bill runway", never "Cash runway").
- **Today's Decision** is never AI: earliest due mandatory bill, ties card → borrowing →
  commitment → prized chit. The insight prompt receives it and must support, not replace, it.
- **This month's story** states facts, never causes — code can't know a loan *funded* a fee.
- Affordability cushion = `max(₹2,000, 10% of free money)`.
- "What changed": baseline = newest check ≥ 6 h old; a burst of checks within 6 h collapses into
  one, so quick repeats can't evict yesterday's baseline. Per device in v1, and labelled so.
- Local-only intents (liquid, balances, changed, afford-without-amount) make **no AI request**.
  Insight intents send `[CFO-INSIGHT:<kind>]` + compact facts; the Edge Function switches to
  "CFO INSIGHT MODE" on that marker. Keep the marker string in sync on both sides.
- No budget % above 100 anywhere Mint speaks: `budgetStatus()` says "₹X over".
- **Balance on a date** ("how much on 5 Dec", Manglish "next month ee date … ethra undavum"; a bare
  "5 December" right after such an answer asks again) is a local `balanceOn` card, no AI. It reads
  `buildDisplayedForecast` (`features/forecast/lib/forecastOnDate.ts`) — the Cash Flow Forecast
  page's own options (`FORECAST_PAGE_OPTIONS`) and Planned/Lifestyle mode — so Mint and the page
  can't disagree. Past the horizon it says so, never extrapolates. The chat context's forecast block
  reads the same forecast (every named event, end-of-week balances); it used to be the default
  forecast cut to 8 events, and the model guessed dates past the 8th.
- **Scope:** the chat system prompt opens with a SCOPE rule — personal finance and MoneyPlant
  only; anything else gets one fixed decline line. It is prompt-only (no client keyword filter,
  which would block real money questions), and it is shared by all six `mode: 'chat'` features.

## Chat context reads beyond the 200-row window
`buildContext`'s period totals (this/last month, Recurring(90d), MoneyMovement, BudgetStrategy,
transfers, savings) read `history.rows`, not `state.transactions`: the loaded window plus every row since
`contextHistoryFrom` (the older of 90 days ago and the cycle start), fetched by `useAnalyticsLedger`.
- Fetched only while the sheet is open, and afresh on each open and after Mint's own edit/delete
  (`generation`). The sheet stays mounted, so without that, a fetched copy of an older row outlived its edit.
- A free-form question waits up to `HISTORY_WAIT_MS` for the fetch. If it's still loading or failed,
  the context says the totals may be low, so the model hedges instead of stating a short figure as fact.
- Still on the window, on purpose: `Recent` (the latest 4) and card billing (must match the Credit Cards card).
- Life events read `eventLedger` (`useEventLedger`), unchanged.
- **No overall size ceiling.** Size comes from per-intent modules and the `CTX_LIMITS` list caps.
  A 1,600-char ceiling for `general` was removed (2026-12-24). The forecast + MoneyMovement it couldn't
  cut are bigger than that, so it only ever deleted Goals, Savings and Bills. To cap cost, trim
  inside a module, and keep the forecast's full event list (see "Balance on a date" above).

## Mint lent / borrowed: ask, don't guess
"lent 1000 to Hani from axis" used to be saved as an expense under Lent Money, which Lent & Borrow
never tracks. Now, when the AI parse's entry looks like a loan, Mint asks with two buttons:
**Record as an expense** (the old save, unchanged) or **Record in Lent & Borrow**.
- `detectLoan` (`src/lib/mintLoan.ts`) notices it: a lend/borrow/loan word (first one wins), or the AI's
  category is Lent Money / Borrowed Money in the Borrowing group. The person is the name after
  "to" (lent) or "from" (borrowed), skipping account names, falling back to the parse's `merchant`.
- Lent & Borrow saves through `addBorrowing(form, true, accountId)`, the Lent & Borrow page's own
  call (loan + account transaction + balance in `mp_add_borrowing`). Never through `onSave`.
- Asks only while `track_borrowings` is on (default on, like Quick Add); off → the old expense save.
- No person → buttons for people (see below). A card as the account → buttons for bank and cash
  accounts (Lent & Borrow's form only offers those). Nothing is recorded until a button is tapped.

## Ask, don't guess: option buttons for ambiguous entries
Rule: when Mint can't tell, it asks with **tappable options** and saves nothing until one is tapped.
It never guesses, and never asks the user to retype the entry. A clear entry still saves in one go.
- **One pipeline per kind**, in `AIChatSheet`: `advanceDraft` (expense/income: account → loan? → category →
  `saveEntry`), `advanceTransfer` (`nextTransferStep`: destination, then source), and `advanceLoan` (person →
  bank account → `addBorrowing`). Each returns either a question (`optionPrompt` / `loanChoice`) or the
  result. A tap (`handlePick`) fills the answer into the draft the message carries and runs the step again.
- **Options** (`src/lib/mintChoices.ts`): accounts = active accounts + cards (expenses), active accounts
  only (transfer, Lent & Borrow). Categories = up to 4, in Quick Add's order (history for this
  description → name match → keyword table → most used → any), plus **Uncategorized**, never income,
  loan, adjustment or hidden ones. People = up to 5 (Lent & Borrow people, newest loan first, then tagged
  people), plus **Someone else**, after which the next message is taken as the name (`looksLikeName`;
  anything else, e.g. "lunch 200", is handled as a new entry). Closing the sheet drops that wait.
- Only one account → no question (nothing to choose). Receipt and bank-SMS entries keep their own
  editable confirm card.

## Mint transfer between accounts
"transfer 100 from federal to axis" is read by **code, no AI** (`src/lib/mintTransfer.ts`,
`parseTransferRequest`), before the AI expense parse. That parse only knows expense or income,
and used to record the transfer as a ₹100 expense on the source account.
- Scope = Quick Add's Transfer: bank and cash accounts only. A card on either side is referred to
  Pay Bill or Transfer to Bank (`docs/claude/card-to-bank.md`) and nothing is recorded.
- It returns `null` (the old path runs) unless there's a transfer verb, an amount **and** an account as the
  destination, so "sent 2000 from federal to amma" stays an expense paid to a person.
- No guessing: only the destination named → ask for the source; two accounts match → ask which.
  Saves `transaction_type: 'transfer'`, `category_id: null`, the same row Quick Add writes.

## Average daily spend & monthly need: the pace card
"What's my average daily spend?", "how much do I need a month?", Manglish "oru month enik ethra roopa
venam jeevikan" → `pace` intent (`classifyCfoIntent`, focus daily / monthly / both) → a CFO card.
The model used to answer by dividing a total itself. It took the salary-cycle total, called it "this
month", and divided by 30 on the 24th.
- **One definition:** `src/lib/spend-pace.ts` (`computeSpendPace`), called through `paceFor` by both the card
  and the chat context (`spendPaceFacts` line in the Core module), over the full history (`useAnalyticsLedger`).
- Day-to-day = `expense` rows, net of reimbursements, life events kept outside the budget excluded (shown
  separately). Paid bills are `commitment` rows and card payments `credit_card_payment`, so neither is in
  it. That's why monthly need = per day × `DAYS_PER_MONTH` (30) + fixed bills/month (active recurring
  commitments, weekly × 52/12, yearly ÷ 12) never double-counts. Planned savings are shown, never added.
- Per day = this month's spend ÷ days so far. Before day `MIN_DAYS_FOR_MONTH_BASIS` (7) it uses last month.
  The salary cycle is shown as its own row and never called "this month".
- Known limit: rent logged as a plain expense *and* set up in Recurring is counted in both.

## Mint find — locating a specific transaction (v1.78)
"When did I pay the plumber?", "find swiggy in August", "find 450" are answered by **code, with
no AI request**: parse → search → rank → `FindResultCard`. The AI never sees the rows; a later AI
turn gets only `findSummary`'s one line. Edit/delete ("change fuel 500 to 300", "delete tea 20")
locate their row with the same finder, and ask "which one?" when several tie at the top.

| File | Purpose |
|---|---|
| `src/lib/mint-find.ts` | `classifyFindIntent`, `parseFindQuery`, `rankFindMatches`, `executeFind`, count contract |
| `src/lib/mintActions/period.ts` | `parsePeriod` — shared with export; **local** dates (`localIso`), never `toISOString()` |
| `src/components/mint/FindResultCard.tsx` | The card; tap a row → edit, "View all" → Transactions prefilled (`initialFilters`) |

- **One definition of a filter.** Date/account/category/amount/system rows live only in
  `filterAndSortTransactions`; `rankFindMatches` does text + ranking only. Don't add a
  structured check to it.
- **One database word.** `filters.search` is the longest non-stopword token (`FIND_STOPWORDS`
  holds generic money words too — `%payment%` would drag in the ledger). Other words are searched
  only when no row contains every word (`WIDEN_MAX_TOKENS`); that's provable, since such a row
  would contain the first word.
- **Amount** is money-equal to the paisa via `amountBounds` — the same `[lo, hi)` on the client
  filter and in `searchTransactions`. It's a real `TransactionFilterState` field.
- **Count contract:** `complete` = exact, `truncated` = lower bound ("5,000+"), `local` =
  offline/failed, loaded window only. "View all N" names N only for one strict word.
- A category name also reads as a word ("find tea" when tea is logged under Food): the
  `alternate` query runs when the category reading finds nothing.
