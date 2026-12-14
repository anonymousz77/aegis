import type { Card } from '../engine/sort'

/** What is printed on a card. Used for the cards in the page and for those the demo makes. */
export function verdict(card: Card): { token: string; title: string; detail: string } {
  const p = card.probability
  const percent = p === null ? '' : p > 0.995 ? 'over 99% sure' : p < 0.005 ? 'under 1% likely' : `${Math.round(p * 100)}% likely`
  const token = card.preview.length > 9 ? `${card.preview.slice(0, 2)}${'•'.repeat(5)}${card.preview.slice(-2)}` : card.preview
  if (card.severity === 'low') return { token, title: card.kind?.startsWith('URI') ? 'Password?' : 'Example key', detail: 'low severity' }
  if (!card.falls) return { token, title: 'Harmless', detail: percent }
  return { token, title: 'Credential', detail: card.source === 'rule' ? 'known format' : percent || 'looks random' }
}
