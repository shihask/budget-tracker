import type { CSSProperties, ReactNode } from 'react'
import type { ColorTokens } from '@/lib/tokens'

// The one-shot insight cards (Analytics, Affordability, Goals) call the chat
// Edge Function, whose system prompt answers in chat markdown: a leading
// 🟢/🟠/🔴 status mark, **bold** amounts, **Why:** / **Recommendations:**
// headings and "- " bullets. Printing that as plain text shows raw asterisks
// and an emoji, so every such card renders the reply through this instead.

const STATUS_MARKS: Record<string, keyof Pick<ColorTokens, 'good' | 'warn' | 'bad'>> = {
  '🟢': 'good', '🟠': 'warn', '🟡': 'warn', '🔴': 'bad',
}
// Anything else pictographic is dropped — the UI carries no emoji.
const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu
// "**Why:** text" or "**Why**: text" — a short bold label ending in a colon at
// the start of a line. "**₹22,800** is …" has no colon, so it stays a sentence.
const HEADING = /^\*\*([^*:]{1,30})(?::\*\*|\*\*:)\s*(.*)$/

function renderBold(text: string, c: ColorTokens): ReactNode {
  return text.split(/(\*\*[^*]+\*\*)/).map((part, i) =>
    part.startsWith('**') && part.endsWith('**')
      ? <strong key={i} style={{ fontWeight: 700, color: c.ink }}>{part.slice(2, -2)}</strong>
      : <span key={i}>{part.replace(/\*\*/g, '')}</span>,
  )
}

export function MintReplyText({ text, c, style }: { text: string; c: ColorTokens; style?: CSSProperties }) {
  let status: 'good' | 'warn' | 'bad' | null = null
  const trimmed = text.trim()
  const first = Object.keys(STATUS_MARKS).find(m => trimmed.startsWith(m))
  if (first) status = STATUS_MARKS[first]

  const lines = trimmed.replace(EMOJI, '').split('\n').map(l => l.trim()).filter(Boolean)

  const blocks: ReactNode[] = []
  let bullets: string[] = []
  const flush = () => {
    if (!bullets.length) return
    blocks.push(
      <ul key={`ul${blocks.length}`} style={{ margin: '2px 0 0', paddingLeft: 18 }}>
        {bullets.map((b, i) => <li key={i} style={{ marginTop: i ? 3 : 0 }}>{renderBold(b, c)}</li>)}
      </ul>,
    )
    bullets = []
  }

  lines.forEach((line, i) => {
    const bullet = line.match(/^[-*•]\s+(.*)$/)
    if (bullet) { bullets.push(bullet[1]); return }
    flush()
    const heading = line.match(HEADING)
    if (heading) {
      blocks.push(
        <div key={`h${i}`} style={{ font: '700 11px Plus Jakarta Sans', letterSpacing: 0.5, textTransform: 'uppercase', color: c.muted, marginTop: blocks.length ? 10 : 0 }}>
          {heading[1].trim()}
        </div>,
      )
      if (heading[2]) blocks.push(<div key={`hp${i}`} style={{ marginTop: 2 }}>{renderBold(heading[2], c)}</div>)
      return
    }
    blocks.push(
      <div key={`p${i}`} style={{ marginTop: blocks.length ? 6 : 0, display: 'flex', alignItems: 'baseline', gap: 7 }}>
        {i === 0 && status && (
          <span aria-hidden style={{ width: 8, height: 8, borderRadius: 999, background: c[status], flexShrink: 0, transform: 'translateY(-1px)' }} />
        )}
        <span>{renderBold(line, c)}</span>
      </div>,
    )
  })
  flush()

  return <div style={style}>{blocks}</div>
}
