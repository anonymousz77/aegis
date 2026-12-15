/**
 * The account pages' link to the account service. Only these pages may connect, and only to it
 * (their policy names its address; every other page of the site allows no connection at all).
 */
import { createClient, type AuthError, type Session, type User } from '@supabase/supabase-js'
import { ACCOUNT_KEY, ACCOUNT_URL, NAME_KEY, SESSION_KEY } from './config'
import { refreshMasthead } from './masthead'
import { choose, currentChoice, mark, unsaved, type ThemeChoice } from './theme'

export const db = createClient(ACCOUNT_URL, ACCOUNT_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce', storageKey: SESSION_KEY },
})

export interface Profile {
  id: string
  display_name: string | null
  theme: ThemeChoice
}

/** Words for the errors a person can do something about; anything else gets a general sentence. */
export function explain(error: AuthError | Error | { message: string; code?: string } | null): string {
  if (!error) return ''
  const code = 'code' in error ? error.code : undefined
  const words: Record<string, string> = {
    invalid_credentials: 'That email and password do not match an account. Check both, or reset the password.',
    email_not_confirmed: 'Confirm your email address first: the link is in the message we sent you.',
    user_already_exists: 'There is already an account with this email. Sign in instead.',
    email_exists: 'There is already an account with this email. Sign in instead.',
    weak_password: 'Choose a longer password: at least 8 characters, not one that is commonly used.',
    same_password: 'The new password is the same as the old one.',
    over_email_send_rate_limit: 'Too many emails were sent just now. Wait a few minutes and try again.',
    over_request_rate_limit: 'Too many tries in a short time. Wait a minute and try again.',
    signup_disabled: 'New accounts cannot be created at the moment.',
    validation_failed: 'Check the email address: it does not look complete.',
  }
  if (code && words[code]) return words[code]
  if (/fetch|network|load failed/i.test(error.message)) return 'The account service cannot be reached. Check your connection and try again.'
  return `That did not work: ${error.message}`
}

export async function session(): Promise<Session | null> {
  const { data } = await db.auth.getSession()
  return data.session
}

/** Sends someone who is not signed in to the sign-in page, and back here afterwards. */
export async function requireUser(): Promise<User> {
  const s = await session()
  if (!s) {
    location.replace(`/signin?next=${encodeURIComponent(location.pathname)}`)
    return new Promise(() => {})
  }
  return s.user
}

/** Where to go after signing in: only a page of this site. */
export function nextPage(): string {
  const next = new URLSearchParams(location.search).get('next') ?? ''
  return /^\/[a-z][a-z/-]*$/.test(next) ? next : '/dashboard'
}

/** The profile row, made on first visit from what the person gave when signing up. Applies the saved colours. */
export async function loadProfile(user: User): Promise<Profile> {
  const { data, error } = await db.from('profiles').select('id, display_name, theme').eq('id', user.id).maybeSingle()
  if (error) throw error
  let profile = data as Profile | null
  if (!profile) {
    const name = typeof user.user_metadata?.display_name === 'string' ? user.user_metadata.display_name.slice(0, 60) : null
    const fresh = { id: user.id, display_name: name, theme: currentChoice() }
    const made = await db.from('profiles').insert(fresh).select('id, display_name, theme').single()
    if (made.error) throw made.error
    profile = made.data as Profile
  }
  remember(profile)
  // A choice made in this browser since the account last heard from it is newer than the profile's.
  const here = currentChoice()
  if (unsaved()) {
    if (profile.theme === here || (await saveTheme(user, here))) profile = { ...profile, theme: here }
    if (profile.theme === here) mark(false)
  } else if (profile.theme !== here) choose(profile.theme, { announce: false })
  return profile
}

/** Writes the colour choice to the profile; true when a row took it. */
export async function saveTheme(user: User, theme: ThemeChoice): Promise<boolean> {
  const { data, error } = await db.from('profiles').upsert({ id: user.id, theme }, { onConflict: 'id' }).select('id')
  const saved = !error && (data?.length ?? 0) === 1
  if (saved && theme === currentChoice()) mark(false)
  return saved
}

/** Keeps the name next to the session, so that every page can greet the person without a request. */
export function remember(profile: Pick<Profile, 'display_name'>): void {
  try {
    if (profile.display_name) localStorage.setItem(NAME_KEY, profile.display_name)
    else localStorage.removeItem(NAME_KEY)
  } catch {
    // no storage: no greeting on other pages
  }
  refreshMasthead()
}

/** Saves a new colour choice to the profile when the switch in the masthead is used. If that fails, the choice stays marked and the next account page tries again. */
export function saveThemeChoices(user: User): void {
  document.addEventListener('aegis:theme', (e) => {
    void saveTheme(user, (e as CustomEvent<ThemeChoice>).detail)
  })
}

/** Signs out this browser, or every device. This browser is signed out even when the service cannot be reached. */
export async function signOut(scope: 'local' | 'global' = 'local'): Promise<void> {
  const { error } = await db.auth.signOut({ scope })
  if (error) await db.auth.signOut({ scope: 'local' })
  forget()
  location.assign('/')
}

/** Drops what this browser keeps about the person besides the session. */
export function forget(): void {
  try {
    localStorage.removeItem(NAME_KEY)
  } catch {
    // nothing kept
  }
  mark(false) // a colour chosen now is not carried into the next person's account
  refreshMasthead()
}

/** Shows a message in a form's status line: role=alert for errors, polite for everything else. */
export function tell(el: HTMLElement, text: string, kind: 'error' | 'ok' | 'info' = 'info'): void {
  el.textContent = text
  el.dataset.kind = kind
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status')
}

export function busy(form: HTMLFormElement, on: boolean, label?: string): void {
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')
  if (!button) return
  if (on) {
    button.dataset.label = button.textContent ?? ''
    button.textContent = label ?? 'One moment…'
  } else if (button.dataset.label) button.textContent = button.dataset.label
  button.disabled = on
  form.setAttribute('aria-busy', String(on))
}

/** "Good morning" and so on, by the clock of this computer. */
export function greeting(now = new Date()): string {
  const h = now.getHours()
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
}
