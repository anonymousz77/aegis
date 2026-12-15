/** The colour switch in the masthead: auto (by the clock), light or dark, remembered in this browser. */
export type ThemeChoice = 'auto' | 'light' | 'dark'

interface ThemeBoot {
  key: string
  choice(): ThemeChoice
  apply(): 'light' | 'dark'
  dayStarts: number
  nightStarts: number
}
declare global {
  interface Window { aegisTheme?: ThemeBoot }
}

const boot = (): ThemeBoot | undefined => window.aegisTheme

export function currentChoice(): ThemeChoice {
  return boot()?.choice() ?? 'auto'
}

/** Stores the choice, repaints, and tells account pages, which save it to the profile. */
export function choose(choice: ThemeChoice, { announce = true } = {}): void {
  try {
    if (choice === 'auto') localStorage.removeItem(boot()?.key ?? 'aegis-theme')
    else localStorage.setItem(boot()?.key ?? 'aegis-theme', choice)
  } catch {
    // Storage may be off; the choice then lasts for this page.
    document.documentElement.dataset.themeChoice = choice
  }
  boot()?.apply()
  sync()
  if (announce) document.dispatchEvent(new CustomEvent<ThemeChoice>('aegis:theme', { detail: choice }))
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
