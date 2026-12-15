/**
 * The sound of a card touched on the needle: a short tink of steel. It is made here, from the
 * overtones of a struck metal bar, so there is no sound file to load: it works under every policy of
 * the site, also after the demo has closed the page. Only a hand on a card plays it, and a switch by
 * the deck turns it off for good in this browser.
 */
import { icon, make } from './ticket'

const KEY = 'aegis-sound'

export function soundOn(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}

export function setSound(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off')
  } catch {
    // no storage: the choice lasts as long as the page
  }
  held = on
  document.dispatchEvent(new Event('aegis:sound'))
}
let held: boolean | null = null
const wanted = (): boolean => held ?? soundOn()

type AudioCtor = typeof AudioContext
let audio: AudioContext | null = null

/** Started inside the click itself, as browsers allow sound only after a hand on the page. */
export function wake(): void {
  if (!wanted()) return
  try {
    const Ctor = (window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext) as AudioCtor | undefined
    if (!Ctor) return
    audio ??= new Ctor()
    if (audio.state === 'suspended') void audio.resume()
  } catch {
    audio = null
  }
}

/** The ratios of the first overtones of a free metal bar: not those of a string, which is why it rings like steel. */
const PARTIALS: Array<[ratio: number, level: number, decay: number]> = [
  [1, 1, 0.75],
  [2.756, 0.5, 0.4],
  [5.404, 0.28, 0.2],
  [8.933, 0.14, 0.11],
]

/** A heavy card (a credential) sounds lower than a light one. */
export function clink(heavy = false): void {
  if (!wanted()) return
  wake()
  if (!audio) return
  try {
    const now = audio.currentTime + 0.004
    const out = audio.createGain()
    out.gain.value = 0.13
    out.connect(audio.destination)
    const base = (heavy ? 980 : 1320) * (1 + (Math.random() - 0.5) * 0.03)
    for (const [ratio, level, decay] of PARTIALS) {
      const tone = audio.createOscillator()
      tone.frequency.value = base * ratio
      const env = audio.createGain()
      env.gain.setValueAtTime(0.0001, now)
      env.gain.exponentialRampToValueAtTime(level, now + 0.003)
      env.gain.exponentialRampToValueAtTime(0.0001, now + decay * (heavy ? 1.2 : 1))
      tone.connect(env).connect(out)
      tone.start(now)
      tone.stop(now + decay * 1.2 + 0.05)
    }
    // The strike itself: a few milliseconds of bright noise.
    const length = Math.round(audio.sampleRate * 0.012)
    const buffer = audio.createBuffer(1, length, audio.sampleRate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 2
    const strike = audio.createBufferSource()
    strike.buffer = buffer
    const bright = audio.createBiquadFilter()
    bright.type = 'highpass'
    bright.frequency.value = 3200
    const level = audio.createGain()
    level.gain.value = 0.4
    strike.connect(bright).connect(level).connect(out)
    strike.start(now)
    strike.onended = () => setTimeout(() => out.disconnect(), 1500)
  } catch {
    // no sound, nothing else changes
  }
}

/** The switch for the sound, shown wherever a card can be touched. Every switch on the page follows the last choice. */
export function soundSwitch(): HTMLButtonElement {
  const sound = make('button', 'sound')
  sound.type = 'button'
  sound.title = 'The sound of a touched card'
  const draw = (): void => {
    const on = wanted()
    sound.setAttribute('aria-pressed', String(on))
    sound.replaceChildren(
      icon(on ? ['M3 8h3l4-3v10l-4-3H3z', 'M13 7.5a3.5 3.5 0 0 1 0 5', 'M15.5 5a7 7 0 0 1 0 10'] : ['M3 8h3l4-3v10l-4-3H3z', 'M13 8l4 4', 'M17 8l-4 4']),
      make('span', undefined, 'Sound'),
    )
  }
  sound.addEventListener('click', () => {
    setSound(!wanted())
    // A first tink, so the choice is heard.
    if (wanted()) clink(false)
  })
  document.addEventListener('aegis:sound', draw)
  draw()
  return sound
}
