/** The colour switch in the masthead: auto (by the clock), light or dark, remembered in this browser. */
export type ThemeChoice = 'auto' | 'light' | 'dark'

interface ThemeBoot {
  key: string
  choice(): ThemeChoice
  set(choice: ThemeChoice): 'light' | 'dark'
  apply(): 'light' | 'dark'
  dayStarts: number
  nightStarts: number
}
declare global {
  interface Window { aegisTheme?: ThemeBoot }
}

const boot = (): ThemeBoot | undefined => window.aegisTheme
/** Set while a choice made in this browser has not reached the account yet. */
const UNSAVED = 'aegis-theme-unsaved'

export function currentChoice(): ThemeChoice {
  return boot()?.choice() ?? 'auto'
}

/**
 * Stores the choice and repaints. A choice of the person (announce) is marked as not yet in the account:
 * most pages may not connect, so the next account page saves it instead of the older one in the profile.
 */
export function choose(choice: ThemeChoice, { announce = true } = {}): void {
  boot()?.set(choice)
  if (announce) mark(true)
  sync()
  if (announce) document.dispatchEvent(new CustomEvent<ThemeChoice>('aegis:theme', { detail: choice }))
}

/** Whether this browser holds a colour choice the account has not saved. */
export function unsaved(): boolean {
  try {
    return localStorage.getItem(UNSAVED) === '1'
  } catch {
    return false
  }
}

export function mark(isUnsaved: boolean): void {
  try {
    if (isUnsaved) localStorage.setItem(UNSAVED, '1')
    else localStorage.removeItem(UNSAVED)
  } catch {
    // no storage: nothing to carry to the next page
  }
}

function sync(): void {
  const choice = currentChoice()
  for (const input of document.querySelectorAll<HTMLInputElement>('.theme input[name="theme"]')) input.checked = input.value === choice
}

for (const form of document.querySelectorAll<HTMLFormElement>('.theme')) {
  form.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement
    if (input.name === 'theme') choose(input.value as ThemeChoice)
  })
}
sync()
window.addEventListener('storage', sync)
