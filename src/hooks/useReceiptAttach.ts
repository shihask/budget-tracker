import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { compressImage, type PickedReceipt } from '@/lib/imageCompress'
import { extractReceiptWithAI, type AIReceiptExtraction, type OnAiUsed } from '@/lib/gemini'

/** Why a scan produced nothing to fill. */
export type ReceiptScanFailure = 'failed' | 'unreadable'

export interface ReceiptAttach {
  /** Compress and attach a photo, then scan it when `scan` is on. */
  attach: (file: File) => Promise<void>
  /** Drop an in-flight scan: its result is ignored when it lands. */
  cancel: () => void
  extracting: boolean
  error: string | null
  scanFailure: ReceiptScanFailure | null
  clearStatus: () => void
}

/** Attach + scan for a receipt photo, independent of where the Receipt field is
 *  rendered. Quick Add's Receipt field sits inside "More options", which unmounts
 *  while collapsed — so the camera shortcut and paste go through this hook
 *  rather than through the field, or they would silently do nothing. */
export function useReceiptAttach(opts: {
  onPick: (receipt: PickedReceipt) => void
  /** Scan with Mint AI after attaching (the user's Mint AI setting). */
  scan?: boolean
  categoryNames?: () => string[]
  groupNames?: () => string[]
  onExtracted?: (result: AIReceiptExtraction) => void
  onAiUsed?: OnAiUsed
}): ReceiptAttach {
  const [extracting, setExtracting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scanFailure, setScanFailure] = useState<ReceiptScanFailure | null>(null)
  const genRef = useRef(0)
  // Latest options, so a scan that lands after a re-render calls current handlers.
  const optsRef = useRef(opts)
  useLayoutEffect(() => { optsRef.current = opts })

  const cancel = useCallback(() => {
    genRef.current++
    setExtracting(false)
  }, [])

  const clearStatus = useCallback(() => { setError(null); setScanFailure(null) }, [])

  const attach = useCallback(async (file: File) => {
    const myGen = ++genRef.current
    setError(null)
    setScanFailure(null)
    let receipt: PickedReceipt
    try {
      receipt = await compressImage(file)
    } catch (err) {
      if (genRef.current === myGen) setError(err instanceof Error ? err.message : 'Could not attach photo')
      return
    }
    if (genRef.current !== myGen) return
    const o = optsRef.current
    o.onPick(receipt)
    if (!o.scan || !o.onExtracted) return

    setExtracting(true)
    try {
      const result = await extractReceiptWithAI(receipt.blob, o.categoryNames?.() ?? [], o.groupNames?.() ?? [], o.onAiUsed)
      if (genRef.current !== myGen) return
      if (!result) setScanFailure('failed')
      else if (!result.merchant && !result.description && result.amount == null && result.items.length === 0) setScanFailure('unreadable')
      else optsRef.current.onExtracted?.(result)
    } finally {
      if (genRef.current === myGen) setExtracting(false)
    }
  }, [])

  return { attach, cancel, extracting, error, scanFailure, clearStatus }
}
