# ADR-0015: Optional accounts on the website keep counts only, on pages of their own

*   Status: Accepted
*   Date: 2026-12-15

## Context

The website was one page and a set of documentation pages, all served with `connect-src 'none'`
(ADR-0010). People who run Aegis on a project asked for a way to see whether the project gets
cleaner over time: a dashboard of past scans, reachable from any browser, which greets them and
keeps their colour choice.

A dashboard needs somewhere to keep data and a way to sign in. Either one opens a connection, which
the policy of the site forbids, and a scan report holds file names, lines and masked previews of what
was found: data that must not leave the computer.

## Decision

*   **Accounts are optional and live on six pages**: `/signin`, `/signup`, `/forgot`, `/reset`,
    `/dashboard` and `/account`. Only these get a policy that allows a connection, and only to the
    account service: `connect-src https://thosjvgytuityrwmsyrw.supabase.co`. They also drop
    `'wasm-unsafe-eval'`, which only the scanner needs, and are sent with `Cache-Control: no-store`
    and `noindex`. Every other page keeps `connect-src 'none'`. The two rules in `vercel.json` match
    disjoint paths, so no page gets both.
*   **The report is read in the browser, and only counts are sent**: files, duration, number of
    findings by severity, by source (rule, model, entropy) and by vendor (30 names at most), the
    Aegis version and the project name the person types. A browser test uploads a report with paths,
    rule names and a credential-like preview and fails if any of it appears in the request. For
    the deck on the dashboard, the first 18 findings by severity are also kept as cards of three
    fields each: severity, source and vendor (`reports.cards`). A check constraint refuses a card
    with any other field or value, and more than 18 cards.
*   **Supabase** for sign-in and storage, on the free plan. Two tables, `profiles` and `reports`,
    with row-level security: each policy is `to authenticated` with `(select auth.uid())` as the
    owner check, updates check the new row too, and `anon` has no rights at all. A trigger caps a
    person at 500 reports. Deleting an account goes through `public.delete_my_account()`, which
    forwards, as the caller, to a `security definer` function in the unexposed `private` schema that
    deletes only the caller's own user; profile and reports go with it. The schema, policies,
    triggers and functions are the migrations in `site/supabase/migrations`, exactly as applied to
    the project; a test fails if a table in them has no row-level security or an update policy has
    no check on the new row.
*   **The publishable key is in the code** (`site/src/scripts/config.ts`). It is made to be public;
    what it allows is decided by the row policies above. The service key is never used by the site.
*   **The dashboard draws the deck of the start page** for one saved scan at a time, so its policy
    alone among the account pages has `worker-src 'self'`; the others keep `worker-src 'none'`.
*   **The colour choice** (auto, light, dark) works without an account, from `localStorage`; auto
    follows the visitor's clock: light from 07:00 to 19:00. Signed in, the choice is also kept in the
    profile and follows the person to other browsers. The masthead reads the session and the name
    from `localStorage`, so the other pages greet a signed-in person without opening a connection.

## Alternatives

| Option | Pros | Cons |
|---|---|---|
| No accounts; history in `localStorage` only | No connection at all | Lost with the browser; no second device; no greeting elsewhere |
| Upload the whole report | Richer dashboard (files, lines) | Sends where the credentials are; contradicts the promise of the product |
| Own backend on Vercel Functions | Full control | Auth, sessions and storage to build and keep secure; more to audit |
| **Supabase, counts only, six pages (chosen)** | Mature auth, row-level security, free; the rest of the site keeps its policy | A third party holds email addresses; confirmation mails need a sender set up by the owner |

## Consequences

*   The privacy page says which pages may connect, where to, and what is kept.
*   The account service holds email addresses and counts. The rest of the site and the extension are
    unchanged: they still connect nowhere.
*   Confirmation and password emails depend on the project's mail settings; until a sender is set up,
    the built-in sender of Supabase only delivers to members of the project.
*   A change to what the dashboard sends must keep the browser test that checks the request green.
