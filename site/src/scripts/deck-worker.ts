/**
 * Draws the 3D deck off the main thread, on the canvas the page hands over. Starting WebGL, painting
 * the paper of the cards, cutting and moving them all happen here, so scrolling and typing in the page
 * never wait for them. The cards are flat stock with ink edges, unlit: their colours are exactly those
 * of the site.
 */
import {
  BoxGeometry,
  BufferAttribute,
  Color,
  ConeGeometry,
  Euler,
  CylinderGeometry,
  EdgesGeometry,
  ExtrudeGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  Path,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Shape,
  SRGBColorSpace,
  Spherical,
  Texture,
  Vector2,
  Vector3,
  WebGLRenderer,
  type BufferGeometry,
} from 'three'
import { CUT, FONTS, GAP, H, HANG_R, HANG_Y, HOLE_R, HOLE_X, LIFT, PAPER_H, PAPER_W, T, W, holeY, type Colours, type DeckCard, type FromDeck, type Step, type ToDeck } from './deck-protocol'

/** How far a picked card swings out on the needle, and a hovered one (radians, around the needle). */
const PICKED = -0.34
const HOVERED = -0.07

interface Scope {
  postMessage(message: FromDeck): void
  onmessage: ((event: MessageEvent<ToDeck>) => void) | null
  requestAnimationFrame?: (callback: (now: number) => void) => number
}
const scope = self as unknown as Scope
/** Any failure, at any time, hands the stage back to the flat cards in the page. Said once. */
let failed = false
function fail(): void {
  if (failed) return
  failed = true
  scope.postMessage({ type: 'fail' })
}
function repaint(): void {
  paintAll().catch(fail)
}
self.addEventListener('unhandledrejection', fail)
const nextFrame = (callback: (now: number) => void): void => {
  if (scope.requestAnimationFrame) scope.requestAnimationFrame(callback)
  else setTimeout(() => callback(performance.now()), 16)
}

interface CardState { x: number; y: number; z: number; rx: number; rz: number }
interface Placed {
  card: DeckCard
  group: Group
  closed: Mesh
  punched: Mesh
  paper: MeshBasicMaterial
  papers: [Texture | null, Texture | null]
  from: CardState
  to: CardState
  /** Where the step puts it now; the lean is added on top. */
  base: CardState
  /** Its swing around the needle: eased from one value to the next, plus the ring of a strike. */
  lean: { from: number; to: number; at: number; struck: number }
}
interface View { target: Vector3; spherical: Spherical }

const ease = (t: number): number => 1 - Math.pow(1 - t, 4)
const fall = (t: number): number => t * t
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
/** The shorter way round from one angle to another. */
const turnTo = (a: number, b: number, t: number): number => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t

/** Where the camera looks from at each step: always from the side where the punched edge of every card shows. */
const ANGLES: Array<{ phi: number; theta: number; room: number }> = [
  { phi: 1.14, theta: -0.66, room: 1 },
  { phi: 1.36, theta: -0.76, room: 1 },
  { phi: 1.44, theta: -0.72, room: 1 },
  { phi: 1.1, theta: -0.62, room: 1.05 },
]
const MIN_PHI = 0.5
const MAX_PHI = 1.75

/** The outline of a card, its cut corner, and the holes: closed ones as holes, open ones cut to the edge. */
function cardShape(marks: boolean[] | null, falls: boolean): Shape {
  const s = new Shape()
  s.moveTo(0, 0)
  s.lineTo(W, 0)
  s.lineTo(W, H - CUT)
  s.lineTo(W - CUT, H)
  if (falls) {
    // Nothing holds this card: its hanging hole is open to the top edge.
    s.lineTo(W / 2 + HANG_R, H)
    s.lineTo(W / 2 + HANG_R, HANG_Y)
    s.absarc(W / 2, HANG_Y, HANG_R, 0, Math.PI, true)
    s.lineTo(W / 2 - HANG_R, H)
  }
  s.lineTo(0, H)
  marks?.forEach((open, i) => {
    if (!open) return
    const y = holeY(i)
    s.lineTo(0, y + HOLE_R)
    s.lineTo(HOLE_X, y + HOLE_R)
    s.absarc(HOLE_X, y, HOLE_R, Math.PI / 2, -Math.PI / 2, true)
    s.lineTo(0, y - HOLE_R)
  })
  s.lineTo(0, 0)
  const hole = (x: number, y: number, r: number): void => {
    const p = new Path()
    p.absarc(x, y, r, 0, Math.PI * 2, true)
    s.holes.push(p)
  }
  if (!falls) hole(W / 2, HANG_Y, HANG_R)
  marks?.forEach((open, i) => !open && hole(HOLE_X, holeY(i), HOLE_R))
  return s
}

function cardGeometry(marks: boolean[] | null, falls: boolean): ExtrudeGeometry {
  const g = new ExtrudeGeometry(cardShape(marks, falls), { depth: T, bevelEnabled: false, curveSegments: 14 })
  // The hanging hole sits on the needle, which runs along z through the origin.
  g.translate(-W / 2, -HANG_Y, -T / 2)
  return g
}

/** Flat steel in two tones, light above and darker below, as the needle is drawn elsewhere on the site. */
function twoTone(g: BufferGeometry, inks: Colours): BufferGeometry {
  const normals = g.getAttribute('normal')
  const light = new Color(inks.steelLight)
  const dark = new Color(inks.steel)
  const colors = new Float32Array(normals.count * 3)
  for (let i = 0; i < normals.count; i++) (normals.getY(i) > 0.05 ? light : dark).toArray(colors, i * 3)
  g.setAttribute('color', new BufferAttribute(colors, 3))
  return g
}

/** For each fallen card, how many fallen cards hang in front of it. */
let fallenBefore: number[] = []

/** Where each card is at each step. */
function stateOf(i: number, card: DeckCard, step: Step): CardState {
  const z = -i * GAP
  const sway = ((i * 37) % 7) / 7 - 0.5
  if (step < 2) return { x: 0, y: 0, z, rx: 0, rz: 0 }
  if (!card.falls) return { x: 0, y: LIFT, z, rx: 0, rz: 0 }
  // Fallen: below the lifted needle, hanging lower and a little askew where it dropped. Each lands a
  // little further out than the one in front of it, so the verdict on every fallen card can be read.
  return { x: -0.34 * fallenBefore[i], y: -0.6, z: z + 0.1, rx: -0.12 + sway * 0.08, rz: 0.06 + sway * 0.16 }
}

let renderer: WebGLRenderer
let scene: Scene
let camera: PerspectiveCamera
let placed: Placed[] = []
let edge: MeshBasicMaterial
let steel: MeshBasicMaterial
let rod: Group
let guard: LineSegments
let guardBox: BoxGeometry
let depth = 0
let inks: Colours
let still = false
let ready = false
let step: Step = 0
let visible = false
let holding = false
let looping = false
let picked: number | null = null
let hovered: number | null = null

// The camera turns around a target point. A step glides it to a new view; a drag turns it, slowing down after.
const view: View = { target: new Vector3(), spherical: new Spherical() }
const from: View = { target: new Vector3(), spherical: new Spherical() }
const to: View = { target: new Vector3(), spherical: new Spherical() }
const turning = { theta: 0, phi: 0 }
let start = 0
let moving = false
let gliding = false
/** How the cards move between steps: each takes `per` ms, one after the other; dealt cards go back first. */
const motion = { per: 1000, stagger: 45, dealing: false }
const GLIDE = 1170
let swayFrom = 0
let swayed = 0

function placeCamera(): void {
  camera.position.setFromSpherical(view.spherical).add(view.target)
  camera.lookAt(view.target)
}

/** The points that outline everything that shows at a step: the corners of every card, the needle, the guard. */
function outline(s: Step): Vector3[] {
  const points: Vector3[] = []
  const turn = new Euler()
  // An empty needle is framed as if one card hung on it.
  if (!placed.length) for (const x of [-W / 2, W / 2]) for (const y of [-HANG_Y, H - HANG_Y]) points.push(new Vector3(x, y, 0))
  placed.forEach((p, i) => {
    const c = stateOf(i, p.card, s)
    turn.set(c.rx, 0, c.rz)
    for (const x of [-W / 2, W / 2]) for (const y of [-HANG_Y, H - HANG_Y]) points.push(new Vector3(x, y, 0).applyEuler(turn).add(new Vector3(c.x, c.y, c.z)))
  })
  const needleZ = rod.children[0].position.z
  const half = (depth + 2.6) / 2
  const rodY = s >= 2 ? LIFT : 0
  points.push(new Vector3(0, rodY, needleZ - half), new Vector3(0, rodY, needleZ + half + 0.22))
  if (s === 3) {
    guardBox.computeBoundingBox()
    const { min, max } = guardBox.boundingBox!.clone().translate(guard.position)
    for (let k = 0; k < 8; k++) points.push(new Vector3(k & 1 ? max.x : min.x, k & 2 ? max.y : min.y, k & 4 ? max.z : min.z))
  }
  return points
}

/** The view of a step: everything that shows, centred, from just far enough that it fills the stage. */
function viewOf(s: Step, angle = ANGLES[s]): View {
  const points = outline(s)
  const target = new Vector3()
  for (const p of points) target.add(p)
  target.divideScalar(points.length)
  const probe = new PerspectiveCamera(camera.fov, camera.aspect, 0.1, 200)
  const spherical = new Spherical(10, angle.phi, angle.theta)
  const look = (radius: number): void => {
    spherical.radius = radius
    probe.position.setFromSpherical(spherical).add(target)
    probe.lookAt(target)
    probe.updateMatrixWorld()
  }
  const extent = (): { min: Vector3; max: Vector3 } => {
    const min = new Vector3(Infinity, Infinity, 0)
    const max = new Vector3(-Infinity, -Infinity, 0)
    for (const p of points) {
      const q = p.clone().project(probe)
      min.min(q)
      max.max(q)
    }
    return { min, max }
  }
  const fit = (): void => {
    let near = 1.5
    let far = 80
    for (let k = 0; k < 22; k++) {
      const mid = (near + far) / 2
      look(mid)
      const { min, max } = extent()
      if (Math.max(-min.x, max.x) <= 0.94 && Math.max(-min.y, max.y) <= 0.9) far = mid
      else near = mid
    }
    look(far)
  }
  // Fit, move the target to the middle of what the camera sees, and fit again.
  for (let round = 0; round < 3; round++) {
    fit()
    const { min, max } = extent()
    const tall = Math.tan(((probe.fov / 2) * Math.PI) / 180) * spherical.radius
    const right = new Vector3().setFromMatrixColumn(probe.matrixWorld, 0)
    const up = new Vector3().setFromMatrixColumn(probe.matrixWorld, 1)
    target.addScaledVector(right, ((min.x + max.x) / 2) * tall * probe.aspect).addScaledVector(up, ((min.y + max.y) / 2) * tall)
  }
  fit()
  spherical.radius *= angle.room
  return { target, spherical }
}

function apply(p: Placed, s: CardState): void {
  p.base = s
  p.group.position.set(s.x, s.y, s.z)
  p.group.rotation.set(s.rx, 0, s.rz + leanOf(p, performance.now()))
}

/** The swing of a card: eased towards where it should lean, and ringing for a while after a strike. */
function leanOf(p: Placed, now: number): number {
  const { from, to, at, struck } = p.lean
  if (still) return to
  let v = lerp(from, to, ease(Math.min(1, (now - at) / 380)))
  if (struck) {
    const t = (now - struck) / 1000
    v += 0.15 * Math.exp(-t / 0.45) * Math.sin((2 * Math.PI * t) / 0.42)
  }
  return v
}

function leaning(p: Placed, now: number): boolean {
  return !still && (now - p.lean.at < 400 || (p.lean.struck > 0 && now - p.lean.struck < 2200))
}

/** Points the swing of every card at where it should be: out if picked, a little if hovered. */
function lean(strike: number | null = null): void {
  const now = performance.now()
  placed.forEach((p, i) => {
    const to = i === picked ? PICKED : i === hovered ? HOVERED : 0
    if (i === strike) p.lean.struck = now
    if (to === p.lean.to) return
    p.lean.from = leanOf(p, now)
    p.lean.to = to
    p.lean.at = now
  })
  if (still) placed.forEach((p) => apply(p, p.base))
  if (still) render()
  else wake()
}

function showPaper(p: Placed): void {
  const want = p.papers[step >= 1 ? 1 : 0] ?? p.papers[0]
  if (want && p.paper.map !== want) {
    p.paper.map = want
    p.paper.needsUpdate = true
  }
}

function tick(now: number): boolean {
  let busy = false
  // A drag keeps turning a little after the hand lets go.
  if (Math.abs(turning.theta) > 1e-5 || Math.abs(turning.phi) > 1e-5) {
    view.spherical.theta += turning.theta * 0.08
    view.spherical.phi = Math.min(MAX_PHI, Math.max(MIN_PHI, view.spherical.phi + turning.phi * 0.08))
    turning.theta *= 0.92
    turning.phi *= 0.92
    busy = true
  }
  if (moving) {
    const elapsed = now - start
    const n = placed.length
    placed.forEach((p, i) => {
      const order = motion.dealing ? n - 1 - i : i
      const local = Math.min(1, Math.max(0, (elapsed - order * motion.stagger) / motion.per))
      // A card about to be threaded on is not shown until it moves.
      p.group.visible = !motion.dealing || local > 0
      const e = p.card.falls && step === 2 && !motion.dealing ? fall(local) : ease(local)
      apply(p, {
        x: lerp(p.from.x, p.to.x, e),
        y: lerp(p.from.y, p.to.y, e),
        z: lerp(p.from.z, p.to.z, e),
        rx: lerp(p.from.rx, p.to.rx, e),
        rz: lerp(p.from.rz, p.to.rz, e),
      })
    })
    const c = ease(Math.min(1, elapsed / GLIDE))
    if (gliding) {
      view.target.lerpVectors(from.target, to.target, c)
      view.spherical.radius = lerp(from.spherical.radius, to.spherical.radius, c)
      view.spherical.phi = lerp(from.spherical.phi, to.spherical.phi, c)
      view.spherical.theta = turnTo(from.spherical.theta, to.spherical.theta, c)
    }
    rod.position.y = lerp(rod.position.y, step >= 2 ? LIFT : 0, c)
    const line = guard.material as LineBasicMaterial
    line.opacity = lerp(line.opacity, step === 3 ? 0.9 : 0, c)
    busy = true
    if (elapsed >= Math.max(GLIDE, motion.per + Math.max(0, n - 1) * motion.stagger)) moving = gliding = motion.dealing = false
  } else {
    for (const p of placed) {
      if (!leaning(p, now)) continue
      apply(p, p.base)
      busy = true
    }
  }
  // Once sorted, the deck swings a little on its needle while it is in view, until a hand takes hold of it.
  if (!still && visible && !holding && !moving && step > 0) {
    if (!swayFrom) swayFrom = now
    const t = now - swayFrom
    const want = Math.sin(t / 2600) * 0.085 * Math.min(1, t / 4000)
    view.spherical.theta += want - swayed
    swayed = want
    busy = true
  } else {
    swayFrom = 0
    swayed = 0
  }
  return busy
}

function frame(now: number): void {
  if (failed) return void (looping = false)
  const busy = tick(now)
  placeCamera()
  renderer.render(scene, camera)
  if (busy) nextFrame(frame)
  else looping = false
}

function wake(): void {
  if (!ready || looping || failed) return
  looping = true
  nextFrame(frame)
}

function render(): void {
  if (!ready) return
  placeCamera()
  renderer.render(scene, camera)
}

function go(next: Step): void {
  step = next
  for (const [i, p] of placed.entries()) {
    p.group.visible = true
    p.closed.visible = step === 0
    p.punched.visible = step >= 1
    showPaper(p)
    // From where it hangs, not where it leans: the lean is added on top while it moves.
    p.from = { ...p.base }
    p.to = stateOf(i, p.card, step)
  }
  from.target.copy(view.target)
  from.spherical.copy(view.spherical)
  const next_ = viewOf(step)
  to.target.copy(next_.target)
  to.spherical.copy(next_.spherical)
  if (still) {
    placed.forEach((p) => apply(p, p.to))
    view.target.copy(to.target)
    view.spherical.copy(to.spherical)
    rod.position.y = step >= 2 ? LIFT : 0
    ;(guard.material as LineBasicMaterial).opacity = step === 3 ? 0.9 : 0
    render()
    return
  }
  start = performance.now()
  motion.per = 1000
  motion.stagger = Math.min(45, 500 / Math.max(1, placed.length - 1))
  motion.dealing = false
  moving = true
  gliding = true
  wake()
}

function setColours(next: Colours): void {
  inks = next
  edge.color.set(inks.ink)
  ;(guard.material as LineBasicMaterial).color.set(inks.ink)
  for (const child of rod.children) twoTone((child as Mesh).geometry, inks)
  repaint()
}

/** The faces of the site, loaded here too; where a browser cannot, the paper uses similar ones. */
async function loadFonts(): Promise<void> {
  const set = (self as unknown as { fonts?: FontFaceSet }).fonts
  if (!set) return
  await Promise.all(
    FONTS.map(async ([family, url, descriptors]) => {
      try {
        set.add(await new FontFace(family, `url(${url}) format('woff2')`, descriptors).load())
      } catch {
        // The fallback face of the same kind is used.
      }
    }),
  )
}

/**
 * The paper of a card. Along the punched edge, where every card of the deck can be seen, its verdict
 * is printed like the title on the spine of a book; the face carries the line, the string and the reason.
 */
let scratch: OffscreenCanvasRenderingContext2D | null = null
function paint(card: DeckCard, decided: boolean): OffscreenCanvas {
  scratch ??= new OffscreenCanvas(PAPER_W, PAPER_H).getContext('2d')!
  const ctx = scratch
  const k = PAPER_W / W
  ctx.fillStyle = !decided ? inks.undecided : card.falls ? inks.credential : inks.harmless
  ctx.fillRect(0, 0, PAPER_W, PAPER_H)
  ctx.fillStyle = inks.ink

  ctx.save()
  ctx.translate(0.45 * k, (H - 0.17) * k)
  ctx.rotate(-Math.PI / 2)
  ctx.textBaseline = 'middle'
  ctx.font = `${0.3 * k}px "League Gothic", "Arial Narrow", sans-serif`
  ctx.fillText(decided ? card.title : card.spine, 0, 0, (H - 0.62) * k)
  ctx.restore()

  // A hairline between the punched edge and the face, as printed on library cards.
  ctx.fillRect(0.66 * k, (H - holeY(0) - 0.3) * k, 0.012 * k, (holeY(0) - holeY(5) + 0.6) * k)

  const left = 0.76 * k
  ctx.textBaseline = 'alphabetic'
  ctx.font = `600 ${0.1 * k}px "Libre Franklin", Arial, sans-serif`
  ctx.fillText(card.top, left, 0.58 * k, (W - 0.82) * k)
  ctx.font = `${0.13 * k}px "Courier Prime", "Courier New", monospace`
  ctx.fillText(card.token, left, 0.86 * k, (W - 0.82) * k)
  ctx.font = `${0.1 * k}px "Libre Franklin", Arial, sans-serif`
  ctx.fillText(decided ? card.detail : card.pending, left, (H - 0.2) * k, (W - 0.82) * k)
  return ctx.canvas
}

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function drop(texture: Texture | null): void {
  if (!texture) return
  texture.dispose()
  ;(texture.image as ImageBitmap | undefined)?.close?.()
}

/** The paper of a card as a texture. */
async function texture(card: DeckCard, decided: boolean): Promise<Texture> {
  // A bitmap cannot be turned over on upload, so it is turned over here: the texture starts at the bottom.
  const image = await createImageBitmap(paint(card, decided), { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
  const t = new Texture(image)
  t.colorSpace = SRGBColorSpace
  t.flipY = false
  t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
  t.repeat.set(1 / W, 1 / H)
  t.needsUpdate = true
  return t
}

/** Paints every card, the papers of the current step first. New colours or new cards start it over. */
let painting = 0
let fontsLoaded: Promise<void> | null = null
async function paintAll(slots: boolean[] = step >= 1 ? [true, false] : [false, true]): Promise<void> {
  const run = ++painting
  await (fontsLoaded ??= loadFonts())
  for (const decided of slots) {
    for (const p of placed) {
      if (run !== painting) return
      const made = await texture(p.card, decided)
      if (run !== painting) return drop(made)
      const slot = decided ? 1 : 0
      const old = p.papers[slot]
      p.papers[slot] = made
      showPaper(p)
      drop(old)
      if (ready) render()
      else if (!decided && placed.every((q) => q.papers[0])) await becomeReady()
      await pause()
    }
  }
}

/** Everything the cards, the needle and the guard hold on the graphics card, given back. */
function dispose(): void {
  for (const p of placed) {
    p.closed.geometry.dispose()
    p.punched.geometry.dispose()
    p.paper.dispose()
    drop(p.papers[0])
    drop(p.papers[1])
  }
  for (const child of rod?.children ?? []) (child as Mesh).geometry.dispose()
  guardBox?.dispose()
  guard?.geometry.dispose()
  ;(guard?.material as LineBasicMaterial | undefined)?.dispose()
  edge?.dispose()
  steel?.dispose()
}

/**
 * New cards: their first papers are painted while the old deck still shows, then they are threaded on
 * from the tip of the needle, the last one first, and the deck is at its first step.
 */
let dealing = 0
async function deal(cards: DeckCard[]): Promise<void> {
  // Its own count: a change of colours meanwhile must not throw the new cards away, only a newer deal.
  const run = ++dealing
  const printedIn = inks
  await (fontsLoaded ??= loadFonts())
  const papers: Texture[] = []
  for (const card of cards) {
    const made = await texture(card, false)
    if (run !== dealing) return void [...papers, made].forEach(drop)
    papers.push(made)
    await pause()
  }
  dispose()
  build(cards)
  step = 0
  picked = hovered = null
  placed.forEach((p, i) => {
    p.papers[0] = papers[i]
    showPaper(p)
  })
  const first = viewOf(0)
  view.target.copy(first.target)
  view.spherical.copy(first.spherical)
  rod.position.y = 0
  ;(guard.material as LineBasicMaterial).opacity = 0
  const tip = rod.children[1].position.z + 0.9
  placed.forEach((p, i) => {
    p.to = stateOf(i, p.card, 0)
    p.from = { ...p.to, z: tip }
    apply(p, still ? p.to : p.from)
    p.group.visible = still
  })
  if (still) render()
  else {
    start = performance.now()
    motion.per = 650
    motion.stagger = Math.min(70, 900 / Math.max(1, cards.length - 1))
    motion.dealing = true
    moving = true
    gliding = false
    wake()
  }
  scope.postMessage({ type: 'dealt' })
  // The papers after the verdict; those before it too if the colours changed while they were printed.
  void paintAll(inks === printedIn ? [true] : [false, true]).catch(fail)
}

/** The card under a point of the stage, and where it shows across the stage (-1 left, 1 right). */
const ray = new Raycaster()
const pointer = new Vector2()
function pick(x: number, y: number): { index: number | null; x: number } {
  if (!placed.length) return { index: null, x: 0 }
  scene.updateMatrixWorld()
  pointer.set(x, y)
  ray.setFromCamera(pointer, camera)
  const faces = placed.map((p) => (p.closed.visible ? p.closed : p.punched))
  const hit = ray.intersectObjects(faces, false)[0]
  const index = hit ? faces.indexOf(hit.object as Mesh) : null
  return { index, x: index === null ? 0 : across(index) }
}

/** Where the middle of a card shows across the stage. */
function across(index: number): number {
  const p = placed[index]
  p.group.updateMatrixWorld()
  return new Vector3(0, H / 2 - HANG_Y, 0).applyMatrix4(p.group.matrixWorld).project(camera).x
}

function build(cards: DeckCard[]): void {
  scene = new Scene()
  let fallen = 0
  fallenBefore = cards.map((c) => (c.falls ? fallen++ : 0))
  depth = Math.max(0, cards.length - 1) * GAP
  edge = new MeshBasicMaterial({ color: inks.ink })
  steel = new MeshBasicMaterial({ vertexColors: true })
  const length = depth + 2.6
  const needle = new Mesh(twoTone(new CylinderGeometry(0.045, 0.045, length, 24).rotateX(Math.PI / 2), inks), steel)
  needle.position.z = -depth / 2 + 0.35
  const tip = new Mesh(twoTone(new ConeGeometry(0.045, 0.22, 24).rotateX(Math.PI / 2), inks), steel)
  tip.position.z = needle.position.z + length / 2 + 0.11
  rod = new Group()
  rod.add(needle, tip)
  scene.add(rod)

  guardBox = new BoxGeometry(W + 2.4, H + LIFT + 2.2, depth + 3.4)
  guard = new LineSegments(new EdgesGeometry(guardBox), new LineBasicMaterial({ color: inks.ink, transparent: true, opacity: 0 }))
  guard.position.set(0, (LIFT - H) / 2 + 0.05, -depth / 2 + 0.2)
  scene.add(guard)

  placed = cards.map((card, i) => {
    const paper = new MeshBasicMaterial({ color: 0xffffff })
    // The faces carry the paper, the cut sides are ink: a printed edge around every card and hole.
    const closed = new Mesh(cardGeometry(card.marks && card.marks.map(() => false), false), [paper, edge])
    const punched = new Mesh(cardGeometry(card.marks, card.falls), [paper, edge])
    punched.visible = false
    const group = new Group()
    group.add(closed, punched)
    const s = stateOf(i, card, 0)
    group.position.set(s.x, s.y, s.z)
    scene.add(group)
    return { card, group, closed, punched, paper, papers: [null, null], from: s, to: s, base: s, lean: { from: 0, to: 0, at: 0, struck: 0 } }
  })
}

function resize(width: number, height: number, ratio: number): void {
  if (!width || !height) return
  renderer.setPixelRatio(ratio)
  renderer.setSize(width, height, false)
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  if (!moving) {
    // Keep the direction the visitor chose; only the distance follows the new shape of the stage.
    const fit = viewOf(step, { phi: view.spherical.phi, theta: view.spherical.theta, room: ANGLES[step].room })
    view.target.copy(fit.target)
    view.spherical.radius = fit.spherical.radius
  } else {
    const fit = viewOf(step)
    to.target.copy(fit.target)
    to.spherical.copy(fit.spherical)
  }
  render()
}

async function becomeReady(): Promise<void> {
  await renderer.compileAsync(scene, camera)
  ready = true
  const first = viewOf(0)
  view.target.copy(first.target)
  view.spherical.copy(first.spherical)
  render()
  scope.postMessage({ type: 'ready' })
}

scope.onmessage = (event) => {
  const m = event.data
  if (failed) return
  switch (m.type) {
    case 'init': {
      // Asked for here first: where WebGL 2 is refused, the page shows pictures without an error in the console.
      const context = m.canvas.getContext('webgl2', { alpha: true, antialias: true, depth: true, stencil: false, premultipliedAlpha: true, powerPreference: 'low-power' })
      if (!context) return fail()
      try {
        renderer = new WebGLRenderer({ canvas: m.canvas, context, antialias: true, alpha: true, powerPreference: 'low-power' })
      } catch {
        return fail()
      }
      renderer.outputColorSpace = SRGBColorSpace
      inks = m.colours
      still = m.still
      camera = new PerspectiveCamera(30, 1, 0.1, 200)
      build(m.cards)
      renderer.setPixelRatio(m.ratio)
      renderer.setSize(m.width, m.height, false)
      camera.aspect = m.width / Math.max(1, m.height)
      camera.updateProjectionMatrix()
      // A graphics card that resets or is taken away loses everything drawn: the flat cards take over.
      m.canvas.addEventListener('webglcontextlost', fail)
      repaint()
      return
    }
    case 'colours':
      if (renderer) setColours(m.colours)
      return
    case 'size':
      if (renderer) resize(m.width, m.height, m.ratio)
      return
    case 'visible':
      visible = m.on
      if (visible) wake()
      return
    case 'step':
      if (ready) go(m.step)
      return
    case 'turn':
      if (!ready) return
      // A drag across the whole height of the stage turns the deck once around, as orbit controls do.
      turning.theta -= 2 * Math.PI * m.dx
      turning.phi -= 2 * Math.PI * m.dy
      gliding = false
      wake()
      return
    case 'hold':
      holding = m.on
      wake()
      return
    case 'deal':
      if (ready) void deal(m.cards).catch(fail)
      return
    case 'point': {
      // A card still on its way onto the needle cannot be picked.
      if (!ready || motion.dealing) return
      const { index, x } = pick(m.x, m.y)
      if (m.press) {
        picked = index
        hovered = null
        lean(index)
        scope.postMessage({ type: 'pointed', index, press: true, x })
      } else if (index !== hovered) {
        hovered = index
        lean()
        scope.postMessage({ type: 'pointed', index, press: false, x })
      }
      return
    }
    case 'select':
      if (!ready) return
      picked = m.index !== null && m.index >= 0 && m.index < placed.length ? m.index : null
      lean(m.strike ? picked : null)
      if (picked !== null) scope.postMessage({ type: 'pointed', index: picked, press: false, x: across(picked) })
      return
  }
}
