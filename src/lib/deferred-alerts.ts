/** Holds budget-alert checks for saves whose "Paid from emergency fund" step is
 *  still running (App.tsx, Quick Add). The server reads emergency_use off the
 *  row, so checking before the fund is applied would count the full amount.
 *
 *  - `hold` when the save is made with a fund step to follow;
 *  - `take(id)` once that step succeeded — the check runs with the fund applied;
 *  - `take()` when Quick Add closes — anything still held never got the fund
 *    (Keep without fund / Close / dismissed), so the full amount counts.
 *  A failed fund step takes nothing: Retry may still succeed. Each held entry is
 *  returned exactly once. */
export function createDeferredAlerts<T>() {
  const held = new Map<string, T>()
  return {
    hold(id: string, entry: T) { held.set(id, entry) },
    take(id?: string): T[] {
      const out: T[] = []
      for (const [k, v] of [...held]) {
        if (id !== undefined && k !== id) continue
        held.delete(k)
        out.push(v)
      }
      return out
    },
    get size() { return held.size },
  }
}
