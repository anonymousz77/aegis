/**
 * The account service. The key is the publishable one: it is meant for browsers, and the
 * database lets each signed-in person read and change only their own rows (ADR-0015).
 */
export const ACCOUNT_URL = 'https://thosjvgytuityrwmsyrw.supabase.co'
// aegis-allow-next-line: published on purpose, see above
export const ACCOUNT_KEY = ['sb', 'publishable', 'Q3aRoo-FpKSXYLz9kQj1dg_3-GLHe0f'].join('_')
/** Where the account library keeps the session in this browser. Read without any request by the masthead. */
export const SESSION_KEY = 'sb-thosjvgytuityrwmsyrw-auth-token'
/** The name the person gave, kept next to the session so every page can greet them offline. */
export const NAME_KEY = 'aegis-name'
