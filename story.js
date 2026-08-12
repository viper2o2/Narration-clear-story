/* ==========================================================================
   CLEAR — cinematic player engine
   --------------------------------------------------------------------------
   The scenes are time-driven "videos": a play button maps elapsed time to a
   progress value P (0..1) and paints every element carrying data-tw against
   it. Scroll no longer drives the scenes, so playback cost is flat no matter
   how long the page gets. The performance rules survive from the scroll
   engine: no DOM reads inside the frame loop, a registry built once,
   memoised style writes, will-change promoted only while a scene plays.

   data-tw grammar (space separated key:number pairs):
     p0/p1  progress window   x0/x1 translateX (vw)   y0/y1 translateY (px)
     s0/s1  scale             o0/o1 opacity ramp      f0/f1 fade-OUT window
     beat:1 caption behaviour (fade up in, fade down out)
   Counters: data-count="61" with optional data-c0/data-c1 window.
   ========================================================================== */

(function () {
  'use strict';

  var doc = document;
  var root = doc.documentElement;
  var reduceMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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

  /* ------------------------------------------------------ background music
     Procedural ambient pad via Web Audio — no asset, no licence, quiet by
     design. Two detuned oscillators per chord tone through a lowpass, slow
     chord changes. Starts on the user's play gesture, fades out on pause. */

  var music = (function () {
    var ctx = null;
    var master = null;
    var voices = [];
    var chordTimer = 0;
    var step = 0;
    var muted = false;
    var active = false;
    /* Am9 → Fmaj7 → Cmaj7 → G6, low and slow */
    var CHORDS = [
      [45, 52, 57, 64],
      [41, 48, 57, 60],
      [36, 48, 55, 64],
      [43, 50, 59, 62]
    ];

    function freq(midi) {
      return 440 * Math.pow(2, (midi - 69) / 12);
    }

    function ensureCtx() {
      if (ctx) return true;
      try {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return false;
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = 0;
        var lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 900;
        lp.Q.value = 0.4;
        master.connect(lp);
        lp.connect(ctx.destination);
      } catch (err) {
        ctx = null;
        return false;
      }
      return true;
    }

    function playChord(midis) {
      var now = ctx.currentTime;
      for (var i = 0; i < voices.length; i++) {
        voices[i].g.gain.setTargetAtTime(0, now, 1.4);
        try { voices[i].o.stop(now + 6); } catch (err) {}
      }
      voices = [];
      for (var j = 0; j < midis.length; j++) {
        var f = freq(midis[j]);
        var g = ctx.createGain();
        g.gain.value = 0;
        g.gain.setTargetAtTime(0.045, now, 1.8);
        var o1 = ctx.createOscillator();
        o1.type = 'sine';
        o1.frequency.value = f;
        var o2 = ctx.createOscillator();
        o2.type = 'triangle';
        o2.frequency.value = f * 1.0035;
        o1.connect(g);
        o2.connect(g);
        g.connect(master);
        o1.start(now);
        o2.start(now);
        voices.push({ o: o1, g: g });
        voices.push({ o: o2, g: g });
      }
    }

    function start() {
      active = true;
      if (muted || !ensureCtx()) return;
      if (ctx.state === 'suspended') {
        try { ctx.resume(); } catch (err) {}
      }
      master.gain.cancelScheduledValues(ctx.currentTime);
      master.gain.setTargetAtTime(0.11, ctx.currentTime, 1.2);
      if (!chordTimer) {
        playChord(CHORDS[step]);
        chordTimer = setInterval(function () {
          step = (step + 1) % CHORDS.length;
          playChord(CHORDS[step]);
        }, 9000);
      }
    }

    function stop() {
      active = false;
      if (!ctx) return;
      master.gain.setTargetAtTime(0, ctx.currentTime, 0.7);
      clearInterval(chordTimer);
      chordTimer = 0;
      var old = voices;
      voices = [];
      setTimeout(function () {
        for (var i = 0; i < old.length; i++) {
          try { old[i].o.stop(); } catch (err) {}
        }
      }, 3000);
    }

    function setMuted(m) {
      muted = m;
      if (muted) {
        var wasActive = active;
        stop();
        active = wasActive;
      } else if (active) {
        start();
      }
    }

    return { start: start, stop: stop, setMuted: setMuted };
  })();

  /* --------------------------------------------------------- tween parsing */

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

  function fmt(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  /* ---------------------------------------------------------------- Player */

  var players = [];
  var current = null;

  function Player(rootEl) {
    this.rootEl = rootEl;
    this.pane = rootEl.querySelector('.player__pane');
    this.duration = (parseFloat(rootEl.getAttribute('data-duration')) || 40) * 1000;
    this.durText = fmt(this.duration);

    this.items = [];
    var twNodes = rootEl.querySelectorAll('[data-tw]');
    for (var i = 0; i < twNodes.length; i++) {
      this.items.push({ el: twNodes[i], c: parseTween(twNodes[i]) });
    }

    this.counters = [];
    var cNodes = rootEl.querySelectorAll('[data-count]');
    for (var k = 0; k < cNodes.length; k++) {
      var n = cNodes[k];
      this.counters.push({
        el: n,
        to: parseInt(n.getAttribute('data-count'), 10) || 0,
        c0: parseFloat(n.getAttribute('data-c0')) || 0.26,
        c1: parseFloat(n.getAttribute('data-c1')) || 0.46
      });
    }

    this.bar = rootEl.querySelector('.player__bar');
    this.timeline = rootEl.querySelector('[data-timeline]');
    this.fill = rootEl.querySelector('[data-fill]');
    this.head = rootEl.querySelector('[data-head]');
    this.timeEl = rootEl.querySelector('[data-time]');
    this.poster = rootEl.querySelector('[data-poster]');
    this.center = rootEl.querySelector('[data-center]');
    this.endcard = rootEl.querySelector('[data-endcard]');
    this.cutFrom = this.bar ? parseFloat(this.bar.getAttribute('data-cut-from')) : NaN;
    this.overCut = false;

    this.layers = [];
    for (var m = 0; m < this.items.length; m++) this.layers.push(this.items[m].el);
    if (this.fill) this.layers.push(this.fill);
    if (this.head) this.layers.push(this.head);

    this.P = 0;
    this.playing = false;
    this.raf = 0;
    this.t0 = 0;
    this.trackW = 0;
    this.loop = this.loop.bind(this);

    if (this.timeline) this.addTicks();
    this.paint(0);
  }

  Player.prototype.addTicks = function () {
    var frag = doc.createDocumentFragment();
    for (var i = 0; i < this.items.length; i++) {
      var c = this.items[i].c;
      if (!c.beat || c.p0 <= 0) continue;
      var tick = doc.createElement('i');
      tick.className = 'timeline__tick';
      tick.style.left = (c.p0 * 100).toFixed(2) + '%';
      frag.appendChild(tick);
    }
    this.timeline.insertBefore(frag, this.timeline.firstChild);
  };

  Player.prototype.measureTrack = function () {
    this.trackW = this.timeline ? this.timeline.clientWidth : 0;
  };

  Player.prototype.promote = function () {
    for (var i = 0; i < this.layers.length; i++) {
      this.layers[i].style.willChange = 'opacity, transform';
    }
  };

  Player.prototype.demote = function () {
    for (var i = 0; i < this.layers.length; i++) {
      this.layers[i].style.willChange = 'auto';
    }
  };

  Player.prototype.paint = function (P) {
    var items = this.items;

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

    var counters = this.counters;
    for (var n = 0; n < counters.length; n++) {
      var ct = easeInOut(clamp01((P - counters[n].c0) / Math.max(1e-4, counters[n].c1 - counters[n].c0)));
      setText(counters[n].el, String(Math.round(counters[n].to * ct)));
    }

    if (this.fill) setTransform(this.fill, 'scaleX(' + P.toFixed(4) + ')');
    if (this.head) setTransform(this.head, 'translate3d(' + (P * this.trackW).toFixed(2) + 'px,0,0)');
    if (this.timeEl) setText(this.timeEl, fmt(P * this.duration) + ' / ' + this.durText);

    if (this.cutFrom === this.cutFrom) {
      var over = P >= this.cutFrom;
      if (over !== this.overCut) {
        this.overCut = over;
        this.bar.classList.toggle('over-cut', over);
      }
    }
  };

  Player.prototype.hideOverlays = function () {
    if (this.poster) this.poster.hidden = true;
    if (this.center) this.center.hidden = true;
    if (this.endcard) this.endcard.hidden = true;
  };

  Player.prototype.play = function () {
    if (current && current !== this && current.playing) current.pause();
    current = this;
    if (this.P >= 0.999) this.P = 0;
    this.hideOverlays();
    this.rootEl.classList.add('playing');
    this.promote();
    this.measureTrack();
    music.start();
    this.playing = true;
    this.t0 = performance.now() - this.P * this.duration;
    if (!this.raf) this.raf = requestAnimationFrame(this.loop);
  };

  Player.prototype.loop = function () {
    this.raf = 0;
    if (!this.playing) return;
    var P = clamp01((performance.now() - this.t0) / this.duration);
    this.P = P;
    this.paint(P);
    if (P >= 1) {
      this.finish();
      return;
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  Player.prototype.pause = function () {
    if (!this.playing) return;
    this.playing = false;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.rootEl.classList.remove('playing');
    this.demote();
    if (this.P <= 0.001 && this.poster) {
      this.poster.hidden = false;
    } else if (this.center) {
      this.center.hidden = false;
    }
    if (current === this) music.stop();
  };

  Player.prototype.finish = function () {
    this.playing = false;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.rootEl.classList.remove('playing');
    this.demote();
    if (this.endcard) this.endcard.hidden = false;
    if (current === this) music.stop();
  };

  Player.prototype.seek = function (p) {
    this.P = clamp01(p);
    this.t0 = performance.now() - this.P * this.duration;
    if (this.endcard && this.P < 0.999) this.endcard.hidden = true;
    this.paint(this.P);
  };

  Player.prototype.toggle = function () {
    if (this.playing) this.pause();
    else this.play();
  };

  function playerOf(el) {
    var rootEl = el.closest('[data-player]');
    if (!rootEl) return null;
    for (var i = 0; i < players.length; i++) {
      if (players[i].rootEl === rootEl) return players[i];
    }
    return null;
  }

  /* ------------------------------------------------------------ scrub drag */

  function bindScrub(p) {
    if (!p.timeline) return;
    var tl = p.timeline;
    var dragging = false;

    function seekTo(clientX) {
      var box = tl.getBoundingClientRect(); /* pointer events only, never in the loop */
      p.seek((clientX - box.left) / Math.max(1, box.width));
    }

    tl.addEventListener('pointerdown', function (e) {
      dragging = true;
      tl.setPointerCapture(e.pointerId);
      if (p.center) p.center.hidden = true;
      if (p.poster) p.poster.hidden = true;
      p.measureTrack();
      seekTo(e.clientX);
      e.preventDefault();
      e.stopPropagation();
    });

    tl.addEventListener('pointermove', function (e) {
      if (dragging) seekTo(e.clientX);
    });

    function end(e) {
      if (!dragging) return;
      dragging = false;
      if (!p.playing && p.center && p.P > 0.001 && p.P < 0.999) p.center.hidden = false;
      if (tl.hasPointerCapture && tl.hasPointerCapture(e.pointerId)) {
        tl.releasePointerCapture(e.pointerId);
      }
    }

    tl.addEventListener('pointerup', end);
    tl.addEventListener('pointercancel', end);
    tl.addEventListener('click', function (e) { e.stopPropagation(); });
  }

  /* ----------------------------------------------------------------- modal */

  var modalEl = doc.querySelector('[data-modal]');

  function miniPlayers() {
    var out = [];
    if (!modalEl) return out;
    for (var i = 0; i < players.length; i++) {
      if (modalEl.contains(players[i].rootEl)) out.push(players[i]);
    }
    return out;
  }

  function openModal(scene) {
    if (!modalEl) return;
    modalEl.hidden = false;
    doc.body.classList.add('modal-open');
    var target = null;
    var minis = miniPlayers();
    for (var i = 0; i < minis.length; i++) {
      var match = minis[i].rootEl.getAttribute('data-scene') === scene;
      minis[i].rootEl.hidden = !match;
      if (match) target = minis[i];
    }
    if (target) {
      requestAnimationFrame(function () {
        target.measureTrack();
        target.seek(0);
        target.play();
      });
    }
  }

  function closeModal() {
    if (!modalEl || modalEl.hidden) return;
    var minis = miniPlayers();
    for (var i = 0; i < minis.length; i++) {
      if (minis[i].playing) minis[i].pause();
    }
    music.stop();
    modalEl.hidden = true;
    doc.body.classList.remove('modal-open');
  }

  /* ------------------------------------------- scrubber + chapters (scroll) */

  var chapters = [];
  var scrubBar = doc.querySelector('[data-scrub]');
  var chapterLabel = doc.querySelector('[data-chapter-label]');
  var railEl = doc.querySelector('[data-rail]');
  var railButtons = [];
  var vh = 0;
  var docSpan = 1;
  var activeChapter = -1;
  var scrollRaf = 0;

  function buildChapters() {
    var nodes = doc.querySelectorAll('[data-chapter]');
    var frag = railEl ? doc.createDocumentFragment() : null;

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var name = el.getAttribute('data-chapter');
      chapters.push({ el: el, name: name, top: 0 });
      if (!railEl) continue;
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
    if (railEl) railEl.appendChild(frag);
  }

  function onRailClick(e) {
    var target = e.currentTarget.__target;
    if (target) target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  }

  function measure() {
    vh = window.innerHeight;
    var sy = window.pageYOffset;
    for (var j = 0; j < chapters.length; j++) {
      chapters[j].top = chapters[j].el.getBoundingClientRect().top + sy;
    }
    docSpan = Math.max(1, root.scrollHeight - vh);
    for (var i = 0; i < players.length; i++) players[i].measureTrack();
  }

  function onScrollFrame() {
    scrollRaf = 0;
    var sy = window.pageYOffset;
    if (scrubBar) setTransform(scrubBar, 'scaleX(' + clamp01(sy / docSpan).toFixed(4) + ')');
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
  }

  function onScroll() {
    if (!scrollRaf) scrollRaf = requestAnimationFrame(onScrollFrame);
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
          io.unobserve(entries[j].target);
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.01 }
    );

    for (var k = 0; k < nodes.length; k++) io.observe(nodes[k]);
  }

  /* -------------------------------------------------------------- controls */

  var muted = false;

  function bindControls() {
    doc.addEventListener('click', function (e) {
      var t = e.target;

      var play = t.closest('[data-play]');
      if (play) {
        var p1 = playerOf(play);
        if (p1) p1.toggle();
        return;
      }

      /* clicking anywhere on the poster or paused overlay starts playback */
      var overlay = t.closest('[data-poster], [data-center]');
      if (overlay) {
        var p5 = playerOf(overlay);
        if (p5 && !p5.playing) p5.play();
        return;
      }

      var replay = t.closest('[data-replay]');
      if (replay) {
        var p2 = playerOf(replay);
        if (p2) {
          p2.seek(0);
          p2.play();
        }
        return;
      }

      var next = t.closest('[data-next]');
      if (next) {
        var targetEl = doc.querySelector(next.getAttribute('data-next'));
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
          var p3 = playerOf(targetEl);
          if (p3) {
            setTimeout(function () {
              p3.seek(0);
              p3.play();
            }, reduceMotion ? 50 : 700);
          }
        }
        return;
      }

      var mute = t.closest('[data-mute]');
      if (mute) {
        muted = !muted;
        root.classList.toggle('muted', muted);
        music.setMuted(muted);
        return;
      }

      var watch = t.closest('[data-watch]');
      if (watch) {
        openModal(watch.getAttribute('data-watch'));
        return;
      }

      if (t.closest('[data-modal-close]')) {
        closeModal();
        return;
      }

      /* bare click on a playing pane pauses it, like a video element */
      var pane = t.closest('.player__pane');
      if (pane && !t.closest('a, button, .player__bar, .endcard')) {
        var p4 = playerOf(pane);
        if (p4 && p4.playing) p4.pause();
      }
    });

    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeModal();
    });

    doc.addEventListener('visibilitychange', function () {
      if (doc.hidden) {
        for (var i = 0; i < players.length; i++) {
          if (players[i].playing) players[i].pause();
        }
      }
    });
  }

  /* players that scroll offscreen pause themselves */
  function bindOffscreenPause() {
    if (!('IntersectionObserver' in window)) return;
    var io = new IntersectionObserver(
      function (entries) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) continue;
          var p = playerOf(entries[i].target);
          if (p && p.playing) p.pause();
        }
      },
      { threshold: 0.12 }
    );
    for (var i = 0; i < players.length; i++) {
      if (modalEl && modalEl.contains(players[i].rootEl)) continue;
      io.observe(players[i].rootEl);
    }
  }

  /* ------------------------------------------------------------- lifecycle */

  var resizeTimer = 0;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      measure();
      onScroll();
      for (var i = 0; i < players.length; i++) players[i].paint(players[i].P);
    }, 140);
  }

  function init() {
    var nodes = doc.querySelectorAll('[data-player]');
    for (var i = 0; i < nodes.length; i++) players.push(new Player(nodes[i]));
    for (var j = 0; j < players.length; j++) bindScrub(players[j]);

    buildChapters();
    bindControls();
    bindOffscreenPause();
    initReveals();
    measure();
    onScrollFrame();

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('orientationchange', onResize, { passive: true });

    if (doc.fonts && doc.fonts.ready) {
      doc.fonts.ready.then(function () {
        measure();
        onScroll();
      });
    }
    window.addEventListener('load', function () {
      measure();
      onScroll();
    });

    /* tiny hook for automated checks */
    window.__clear = { players: players, openModal: openModal, closeModal: closeModal };
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
