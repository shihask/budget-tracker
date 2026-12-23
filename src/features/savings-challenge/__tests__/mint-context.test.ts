import { describe, it, expect } from 'vitest'
import { mentionsSavingsChallenge, challengeMintFacts } from '../lib/mint-context'
import type { Goal, GoalContribution } from '@/types'

describe('mentionsSavingsChallenge', () => {
  it('routes savings-challenge questions', () => {
    for (const q of ['what about my 100 cell saving challenge', 'how is my savings challenge', 'how many cells left', '100-cell plan']) {
      expect(mentionsSavingsChallenge(q)).toBe(true)
    }
  })
  it('leaves the daily spending challenge alone', () => {
    for (const q of ['how is my daily challenge', 'did I win the challenge today', 'cancel my subscription']) {
      expect(mentionsSavingsChallenge(q)).toBe(false)
    }
  })
})

describe('challengeMintFacts', () => {
  const goal = {
    id: 'g1', name: '100 Cell', goal_type: 'savings_challenge', goal_amount: 101000, current_saved: 60,
    challenge_cell_count: 100, cells_per_week: 2, challenge_start_date: '2026-12-01', is_active: true,
  } as unknown as Goal
  const row = (id: string, goal_id: string, source: GoalContribution['source']): GoalContribution =>
    ({ id, goal_id, amount: 20, source, created_at: '2026-12-20T10:00:00Z' })

  it('counts only this goal\'s challenge rows as cells and marks it an earmark', () => {
    const facts = challengeMintFacts(goal, [
      row('a', 'g1', 'savings_challenge'), row('b', 'g1', 'savings_challenge'), row('c', 'g1', 'savings_challenge'),
      row('d', 'g2', 'savings_challenge'), row('e', 'g1', 'manual'),
    ], '2026-12-22')
    expect(facts).toContain('cells:3/100')
    expect(facts).toContain('plan:2-cells/week')
    expect(facts).toContain('pace:behind') // 3 weeks in, ~6 expected
    expect(facts).toContain('projected-finish:')
    expect(facts).toContain('not a transaction')
  })

  it('reports zero cells on a fresh challenge', () => {
    expect(challengeMintFacts(goal, [], '2026-12-01')).toContain('cells:0/100')
  })
})
