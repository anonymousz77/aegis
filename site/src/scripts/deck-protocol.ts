/**
 * What the page and the drawing worker of the 3D deck say to each other, and the measures of a card.
 * The page sends what is printed on each card and the colours of the site; the worker paints the
 * paper, cuts and moves the cards. The page itself never draws on a canvas: the first drawing on one
 * starts the graphics of the browser, and that would hold the page up.
 */

/** A card, in the units of the scene: 1.5 wide, 2.1 high, hung on the needle by a hole near the top. */
export const W = 1.5
export const H = 2.1
export const T = 0.03
/** Space between two cards on the needle: enough to read the verdict along the edge of every card. */
export const GAP = 0.62
export const HANG_Y = H - 0.22
export const HANG_R = 0.09
export const HOLE_X = 0.17
export const HOLE_R = 0.062
export const CUT = 0.2
/** How far the needle lifts the deck when it sorts. */
export const LIFT = 1.25
export const holeY = (i: number): number => H - 0.62 - i * 0.23

/** Size of the painted paper of a card, in pixels. */
export const PAPER_W = 600
export const PAPER_H = Math.round((PAPER_W * H) / W)

export type Step = 0 | 1 | 2 | 3

/** The colours of the site as they are now, light or dark. */
export interface Colours {
  undecided: string
  harmless: string
  credential: string
  ink: string
  steel: string
  steelLight: string
}

/** A card: its holes and notches, whether it falls, and the words printed on it. */
export interface DeckCard {
  marks: boolean[]
  falls: boolean
  line: number
  token: string
  title: string
  detail: string
}

/** The faces of the site, for the paper of the cards. */
export const FONTS: Array<[family: string, url: string, descriptors: FontFaceDescriptors]> = [
  ['League Gothic', '/fonts/league-gothic-400-latin.woff2', {}],
  ['Libre Franklin', '/fonts/libre-franklin-latin.woff2', { weight: '400 600' }],
  ['Courier Prime', '/fonts/courier-prime-400-latin.woff2', {}],
]

export type ToDeck =
  | { type: 'init'; canvas: OffscreenCanvas; width: number; height: number; ratio: number; cards: DeckCard[]; colours: Colours; still: boolean }
  | { type: 'colours'; colours: Colours }
  | { type: 'size'; width: number; height: number; ratio: number }
  | { type: 'visible'; on: boolean }
  | { type: 'step'; step: Step }
  /** A drag across the deck, as a share of the height of the stage. */
  | { type: 'turn'; dx: number; dy: number }
  | { type: 'hold'; on: boolean }

export type FromDeck = { type: 'ready' } | { type: 'fail' }
