/*
 * Runs in <head> before the page paints, so the page never flashes in the wrong colours.
 * The choice is "auto", "light" or "dark"; auto is light from 07:00 to 19:00 by the clock of this computer.
 * It also tells the start page whether the 3D deck can be drawn (class "gl" on the root).
 * Kept as a plain file because the policy of the site allows no inline script.
 */
;(function () {
  var KEY = 'aegis-theme'
  var DAY_STARTS = 7
  var NIGHT_STARTS = 19
  function choice() {
    try {
      var v = localStorage.getItem(KEY)
      return v === 'light' || v === 'dark' ? v : 'auto'
    } catch (e) {
      return 'auto'
    }
  }
  function byClock(now) {
    var h = (now || new Date()).getHours()
    return h >= DAY_STARTS && h < NIGHT_STARTS ? 'light' : 'dark'
  }
  function apply() {
    var c = choice()
    var t = c === 'auto' ? byClock() : c
    var root = document.documentElement
    if (root.dataset.theme !== t) root.dataset.theme = t
    root.dataset.themeChoice = c
    var meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', t === 'dark' ? '#0f2b20' : '#8fd6a8')
    return t
  }
  apply()
  // The start page keeps room for the 3D deck before it paints, so nothing moves when the deck arrives.
  // It is drawn by a worker on a canvas handed over to it. Without WebGL or such a canvas the flat cards
  // stay; if drawing fails later, the deck takes the class away again.
  if ('WebGLRenderingContext' in window && 'transferControlToOffscreen' in HTMLCanvasElement.prototype) {
    document.documentElement.classList.add('gl')
  }
  document.addEventListener('DOMContentLoaded', apply)
  // Auto follows the clock while the page stays open, and other tabs follow a new choice.
  setInterval(apply, 60000)
  window.addEventListener('storage', function (e) {
    if (e.key === KEY) apply()
  })
  window.aegisTheme = { key: KEY, choice: choice, apply: apply, byClock: byClock, dayStarts: DAY_STARTS, nightStarts: NIGHT_STARTS }
})()
