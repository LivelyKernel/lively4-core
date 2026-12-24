/*MD # Windowed list — variable-height virtualization from estimates

Renders only a window of rows for a list of unknown, possibly large size. Unlike a fixed-row
virtualizer ([[ubg-virtual-list]]), rows may be any height: the rendered rows sit in **normal
document flow** between a top and a bottom spacer whose heights come from the heights of the
off-screen rows. Heights start as *estimates* and are replaced by the **real measured height**
the moment a row is rendered.

The map from scroll-offset → item is kept stable by **anchoring**: on every re-render we note
the row currently at the top of the viewport and how far we are into it, let the model correct
itself from fresh measurements, then restore that row to the same pixel position. So a big
response turning out taller than its estimate re-scales the scrollbar but never makes the view
skip or bounce — whatever you are looking at stays put. Estimate error only affects rows you
have never rendered (it nudges the scrollbar thumb, nothing more).

Handles data that is only *partially loaded*: `leadingPx` reserves estimated space above the
first loaded item for not-yet-fetched older rows, so the scroll extent approximates the whole
(unknown-length) conversation before you've read it all. Load earlier rows and `prepend` them —
the viewport stays put.

Built for a chat: `setItems(items, { stick })` keeps the view pinned to the newest row when you
were already near the bottom.

    const list = createWindowedList(scrollEl, {
      estimate: (item, i) => item.kind === 'tool' ? 26 : 48,
      render:   (item, i) => <div>…</div>,
      key:      (item, i) => item.id,
    })
    list.setItems(items, { stick: true, leadingPx: earlierLines * 30 })
MD*/
export default function createWindowedList(outer, opts) {
  const estimate = opts.estimate
  const render = opts.render
  const keyOf = opts.key || ((it, i) => i)
  const overscanPx = opts.overscanPx ?? 500

  if (getComputedStyle(outer).position === 'static') outer.style.position = 'relative'
  outer.style.overflowY = 'auto'

  const top = document.createElement('div')
  const win = document.createElement('div')
  const bot = document.createElement('div')
  top.dataset.wlSpacer = 'top'
  bot.dataset.wlSpacer = 'bottom'
  outer.append(top, win, bot)

  let items = []
  let measured = []         // measured[i] = real px height of row i once it has been rendered
  let prefix = [0]          // prefix[i] = sum of sizeAt() for items [0, i)
  let leadingPx = 0         // estimated space for not-yet-loaded older rows, above item 0
  let start = 0, end = 0
  let raf = 0

  // Real height once seen, estimate until then.
  function sizeAt(i) {
    const m = measured[i]
    return (m && m > 0) ? m : Math.max(1, estimate(items[i], i))
  }
  function recompute() {
    prefix = new Array(items.length + 1)
    prefix[0] = 0
    for (let i = 0; i < items.length; i++) prefix[i + 1] = prefix[i] + sizeAt(i)
  }
  const itemsHeight = () => prefix[items.length]
  const total = () => leadingPx + itemsHeight()

  // largest index i with prefix[i] <= y   (y is in item-space, i.e. after leadingPx)
  function indexAtOffset(y) {
    let lo = 0, hi = items.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (prefix[mid] <= y) lo = mid; else hi = mid - 1
    }
    return lo
  }

  function computeWindow() {
    const vh = outer.clientHeight
    const y0 = outer.scrollTop - leadingPx           // top of viewport in item-space
    const s = indexAtOffset(Math.max(0, y0 - overscanPx))
    const e = indexAtOffset(Math.min(itemsHeight(), y0 + vh + overscanPx)) + 1
    return [Math.max(0, s), Math.min(items.length, e)]
  }

  // The row at the top of the viewport right now, and how far we've scrolled into it. Captured
  // from the live DOM *before* a re-render so we can restore it afterward (see reanchor).
  function currentAnchor() {
    if (!win.childElementCount) return null
    const st = outer.scrollTop
    const kids = win.children
    for (let k = 0; k < kids.length; k++) {
      const el = kids[k]
      const t = el.offsetTop
      if (t + el.offsetHeight > st) return { index: start + k, offset: st - t }
    }
    return null
  }

  function renderWindow(s, e) {
    win.textContent = ''
    for (let i = s; i < e; i++) {
      const el = render(items[i], i)
      el.dataset.wlKey = String(keyOf(items[i], i))
      win.appendChild(el)
    }
    top.style.height = (leadingPx + prefix[s]) + 'px'
    bot.style.height = Math.max(0, itemsHeight() - prefix[e]) + 'px'
    start = s; end = e
  }

  // Fold the just-rendered rows' real heights back into the model, then (if given) put the
  // anchor row back exactly where it was so the correction never moves what's on screen.
  function measure() {
    const kids = win.children
    let changed = false
    for (let k = 0; k < kids.length; k++) {
      const i = start + k
      const h = kids[k].offsetHeight
      if (h && measured[i] !== h) { measured[i] = h; changed = true }
    }
    if (changed) {
      recompute()
      top.style.height = (leadingPx + prefix[start]) + 'px'
      bot.style.height = Math.max(0, itemsHeight() - prefix[end]) + 'px'
    }
    return changed
  }
  function reanchor(anchor) {
    if (!anchor || anchor.index == null) return
    const want = leadingPx + prefix[anchor.index] + anchor.offset
    if (Math.abs(want - outer.scrollTop) > 0.5) outer.scrollTop = want
  }

  function update() {
    const [s, e] = computeWindow()
    if (s === start && e === end && win.childElementCount) return
    const anchor = currentAnchor()
    renderWindow(s, e)
    measure()
    reanchor(anchor)
    if (opts.onReachTop && leadingPx > 0 && outer.scrollTop <= leadingPx + overscanPx) {
      opts.onReachTop()
    }
  }

  function schedule() {
    if (raf) return
    raf = requestAnimationFrame(() => { raf = 0; update() })
  }

  function isNearBottom(px = 60) {
    return outer.scrollHeight - outer.scrollTop - outer.clientHeight <= px
  }
  function scrollToBottom() { outer.scrollTop = outer.scrollHeight }

  outer.addEventListener('scroll', schedule, { passive: true })
  const ro = new ResizeObserver(schedule)
  ro.observe(outer)

  return {
    // Replace the whole list. `leadingPx` reserves estimated space for unloaded older rows.
    // With { stick } (or when already near the bottom) the view pins to the newest row.
    setItems(next, { stick = false, preserve = false, leadingPx: lead = 0 } = {}) {
      const pin = stick || (!preserve && isNearBottom(120))
      const anchor = preserve ? currentAnchor() : null
      items = next || []
      measured = []                                  // heights are re-measured on first render
      leadingPx = Math.max(0, lead)
      recompute()
      start = end = -1
      if (pin) {
        outer.scrollTop = total()
        renderWindow(...computeWindow()); measure()
        scrollToBottom()
        renderWindow(...computeWindow()); measure()
        scrollToBottom()
      } else {
        outer.scrollTop = Math.min(outer.scrollTop, Math.max(0, total() - outer.clientHeight))
        renderWindow(...computeWindow()); measure()
        reanchor(anchor)
      }
    },

    // Prepend older rows that were just loaded, shrinking the leading estimate. Keeps the
    // currently-visible rows at the same screen position.
    prepend(older, newLeadingPx) {
      if (!older || !older.length) { leadingPx = Math.max(0, newLeadingPx); recompute(); schedule(); return }
      const anchor = currentAnchor()
      const shift = older.length
      items = older.concat(items)
      measured = new Array(shift).concat(measured)   // keep heights already learned
      leadingPx = Math.max(0, newLeadingPx)
      recompute()
      start = end = -1
      // Restore the anchor (now shifted by `shift`) before choosing the window, so we render the
      // right rows and stay put even though a lot of content just appeared above.
      const shifted = anchor ? { index: anchor.index + shift, offset: anchor.offset } : null
      if (shifted) outer.scrollTop = leadingPx + prefix[shifted.index] + shifted.offset
      renderWindow(...computeWindow()); measure()
      reanchor(shifted)
    },

    refresh: schedule,
    scrollToBottom,
    isNearBottom,
    getItems: () => items,
    getScrollTop: () => outer.scrollTop,
    setScrollTop: (v) => { outer.scrollTop = v; schedule() },
    destroy() {
      ro.disconnect()
      outer.removeEventListener('scroll', schedule)
      top.remove(); win.remove(); bot.remove()
    },
    _debug: () => ({ n: items.length, start, end, rendered: win.childElementCount, leadingPx, total: total() }),
  }
}
