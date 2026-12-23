// Turning a scanned receipt into Quick Add values. Pure, so it is unit-tested.
//
// The description says WHAT was bought ("Tea, Idly, Egg puffs"); the shop goes
// to Who / where (a saved merchant is set, a new one offered), the same split
// Smart Input makes for "tea at ul cyber park". With no readable items the shop
// name is the description, as before items were read.

/** Items named in a description; the rest collapse into "+N more". */
export const RECEIPT_DESCRIPTION_MAX_ITEMS = 3
/** Longest description built from items — past this, fewer items are named. */
export const RECEIPT_DESCRIPTION_MAX_CHARS = 60

/** "PARLE G BISCUIT" → "Parle g biscuit"; mixed case is kept as printed. */
export function tidyReceiptItem(raw: string): string {
  const s = raw.replace(/\s+/g, ' ').trim()
  if (!/[a-z]/i.test(s)) return ''   // codes, prices, quantities only
  if (/[a-z]/.test(s)) return s
  const lower = s.toLowerCase()
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

export function receiptDescription(items: readonly string[] | null | undefined, merchant: string | null | undefined): string | null {
  const seen = new Set<string>()
  const names: string[] = []
  for (const raw of items ?? []) {
    const name = tidyReceiptItem(raw)
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  if (names.length === 0) return merchant?.trim() || null

  const build = (n: number) => {
    const rest = names.length - n
    return names.slice(0, n).join(', ') + (rest > 0 ? ` +${rest} more` : '')
  }
  let n = Math.min(names.length, RECEIPT_DESCRIPTION_MAX_ITEMS)
  while (n > 1 && build(n).length > RECEIPT_DESCRIPTION_MAX_CHARS) n--
  return build(n)
}

/** For a surface that can only TAG a saved merchant, never offer a new one
 *  (Mint chat's receipt card). A shop with no saved merchant behind it would be
 *  lost if the description held only the items, so it is kept in the text:
 *  "Tea, Idly, Egg puffs at UL Cyber Park Food Court". */
export function receiptDescriptionKeepingShop(
  items: readonly string[] | null | undefined,
  shop: string | null | undefined,
  shopIsSavedMerchant: boolean,
): string | null {
  const shopName = shop?.trim() || null
  const fromItems = receiptDescription(items, null)
  if (!fromItems) return shopName
  if (!shopName || shopIsSavedMerchant) return fromItems
  return `${fromItems} at ${shopName}`
}
