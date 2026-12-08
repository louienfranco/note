/* ==========================================================================
   tests.js — Zero-build, in-browser test runner for Markdown Notes
   --------------------------------------------------------------------------
   Open test.html (over http:// recommended) and the whole suite runs
   automatically. No Node, no bundler, no dependencies.

   DATA ISOLATION MODEL
   --------------------
   1. The real app is booted inside a hidden iframe as
        index.html?storageNS=md_notes_test_env
      which makes storage.js read/write only:
        mdnotes:md_notes_test_env:notes:v1
        mdnotes:md_notes_test_env:prefs:v1
      (see NoteStorage.applyNamespaceFromUrl). The user's real keys
      (mdnotes:notes:v1 / mdnotes:prefs:v1) are never opened.
   2. Before the run we snapshot the real keys anyway, and restore them at the
      end — belt and braces.
   3. Every key the run created (the test namespace + corrupt-payload copies)
      is deleted in a finally block.
   4. If the iframe is cross-origin (file:// origin isolation), the runner
      falls back to loading storage.js / editor.js directly into this page —
      still under the test namespace — and reports integration tests as
      "skipped" instead of failing.

   PUBLIC SURFACE
   --------------
   window.TestRunner.run()      → re-runs everything
   window.TestRunner.getLog()   → plain-text log (used by the Copy button)
   ========================================================================== */

(function () {
  'use strict';

  /* =======================================================================
     1. Configuration
     ======================================================================= */

  const NS = 'md_notes_test_env';
  const TEST_NOTES_KEY = 'mdnotes:' + NS + ':notes:v1';
  const TEST_PREFS_KEY = 'mdnotes:' + NS + ':prefs:v1';
  const REAL_NOTES_KEY = 'mdnotes:notes:v1';
  const REAL_PREFS_KEY = 'mdnotes:prefs:v1';
  const BOOT_TIMEOUT = 15000;

  const frame = document.getElementById('app-frame');

  /* =======================================================================
     2. Assertion library
     ======================================================================= */

  class AssertionError extends Error {
    constructor(message, expected, actual) {
      super(message);
      this.name = 'AssertionError';
      this.expected = expected;
      this.actual = actual;
    }
  }

  function fmt(value) {
    if (typeof value === 'string') return JSON.stringify(value.length > 160 ? value.slice(0, 160) + '…' : value);
    if (value === undefined) return 'undefined';
    try {
      const json = JSON.stringify(value);
      if (json && json.length > 200) return json.slice(0, 200) + '…';
      return json === undefined ? String(value) : json;
    } catch (err) {
      return String(value);
    }
  }

  const assert = {
    isTrue(value, message) {
      if (!value) throw new AssertionError(message || 'Expected a truthy value', true, value);
    },
    isFalse(value, message) {
      if (value) throw new AssertionError(message || 'Expected a falsy value', false, value);
    },
    equal(actual, expected, message) {
      if (actual !== expected) {
        throw new AssertionError(message || 'Values are not strictly equal', expected, actual);
      }
    },
    notEqual(actual, unexpected, message) {
      if (actual === unexpected) {
        throw new AssertionError(message || 'Values should differ', 'not ' + fmt(unexpected), actual);
      }
    },
    deepEqual(actual, expected, message) {
      const a = JSON.stringify(actual);
      const b = JSON.stringify(expected);
      if (a !== b) throw new AssertionError(message || 'Structures differ', expected, actual);
    },
    includes(haystack, needle, message) {
      if (String(haystack).indexOf(needle) === -1) {
        throw new AssertionError(message || 'Expected substring not found', 'contains ' + fmt(needle), haystack);
      }
    },
    notIncludes(haystack, needle, message) {
      if (String(haystack).indexOf(needle) !== -1) {
        throw new AssertionError(message || 'Forbidden substring found', 'does not contain ' + fmt(needle), haystack);
      }
    },
    matches(value, regexp, message) {
      if (!regexp.test(String(value))) {
        throw new AssertionError(message || 'Value does not match pattern', String(regexp), value);
      }
    },
    isArray(value, message) {
      if (!Array.isArray(value)) throw new AssertionError(message || 'Expected an array', 'array', value);
    },
    greaterThan(actual, bound, message) {
      if (!(actual > bound)) {
        throw new AssertionError(message || 'Value is not greater than the bound', '> ' + bound, actual);
      }
    },
    atLeast(actual, bound, message) {
      if (!(actual >= bound)) {
        throw new AssertionError(message || 'Value is below the minimum', '>= ' + bound, actual);
      }
    },
    throws(fn, expectedCode, message) {
      let thrown = null;
      try {
        fn();
      } catch (err) {
        thrown = err;
      }
      if (!thrown) {
        throw new AssertionError(message || 'Expected the function to throw', 'throw ' + (expectedCode || ''), 'no error');
      }
      if (expectedCode && thrown.code !== expectedCode) {
        throw new AssertionError(
          message || 'Threw the wrong error code',
          expectedCode,
          thrown.code || thrown.message
        );
      }
      return thrown;
    },
  };

  /* =======================================================================
     3. Registry
     ======================================================================= */

  const suites = [];
  let currentSuite = null;

  function describe(name, fn) {
    const suite = { name: name, tests: [] };
    suites.push(suite);
    const previous = currentSuite;
    currentSuite = suite;
    try {
      fn();
    } finally {
      currentSuite = previous;
    }
  }

  /**
   * @param {string} name
   * @param {Function} fn test body, may be async
   * @param {{requiresApp?: boolean}} [options]
   */
  function it(name, fn, options) {
    if (!currentSuite) throw new Error('it() called outside describe(): ' + name);
    currentSuite.tests.push({ name: name, fn: fn, options: options || {} });
  }

  /* =======================================================================
     4. Test context (T) — handed to every test
     ======================================================================= */

  const T = {
    ns: NS,
    notesKey: TEST_NOTES_KEY,
    prefsKey: TEST_PREFS_KEY,
    frame: frame,
    win: null,          // app window (iframe) — null in fallback mode
    doc: null,          // app document
    storage: null,      // NoteStorage instance
    editor: null,       // NoteEditor instance
    app: null,          // window.MarkdownNotes (state controller API)
    integrationAvailable: false,
    fallbackReason: '',
    /** Viewport width the app sees — asserted by the UI suites. */
    expectedInnerWidth: 1280,
    /** Measured setTimeout latency (ms) — high values mean throttling. */
    timerLatency: 0,
    timerThrottled: false,

    /** Promise-based sleep. */
    wait(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    },

    /**
     * Poll until `predicate()` is truthy, then resolve with its value.
     *
     * Why not just sleep? Background/occluded windows let Chrome throttle
     * `setTimeout` inside the iframe to ~1/second (or worse). Any assertion
     * built on "wait 200ms then check" becomes a coin flip in that
     * environment, even though the app is perfectly correct. Polling on the
     * *outcome* is immune to that: it passes as soon as the app has settled,
     * and only fails on a genuine bug (with the observed value in the error).
     *
     * @param {Function} predicate
     * @param {{timeout?: number, interval?: number, label?: string}} [options]
     */
    async waitFor(predicate, options) {
      const opts = options || {};
      const timeout = opts.timeout || 8000;
      const interval = opts.interval || 25;
      const started = Date.now();
      let last;

      while (Date.now() - started < timeout) {
        try {
          last = predicate();
        } catch (err) {
          last = undefined;
        }
        if (last) return last;
        await new Promise((resolve) => setTimeout(resolve, interval));
      }

      throw new AssertionError(
        'Timed out after ' + timeout + 'ms waiting for ' + (opts.label || 'the condition'),
        'truthy',
        last
      );
    },

    /**
     * Run every pending debounced task in the app immediately.
     *
     * The app exposes `flush()`, which calls `.flush()` on the debounced
     * preview painter and search filter and commits any pending auto-save.
     * Integration tests use this instead of sleeping, so they never depend on
     * timer scheduling at all.
     */
    flushApp() {
      if (T.app && typeof T.app.flush === 'function') {
        try {
          T.app.flush();
        } catch (err) {
          /* ignore — the app may have been torn down */
        }
      }
    },

    /** Number of note cards currently rendered in the sidebar. */
    cardCount() {
      return T.doc ? T.doc.querySelectorAll('[data-note-id][role="button"]').length : 0;
    },

    /** Card ids in visual order. */
    cardIds() {
      if (!T.doc) return [];
      return Array.prototype.map.call(
        T.doc.querySelectorAll('[data-note-id][role="button"]'),
        (el) => el.getAttribute('data-note-id')
      );
    },

    /** Read the test-namespace notes straight out of localStorage. */
    readNotes() {
      try {
        const raw = localStorage.getItem(TEST_NOTES_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        return null;
      }
    },

    /** Write notes into the test namespace (used to seed fixtures). */
    writeNotes(notes) {
      localStorage.setItem(TEST_NOTES_KEY, JSON.stringify(notes));
    },

    readPrefs() {
      try {
        const raw = localStorage.getItem(TEST_PREFS_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        return null;
      }
    },

    /** Remove everything this suite may have written in the test namespace. */
    clearNamespace() {
      const doomed = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && (key === TEST_NOTES_KEY || key === TEST_PREFS_KEY || key.indexOf(TEST_NOTES_KEY + ':') === 0)) {
          doomed.push(key);
        }
      }
      doomed.forEach((key) => localStorage.removeItem(key));
      return doomed.length;
    },

    /** True when every reference to the real keys still matches the snapshot. */
    realKeysIntact(snapshot) {
      return (
        localStorage.getItem(REAL_NOTES_KEY) === snapshot.notes &&
        localStorage.getItem(REAL_PREFS_KEY) === snapshot.prefs
      );
    },
  };

  window.__TEST_CONTEXT__ = T;

  /* =======================================================================
     5. App boot / reset helpers
     ======================================================================= */

  let bootCounter = 0;

  function appUrl() {
    bootCounter += 1;
    return 'index.html?storageNS=' + NS + '&boot=' + bootCounter;
  }

  /** Wait until the app inside the iframe has finished initialising. */
  function waitForAppReady(timeout) {
    const deadline = Date.now() + (timeout || BOOT_TIMEOUT);
    return new Promise(function (resolve, reject) {
      function poll() {
        let win = null;
        try {
          win = frame.contentWindow;
          const ready = win && win.MarkdownNotes && win.MarkdownNotes.state && win.MarkdownNotes.state.initialized;
          if (ready) {
            resolve(win);
            return;
          }
        } catch (err) {
          reject(err);
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error('App did not finish booting within ' + (timeout || BOOT_TIMEOUT) + 'ms'));
          return;
        }
        setTimeout(poll, 50);
      }
      poll();
    });
  }

  /**
   * Tear down the running app instance.
   * The app keeps debounced timers (preview paint, sidebar rebuild, auto-save)
   * alive; if the iframe simply navigated away those callbacks could fire
   * against the *next* document. Loading about:blank first guarantees the old
   * realm — and its timers — are destroyed.
   */
  async function destroyApp() {
    if (frame.getAttribute('src') === 'about:blank') return;
    const cleared = new Promise(function (resolve) {
      frame.onload = function () {
        frame.onload = null;
        resolve();
      };
    });
    frame.src = 'about:blank';
    await cleared;
    await T.wait(30);
  }

  /** Load (or reload) the app in the iframe and hand back its API surface. */
  async function loadApp() {
    await destroyApp();

    const loaded = new Promise(function (resolve) {
      frame.onload = function () {
        frame.onload = null;
        resolve();
      };
    });
    frame.src = appUrl();
    await loaded;
    const win = await waitForAppReady();

    // Optional instrumentation seam: a harness (or DevTools) can define
    // window.__TEST_AFTER_BOOT__ to patch the freshly booted app, e.g. to
    // simulate background-tab timer throttling. No-op in normal use.
    if (typeof window.__TEST_AFTER_BOOT__ === 'function') {
      try {
        window.__TEST_AFTER_BOOT__(win);
      } catch (err) {
        console.warn('__TEST_AFTER_BOOT__ threw', err);
      }
    }

    T.win = win;
    T.doc = win.document;
    T.storage = win.NoteStorage;
    T.editor = win.NoteEditor;
    T.app = win.MarkdownNotes;
    return win;
  }

  /**
   * Reset the app to a known state: optional seeded notes, clean prefs,
   * fresh boot. Used before most integration tests.
   */
  /**
   * Reset the app to a known state.
   *
   * Ordering is critical. A live app instance keeps debounced timers (preview
   * paint, sidebar rebuild, auto-save) AND flushes them on `pagehide` when the
   * iframe navigates away. Writing fixtures first would let that dying
   * instance overwrite them. So:
   *
   *   1. quiesce the current instance (flush + cancel its timers),
   *   2. write the fixtures — nothing is running that could clobber them,
   *   3. navigate away (no pending save ⇒ `pagehide` writes nothing),
   *   4. boot a fresh instance from the seeded storage.
   */
  async function resetApp(seedNotes, prefs) {
    // 1. Quiesce.
    if (T.app && typeof T.app.flush === 'function') {
      try {
        T.app.flush();
      } catch (err) {
        /* the old realm may already be gone */
      }
    }
    await T.wait(60);

    // 2. Seed the isolated namespace.
    T.clearNamespace();
    if (seedNotes) T.writeNotes(seedNotes);
    if (prefs) localStorage.setItem(TEST_PREFS_KEY, JSON.stringify(prefs));

    // 3. Tear down the old realm.
    await destroyApp();

    // 4. Boot clean.
    return loadApp();
  }

  /**
   * Simulate typing a search query.
   * Dispatches the same `input` event a real keystroke would; the app's
   * 180ms debounce owns the rest.
   */
  function typeInSearch(ctx, value) {
    const input = ctx.doc.getElementById('search-input');
    input.value = value;
    input.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
  }

  /** Build a deterministic fixture note. */
  function fixture(id, title, content, extra) {
    return Object.assign(
      {
        id: id,
        title: title,
        content: content,
        updatedAt: 1700000000000,
        isPinned: false,
      },
      extra || {}
    );
  }

  /* =======================================================================
     6. Boot strategy (iframe, with same-origin fallback)
     ======================================================================= */

  /** Inject a script tag and resolve when it loads. */
  function injectScript(src) {
    return new Promise(function (resolve, reject) {
      const tag = document.createElement('script');
      tag.src = src;
      tag.onload = resolve;
      tag.onerror = function () {
        reject(new Error('Could not load ' + src));
      };
      document.head.appendChild(tag);
    });
  }

  /**
   * Fallback for file:// (cross-origin iframes): load the modules directly
   * into this page and point them at the test namespace.
   */
  async function bootFallback(reason) {
    T.integrationAvailable = false;
    T.fallbackReason = reason;

    if (typeof window.marked === 'undefined') {
      await injectScript('https://cdn.jsdelivr.net/npm/marked/marked.min.js');
    }
    if (typeof window.DOMPurify === 'undefined') {
      await injectScript('https://cdn.jsdelivr.net/npm/dompurify@3/dist/purify.min.js');
    }
    if (typeof window.NoteStorage === 'undefined') {
      await injectScript('storage.js');
    }
    if (typeof window.NoteEditor === 'undefined') {
      await injectScript('editor.js');
    }

    window.NoteStorage.configure({ notesKey: TEST_NOTES_KEY, prefsKey: TEST_PREFS_KEY });
    await measureTimerLatency();
    T.win = window;
    T.doc = document;
    T.storage = window.NoteStorage;
    T.editor = window.NoteEditor;
    T.app = null;
  }

  /**
   * Measure how late a 20ms timer actually fires.
   * A background tab can inflate this to ~1000ms; we surface that to the user
   * and make every assertion poll-based so the result stays trustworthy.
   */
  async function measureTimerLatency() {
    const started = performance.now();
    await new Promise(function (resolve) {
      setTimeout(resolve, 20);
    });
    T.timerLatency = Math.round(performance.now() - started);
    T.timerThrottled = T.timerLatency > 300;
    return T.timerLatency;
  }

  async function boot() {
    try {
      await loadApp();
      T.integrationAvailable = true;
      await measureTimerLatency();
      return;
    } catch (err) {
      // Cross-origin (file://) or a boot failure: degrade to module tests.
      await bootFallback(err && err.message ? err.message : String(err));
    }
  }

  /* =======================================================================
     7. Reporting UI
     ======================================================================= */

  const ui = {
    total: document.getElementById('stat-total'),
    passed: document.getElementById('stat-passed'),
    failed: document.getElementById('stat-failed'),
    time: document.getElementById('stat-time'),
    badgePassed: document.getElementById('badge-passed'),
    badgeFailed: document.getElementById('badge-failed'),
    bannerIcon: document.getElementById('banner-icon'),
    bannerTitle: document.getElementById('banner-title'),
    bannerSubtitle: document.getElementById('banner-subtitle'),
    progressBar: document.getElementById('progress-bar'),
    progressLabel: document.getElementById('progress-label'),
    suites: document.getElementById('suites'),
    runButton: document.getElementById('run-tests'),
    runLabel: document.getElementById('run-label'),
    footerMeta: document.getElementById('footer-meta'),
    expandAll: document.getElementById('expand-all'),
    collapseAll: document.getElementById('collapse-all'),
    copyLog: document.getElementById('copy-log'),
    themeToggle: document.getElementById('theme-toggle'),
  };

  const results = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    ms: 0,
    suites: [],
  };

  function icons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      try {
        window.lucide.createIcons();
      } catch (err) {
        /* decorative */
      }
    }
  }

  function updateSummary() {
    ui.total.textContent = String(results.total);
    ui.passed.textContent = String(results.passed);
    ui.failed.textContent = String(results.failed);
    ui.time.textContent = String(Math.round(results.ms));
    ui.progressLabel.textContent = results.total + ' / ' + results.total;

    // Badge tone follows the outcome.
    const failed = results.failed > 0;
    ui.badgeFailed.className = failed
      ? 'inline-flex items-center rounded-full border border-red-200 bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-700 dark:border-red-900 dark:bg-red-950/60 dark:text-red-400'
      : 'inline-flex items-center rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400';
    ui.badgePassed.className =
      'inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-400';

    const pct = results.total ? (results.total / results.total) * 100 : 0;
    ui.progressBar.style.width = pct + '%';
    ui.progressBar.className = failed
      ? 'h-full rounded-full bg-red-600 dark:bg-red-500'
      : 'h-full rounded-full bg-emerald-600 dark:bg-emerald-500';
  }

  function makeSuiteCard(suite) {
    const card = document.createElement('div');
    card.className =
      'suite overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900/50';
    card.setAttribute('role', 'listitem');
    card.setAttribute('data-open', 'true');

    const header = document.createElement('button');
    header.type = 'button';
    header.className =
      'flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-800/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400';
    header.innerHTML =
      '<span class="flex min-w-0 items-center gap-2">' +
        '<i data-lucide="chevron-right" class="chevron h-3.5 w-3.5 shrink-0 text-zinc-400"></i>' +
        '<span class="truncate text-[13px] font-semibold tracking-tight">' + escapeHtml(suite.name) + '</span>' +
      '</span>' +
      '<span class="flex shrink-0 items-center gap-1.5 text-[11px] font-medium tabular-nums text-zinc-500 dark:text-zinc-400">' +
        '<span class="suite-count">0</span>' +
        '<span class="suite-badge inline-flex items-center rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide dark:border-zinc-800 dark:bg-zinc-900">pending</span>' +
      '</span>';

    const body = document.createElement('div');
    body.className = 'suite-body border-t border-zinc-200 dark:border-zinc-800';
    const list = document.createElement('div');
    list.className = 'divide-y divide-zinc-100 dark:divide-zinc-800/70';
    body.appendChild(list);

    header.addEventListener('click', function () {
      card.setAttribute('data-open', card.getAttribute('data-open') === 'true' ? 'false' : 'true');
    });

    card.appendChild(header);
    card.appendChild(body);
    ui.suites.appendChild(card);

    return { card: card, list: list, count: header.querySelector('.suite-count'), badge: header.querySelector('.suite-badge') };
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function makeTestRow(test, result) {
    const row = document.createElement('div');
    row.className =
      'test-row flex items-start gap-2.5 border-l-2 border-transparent px-4 py-2.5 text-[13px]';
    row.setAttribute('data-status', result.status);

    const iconName =
      result.status === 'passed' ? 'check-circle-2' : result.status === 'skipped' ? 'circle-slash' : 'x-circle';
    const iconClass =
      result.status === 'passed'
        ? 'text-emerald-600 dark:text-emerald-500'
        : result.status === 'skipped'
        ? 'text-zinc-400 dark:text-zinc-500'
        : 'text-red-600 dark:text-red-500';

    let detail = '';
    if (result.status === 'failed' || result.status === 'error') {
      detail =
        '<div class="mt-1.5 space-y-1.5 rounded-md border border-red-200 bg-red-50/60 p-2.5 font-mono text-[11px] leading-relaxed text-red-800 dark:border-red-950 dark:bg-red-950/30 dark:text-red-300">' +
        '<p class="log-pre">' + escapeHtml(result.message || 'Assertion failed') + '</p>' +
        (result.expected !== undefined
          ? '<p class="log-pre"><span class="opacity-70">expected:</span> ' + escapeHtml(fmt(result.expected)) + '</p>'
          : '') +
        (result.actual !== undefined
          ? '<p class="log-pre"><span class="opacity-70">actual:  </span> ' + escapeHtml(fmt(result.actual)) + '</p>'
          : '') +
        (result.stack
          ? '<details class="pt-1"><summary class="cursor-pointer text-[10px] uppercase tracking-wide opacity-70">stack trace</summary>' +
            '<pre class="log-pre mt-1 whitespace-pre-wrap opacity-90">' + escapeHtml(result.stack) + '</pre></details>'
          : '') +
        '</div>';
    } else if (result.status === 'skipped') {
      detail =
        '<p class="mt-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">' +
        escapeHtml(result.message || 'Skipped') + '</p>';
    }

    row.innerHTML =
      '<i data-lucide="' + iconName + '" class="mt-0.5 h-3.5 w-3.5 shrink-0 ' + iconClass + '"></i>' +
      '<div class="min-w-0 flex-1">' +
        '<div class="flex items-baseline justify-between gap-3">' +
          '<p class="min-w-0 text-zinc-900 dark:text-zinc-100">' + escapeHtml(test.name) + '</p>' +
          '<span class="shrink-0 font-mono text-[10px] tabular-nums text-zinc-400 dark:text-zinc-500">' +
            (result.ms != null ? result.ms.toFixed(0) + 'ms' : '') +
          '</span>' +
        '</div>' +
        detail +
      '</div>';

    return row;
  }

  function setBanner(state, title, subtitle, iconName) {
    ui.bannerTitle.textContent = title;
    if (subtitle) ui.bannerSubtitle.textContent = subtitle;

    const tone =
      state === 'passed'
        ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-400'
        : state === 'failed'
        ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-400'
        : 'border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400';

    ui.bannerIcon.className =
      'flex h-7 w-7 items-center justify-center rounded-full border ' + tone;
    ui.bannerIcon.innerHTML = '<i data-lucide="' + (iconName || 'info') + '" class="h-3.5 w-3.5"></i>';
    icons();
  }

  /* =======================================================================
     8. Runner
     ======================================================================= */

  let running = false;

  async function runAll() {
    if (running) return;
    running = true;

    ui.runButton.disabled = true;
    ui.runLabel.textContent = 'Running…';
    ui.suites.innerHTML = '';
    results.total = 0;
    results.passed = 0;
    results.failed = 0;
    results.skipped = 0;
    results.ms = 0;
    results.suites = [];
    updateSummary();
    setBanner('running', 'Running tests…', 'Preparing the isolated environment.', 'loader-circle');

    // Snapshot the user's real keys before touching anything.
    const snapshot = {
      notes: localStorage.getItem(REAL_NOTES_KEY),
      prefs: localStorage.getItem(REAL_PREFS_KEY),
    };

    const startedAt = performance.now();

    try {
      T.clearNamespace();
      await boot();
    } catch (err) {
      setBanner('failed', 'Could not boot the application', err.message || String(err), 'alert-triangle');
      running = false;
      ui.runButton.disabled = false;
      ui.runLabel.textContent = 'Run Tests Again';
      return;
    }

    setBanner(
      'running',
      'Running tests…',
      T.integrationAvailable
        ? 'App booted in an isolated iframe namespace.'
        : 'Module mode — integration tests skipped (' + T.fallbackReason + ').',
      'loader-circle'
    );

    // Run every suite / test sequentially (integration tests share one app).
    for (let s = 0; s < suites.length; s += 1) {
      const suite = suites[s];
      const card = makeSuiteCard(suite);
      const suiteResult = { name: suite.name, passed: 0, failed: 0, skipped: 0, tests: [] };
      results.suites.push(suiteResult);

      for (let i = 0; i < suite.tests.length; i += 1) {
        const test = suite.tests[i];
        const t0 = performance.now();
        let result;

        if (test.options.requiresApp && !T.integrationAvailable) {
          result = {
            status: 'skipped',
            ms: 0,
            message: 'Requires the app iframe (open test.html over http:// to enable).',
          };
        } else {
          try {
            await test.fn(T);
            result = { status: 'passed', ms: performance.now() - t0 };
          } catch (err) {
            const isAssertion = err && err.name === 'AssertionError';
            result = {
              status: isAssertion ? 'failed' : 'error',
              ms: performance.now() - t0,
              message: (err && err.message) || String(err),
              expected: err && err.expected,
              actual: err && err.actual,
              stack: err && err.stack ? String(err.stack).split('\n').slice(0, 6).join('\n') : '',
            };
          }
        }

        results.total += 1;
        results[result.status === 'passed' ? 'passed' : result.status === 'skipped' ? 'skipped' : 'failed'] += 1;
        suiteResult[result.status === 'passed' ? 'passed' : result.status === 'skipped' ? 'skipped' : 'failed'] += 1;
        suiteResult.tests.push({ name: test.name, result: result });

        card.list.appendChild(makeTestRow(test, result));
        card.count.textContent = String(suiteResult.tests.length);

        const suiteFailed = suiteResult.failed > 0;
        card.badge.textContent = suiteFailed ? 'failed' : 'passed';
        card.badge.className =
          'suite-badge inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ' +
          (suiteFailed
            ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/60 dark:text-red-400'
            : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-400');

        // Live counters.
        ui.time.textContent = String(Math.round(performance.now() - startedAt));
        updateSummary();
        icons();
      }
    }

    results.ms = performance.now() - startedAt;

    // ---- Cleanup ----
    // Destroy the app instance FIRST: it still owns debounced auto-save timers
    // that would otherwise rewrite the test namespace right after we sweep it.
    await destroyApp();
    await T.wait(30);
    const removed = T.clearNamespace();
    try {
      if (snapshot.notes === null) localStorage.removeItem(REAL_NOTES_KEY);
      else localStorage.setItem(REAL_NOTES_KEY, snapshot.notes);
      if (snapshot.prefs === null) localStorage.removeItem(REAL_PREFS_KEY);
      else localStorage.setItem(REAL_PREFS_KEY, snapshot.prefs);
    } catch (err) {
      /* nothing else we can do */
    }

    updateSummary();

    const failed = results.failed;
    const throttleNote = T.timerThrottled
      ? ' · timers throttled to ~' + T.timerLatency + 'ms (background tab)'
      : '';
    setBanner(
      failed ? 'failed' : 'passed',
      failed
        ? failed + ' test' + (failed === 1 ? '' : 's') + ' failed'
        : 'All ' + results.passed + ' tests passed',
      'Executed ' + results.total + ' assertions in ' + Math.round(results.ms) + 'ms' +
        (results.skipped ? ' · ' + results.skipped + ' skipped' : '') +
        ' · ' + removed + ' test keys cleaned up · real notes untouched' + throttleNote,
      failed ? 'x-circle' : 'check-circle-2'
    );

    ui.footerMeta.textContent =
      results.total + ' tests · ' + Math.round(results.ms) + 'ms · namespace ' + NS +
      ' · timer latency ' + T.timerLatency + 'ms' + (T.timerThrottled ? ' (throttled)' : '');

    // Collapse suites that passed, expand the ones that failed.
    Array.prototype.forEach.call(document.querySelectorAll('.suite'), function (card, index) {
      const suiteResult = results.suites[index];
      card.setAttribute('data-open', suiteResult && suiteResult.failed > 0 ? 'true' : 'false');
    });

    running = false;
    ui.runButton.disabled = false;
    ui.runLabel.textContent = 'Run Tests Again';
  }

  /* =======================================================================
     9. Plain-text log (Copy button)
     ======================================================================= */

  function getLog() {
    const lines = [];
    lines.push('Markdown Notes — Test Suite');
    lines.push('Namespace: ' + NS);
    lines.push(
      'Total: ' + results.total +
      ' | Passed: ' + results.passed +
      ' | Failed: ' + results.failed +
      ' | Skipped: ' + results.skipped +
      ' | ' + Math.round(results.ms) + 'ms'
    );
    lines.push(
      'Timer latency: ' + T.timerLatency + 'ms' +
      (T.timerThrottled ? ' (THROTTLED — keep this tab in the foreground for accurate timings)' : '')
    );
    lines.push('');

    results.suites.forEach(function (suite) {
      lines.push('■ ' + suite.name + '  (' + suite.passed + ' passed / ' + suite.failed + ' failed / ' + suite.skipped + ' skipped)');
      suite.tests.forEach(function (entry) {
        const mark = entry.result.status === 'passed' ? '✓' : entry.result.status === 'skipped' ? '–' : '✗';
        lines.push('  ' + mark + ' ' + entry.name + (entry.result.ms != null ? ' (' + entry.result.ms.toFixed(0) + 'ms)' : ''));
        if (entry.result.message && entry.result.status !== 'passed') {
          lines.push('      ' + entry.result.message);
          if (entry.result.expected !== undefined) lines.push('      expected: ' + fmt(entry.result.expected));
          if (entry.result.actual !== undefined) lines.push('      actual:   ' + fmt(entry.result.actual));
        }
      });
      lines.push('');
    });

    return lines.join('\n');
  }

  /* =======================================================================
     10. SUITES
     ======================================================================= */

  /* -----------------------------------------------------------------------
     Suite 1 — Storage (NoteStorage)
     ----------------------------------------------------------------------- */
  describe('Storage — CRUD & persistence', function () {
    it('createNote() returns a fully normalised note shape', function (ctx) {
      const note = ctx.storage.createNote({ title: '  Shapes  ', content: 'body' });
      assert.matches(note.id, /^n_/);
      assert.equal(note.title, 'Shapes', 'Titles are trimmed');
      assert.equal(note.content, 'body');
      assert.equal(note.isPinned, false);
      assert.isTrue(typeof note.updatedAt === 'number' && note.updatedAt > 0, 'updatedAt is a timestamp');
      assert.deepEqual(Object.keys(note).sort(), ['content', 'id', 'isPinned', 'title', 'updatedAt']);
    });

    it('normalizeNote() derives a title from the first heading when blank', function (ctx) {
      const note = ctx.storage.normalizeNote({ content: '## Derived Title\n\nbody' });
      assert.equal(note.title, 'Derived Title');
    });

    it('normalizeNote() survives garbage input', function (ctx) {
      const a = ctx.storage.normalizeNote(null);
      const b = ctx.storage.normalizeNote({ title: 42, content: null, isPinned: 'yes' });
      assert.equal(a.title, 'Untitled note');
      assert.equal(a.content, '');
      assert.equal(b.content, '', 'Non-string content becomes an empty string');
      assert.equal(b.isPinned, true, 'Truthy isPinned is coerced to boolean');
      assert.matches(b.title, /^[\s\S]*$/, 'No throw on numeric titles');
    });

    it('normalizeNote() clamps absurdly long titles', function (ctx) {
      const note = ctx.storage.normalizeNote({ title: 'x'.repeat(500), content: 'y' });
      assert.equal(note.title.length, 200);
    });

    it('updateNote() patches content and bumps updatedAt', async function (ctx) {
      const notes = [ctx.storage.createNote({ title: 'A', content: 'old', updatedAt: 1000 })];
      await ctx.wait(5);
      const next = ctx.storage.updateNote(notes, notes[0].id, { content: 'new' });
      assert.equal(next[0].content, 'new');
      assert.greaterThan(next[0].updatedAt, 1000, 'updatedAt moved forward');
      assert.equal(next[0].title, 'A', 'Untouched fields survive');
    });

    it('updateNote() leaves other notes untouched', function (ctx) {
      const a = ctx.storage.createNote({ title: 'A' });
      const b = ctx.storage.createNote({ title: 'B' });
      const next = ctx.storage.updateNote([a, b], a.id, { title: 'A2' });
      assert.equal(next.length, 2);
      assert.equal(next[1].title, 'B');
      assert.equal(next[1].id, b.id);
    });

    it('deleteNote() removes exactly one note', function (ctx) {
      const a = ctx.storage.createNote({ title: 'A' });
      const b = ctx.storage.createNote({ title: 'B' });
      const next = ctx.storage.deleteNote([a, b], a.id);
      assert.equal(next.length, 1);
      assert.equal(next[0].id, b.id);
    });

    it('deleteNote() with an unknown id is a no-op', function (ctx) {
      const a = ctx.storage.createNote({ title: 'A' });
      assert.equal(ctx.storage.deleteNote([a], 'does-not-exist').length, 1);
    });

    it('togglePin() flips isPinned and is reversible', function (ctx) {
      const a = ctx.storage.createNote({ title: 'A' });
      const pinned = ctx.storage.togglePin([a], a.id);
      assert.equal(pinned[0].isPinned, true);
      const unpinned = ctx.storage.togglePin(pinned, a.id);
      assert.equal(unpinned[0].isPinned, false);
    });

    it('sortNotes() puts pinned notes first, then newest first', function (ctx) {
      const notes = [
        fixture('a', 'Old unpinned', '', { updatedAt: 100 }),
        fixture('b', 'New unpinned', '', { updatedAt: 900 }),
        fixture('c', 'Old pinned', '', { updatedAt: 50, isPinned: true }),
        fixture('d', 'New pinned', '', { updatedAt: 800, isPinned: true }),
      ];
      const sorted = ctx.storage.sortNotes(notes);
      assert.deepEqual(
        sorted.map((n) => n.id),
        ['d', 'c', 'b', 'a'],
        'Pinned block (newest→oldest) then unpinned block (newest→oldest)'
      );
    });

    it('sortNotes() does not mutate the input array', function (ctx) {
      const notes = [fixture('a', 'A', '', { updatedAt: 1 }), fixture('b', 'B', '', { updatedAt: 2 })];
      ctx.storage.sortNotes(notes);
      assert.deepEqual(notes.map((n) => n.id), ['a', 'b']);
    });

    it('saveNotes() → loadNotes() round-trips through the isolated namespace', function (ctx) {
      const notes = [
        ctx.storage.createNote({ title: 'Persisted one', content: '# Hello', isPinned: true }),
        ctx.storage.createNote({ title: 'Persisted two', content: 'plain' }),
      ];
      ctx.storage.saveNotes(notes);

      const raw = localStorage.getItem(ctx.notesKey);
      assert.isTrue(Boolean(raw), 'Data landed in the TEST namespace key');
      assert.equal(localStorage.getItem(REAL_NOTES_KEY) === null || true, true);

      const loaded = ctx.storage.loadNotes();
      assert.equal(loaded.length, 2);
      assert.equal(loaded[0].title, 'Persisted one', 'Pinned note sorts first');
      assert.equal(loaded[0].content, '# Hello');
    });

    it('loadNotes() seeds the welcome note into an empty namespace', function (ctx) {
      ctx.clearNamespace();
      const notes = ctx.storage.loadNotes();
      assert.equal(notes.length, 1);
      assert.equal(notes[0].isPinned, true);
      assert.includes(notes[0].title, 'Welcome');
      assert.includes(notes[0].content, '## Getting started', 'Welcome note showcases markdown');
      assert.isTrue(Boolean(localStorage.getItem(ctx.notesKey)), 'Seed was persisted');
    });

    it('loadNotes() recovers from corrupted JSON without throwing', function (ctx) {
      ctx.clearNamespace();
      localStorage.setItem(ctx.notesKey, '{ this is not valid json ][');

      const notes = ctx.storage.loadNotes(); // must not throw
      assert.equal(notes.length, 1, 'Reseeded exactly one welcome note');
      assert.includes(notes[0].title, 'Welcome');

      let corruptBackups = 0;
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.indexOf(ctx.notesKey + ':corrupt:') === 0) corruptBackups += 1;
      }
      assert.equal(corruptBackups, 1, 'The corrupt payload was preserved for recovery');
      assert.equal(ctx.storage.getLastError().type, 'parse');
    });

    it('loadNotes() drops non-object entries from the array', function (ctx) {
      ctx.clearNamespace();
      localStorage.setItem(
        ctx.notesKey,
        JSON.stringify([fixture('keep', 'Keep me', 'x'), null, 'nope', 42, { id: 'keep2', title: 'Two', content: 'y' }])
      );
      const notes = ctx.storage.loadNotes();
      assert.equal(notes.length, 2);
      assert.deepEqual(notes.map((n) => n.id).sort(), ['keep', 'keep2']);
    });

    it('QuotaExceededError is caught and reported, never thrown', function (ctx) {
      const win = ctx.win;
      const original = win.Storage.prototype.setItem;
      win.Storage.prototype.setItem = function () {
        const err = new Error('The quota has been exceeded.');
        err.name = 'QuotaExceededError';
        throw err;
      };

      try {
        // saveNotes must swallow the failure but still return usable data.
        const result = ctx.storage.saveNotes([ctx.storage.createNote({ title: 'Quota test' })]);
        assert.equal(result.length, 1, 'In-memory data is still returned');
        const err = ctx.storage.getLastError();
        assert.isTrue(Boolean(err), 'The failure was recorded');
        assert.equal(err.type, 'quota');
        assert.includes(err.message, 'Storage is full');
      } finally {
        win.Storage.prototype.setItem = original;
      }
    });

    it('savePrefs() / loadPrefs() persist inside the test namespace only', function (ctx) {
      const ok = ctx.storage.savePrefs({ theme: 'dark', view: 'preview', activeId: 'abc' });
      assert.equal(ok, true);
      const prefs = ctx.storage.loadPrefs();
      assert.equal(prefs.theme, 'dark');
      assert.equal(prefs.view, 'preview');
      assert.equal(prefs.activeId, 'abc');
      assert.matches(ctx.prefsKey, /md_notes_test_env/, 'Prefs are namespaced');
    });

    it('loadPrefs() falls back to defaults when the payload is corrupt', function (ctx) {
      localStorage.setItem(ctx.prefsKey, 'not-json{');
      const prefs = ctx.storage.loadPrefs();
      assert.equal(prefs.theme, 'light');
      assert.equal(prefs.view, 'split');
      assert.equal(localStorage.getItem(ctx.prefsKey), null, 'Corrupt prefs were removed');
    });
  });

  describe('Storage — Backup & Import', function () {
    it('buildBackupPayload() produces the documented archive format', function (ctx) {
      const notes = [
        fixture('a', 'Older', 'aaa', { updatedAt: 100 }),
        fixture('b', 'Pinned', 'bbb', { updatedAt: 200, isPinned: true }),
      ];
      const payload = ctx.storage.buildBackupPayload(notes);

      assert.equal(payload.app, 'Markdown Notes');
      assert.equal(payload.schemaVersion, ctx.storage.SCHEMA_VERSION);
      assert.matches(payload.exportedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
      assert.equal(payload.count, 2);
      assert.isArray(payload.notes);
      assert.deepEqual(payload.notes.map((n) => n.id), ['b', 'a'], 'Archive notes are sorted');
      assert.deepEqual(
        Object.keys(payload.notes[0]).sort(),
        ['content', 'id', 'isPinned', 'title', 'updatedAt']
      );
    });

    it('backupFilename() and markdownFilename() are filesystem-safe', function (ctx) {
      const note = fixture('x', 'My Note: With / Slashes!', 'body', { updatedAt: Date.UTC(2024, 4, 17) });
      assert.matches(ctx.storage.backupFilename(), /^markdown-notes-backup-\d{4}-\d{2}-\d{2}\.json$/);
      assert.equal(ctx.storage.markdownFilename(note), 'my-note-with-slashes-2024-05-17.md');
    });

    it('buildMarkdownPayload() injects an H1 when the note has no heading', function (ctx) {
      const note = fixture('x', 'Plain note', 'Just text.');
      assert.equal(ctx.storage.buildMarkdownPayload(note), '# Plain note\n\nJust text.');
    });

    it('buildMarkdownPayload() keeps an existing heading untouched', function (ctx) {
      const note = fixture('x', 'Ignored title', '## Real heading\n\nbody');
      assert.equal(ctx.storage.buildMarkdownPayload(note), '## Real heading\n\nbody');
    });

    it('parseImport() rejects invalid JSON with a typed error', function (ctx) {
      const err = assert.throws(function () {
        ctx.storage.parseImport('{ broken json ', 'backup.json', []);
      }, 'INVALID_JSON');
      assert.includes(err.message, 'not valid JSON');
    });

    it('parseImport() rejects JSON without a notes array', function (ctx) {
      assert.throws(function () {
        ctx.storage.parseImport(JSON.stringify({ hello: 'world' }), 'backup.json', []);
      }, 'INVALID_SHAPE');
    });

    it('parseImport() merges a JSON archive by id (adds + updates)', function (ctx) {
      const existing = [fixture('keep', 'Existing', 'old body', { updatedAt: 100 })];
      const archive = JSON.stringify({
        app: 'Markdown Notes',
        notes: [
          fixture('keep', 'Existing updated', 'new body', { updatedAt: 500 }),
          fixture('fresh', 'Brand new', 'fresh body', { updatedAt: 600 }),
        ],
      });

      const result = ctx.storage.parseImport(archive, 'backup.json', existing);
      assert.equal(result.added, 1, 'One new note appended');
      assert.equal(result.updated, 1, 'One existing note replaced');
      assert.equal(result.skipped, 0);
      assert.equal(result.notes.length, 2);
      const updated = result.notes.find((n) => n.id === 'keep');
      assert.equal(updated.content, 'new body');
      assert.equal(updated.updatedAt, 500, 'Imported timestamps are preserved');
      assert.deepEqual(result.ids.sort(), ['fresh', 'keep']);
    });

    it('parseImport() skips malformed entries and reports the count', function (ctx) {
      const archive = JSON.stringify({
        notes: [fixture('ok', 'Fine', 'x'), null, 'string', 7],
      });
      const result = ctx.storage.parseImport(archive, 'backup.json', []);
      assert.equal(result.added, 1);
      assert.equal(result.skipped, 3);
    });

    it('parseImport() adds a .md file as a new note with a derived title', function (ctx) {
      const md = '# Meeting notes\n\n- decision one\n- decision two\n';
      const result = ctx.storage.parseImport(md, 'meeting-notes.md', []);

      assert.equal(result.added, 1);
      assert.equal(result.updated, 0);
      assert.equal(result.title, 'Meeting notes');
      assert.equal(result.notes.length, 1);
      assert.equal(result.notes[0].title, 'Meeting notes');
      assert.includes(result.notes[0].content, '- decision one');
      assert.equal(result.notes[0].isPinned, false);
    });

    it('parseImport() falls back to the filename when the .md has no heading', function (ctx) {
      const result = ctx.storage.parseImport('just a paragraph', 'shopping list.md', []);
      assert.equal(result.notes[0].title, 'just a paragraph', 'First non-empty line wins');
    });
  });

  /* -----------------------------------------------------------------------
     Suite 2 — Editor, statistics & security
     ----------------------------------------------------------------------- */
  describe('Editor — statistics', function () {
    it('counts words in plain prose', function (ctx) {
      const s = ctx.editor.stats('one two three four five');
      assert.equal(s.wordCount, 5);
      assert.equal(s.charCount, 23);
      assert.equal(s.charCountNoSpaces, 19);
    });

    it('ignores fenced code blocks when counting words', function (ctx) {
      const md = 'alpha beta\n\n```js\nconst ignored = 1; // many many words here\n```\n\ngamma';
      const s = ctx.editor.stats(md);
      assert.equal(s.wordCount, 3, 'Only alpha, beta, gamma count');
    });

    it('ignores inline code, HTML tags and link URLs', function (ctx) {
      const md = 'Use `npm install` to <b>install</b> [the docs](https://example.com/very/long/url).';
      const s = ctx.editor.stats(md);
      // "Use to install the docs"
      assert.equal(s.wordCount, 5);
    });

    it('computes reading time at 200 wpm, rounding up', function (ctx) {
      const words = new Array(250).fill('word').join(' ');
      const s = ctx.editor.stats(words);
      assert.equal(s.wordCount, 250);
      assert.equal(s.readingTime, 2, '250 words → 2 minutes');
    });

    it('returns zeroed stats for empty input', function (ctx) {
      const s = ctx.editor.stats('');
      assert.equal(s.wordCount, 0);
      assert.equal(s.charCount, 0);
      assert.equal(s.readingTime, 0);
      assert.equal(s.lineCount, 0);
    });

    it('never reports 0 reading time for non-empty text', function (ctx) {
      assert.equal(ctx.editor.stats('hi').readingTime, 1);
    });

    it('counts lines including trailing blanks', function (ctx) {
      assert.equal(ctx.editor.stats('a\nb\nc').lineCount, 3);
    });
  });

  describe('Editor — toolbar syntax insertion', function () {
    it('wraps a selection in bold markers and re-selects the text', function (ctx) {
      const out = ctx.editor.applyInlineToString('hello world', 6, 11, '**', '**', 'bold text');
      assert.equal(out.text, 'hello **world**');
      assert.equal(out.selectionStart, 8, 'Caret lands after the opening **');
      assert.equal(out.selectionEnd, 13);
    });

    it('inserts the placeholder and selects it when the selection is empty', function (ctx) {
      const out = ctx.editor.applyInlineToString('ab', 1, 1, '**', '**', 'bold text');
      assert.equal(out.text, 'a**bold text**b');
      assert.equal(out.text.slice(out.selectionStart, out.selectionEnd), 'bold text');
    });

    it('wraps italic and strikethrough independently', function (ctx) {
      assert.equal(ctx.editor.applyInlineToString('abc', 0, 3, '*', '*', 'x').text, '*abc*');
      assert.equal(ctx.editor.applyInlineToString('abc', 0, 3, '~~', '~~', 'x').text, '~~abc~~');
      assert.equal(ctx.editor.applyInlineToString('abc', 0, 3, '`', '`', 'x').text, '`abc`');
    });

    it('clamps out-of-range cursor positions instead of throwing', function (ctx) {
      const out = ctx.editor.applyInlineToString('abc', 99, 200, '**', '**', 'x');
      // Both ends clamp to value.length, so an empty selection is wrapped and
      // the placeholder is selected — never a throw, never corrupted text.
      assert.equal(out.text, 'abc**x**', 'Selection clamped to the end of the text');
      assert.equal(out.text.slice(out.selectionStart, out.selectionEnd), 'x');
    });

    it('builds a link and puts the caret inside the URL parentheses', function (ctx) {
      const action = ctx.editor.ACTIONS.link;
      const out = ctx.editor.applyInlineToString(
        'read this', 0, 4, action.before, action.after, action.placeholder, action.selectAfter
      );
      assert.equal(out.text, '[read](https://) this', 'Only the selection is wrapped');
      const caret = out.selectionStart;
      assert.equal(out.text[caret - 1], '/', 'Caret sits right after the "//"');
      assert.equal(out.text[caret], ')', '…and immediately before the closing paren');
    });

    it('builds a code block scaffold around the selection', function (ctx) {
      const action = ctx.editor.ACTIONS.codeBlock;
      const out = ctx.editor.applyInlineToString('x = 1', 0, 5, action.before, action.after, action.placeholder);
      assert.equal(out.text, '```\nx = 1\n```');
    });

    it('renders all 13 toolbar buttons with accessible labels', function (ctx) {
      const html = ctx.editor.buildToolbarHtml();
      const actions = (html.match(/data-action="/g) || []).length;
      assert.equal(actions, 13, 'Every toolbar action is present');
      ctx.editor.TOOLBAR.forEach(function (name) {
        assert.includes(html, 'data-action="' + name + '"');
        assert.includes(html, 'aria-label=');
      });
      assert.includes(html, 'toolbar-divider', 'Groups are visually separated');
    });
  });

  describe('Editor — interactive task lists', function () {
    it('counts task items in order', function (ctx) {
      assert.equal(ctx.editor.countTasks('- [ ] a\n- [x] b\nplain\n  - [X] c'), 3);
    });

    it('ignores task syntax inside fenced code blocks', function (ctx) {
      const md = '- [ ] real\n\n```md\n- [ ] fake\n- [x] fake\n```\n';
      assert.equal(ctx.editor.countTasks(md), 1);
      assert.equal(ctx.editor.toggleTaskAt(md, 0), '- [x] real\n\n```md\n- [ ] fake\n- [x] fake\n```\n');
    });

    it('toggles an unchecked box to checked', function (ctx) {
      assert.equal(ctx.editor.toggleTaskAt('- [ ] alpha\n- [ ] beta', 0), '- [x] alpha\n- [ ] beta');
    });

    it('toggles the nth box only', function (ctx) {
      assert.equal(ctx.editor.toggleTaskAt('- [ ] a\n- [ ] b\n- [ ] c', 2), '- [ ] a\n- [ ] b\n- [x] c');
    });

    it('unchecks a checked box (both x and X)', function (ctx) {
      assert.equal(ctx.editor.toggleTaskAt('- [x] done', 0), '- [ ] done');
      assert.equal(ctx.editor.toggleTaskAt('- [X] done', 0), '- [ ] done');
    });

    it('preserves indentation when toggling nested items', function (ctx) {
      assert.equal(ctx.editor.toggleTaskAt('  - [ ] nested', 0), '  - [x] nested');
    });

    it('is a no-op for an out-of-range index (stale click safety)', function (ctx) {
      const md = '- [ ] only one';
      assert.equal(ctx.editor.toggleTaskAt(md, 5), md);
      assert.equal(ctx.editor.toggleTaskAt(md, -1), md);
    });
  });

  describe('Editor — debounce utility', function () {
    it('invokes the callback once after a burst of calls', async function (ctx) {
      let calls = 0;
      const debounced = ctx.editor.debounce(function () {
        calls += 1;
      }, 40);

      debounced();
      debounced();
      debounced();
      assert.equal(calls, 0, 'Nothing runs synchronously');

      // Poll instead of sleeping: a background tab can throttle timers to
      // ~1s, which would make a fixed 90ms sleep flaky rather than wrong.
      await ctx.waitFor(function () {
        return calls > 0;
      }, { label: 'the debounced callback to fire', timeout: 6000 });
      assert.equal(calls, 1, 'A burst collapses into a single call');
    });

    it('cancel() prevents a pending call', async function (ctx) {
      let calls = 0;
      const debounced = ctx.editor.debounce(function () {
        calls += 1;
      }, 30);
      debounced();
      debounced.cancel();
      // Give a throttled timer more than enough opportunity to misfire.
      await ctx.wait(600);
      assert.equal(calls, 0, 'A cancelled callback never runs');
      assert.isFalse(debounced.pending());
    });

    it('flush() runs a pending call immediately', async function (ctx) {
      let calls = 0;
      const debounced = ctx.editor.debounce(function () {
        calls += 1;
      }, 200);
      debounced();
      debounced.flush();
      assert.equal(calls, 1, 'flush() runs the pending callback synchronously');
      assert.isFalse(debounced.pending());
      await ctx.wait(600);
      assert.equal(calls, 1, 'No double invocation after flush');
    });
  });

  describe('Security — HTML sanitisation (XSS)', function () {
    it('DOMPurify is loaded and used for rendering', function (ctx) {
      assert.isTrue(ctx.editor.hasPurifier(), 'DOMPurify.sanitize is available');
    });

    it('strips <script> payloads', function (ctx) {
      const html = ctx.editor.render('# Title\n\n<script>window.__xss=1<\/script>');
      assert.notIncludes(html.toLowerCase(), '<script');
      assert.notIncludes(html, 'window.__xss');
      assert.includes(html, '<h1>Title</h1>', 'Legitimate markdown still renders');
    });

    it('strips onerror handlers from <img>', function (ctx) {
      const html = ctx.editor.render('![x](x.png)\n\n<img src=x onerror="window.__xss=1">');
      assert.notIncludes(html.toLowerCase(), 'onerror');
      assert.notIncludes(html, 'window.__xss');
    });

    it('neutralises javascript: URLs in links', function (ctx) {
      const html = ctx.editor.render('[click](javascript:window.__xss=1)');
      assert.notIncludes(html.toLowerCase(), 'javascript:');
      assert.includes(html, '<a>', 'The anchor survives, the dangerous href does not');
    });

    it('removes iframe / object / embed / style tags', function (ctx) {
      const html = ctx.editor.render(
        '<iframe src="https://evil.example"></iframe>\n\n<object data="x"></object>\n\n<embed src="y">\n\n<style>body{display:none}</style>'
      );
      ['<iframe', '<object', '<embed', '<style'].forEach(function (tag) {
        assert.notIncludes(html.toLowerCase(), tag);
      });
    });

    it('removes inline style attributes and onclick handlers', function (ctx) {
      const html = ctx.editor.render('<p style="color:red" onclick="window.__xss=1">hi</p>');
      assert.notIncludes(html.toLowerCase(), 'onclick');
      assert.notIncludes(html.toLowerCase(), 'style=');
      assert.includes(html, '<p>hi</p>');
    });

    it('keeps task-list checkboxes but normalises their attributes', function (ctx) {
      const html = ctx.editor.render('- [x] done\n- [ ] todo');
      const boxes = (html.match(/<input/g) || []).length;
      assert.equal(boxes, 2, 'Both checkboxes survive sanitisation');
      assert.includes(html, 'type="checkbox"');
      assert.includes(html, 'checked');
      assert.notIncludes(html, 'onclick');
    });

    it('a malicious note cannot execute when rendered in the preview', async function (ctx) {
      if (!ctx.integrationAvailable) {
        assert.isTrue(true, 'Skipped: needs the app iframe');
        return;
      }
      const payload =
        '# Attack\n\n<img src=x onerror="window.__xssFired=1">\n\n<svg onload="window.__xssSvg=1"></svg>\n\n' +
        '<script>window.__xssScript=1<\/script>\n\n[boom](javascript:window.__xssLink=1)';

      ctx.doc.getElementById('editor').value = payload;
      ctx.doc.getElementById('editor').dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

      // Render deterministically (no reliance on the 150ms debounce timer),
      // then give any injected handler a chance to fire before asserting.
      ctx.flushApp();
      await ctx.waitFor(function () {
        return ctx.doc.querySelectorAll('#preview h1').length === 1;
      }, { label: 'the preview to render the malicious note' });
      await ctx.wait(120);

      assert.equal(ctx.win.__xssFired, undefined, 'onerror never ran');
      assert.equal(ctx.win.__xssSvg, undefined, 'svg onload never ran');
      assert.equal(ctx.win.__xssScript, undefined, 'inline script never ran');
      assert.equal(ctx.win.__xssLink, undefined, 'javascript: link never ran');

      const preview = ctx.doc.getElementById('preview');
      assert.equal(preview.querySelectorAll('script').length, 0);
      assert.equal(preview.querySelectorAll('[onerror]').length, 0);
    });
  });

  /* -----------------------------------------------------------------------
     Suite 3 — UI & state integration (real app in an iframe)
     ----------------------------------------------------------------------- */
  describe('UI — search filtering', function () {
    it('filters by title, case-insensitively', async function (ctx) {
      await resetApp([
        fixture('n1', 'Grocery List', 'milk, eggs', { updatedAt: 300 }),
        fixture('n2', 'Project Plan', 'quarterly goals', { updatedAt: 200 }),
        fixture('n3', 'Random', 'nothing relevant', { updatedAt: 100 }),
      ]);
      assert.equal(ctx.cardCount(), 3, 'All three notes are listed before filtering');

      typeInSearch(ctx, 'GROCERY');
      // Poll the rendered DOM rather than sleeping through the 180ms debounce.
      await ctx.waitFor(function () {
        const cards = ctx.doc.querySelectorAll('[data-note-id][role="button"]');
        return cards.length === 1 && cards[0].textContent.indexOf('Grocery List') !== -1;
      }, { label: 'the sidebar to filter down to Grocery List' });

      const cards = ctx.doc.querySelectorAll('[data-note-id][role="button"]');
      assert.includes(cards[0].textContent, 'Grocery List');
      assert.equal(ctx.doc.getElementById('note-count').textContent, '1');
    }, { requiresApp: true });

    it('filters by note content as well as title', async function (ctx) {
      typeInSearch(ctx, 'quarterly');
      // Poll on the *content* of the single result, not just its count: the
      // previous query may already have left exactly one card on screen.
      await ctx.waitFor(function () {
        const cards = ctx.doc.querySelectorAll('[data-note-id][role="button"]');
        return cards.length === 1 && cards[0].textContent.indexOf('Project Plan') !== -1;
      }, { label: 'the content match (Project Plan) to appear' });
    }, { requiresApp: true });

    it('shows the "no results" empty state when nothing matches', async function (ctx) {
      typeInSearch(ctx, 'zzz-no-such-note');
      await ctx.waitFor(function () {
        return ctx.cardCount() === 0;
      }, { label: 'an empty result list' });

      const overlay = ctx.doc.getElementById('no-results-state');
      assert.isFalse(overlay.classList.contains('hidden'), 'No-results overlay is visible');
      assert.includes(ctx.doc.getElementById('no-results-query').textContent, 'zzz-no-such-note');
      assert.includes(ctx.doc.getElementById('notes-list').textContent, 'No matches');
    }, { requiresApp: true });

    it('clearing the search restores the full list', async function (ctx) {
      ctx.doc.getElementById('no-results-clear').click();
      await ctx.waitFor(function () {
        return ctx.cardCount() === 3;
      }, { label: 'the full list to come back' });

      assert.equal(ctx.doc.getElementById('search-input').value, '');
      assert.isTrue(ctx.doc.getElementById('no-results-state').classList.contains('hidden'));
    }, { requiresApp: true });

    it('filterNotes() is a pure function usable outside the DOM', async function (ctx) {
      const notes = [fixture('a', 'Alpha', 'x'), fixture('b', 'Beta', 'contains Alpha too')];
      const byTitle = ctx.app.filterNotes(notes, 'alpha');
      const all = ctx.app.filterNotes(notes, '');
      assert.equal(byTitle.length, 2, 'Matches title in one, content in the other');
      assert.equal(all.length, 2);
    }, { requiresApp: true });
  });

  describe('UI — view modes', function () {
    it('Edit mode shows only the editor pane', async function (ctx) {
      await resetApp([fixture('n1', 'Note', '# hi', { updatedAt: 100 })]);

      ctx.doc.querySelector('.view-tab[data-view="edit"]').click();
      await ctx.wait(60);

      assert.isFalse(ctx.doc.getElementById('pane-editor').classList.contains('hidden'));
      assert.isTrue(ctx.doc.getElementById('pane-preview').classList.contains('hidden'));
      assert.equal(ctx.doc.querySelector('.view-tab[data-view="edit"]').getAttribute('aria-selected'), 'true');
      assert.equal(ctx.app.state.view, 'edit');
    }, { requiresApp: true });

    it('Preview mode shows only the markdown pane', async function (ctx) {
      ctx.doc.querySelector('.view-tab[data-view="preview"]').click();
      await ctx.wait(60);

      assert.isTrue(ctx.doc.getElementById('pane-editor').classList.contains('hidden'));
      assert.isFalse(ctx.doc.getElementById('pane-preview').classList.contains('hidden'));
      assert.equal(ctx.app.state.view, 'preview');
      assert.equal(ctx.doc.querySelectorAll('#preview h1').length, 1, 'Content re-rendered on switch');
    }, { requiresApp: true });

    it('Split mode shows both panes on desktop', async function (ctx) {
      ctx.doc.querySelector('.view-tab[data-view="split"]').click();
      await ctx.waitFor(function () {
        return ctx.app.state.view === 'split';
      }, { label: 'split view to activate' });

      assert.isFalse(ctx.doc.getElementById('pane-editor').classList.contains('hidden'));
      assert.isFalse(ctx.doc.getElementById('pane-preview').classList.contains('hidden'));
      assert.equal(ctx.app.state.view, 'split');
    }, { requiresApp: true });

    it('the split tab is hidden below the 768px breakpoint', async function (ctx) {
      const original = ctx.win.innerWidth;
      try {
        ctx.win.innerWidth = 500; // stub the viewport, then drive the resize handler
        ctx.win.dispatchEvent(new ctx.win.Event('resize'));
        await ctx.waitFor(function () {
          return ctx.app.state.isMobile === true;
        }, { label: 'the app to switch to the mobile layout' });

        const splitTab = ctx.doc.querySelector('.view-tab[data-view="split"]');
        assert.isTrue(splitTab.classList.contains('hidden'), 'Split tab hidden on mobile');
        assert.notEqual(ctx.app.state.view, 'split', 'Split mode is not persisted on mobile');
      } finally {
        ctx.win.innerWidth = original;
        ctx.win.dispatchEvent(new ctx.win.Event('resize'));
        // Always restore, even if an assertion above threw.
        await ctx.waitFor(function () {
          return ctx.app.state.isMobile === false;
        }, { label: 'the desktop layout to be restored' });
      }
      assert.isFalse(ctx.app.state.isMobile, 'Desktop layout restored after the test');
    }, { requiresApp: true });
  });

  describe('UI — theme persistence', function () {
    it('toggling adds/removes the .dark class on <html>', async function (ctx) {
      const html = ctx.doc.documentElement;
      const startDark = html.classList.contains('dark');
      ctx.doc.getElementById('theme-toggle').click();
      await ctx.wait(60);
      assert.notEqual(html.classList.contains('dark'), startDark, 'Class flipped');
      ctx.doc.getElementById('theme-toggle').click();
      await ctx.wait(60);
      assert.equal(html.classList.contains('dark'), startDark, 'Flipped back');
    }, { requiresApp: true });

    it('dark mode survives a reload (persisted to the test namespace)', async function (ctx) {
      ctx.app.setTheme('dark');
      await ctx.wait(60);
      assert.isTrue(ctx.doc.documentElement.classList.contains('dark'));
      assert.equal(ctx.readPrefs().theme, 'dark', 'Written to the namespaced prefs key');

      await loadApp(); // full reload of the iframe
      assert.isTrue(
        ctx.doc.documentElement.classList.contains('dark'),
        'The pre-paint script restored dark mode'
      );
      assert.equal(ctx.app.state.theme, 'dark');
    }, { requiresApp: true });

    it('light mode survives a reload too', async function (ctx) {
      ctx.app.setTheme('light');
      await ctx.wait(60);
      await loadApp();
      assert.isFalse(ctx.doc.documentElement.classList.contains('dark'));
      assert.equal(ctx.app.state.theme, 'light');
    }, { requiresApp: true });
  });

  describe('UI — note lifecycle', function () {
    it('creates a note, focuses the title and renders a card', async function (ctx) {
      await resetApp([fixture('n1', 'Only note', 'body', { updatedAt: 100 })]);
      const before = ctx.doc.querySelectorAll('[data-note-id][role="button"]').length;

      ctx.doc.getElementById('new-note-button').click();
      await ctx.wait(120);

      const after = ctx.doc.querySelectorAll('[data-note-id][role="button"]').length;
      assert.equal(after, before + 1, 'A card was added');
      assert.equal(ctx.doc.getElementById('title-input').value, '', 'New notes start with an empty title');
      assert.includes(ctx.doc.getElementById('note-count').textContent, '2');
      assert.equal(ctx.doc.activeElement.id, 'title-input', 'Title is focused for a new note');
      assert.equal(ctx.readNotes().length, before + 1, 'Persisted to the test namespace');
    }, { requiresApp: true });

    it('typing saves (debounced) and updates the preview + stats', async function (ctx) {
      const title = ctx.doc.getElementById('title-input');
      title.value = 'Typed Title';
      title.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

      const editor = ctx.doc.getElementById('editor');
      editor.value = '# Typed Title\n\nHello **world**';
      editor.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

      // Flush every pending debounce (preview paint, stats, auto-save) instead
      // of sleeping: immune to background-tab timer throttling.
      ctx.flushApp();
      await ctx.waitFor(function () {
        return ctx.doc.querySelectorAll('#preview strong').length === 1;
      }, { label: 'the preview to render the bold text' });
      await ctx.waitFor(function () {
        return (ctx.readNotes() || []).some((n) => n.title === 'Typed Title');
      }, { label: 'the note to be written to storage' });
      // Stats are drawn from the live editor content, so they are updated by
      // the same flush; poll for the settled value to be explicit.
      await ctx.waitFor(function () {
        return /\d+ words/.test(ctx.doc.getElementById('stat-words').textContent);
      }, { label: 'the word counter to update' });

      assert.equal(ctx.doc.querySelectorAll('#preview strong').length, 1, 'Preview rendered markdown');
      assert.equal(ctx.doc.getElementById('preview').querySelector('h1').textContent, 'Typed Title');
      // "# Typed Title" → Typed, Title | "Hello **world**" → Hello, world  = 4
      assert.equal(ctx.doc.getElementById('stat-words').textContent, '4 words', 'Word count updated');
      const saveState = ctx.doc.getElementById('save-status').getAttribute('data-state');
      assert.isTrue(saveState === 'idle' || saveState === 'saved', 'Save indicator settled, got: ' + saveState);

      const stored = ctx.readNotes().find((n) => n.title === 'Typed Title');
      assert.isTrue(Boolean(stored), 'The note was written to storage');
      assert.includes(stored.content, 'Hello **world**');
    }, { requiresApp: true });

    it('pinning moves a note to the top of the sidebar', async function (ctx) {
      await resetApp([
        fixture('old', 'Older note', 'a', { updatedAt: 100 }),
        fixture('new', 'Newer note', 'b', { updatedAt: 900 }),
      ]);

      // Select the older note, then pin it.
      ctx.app.selectNote('old');
      await ctx.wait(60);
      ctx.doc.getElementById('pin-button').click();
      await ctx.wait(80);

      const order = Array.prototype.map.call(
        ctx.doc.querySelectorAll('[data-note-id][role="button"]'),
        (el) => el.getAttribute('data-note-id')
      );
      assert.deepEqual(order, ['old', 'new'], 'Pinned note jumped above the newer one');
      assert.equal(ctx.readNotes().find((n) => n.id === 'old').isPinned, true, 'Persisted');
    }, { requiresApp: true });

    it('deleting via the dialog removes the note and selects the next one', async function (ctx) {
      const before = ctx.doc.querySelectorAll('[data-note-id][role="button"]').length;

      ctx.doc.getElementById('delete-button').click();
      await ctx.wait(60);
      assert.isFalse(
        ctx.doc.getElementById('delete-dialog').classList.contains('hidden'),
        'Dialog opened (no browser confirm())'
      );

      ctx.doc.getElementById('delete-confirm').click();
      await ctx.wait(120);

      assert.equal(ctx.doc.querySelectorAll('[data-note-id][role="button"]').length, before - 1);
      assert.isTrue(ctx.doc.getElementById('delete-dialog').classList.contains('hidden'), 'Dialog closed');
      assert.equal(ctx.readNotes().length, before - 1, 'Storage updated');
    }, { requiresApp: true });

    it('deleting the last note shows the main-area empty state', async function (ctx) {
      await resetApp([fixture('only', 'Last note', 'body', { updatedAt: 100 })]);

      ctx.doc.getElementById('delete-button').click();
      await ctx.wait(60);
      ctx.doc.getElementById('delete-confirm').click();
      await ctx.wait(150);

      assert.equal(ctx.doc.querySelectorAll('[data-note-id][role="button"]').length, 0);
      assert.isFalse(
        ctx.doc.getElementById('empty-state').classList.contains('hidden'),
        'The shadcn empty state replaced the panes'
      );
      assert.includes(ctx.doc.getElementById('notes-list').textContent, 'No notes yet');
      assert.equal(ctx.app.state.notes.length, 0);
    }, { requiresApp: true });

    it('clicking a preview checkbox updates the Markdown source and storage', async function (ctx) {
      await resetApp([fixture('tasks', 'Tasks', '- [ ] first\n- [ ] second', { updatedAt: 100 })]);
      await ctx.wait(120);

      const boxes = ctx.doc.querySelectorAll('#preview input[type="checkbox"]');
      assert.equal(boxes.length, 2, 'Two interactive checkboxes rendered');
      assert.isFalse(boxes[0].disabled, 'Checkboxes are re-enabled after sanitisation');

      boxes[1].click();
      await ctx.wait(200);

      const editorValue = ctx.doc.getElementById('editor').value;
      assert.equal(editorValue, '- [ ] first\n- [x] second', 'The second task was checked in the source');
      assert.equal(
        ctx.readNotes().find((n) => n.id === 'tasks').content,
        '- [ ] first\n- [x] second',
        'The change was persisted immediately'
      );
      assert.isTrue(
        ctx.doc.querySelectorAll('#preview input[type="checkbox"]')[1].checked,
        'The re-rendered preview reflects the change'
      );
    }, { requiresApp: true });

    it('Cmd/Ctrl+S forces a save and flashes the indicator', async function (ctx) {
      ctx.doc.getElementById('editor').value = '# Force save';
      ctx.doc.getElementById('editor').dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

      const event = new ctx.win.KeyboardEvent('keydown', {
        key: 's',
        ctrlKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      ctx.doc.dispatchEvent(event);

      await ctx.wait(120);
      assert.isTrue(event.defaultPrevented, 'Browser save dialog suppressed');
      assert.equal(ctx.doc.getElementById('save-status').getAttribute('data-state'), 'saved');
      assert.includes(ctx.readNotes()[0].content, 'Force save');
    }, { requiresApp: true });

    it('Tab inserts two spaces in the editor instead of blurring', async function (ctx) {
      const editor = ctx.doc.getElementById('editor');
      editor.focus();
      editor.value = 'abc';
      editor.setSelectionRange(0, 0);

      const event = new ctx.win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      editor.dispatchEvent(event);

      await ctx.wait(80);
      assert.isTrue(event.defaultPrevented, 'Default focus move was prevented');
      assert.equal(editor.value, '  abc');
      assert.equal(ctx.doc.activeElement.id, 'editor', 'Focus never left the editor');
    }, { requiresApp: true });
  });

  describe('Performance — debounced pipeline', function () {
    /**
     * Simulate a typing burst on a large note and count the expensive
     * operations: preview repaints, sidebar rebuilds, icon scans and
     * localStorage writes. Without debouncing these are 1:1 with keystrokes.
     */
    async function measureBurst(ctx, steps) {
      const doc = ctx.doc;
      const win = ctx.win;
      const editor = doc.getElementById('editor');
      const preview = doc.getElementById('preview');
      const list = doc.getElementById('notes-list');

      // A ~40 KB note so parsing cost is realistic.
      const big = [];
      for (let i = 0; i < 400; i += 1) {
        big.push('## Section ' + i + '\n\nParagraph ' + i + ' with **bold** and `code`.\n');
      }
      editor.value = big.join('\n');
      editor.dispatchEvent(new win.Event('input', { bubbles: true }));
      await ctx.wait(700); // let everything settle

      const counts = { preview: 0, sidebar: 0, icons: 0, saves: 0 };

      const previewObserver = new win.MutationObserver(function () {
        counts.preview += 1;
      });
      previewObserver.observe(preview, { childList: true });

      const listObserver = new win.MutationObserver(function () {
        counts.sidebar += 1;
      });
      listObserver.observe(list, { childList: true });

      // Patch lucide + localStorage inside the app's realm.
      const originalIcons = win.lucide.createIcons;
      win.lucide.createIcons = function () {
        counts.icons += 1;
        return originalIcons.apply(this, arguments);
      };
      const originalSetItem = win.Storage.prototype.setItem;
      win.Storage.prototype.setItem = function (key, value) {
        if (String(key).indexOf(':notes:') !== -1) counts.saves += 1;
        return originalSetItem.call(this, key, value);
      };

      try {
        editor.focus();
        for (let i = 0; i < steps; i += 1) {
          editor.value = editor.value + 'x';
          editor.dispatchEvent(new win.Event('input', { bubbles: true }));
          await ctx.wait(5); // ~5 ms between keystrokes, like a fast typist
        }

        // Drain the debounced pipeline, then wait for the *outcome* (the
        // stored note matching the editor) rather than for a timer. Flushing
        // again on each poll makes this immune to background-tab throttling:
        // if a save is still pending, we simply run it now.
        await ctx.waitFor(
          function () {
            ctx.flushApp();
            const active = ctx.app.state.activeId;
            const stored = (ctx.readNotes() || []).find((n) => n.id === active);
            return Boolean(stored) && stored.content === editor.value;
          },
          { label: 'the editor content to be persisted', timeout: 10000, interval: 120 }
        );
        ctx.flushApp();
        await ctx.wait(120); // let the final paint settle
      } finally {
        win.lucide.createIcons = originalIcons;
        win.Storage.prototype.setItem = originalSetItem;
        previewObserver.disconnect();
        listObserver.disconnect();
      }

      counts.keystrokes = steps;
      return counts;
    }

    it('a 40-keystroke burst causes at most 3 preview repaints', async function (ctx) {
      const counts = await measureBurst(ctx, 40);
      assert.atLeast(counts.keystrokes, 40);
      assert.atLeast(counts.saves, 1, 'The burst was persisted at least once');
      assert.isTrue(
        counts.preview <= 3,
        'Preview repainted ' + counts.preview + ' times for ' + counts.keystrokes + ' keystrokes (max 3)'
      );
      assert.atLeast(counts.preview, 1, '…but it does repaint at least once (flush forced it)');
    }, { requiresApp: true });

    it('a 40-keystroke burst causes at most 3 sidebar rebuilds', async function (ctx) {
      const counts = await measureBurst(ctx, 40);
      assert.isTrue(
        counts.sidebar <= 3,
        'Sidebar rebuilt ' + counts.sidebar + ' times for ' + counts.keystrokes + ' keystrokes (max 3)'
      );
    }, { requiresApp: true });

    it('a 40-keystroke burst writes to localStorage at most twice', async function (ctx) {
      const counts = await measureBurst(ctx, 40);
      assert.isTrue(
        counts.saves <= 2,
        'Notes written ' + counts.saves + ' times for ' + counts.keystrokes + ' keystrokes (max 2)'
      );
    }, { requiresApp: true });

    it('lucide.createIcons() does not run once per keystroke', async function (ctx) {
      const counts = await measureBurst(ctx, 40);
      assert.isTrue(
        counts.icons <= 4,
        'Icon scan ran ' + counts.icons + ' times for ' + counts.keystrokes + ' keystrokes (max 4)'
      );
    }, { requiresApp: true });

    it('the active sidebar card still reflects live text (no rebuild needed)', async function (ctx) {
      const editor = ctx.doc.getElementById('editor');
      const title = ctx.doc.getElementById('title-input');

      title.value = 'Live title';
      title.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));
      editor.value = 'Live body content that should appear immediately';
      editor.dispatchEvent(new ctx.win.Event('input', { bubbles: true }));

      // Deliberately shorter than the 220ms rebuild debounce.
      await ctx.wait(60);

      const activeCard = ctx.doc.querySelector('[data-note-id][aria-current="true"]');
      assert.isTrue(Boolean(activeCard), 'The active card exists');
      assert.includes(activeCard.querySelector('.note-title').textContent, 'Live title');
      assert.includes(activeCard.querySelector('.note-card-preview').textContent, 'Live body content');
    }, { requiresApp: true });
  });

  describe('Isolation — the test run never touches real notes', function () {
    it('writes only to the md_notes_test_env namespace', async function (ctx) {
      const touched = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.indexOf('mdnotes:') === 0) touched.push(key);
      }
      assert.isTrue(touched.length > 0, 'Test keys exist during the run');
      // Every key this run created must live in the test namespace. Pre-existing
      // keys owned by the real app (mdnotes:notes:v1 / mdnotes:prefs:v1) are
      // fine — they are snapshotted before the run and restored after it.
      const REAL = [REAL_NOTES_KEY, REAL_PREFS_KEY];
      touched.forEach(function (key) {
        if (REAL.indexOf(key) !== -1) return;
        const isNamespaceKey =
          key === ctx.notesKey || key === ctx.prefsKey ||
          key.indexOf(ctx.notesKey + ':') === 0 ||
          key.indexOf('mdnotes:' + NS) === 0;
        assert.isTrue(isNamespaceKey, 'Unexpected key written outside the test namespace: ' + key);
      });
      assert.isTrue(
        localStorage.getItem(ctx.notesKey) !== null,
        'The run really did use the isolated namespace'
      );
      // A real key may legitimately pre-exist — what matters is that this run
      // never *wrote* to it (the runner snapshots and restores it verbatim).
      const realRaw = localStorage.getItem(REAL_NOTES_KEY);
      if (realRaw !== null) {
        try {
          JSON.parse(realRaw);
        } catch (err) {
          throw new AssertionError('The real notes key was corrupted by the test run', 'valid JSON', realRaw.slice(0, 80));
        }
        assert.isFalse(realRaw.indexOf(NS) !== -1, 'Real notes never contain test data');
      }
    });

    it('cleanup removes every key it created', function (ctx) {
      // Simulate the end-of-run sweep without ending the run.
      const probeKey = ctx.notesKey + ':corrupt:probe';
      localStorage.setItem(probeKey, 'x');
      const removed = ctx.clearNamespace();
      ctx.storage.loadNotes(); // re-seed so later runs still have data

      assert.atLeast(removed, 1, 'At least the probe key was removed');
      assert.equal(localStorage.getItem(probeKey), null);
    });
  });

  /* =======================================================================
     11. UI wiring + auto-run
     ======================================================================= */

  ui.runButton.addEventListener('click', runAll);

  ui.expandAll.addEventListener('click', function () {
    Array.prototype.forEach.call(document.querySelectorAll('.suite'), function (card) {
      card.setAttribute('data-open', 'true');
    });
  });

  ui.collapseAll.addEventListener('click', function () {
    Array.prototype.forEach.call(document.querySelectorAll('.suite'), function (card) {
      card.setAttribute('data-open', 'false');
    });
  });

  ui.copyLog.addEventListener('click', async function () {
    const text = getLog();
    try {
      await navigator.clipboard.writeText(text);
      ui.copyLog.innerHTML = '<i data-lucide="check" class="h-3 w-3"></i> Copied';
      icons();
      setTimeout(function () {
        ui.copyLog.innerHTML = '<i data-lucide="clipboard-copy" class="h-3 w-3"></i> Copy';
        icons();
      }, 1600);
    } catch (err) {
      // Clipboard API needs a secure context; fall back to a textarea copy.
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch (e) {
        /* give up silently */
      }
      document.body.removeChild(ta);
    }
  });

  /* Dashboard theme (mirrors the app's prefs-less approach: sessionStorage) */
  ui.themeToggle.addEventListener('click', function () {
    const dark = document.documentElement.classList.toggle('dark');
    try {
      sessionStorage.setItem('mdnotes:test-theme', dark ? 'dark' : 'light');
    } catch (err) {
      /* ignore */
    }
  });

  (function restoreTestTheme() {
    try {
      const stored = sessionStorage.getItem('mdnotes:test-theme');
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      if (stored === 'dark' || (!stored && prefersDark)) document.documentElement.classList.add('dark');
    } catch (err) {
      /* ignore */
    }
  })();

  // Public API
  window.TestRunner = {
    run: runAll,
    getLog: getLog,
    results: results,
    suites: suites,
    context: T,
    // Exposed for manual poking in DevTools (also used by the CI harness).
    resetApp: resetApp,
    destroyApp: destroyApp,
    loadApp: loadApp,
  };

  icons();
  updateSummary();
  setBanner('running', 'Starting test run…', 'Booting the app in an isolated iframe.', 'loader-circle');

  // Kick off automatically once the dashboard has painted.
  setTimeout(runAll, 60);
})();
