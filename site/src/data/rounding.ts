/**
 * How the site shortens a measured number: never in favour of Aegis. A share of credentials found is
 * rounded down, a rate of false alarms up. The tiny offset keeps 0.29 × 100 from becoming 28.999….
 */
const EPS = 1e-9

/** A share that is better when higher (found, precision, F1), rounded down to `digits` places. */
export function down(value: number, digits: number): string {
  const f = 10 ** digits
  return (Math.floor(value * f + EPS) / f).toFixed(digits)
}

/** A rate that is better when lower (false alarms), rounded up to `digits` places. */
export function up(value: number, digits: number): string {
  const f = 10 ** digits
  return (Math.ceil(value * f - EPS) / f).toFixed(digits)
}

/** A percentage of what was found: one place from 10% up, two below; 100% only when nothing was missed. */
export const pct = (v: number): string => {
  const shown = down(v, v >= 10 ? 1 : 2)
  return `${Number(shown) === 100 ? '100' : shown}%`
}
/** False alarms per 1,000 clean files: one place, none from 100 up. */
export const per1k = (v: number): string => up(v, v >= 100 ? 0 : 1)
/** False alarms per 1,000 where the target is small: two places below 10. */
export const fine = (v: number): string => (v < 10 ? up(v, 2) : per1k(v))
