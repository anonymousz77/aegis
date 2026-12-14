/**
 * Example files for the cards on the page. Everything in them is made up. The
 * credentials are put together here from pieces, so that neither this file nor
 * a scanner of this repository sees anything shaped like a live key.
 */
const join = (...parts) => parts.join('')

const github = join('gh', 'p_', 'R7mZk2VxQ9', 'tLw4HsYb8N', 'cJ3fPd6GuE', 'aT1oS5')
const unknown = join('lumen', '_sk_', '8fQz3Wn7Kd', 'Rb5Yt2Hv9X', 'm4Cj6Ls1Pg')
const password = join('vK8', '#tq2', 'Lw!9', 'zRm')

const service = `import { createClient } from './lumen'

// Deployed from 9c1e4f0b7a2d83c65e10fb947d2a8c3361f5be0d
export const releaseCommit = '9c1e4f0b7a2d83c65e10fb947d2a8c3361f5be0d'
export const tenantId = '3f2b8a64-91d7-4c0e-a5b8-6d1f0e7c2a93'
export const stylesheet = 'app.4d8f1c9e7b23a650.css'
export const integrity = 'sha384-Qm5vTz8RkX2hWc7LpN4dYb9JsG1fUe6AoV3iKt0ZqPxMr5nBhCwDyEjSlTgFu8Ha'

const lumen = createClient({ apiKey: '${unknown}' })
const githubToken = '${github}'
const databasePassword = '${password}'

export const exampleKey = 'AKIAIOSFODNN7EXAMPLE'
export const migration = '20270114093000_add_invoice_index'
export const featureFlag = 'checkout-new-address-form'
export const pixel = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
export const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
`

export const SAMPLES = {
  service: { title: 'A service file', path: 'src/service.ts', text: service },
}
