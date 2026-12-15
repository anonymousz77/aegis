/** Turns "Sign in" into the way back to the dashboard for someone signed in. Reads this browser only. */
import { NAME_KEY, SESSION_KEY } from './config'

function signedIn(): boolean {
  try {
    return localStorage.getItem(SESSION_KEY) !== null
  } catch {
    return false
  }
}

export function refreshMasthead(): void {
  const link = document.querySelector<HTMLAnchorElement>('.mast [data-account]')
  if (!link) return
  if (!signedIn()) {
    link.href = '/signin'
    link.textContent = 'Sign in'
    return
  }
  let name = ''
  try {
    name = localStorage.getItem(NAME_KEY) ?? ''
  } catch {
    // no storage, no name
  }
  link.href = '/dashboard'
  link.textContent = name ? `${name.split(/\s+/)[0]}’s dashboard` : 'Your dashboard'
}

refreshMasthead()
window.addEventListener('storage', refreshMasthead)
