/** What is punched along the left edge of a card, top to bottom. Kept apart so pages can name them without the scanner. */
export const POSITIONS = [
  { key: 'format', label: 'known key format' },
  { key: 'name', label: 'named like a credential' },
  { key: 'random', label: 'looks random' },
  { key: 'shape', label: 'shaped like a hash or an ID' },
  { key: 'example', label: 'marked as an example or test' },
  { key: 'comment', label: 'inside a comment' },
] as const
