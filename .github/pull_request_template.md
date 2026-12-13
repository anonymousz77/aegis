## What changes, and why

## Evidence

<!-- Commands you ran and their results, screenshots for visible changes. -->

- [ ] `npm run typecheck`, `npm run lint` and `npm test` pass
- [ ] New behaviour has a test that fails without the change
- [ ] No real credential anywhere, and test credentials are assembled from parts at run time
- [ ] No new network access (`src/net/guard.ts` is the only place that may allow any)
- [ ] `CHANGELOG.md` and the documentation say what users will notice
