/** The "Show" button next to a password, and the check of a form before it is sent. */
for (const peek of document.querySelectorAll<HTMLButtonElement>('.peek')) {
  peek.addEventListener('click', () => {
    const input = document.getElementById(peek.getAttribute('aria-controls')!) as HTMLInputElement
    const show = input.type === 'password'
    input.type = show ? 'text' : 'password'
    peek.textContent = show ? 'Hide' : 'Show'
    peek.setAttribute('aria-pressed', String(show))
    input.focus()
  })
}

/** The first field the browser finds wrong gets focus and its message in the status line; null when all is fine. */
export function check(form: HTMLFormElement): string | null {
  for (const input of form.querySelectorAll<HTMLInputElement>('input')) {
    input.removeAttribute('aria-invalid')
  }
  for (const input of form.querySelectorAll<HTMLInputElement>('input')) {
    if (input.checkValidity()) continue
    input.setAttribute('aria-invalid', 'true')
    input.focus()
    const label = form.querySelector(`label[for="${input.id}"]`)?.textContent ?? 'This field'
    if (input.validity.valueMissing) return `${label} is needed.`
    if (input.validity.typeMismatch) return `${label}: this does not look like an email address.`
    if (input.validity.tooShort) return `${label}: at least ${input.minLength} characters.`
    return `${label}: ${input.validationMessage}`
  }
  return null
}
