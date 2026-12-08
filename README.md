# Markdown Notes

A production-ready, local-first Markdown note-taking app built with **HTML + Tailwind CSS + Vanilla JavaScript**. No React, no build step, no bundler — and a full in-browser test suite.

## Run it

```bash
python3 -m http.server 8080     # or: npx serve .
```

- App → <http://localhost:8080/index.html>
- Tests → <http://localhost:8080/test.html>

Opening `index.html` directly over `file://` also works (classic `<script>` tags, no ES modules → no CORS errors).

## Files

| File | Responsibility |
| --- | --- |
| `index.html` | App shell, shadcn-style markup, dialogs, empty states, CDN links (Tailwind, Inter/JetBrains Mono, Lucide, marked, DOMPurify). |
| `styles.css` | Custom scrollbars, iOS/mobile utilities, prose refinements, interactive-checkbox affordances, drawer/toast fixes. |
| `storage.js` | `NoteStorage` — quota-resilient localStorage CRUD, welcome-note seed, prefs, `.md`/JSON export, JSON/MD import, `?storageNS=` namespacing. |
| `editor.js` | `NoteEditor` — marked + DOMPurify pipeline, toolbar syntax insertion, Tab indentation, shortcuts, stats, interactive checkboxes, scroll sync, `debounce`/`throttle`. |
| `app.js` | State controller — rendering, debounced search/save/preview pipeline, pinning, theme, drawer, view switching, dialogs, listeners. |
| `test.html` | Test-runner dashboard (shadcn zinc theme, summary cards, collapsible log). |
| `tests.js` | The suite: 87 unit + integration tests. |

## Optimization & hardening (v2)

**Performance**
- Debounced pipeline: preview render **150 ms**, auto-save **400 ms**, search **180 ms**, stats **100 ms**, sidebar rebuild **220 ms**.
- Typing hot path doesn't rebuild the sidebar any more: `patchActiveCard()` rewrites just two text nodes (~0.1 ms) and the structural rebuild is deferred.
- `lucide.createIcons()` early-returns when no `<i data-lucide>` placeholders exist, and is never called from the typing path.

Measured on a 40 KB note with a 40-keystroke burst: **1 preview repaint, 1 localStorage write, 1 sidebar rebuild, 2 icon scans** (previously 1:1 with keystrokes).

**Security**
- Every `marked.parse()` result goes through `DOMPurify.sanitize()` before `innerHTML`. `<script>`, `<img onerror>`, `<svg onload>`, `<iframe>`, inline `style`, event handlers and `javascript:` URLs are all removed.
- Task-list checkboxes are re-enabled from a *closed whitelist* of attributes (not a blanket `<input>` allow).
- A conservative built-in sanitizer runs if the DOMPurify CDN is unavailable.

**Resilience**
- Every `localStorage` access is wrapped in `try/catch`; `QuotaExceededError` surfaces as a toast + "Storage full" status instead of throwing.
- Corrupted JSON is backed up under `…:corrupt:<ts>` and the app reseeds rather than crashing.
- Two distinct empty states: *no notes at all* and *no search results* (both in the sidebar and the main pane).
- The title input is never overwritten while you're typing in it.

**UX**
- Clicking a checkbox in the preview toggles the Markdown source (`- [ ]` ⇄ `- [x]`) and saves immediately.
- Proportional editor ⇄ preview scroll sync in split view (both directions, 40 ms throttle, loop-locked).

## Testing

Open `test.html` — the suite runs automatically; **Run Tests Again** re-runs it.

```
Total 87 · Storage 28 · Editor 23 · Security 8 · UI 23 · Performance 5 · Isolation 2
```

| Mode | Result |
| --- | --- |
| `http://` (normal) | **87 passed** · ~14 s |
| `http://` + 4× CPU throttle | **87 passed** · ~32 s |
| `http://` + in-app timers forced to ≥800 ms | **87 passed** · ~17 s |
| `file://` (cross-origin iframe blocked) | 62 passed · 25 skipped |

**Data isolation.** The suite boots the real app in an iframe with
`index.html?storageNS=md_notes_test_env`, so only these keys are ever touched:

```
mdnotes:md_notes_test_env:notes:v1
mdnotes:md_notes_test_env:prefs:v1
```

Your real keys (`mdnotes:notes:v1`, `mdnotes:prefs:v1`) are additionally snapshotted before the run and restored afterwards; every test key is deleted in the cleanup step. The dashboard's isolation suite asserts this.

**Environment fallback.** Over `file://`, cross-origin iframe access is blocked by the browser, so the runner loads `storage.js` / `editor.js` directly and marks the DOM integration tests as *skipped* (62 pass) instead of failing. Serve over `http://` for the full 87.

**Timer throttling (why some runs look flaky).** Chrome throttles `setTimeout` inside a hidden/occluded/background window to roughly once per second. The app's debounces are 100–400 ms, so a naive *"wait 200 ms, then assert"* test never sees them fire — even though the app is correct — while the dashboard's own `T.wait()` resolves normally. That produces a very specific signature: **every debounce-dependent test fails, everything else passes**.

The suite therefore never sleeps-and-hopes. Every debounced assertion either

* polls the *outcome* via `ctx.waitFor(predicate)` — it passes the moment the app settles and only fails on a real bug (reporting the observed value), or
* calls `ctx.flushApp()` → `MarkdownNotes.flush()`, which drains **every** pending debounced task (preview paint, stats, sidebar rebuild, search filter, auto-save) synchronously.

The dashboard measures the environment on boot and prints `timer latency NNms` in the footer; anything above 300 ms is flagged as **throttled** in the results banner and the copied log. Verified: 87/87 with normal timers, with 4× CPU throttling, and with every in-app timer artificially delayed to ≥800 ms.

If you ever see a failure again, the copied log now includes the timer latency, so "slow machine" and "real bug" are distinguishable at a glance.

Coverage summary:

| Suite | What it proves |
| --- | --- |
| Storage — CRUD & persistence | creation/normalisation, title derivation, clamping, update/delete/pin, sort order (pinned → newest), round-trip, welcome seed, corrupt-JSON recovery, `QuotaExceededError` handling, prefs defaults |
| Storage — Backup & Import | archive format + sorting, filenames, `.md` payload builder, **invalid JSON rejection** (`INVALID_JSON`), shape rejection, merge-by-id, skipped entries, raw `.md` import |
| Editor — statistics | word/char/reading-time accuracy, code fences excluded, links/HTML stripped, 200 wpm rounding, empty input |
| Editor — toolbar | inline wrapping at exact `selectionStart`/`selectionEnd`, placeholder selection, link caret placement, code fences, clamping, 13-button markup |
| Editor — task lists | counting, fence-awareness, toggle nth, `x`/`X`, indentation, stale-index safety |
| Editor — debounce | burst collapse, `cancel()`, `flush()` |
| Security — XSS | script/onerror/svg-onload/javascript:/iframe stripped, checkboxes preserved, live app never executes a malicious note |
| UI — search | title match, content match, no-results state, clearing, pure `filterNotes()` |
| UI — view modes | Edit/Split/Preview pane visibility, split tab hidden < 768 px |
| UI — theme | `.dark` toggle + persistence across a full reload |
| UI — note lifecycle | create/focus, debounced save + preview + stats, pin ordering, delete dialog, last-note empty state, **preview checkbox → source + storage**, Cmd/Ctrl+S, Tab indentation |
| Performance | burst-based regression guards for the debounce pipeline |
| Isolation | only the test namespace is written; cleanup sweeps everything |

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Cmd/Ctrl + B` / `I` / `K` | Bold / Italic / Link |
| `Cmd/Ctrl + S` | Save now (browser dialog suppressed) |
| `Cmd/Ctrl + N` | New note |
| `Cmd/Ctrl + F` | Focus search |
| `Cmd/Ctrl + 1 / 2 / 3` | Edit / Split / Preview |
| `Cmd/Ctrl + Shift + D` | Toggle theme |
| `Tab` / `Shift + Tab` | Indent / outdent |
| `Esc` | Close dialog, drawer, or clear search |

Data never leaves the browser. Clearing site data removes it — use **Backup JSON** for safekeeping.
