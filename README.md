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

Scenes are `<section class="player" data-player data-duration="42">` blocks —
self-contained "videos". Pressing play maps elapsed time to a progress value
`P` from 0 to 1, and every element carrying `data-tw` is tweened against it.
Each player has a poster, a play/pause + timeline + sound control bar, and an
end card (scene one's end card chains into scene two). The three industry
cards open the same player in a modal, with a before/with-Clear sequence.
Background music is a procedural ambient pad via the Web Audio API — no audio
asset, starts on the play gesture, mutable from the control bar.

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

Anything with `beat:1` also gets a tick on that scene's timeline, which is
draggable to scrub, like a video player.

Elements outside a stage use `class="rv"` for a one-shot reveal, driven by
`IntersectionObserver` and a CSS transition (`rv-d1`/`rv-d2`/`rv-d3` stagger it).

## Performance rules the engine keeps

The engine is deliberately structured so playback cost stays flat no matter
how long the page gets:

1. **No DOM reads in the frame loop.** Geometry is measured on load, resize,
   `fonts.ready`, and when a player starts; a playback frame only writes.
2. **No `querySelectorAll` per frame.** The element registry is built once.
3. **Only the playing scene is promoted** (`will-change` toggled on play/pause),
   so the compositor is not holding textures for idle scenes.
4. **Every style write is memoised** — unchanged values never touch the DOM.
5. **Reveals are one-shot** IntersectionObserver + CSS transitions.
6. Players **pause themselves** when scrolled offscreen or the tab is hidden.

## Accessibility / behaviour notes

- `prefers-reduced-motion: reduce` disables the camera damping, the reveals,
  the ticker, and the walk cycle; all content stays visible.
- Without JavaScript, every `.rv` element renders visible; only the scrubbed
  scenes are inert.
- The scene timeline is an indicator on touch and a drag-scrub control on
  pointer devices, so it never swallows a swipe.
