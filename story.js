/* ==========================================================================
   CLEAR — scroll engine
   --------------------------------------------------------------------------
   Design rules, in priority order:

   1. No DOM *reads* during scroll. Geometry is measured in batched passes on
      load / resize / font-ready only. A scroll frame reads window.pageYOffset
      once and does nothing but write. This is what kills the progressive
      slowdown: the previous version called getBoundingClientRect() inside a
      loop that also wrote styles, so every element forced a fresh layout.
   2. No querySelectorAll during scroll. The element registry is built once.
   3. Offscreen stages are skipped entirely, and their layers are demoted
      (will-change dropped) so the compositor is not holding textures for
      scenes nobody is looking at.
   4. Every style write is memoised — if the value has not changed, the DOM
      is not touched.
   5. Reveals are one-shot via IntersectionObserver + a CSS transition, so
      they cost zero per-frame work.
   ========================================================================== */

(function () {
  'use strict';

  var doc = document;
  var root = doc.documentElement;
  var reduceMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------------------------------------------------------------- maths */

  function clamp01(n) {
    return n < 0 ? 0 : n > 1 ? 1 : n;
  }

  function easeInOut(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  /* ------------------------------------------------- memoised style writes */

  function setOpacity(el, v) {
    var s = v >= 0.999 ? '1' : v <= 0.001 ? '0' : v.toFixed(3);
    if (el.__o !== s) {
      el.__o = s;
      el.style.opacity = s;
    }
  }

  function setTransform(el, s) {
    if (el.__t !== s) {
      el.__t = s;
      el.style.transform = s;
    }
  }

  function setText(el, s) {
    if (el.__x !== s) {
      el.__x = s;
      el.textContent = s;
    }
  }

  /* ------------------------------------------------------------- registry */

  /*
    data-tw grammar, space separated `key:number` pairs:
      p0 / p1   stage progress window this element animates across  (0..1)
      x0 / x1   translateX, in vw
      y0 / y1   translateY, in px
      s0 / s1   scale
      o0 / o1   opacity ramp across the window
      f0 / f1   independent fade-OUT window, in stage progress
      beat:1    caption behaviour — fade up in, fade down out, hide outside
  */
  function parseTween(el) {
    var o = { p0: 0, p1: 1 };
    var parts = (el.getAttribute('data-tw') || '').split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      var pair = parts[i];
      if (!pair) continue;
      var c = pair.indexOf(':');
      if (c < 1) continue;
      var v = parseFloat(pair.slice(c + 1));
      if (v === v) o[pair.slice(0, c)] = v;
    }
    return o;
  }

  var stages = [];
  var chapters = [];
  var scrubBar = doc.querySelector('[data-scrub]');
  var chapterLabel = doc.querySelector('[data-chapter-label]');
  var railEl = doc.querySelector('[data-rail]');
  var railButtons = [];

  function buildStages() {
    var nodes = doc.querySelectorAll('[data-stage]');

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var timeline = el.querySelector('[data-timeline]');

      var items = [];
      var twNodes = el.querySelectorAll('[data-tw]');
      for (var j = 0; j < twNodes.length; j++) {
        items.push({ el: twNodes[j], c: parseTween(twNodes[j]) });
      }

      var counters = [];
      var cNodes = el.querySelectorAll('[data-count]');
      for (var k = 0; k < cNodes.length; k++) {
        counters.push({
          el: cNodes[k],
          to: parseInt(cNodes[k].getAttribute('data-count'), 10) || 0
        });
      }

      var stage = {
        el: el,
        pane: el.querySelector('.stage__pane'),
        items: items,
        counters: counters,
        timeline: timeline,
        fill: timeline ? timeline.querySelector('[data-fill]') : null,
        head: timeline ? timeline.querySelector('[data-head]') : null,
        cutFrom: timeline ? parseFloat(timeline.getAttribute('data-cut-from')) : NaN,
        overCut: false,
        top: 0,
        height: 0,
        span: 1,
        trackW: 0,
        cur: 0,
        live: false
      };

      /* everything the compositor needs to promote while the scene plays */
      stage.layers = [];
      for (var m = 0; m < items.length; m++) stage.layers.push(items[m].el);
      if (stage.fill) stage.layers.push(stage.fill);
      if (stage.head) stage.layers.push(stage.head);

      if (timeline) addTicks(stage);
      stages.push(stage);
    }
  }

  /* beat markers on the scene timeline, so it reads like a video timeline */
  function addTicks(stage) {
    var frag = doc.createDocumentFragment();
    for (var i = 0; i < stage.items.length; i++) {
      var c = stage.items[i].c;
      if (!c.beat || c.p0 <= 0) continue;
      var tick = doc.createElement('i');
      tick.className = 'timeline__tick';
      tick.style.left = (c.p0 * 100).toFixed(2) + '%';
      frag.appendChild(tick);
    }
    stage.timeline.insertBefore(frag, stage.timeline.firstChild);
  }

  function buildChapters() {
    var nodes = doc.querySelectorAll('[data-chapter]');
    if (!railEl) return;
    var frag = doc.createDocumentFragment();

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var name = el.getAttribute('data-chapter');
      chapters.push({ el: el, name: name, top: 0 });

      var b = doc.createElement('button');
      b.type = 'button';
      b.innerHTML = '<span></span><i></i>';
      b.firstChild.textContent = name;
      b.setAttribute('aria-label', 'Jump to ' + name);
      b.__target = el;
      b.addEventListener('click', onRailClick);
      railButtons.push(b);
      frag.appendChild(b);
    }
    railEl.appendChild(frag);
  }

  function onRailClick(e) {
    var target = e.currentTarget.__target;
    if (target) target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }

  /* -------------------------------------------------------------- measure */

  var vh = 0;
  var docSpan = 1;
  var snapNext = true;

  function measure() {
    vh = window.innerHeight;
    var sy = window.pageYOffset;

    /* one uninterrupted read pass — no writes interleaved */
    for (var i = 0; i < stages.length; i++) {
      var s = stages[i];
      var r = s.el.getBoundingClientRect();
      s.top = r.top + sy;
      s.height = r.height;
      s.span = Math.max(1, r.height - (s.pane ? s.pane.offsetHeight : vh));
      s.trackW = s.timeline ? s.timeline.clientWidth : 0;
    }
    for (var j = 0; j < chapters.length; j++) {
      chapters[j].top = chapters[j].el.getBoundingClientRect().top + sy;
    }

    docSpan = Math.max(1, root.scrollHeight - vh);
    snapNext = true;
  }

  /* ---------------------------------------------------------------- paint */

  function wake(stage) {
    stage.live = true;
    stage.el.classList.add('on');
    for (var i = 0; i < stage.layers.length; i++) {
      stage.layers[i].style.willChange = 'opacity, transform';
    }
  }

  function sleep(stage) {
    stage.live = false;
    stage.el.classList.remove('on');
    for (var i = 0; i < stage.layers.length; i++) {
      stage.layers[i].style.willChange = 'auto';
    }
  }

  function paintStage(stage, P) {
    var items = stage.items;

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var c = it.c;
      var el = it.el;
      var t = clamp01((P - c.p0) / Math.max(1e-4, c.p1 - c.p0));

      if (c.beat) {
        var inP = clamp01(t / 0.18);
        var outP = clamp01((t - 0.82) / 0.18);
        var visible = P >= c.p0 - 0.03 && P <= c.p1 + 0.03;
        var bo = visible ? Math.min(inP, 1 - outP) : 0;
        setOpacity(el, bo);
        if (bo <= 0.001) {
          setTransform(el, 'translate3d(0,0,0)');
        } else {
          var by = (1 - inP) * 20 - outP * 14;
          setTransform(el, 'translate3d(0,' + by.toFixed(2) + 'px,0)');
        }
        continue;
      }

      var e = easeInOut(t);

      if (c.o0 !== undefined || c.f0 !== undefined) {
        var o = c.o0 !== undefined ? c.o0 + (c.o1 - c.o0) * t : 1;
        if (c.f0 !== undefined) {
          var f1 = c.f1 === undefined ? 1 : c.f1;
          o *= 1 - clamp01((P - c.f0) / Math.max(1e-4, f1 - c.f0));
        }
        setOpacity(el, o);
      }

      if (c.x0 !== undefined || c.y0 !== undefined || c.s0 !== undefined) {
        var x = c.x0 !== undefined ? (c.x0 + (c.x1 - c.x0) * e).toFixed(2) + 'vw' : '0';
        var y = c.y0 !== undefined ? (c.y0 + (c.y1 - c.y0) * e).toFixed(2) + 'px' : '0';
        var tr = 'translate3d(' + x + ',' + y + ',0)';
        if (c.s0 !== undefined) tr += ' scale(' + (c.s0 + (c.s1 - c.s0) * e).toFixed(4) + ')';
        setTransform(el, tr);
      }
    }

    var counters = stage.counters;
    for (var n = 0; n < counters.length; n++) {
      var ct = easeInOut(clamp01((P - 0.26) / 0.2));
      setText(counters[n].el, String(Math.round(counters[n].to * ct)));
    }

    if (stage.fill) setTransform(stage.fill, 'scaleX(' + P.toFixed(4) + ')');
    if (stage.head) {
      setTransform(stage.head, 'translate3d(' + (P * stage.trackW).toFixed(2) + 'px,0,0)');
    }
    if (stage.cutFrom === stage.cutFrom) {
      var over = P >= stage.cutFrom;
      if (over !== stage.overCut) {
        stage.overCut = over;
        stage.timeline.classList.toggle('over-cut', over);
      }
    }
  }

  /* ----------------------------------------------------------- frame loop */

  var SMOOTH = 0.22; /* camera damping — gives the scrub a filmic lag */
  var raf = 0;
  var activeChapter = -1;
  var scrubbing = false;

  function render() {
    var sy = window.pageYOffset;
    var settled = true;

    if (scrubBar) setTransform(scrubBar, 'scaleX(' + clamp01(sy / docSpan).toFixed(4) + ')');

    /* current chapter, from cached tops — no reads */
    var idx = 0;
    for (var c = 0; c < chapters.length; c++) {
      if (sy >= chapters[c].top - vh * 0.5) idx = c;
    }
    if (idx !== activeChapter) {
      activeChapter = idx;
      if (chapterLabel) setText(chapterLabel, chapters[idx] ? chapters[idx].name : '');
      for (var b = 0; b < railButtons.length; b++) {
        railButtons[b].setAttribute('aria-current', b === idx ? 'true' : 'false');
      }
    }

    for (var i = 0; i < stages.length; i++) {
      var s = stages[i];
      var rel = sy - s.top;

      if (rel <= -vh || rel >= s.height) {
        if (s.live) sleep(s);
        continue;
      }
      if (!s.live) wake(s);

      var target = clamp01(rel / s.span);
      if (snapNext || reduceMotion || scrubbing) {
        s.cur = target;
      } else {
        var d = target - s.cur;
        if (d < 0.0004 && d > -0.0004) {
          s.cur = target;
        } else {
          s.cur += d * SMOOTH;
          settled = false;
        }
      }
      paintStage(s, s.cur);
    }

    snapNext = false;
    return settled;
  }

  function tick() {
    raf = 0;
    if (!render()) raf = requestAnimationFrame(tick);
  }

  function schedule() {
    if (!raf) raf = requestAnimationFrame(tick);
  }

  /* ------------------------------------------------------ timeline scrub */

  function bindScrub(stage) {
    if (!stage.timeline) return;
    var tl = stage.timeline;
    var prevBehavior = '';

    function seek(clientX) {
      var box = tl.getBoundingClientRect(); /* pointer events only — never in a frame */
      var p = clamp01((clientX - box.left) / Math.max(1, box.width));
      window.scrollTo(0, Math.round(stage.top + p * stage.span));
    }

    tl.addEventListener('pointerdown', function (e) {
      scrubbing = true;
      prevBehavior = root.style.scrollBehavior;
      root.style.scrollBehavior = 'auto';
      tl.setPointerCapture(e.pointerId);
      seek(e.clientX);
      e.preventDefault();
    });

    tl.addEventListener('pointermove', function (e) {
      if (scrubbing) seek(e.clientX);
    });

    function end(e) {
      if (!scrubbing) return;
      scrubbing = false;
      root.style.scrollBehavior = prevBehavior;
      if (tl.hasPointerCapture && tl.hasPointerCapture(e.pointerId)) {
        tl.releasePointerCapture(e.pointerId);
      }
    }

    tl.addEventListener('pointerup', end);
    tl.addEventListener('pointercancel', end);
  }

  /* --------------------------------------------------------- reveals (IO) */

  function initReveals() {
    var nodes = doc.querySelectorAll('.rv');

    if (!('IntersectionObserver' in window) || reduceMotion) {
      for (var i = 0; i < nodes.length; i++) nodes[i].classList.add('in');
      return;
    }

    var io = new IntersectionObserver(
      function (entries) {
        for (var j = 0; j < entries.length; j++) {
          if (!entries[j].isIntersecting) continue;
          entries[j].target.classList.add('in');
          io.unobserve(entries[j].target); /* one shot — then it costs nothing */
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.01 }
    );

    for (var k = 0; k < nodes.length; k++) io.observe(nodes[k]);
  }

  /* ------------------------------------------------------------- lifecycle */

  var resizeTimer = 0;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      measure();
      schedule();
    }, 140);
  }

  function init() {
    buildStages();
    buildChapters();
    for (var i = 0; i < stages.length; i++) bindScrub(stages[i]);

    initReveals();
    measure();
    render();

    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('orientationchange', onResize, { passive: true });

    /* late layout shifts: webfonts swapping in, images decoding */
    if (doc.fonts && doc.fonts.ready) {
      doc.fonts.ready.then(function () {
        measure();
        schedule();
      });
    }
    window.addEventListener('load', function () {
      measure();
      schedule();
    });
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
