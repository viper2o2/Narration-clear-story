# Clear — scroll-driven narrative

A static, scroll-scrubbed story page. No build step, no framework. Vercel serves
the repo root as-is.

```
index.html    markup + the SVG scene symbols
styles.css    design tokens, layout, motion
story.js      the scroll engine
fonts/        self-hosted IBM Plex subsets (latin + latin-ext only)
vercel.json   cache headers
legacy/       the original single-file bundled export, kept for reference
```

Preview locally:

```bash
python3 -m http.server 4173
```

## How the motion works

Two `<section class="stage" data-stage>` blocks are tall (300vh mobile / 400vh
desktop) with a `position: sticky` pane inside. Scroll position within a stage
becomes a progress value `P` from 0 to 1, and every element carrying `data-tw`
is tweened against it.

`data-tw` is a space-separated list of `key:number` pairs:

| key       | meaning                                              |
| --------- | ---------------------------------------------------- |
| `p0` `p1` | the slice of stage progress this element animates in  |
| `x0` `x1` | translateX, in `vw`                                   |
| `y0` `y1` | translateY, in `px`                                   |
| `s0` `s1` | scale                                                 |
| `o0` `o1` | opacity ramp across the window                        |
| `f0` `f1` | an independent fade-*out* window, in stage progress   |
| `beat:1`  | caption behaviour: fade up in, fade down out          |

Anything with `beat:1` also gets a tick on that scene's timeline, which doubles
as a scrub control on pointer devices.

Elements outside a stage use `class="rv"` for a one-shot reveal, driven by
`IntersectionObserver` and a CSS transition (`rv-d1`/`rv-d2`/`rv-d3` stagger it).

## Performance rules the engine keeps

The engine is deliberately structured so that scroll performance does not
degrade as the page gets longer:

1. **No DOM reads during scroll.** Geometry is measured in batched passes on
   load, resize, and `fonts.ready`. A scroll frame reads `pageYOffset` once and
   then only writes. The previous version called `getBoundingClientRect()`
   inside a loop that also wrote styles, forcing a synchronous layout per
   element — that is what made it start fast and then bog down.
2. **No `querySelectorAll` during scroll.** The element registry is built once.
3. **Offscreen stages are skipped** and their layers are demoted, so the
   compositor is not holding textures for scenes nobody is looking at.
4. **Every style write is memoised** — unchanged values never touch the DOM.
5. **`will-change` is toggled**, not left on permanently.

Measured against the old bundle over an identical 400-frame scroll sweep at 6×
CPU throttle: script time 0.111s → 0.036s, layout count 401 → 214, layout
duration 0.076s → 0.041s.

## Accessibility / behaviour notes

- `prefers-reduced-motion: reduce` disables the camera damping, the reveals,
  the ticker, and the walk cycle; all content stays visible.
- Without JavaScript, every `.rv` element renders visible; only the scrubbed
  scenes are inert.
- The scene timeline is an indicator on touch and a drag-scrub control on
  pointer devices, so it never swallows a swipe.
