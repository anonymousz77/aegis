/**
 * Tries two requests and prints what the browser answers. The message is the word
 * "test" and never the visitor's text: on a copy of the site without the policy it would leave.
 */
const button = document.querySelector<HTMLButtonElement>('#send')!
const out = document.querySelector<HTMLElement>('#refusals')!

/** The part of the policy that refused. Without a rule for connections, the rule for everything applies. */
const rule = ({ originalPolicy }: SecurityPolicyViolationEvent): string =>
  /connect-src [^;]*/.exec(originalPolicy)?.[0] ?? /default-src [^;]*/.exec(originalPolicy)?.[0] ?? 'its policy'

button.addEventListener('click', async () => {
  out.replaceChildren()
  for (const [name, url] of [['another site', 'https://example.com/'], ['this site', '/']] as const) {
    const violation = new Promise<SecurityPolicyViolationEvent | null>((done) => {
      document.addEventListener('securitypolicyviolation', done, { once: true })
      setTimeout(() => done(null), 1500)
    })
    const sent = await fetch(url, { method: 'POST', body: 'test', mode: 'no-cors' }).then(() => true, () => false)
    const event = sent ? null : await violation
    const li = document.createElement('li')
    li.textContent = sent
      ? `Sending to ${name}: not refused. The policy is missing on this copy of the site.`
      : `Sending to ${name}: refused by the browser${event ? ` (${rule(event)})` : ''}.`
    out.append(li)
  }
})
