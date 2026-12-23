# Smart Quick Add: suggestions, autocomplete, merchant prediction

Read before changing Quick Add's chips, description dropdown, or anything that fills a Quick Add field.

## Pieces
| File | Role |
|---|---|
| `src/lib/quick-suggest.ts` | Pure engine: eligibility, grouping, scoring, prefill plan, history merge/reconcile, one-fetch loader. Every threshold is in `WEIGHTS` / `THRESHOLDS` |
| `src/hooks/useQuickSuggestions.ts` | Builds the index for the open sheet and type; freezes "now" per open |
| `src/components/DescriptionSuggestions.tsx` | Overlay dropdown under the description input |
| `loadSuggestionHistory` in `useSupabaseData` | One history fetch per user per session plus the reconcile effect |
| `findMasterMentioned` in `src/lib/masters.ts` | A master the description names, offered as a pill and never set |
| Tests | `src/lib/__tests__/quick-suggest.test.ts` |

No LLM, no Edge Function, no schema. Transaction history never leaves the device for this feature.

## History
- `state.transactions` is only 200 rows, so Quick Add asks for the last `HISTORY_DAYS` (120) days, capped at `HISTORY_MAX_ROWS` (1,500) and limited to `SUGGESTION_COLUMNS`. This happens **once per user per session**:
  - Concurrent calls share the in-flight promise. After that, calls are served from memory.
  - A failure resolves to null, and Quick Add stays on the 200 rows. A later open may retry, up to `HISTORY_MAX_ATTEMPTS` (2).
  - Offline skips the fetch.
  - Nothing waits on the fetch or shows a spinner for it.
- **Invalidation without touching the ~40 write paths.** Every write updates `state.transactions` for the rows it changes, so one effect runs `reconcileHistory`:
  - It upserts each expense or income row in state.
  - It drops a row that state now holds as another type.
  - It drops a cached row that is dated *after* state's oldest date but is missing from state, because inside the covered window "absent" means deleted.
  - The boundary day and anything older are left alone.
- `mergeHistory` applies the same window rule at read time, so the engine is correct even before the effect runs.
- **Known staleness until the next session** (all harmless):
  - A category merge rewriting old rows. Invalid category ids are filtered out.
  - Old-dated imports. A few observations are missing.
- If you add a write that changes transactions **without** updating state, the cache won't see it. Update state, as every existing path does.

## Eligibility
- **Out:** expense rows, excluding card-to-bank fees (`fee_for`).
- **In:** income rows, excluding reimbursements (`reimbursement_for`).
- **Move:** nothing.
- A split payment counts **once** (per `split_group_id`), and its legs never vote for an account or an amount.
- Grouping is case- and whitespace-insensitive. The label is the most recent casing.

## Ranking
`score = 0.35·freq + 0.25·recency + 0.30·timeFit·tConf + 0.10·dayFit·dConf`
- `freq = log(1+n)/log(1+nMax)`, and `recency = exp(-days/14)`.
- `timeFit` is the share of occurrences within ±60 min of now, measured around the clock.
- `tConf` is 0 below 3 observations, 0.5 for 3–4, and 1 from 5. This is what stops a tiny sample from looking like a habit: at 3–4 observations, time adds at most 0.15, while frequency and recency together can reach 0.60.
- `dayFit` is the weekday share above the 1/7 baseline. `dConf` is 0 below 4, 0.5 for 4–6, and 1 from 7.
- Time comes from `txTime` (the chosen time, else `created_at` on the device clock). The weekday comes from `transaction_date` parsed as local y/m/d, never `new Date('YYYY-MM-DD')`, which is UTC.
- **The score only orders; it never filters.** The order is: habits (n ≥ 2) by score, then one-offs (n = 1) by recency, then the first 6. The starter chips appear only on Out with no eligible history. Don't add a minimum score: it would hide the only personal entries a sparse user has.
- The "Usual around now" caption needs n ≥ 5 and timeFit ≥ 0.5. Weak time evidence is never presented as a habit.
- Weekly and monthly "recurring" labels are deliberately absent. Recurring payments are owned by `docs/claude/recurring.md`, and repeated spending is not a commitment.

## Prefill (`planPrefill`)
- **Description:** always set.
- **Category:** the modal category at ≥ 60% of occurrences, still visible and valid for the type.
- **Account:** the modal account at ≥ 60% of at least 2 single-account occurrences, still active, with cards allowed only on Out.
- **Merchant:** a master on ≥ 60% of at least 3 tagged rows, and still live.
- **Amount: never filled.** "usually ₹X" is display only (one exact value on ≥ 60% of the last ≤ 10, with at least 3).
- Tapping a suggestion **never saves**. Hold-to-quick-save on an Out chip is the existing explicit save.
- A merchant a suggestion fills is shown as a pill under the description ("At X ×"), because Who / where may be folded inside More options. A master the description *names* is only offered ("At X?").

## Merchant from smart input and voice (`applyMerchantFromParse`)
Typed text and voice ("evening tea ul cyber park 20") run in this order:
1. **A merchant the parse named.**
   - The AI parse returns `merchant` (Edge Function `parse` mode, validated as ≤ 60 chars and not the item repeated).
   - The local parser splits off an explicit `at` / `@` / `from` phrase (`splitMerchantPhrase`). With no marker it never guesses where the item ends.
   - If the name is saved, it's set. If it's new, it's **offered** under its own tidied name ("+ Add 'Ul Cyber Park' as a merchant"), and is created only on a tap.
2. **Otherwise, a saved merchant the text names** (`findMasterMentioned`) is set, and `stripMerchantMention` removes its name from the description.
3. **Otherwise nothing.** The whole sentence is never offered as a merchant. That was the old behavior, and it produced offers like "+ Add 'evening tea ul cyber park'".

How it behaves around the user:
- A merchant the user picked by hand is never replaced.
- One that this function set (`autoMasterRef`) may be replaced, because the local parse re-runs as the user types.
- A set merchant shows as the "At X ×" pill under the description.
- When More options is collapsed, the add-offer is also shown there.
- Receipts use `applyMasterFromName` with the shop name (`merchant`); the description is built from the items bought. See "Receipt scan" below.
- **Name matching ignores case, spacing and punctuation** (`compactMasterName`): "UL Cyberpark" and "UL Cyber Park" are the same merchant, but every letter must still match. Without this, the AI's spacing produced near-duplicate merchants. It applies to `matchMasterByName` (smart input, receipts and Mint chat), `findMasterMentioned` and `stripMerchantMention`. `findDuplicateMaster`, the Add-master form check, is still exact.

## Hand-picked fields win
`categoryTouchedRef` and `accountTouchedRef` are set by a manual pick (CategorySelect, the account select, a `defaultAccountId` or reimbursement preset).
- **Fills that respect them:**
  - the auto-categorize effect (so typing no longer replaces a picked category);
  - the local smart parse;
  - `submitText` (AI and local, including voice);
  - receipt auto-apply (it never sets a category the user picked);
  - `planPrefill`.
- **Explicit accepts that still win, and then count as the user's pick:**
  - the receipt "tap to fill" banner (`applyExtractionToForm(result, true)`);
  - a category chip;
  - "Create category".
- **On an Out/In switch:**
  - The category touch resets, because the category is cleared.
  - The account touch resets only when a card had to be replaced.
- Any new code that fills category or account must check these refs.

## Receipt scan
A receipt photo comes from the Smart Input camera button, a pasted image, or the Receipt field in More options.
- **Attach + scan live in `useReceiptAttach`, owned by Quick Add, not in `ReceiptField`.** More options unmounts its body while collapsed, so anything routed through the field (the old `receiptFieldRef.pick()` / `receiveFile`) silently did nothing with the section closed. The camera button has its own hidden `<input type="file">`; the field passes files up through `onFile`. A shortcut attach also opens More options (not persisted), so the photo is visible and removable.
- Scanning runs only with Mint AI on (`autopilotEnabled`). Off, the status line says so.
- **What fills what** (`applyExtractionToForm`):
  - Description: `receiptDescription(items, merchant)` in `src/lib/receipt.ts`, e.g. "Tea, Idly, Egg puffs" (at most 3 names and 60 chars, then "+N more"). No readable items → the shop name.
  - Who / where: the shop, via `applyMasterFromName` (a saved merchant is set, a new one offered).
  - Amount, date, time (24-hour `HH:MM`; saved because it differs from the "now" the sheet opened on), category.
- **When it fills:**
  - The form is still untouched (`hasMeaningfulReceiptTargets` is false, time included): fill at once, **whatever the confidence**. A low-confidence fill shows "check the details" until dismissed.
  - The user has already entered something: show "From the receipt: … Tap to fill", never overwrite.
- **Status line** under Smart Input (never inside More options): reading, tap to fill, check the details, couldn't read (`extractReceiptWithAI` returned null), not a receipt (everything empty), attach error, or Mint AI off.
- A new photo, removing the photo, or reopening the sheet cancels a running scan (generation counter), so a late result never fills the wrong form.
- **Mint chat's receipt card** can only tag a saved merchant, never offer a new one, so it uses `receiptDescriptionKeepingShop`: the items alone when a saved merchant matched (shown on a Merchant row and tagged), otherwise "Tea, Idly, Egg puffs at UL Cyber Park Food Court" so an unsaved shop isn't lost. The bank-SMS card is unchanged.
