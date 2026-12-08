/* ==========================================================================
   app.js — Application controller
   --------------------------------------------------------------------------
   State management, DOM rendering, sidebar search/filtering, pinning,
   theme switching, mobile drawer, view switching, dialogs, toasts and all
   event wiring. Depends on window.NoteStorage and window.NoteEditor.

   Load order in index.html: storage.js → editor.js → app.js

   Hardening notes (v2):
     • Markdown parsing (150 ms), localStorage writes (400 ms), sidebar search
       filtering (180 ms) and sidebar DOM rebuilds are all debounced, so a
       fast typist on a large note triggers a handful of renders, not hundreds.
     • lucide.createIcons() runs only for structural changes: it early-returns
       when no <i data-lucide> placeholders remain in the DOM, and it is never
       called from the typing path.
     • Storage failures (quota / disabled storage) surface in the status bar and
       as a toast instead of throwing.
     • Two distinct empty states: "no notes at all" and "no search results".
   ========================================================================== */

(function () {
  'use strict';

  /* =======================================================================
     1. DOM references
     ======================================================================= */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const els = {
    html: document.documentElement,

    // header
    menuButton: $('#menu-button'),
    themeToggle: $('#theme-toggle'),
    exportMdButton: $('#export-md-button'),
    viewTabs: $$('.view-tab'),
    viewSwitcher: $('#view-switcher'),

    // sidebar
    sidebar: $('#sidebar'),
    sidebarBackdrop: $('#sidebar-backdrop'),
    sidebarClose: $('#sidebar-close'),
    newNoteButton: $('#new-note-button'),
    noteCount: $('#note-count'),
    searchInput: $('#search-input'),
    clearSearch: $('#clear-search'),
    notesList: $('#notes-list'),
    backupJsonButton: $('#backup-json-button'),
    importButton: $('#import-button'),
    importInput: $('#import-input'),

    // document header
    titleInput: $('#title-input'),
    pinButton: $('#pin-button'),
    deleteButton: $('#delete-button'),

    // toolbar + panes
    toolbarButtons: $('#toolbar-buttons'),
    paneEditor: $('#pane-editor'),
    panePreview: $('#pane-preview'),
    editor: $('#editor'),
    preview: $('#preview'),
    emptyState: $('#empty-state'),
    emptyNewNote: $('#empty-new-note'),
    noResultsState: $('#no-results-state'),
    noResultsQuery: $('#no-results-query'),
    noResultsClear: $('#no-results-clear'),

    // status bar
    statWords: $('#stat-words'),
    statChars: $('#stat-chars'),
    statReading: $('#stat-reading'),
    statCursor: $('#stat-cursor'),
    statUpdated: $('#stat-updated'),
    saveStatus: $('#save-status'),
    saveDot: $('#save-dot'),
    saveText: $('#save-text'),

    // dialog
    deleteDialog: $('#delete-dialog'),
    deleteDialogBackdrop: $('#delete-dialog-backdrop'),
    deleteDialogNoteTitle: $('#delete-dialog-note-title'),
    deleteCancel: $('#delete-cancel'),
    deleteConfirm: $('#delete-confirm'),

    // toast
    toast: $('#toast'),
    toastText: $('#toast-text'),
    toastIcon: $('#toast-icon'),
  };

  /* =======================================================================
     2. Tunables
     ======================================================================= */
  const TIMING = {
    render: 150,  // marked.parse + preview paint
    save: 400,    // localStorage write
    search: 180,  // sidebar filtering
    sidebar: 220, // full sidebar DOM rebuild (trailing)
    stats: 100,   // word/char counters
  };

  const MOBILE_BREAKPOINT = 768;

  /* =======================================================================
     3. Application state
     ======================================================================= */
  const state = {
    notes: [],
    activeId: null,
    query: '',
    filteredIds: null, // null = no filter; array = ids matching the query
    view: 'split',
    theme: 'light',
    pendingDeleteId: null,
    isMobile: false,
    initialized: false,
  };

  const timers = {};

  /* =======================================================================
     4. Utilities
     ======================================================================= */

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Re-run Lucide, but only when there is actually something to render.
   * After `createIcons()` every <i data-lucide> becomes an <svg>, so the
   * querySelector short-circuits on the common typing path (~0.05ms).
   */
  let iconRaf = null;
  function refreshIcons() {
    if (typeof window.lucide === 'undefined' || typeof window.lucide.createIcons !== 'function') return;
    const pending = document.querySelector('i[data-lucide]');
    if (!pending) return; // nothing to do — this is the hot path

    if (iconRaf) cancelAnimationFrame(iconRaf);
    iconRaf = requestAnimationFrame(function () {
      iconRaf = null;
      // Re-check inside the frame: another render may have consumed them.
      if (!document.querySelector('i[data-lucide]')) return;
      try {
        window.lucide.createIcons();
      } catch (err) {
        /* icons are decorative */
      }
    });
  }

  /** Build a short plain-text excerpt from markdown for the sidebar. */
  function excerpt(markdown, maxLength) {
    const limit = maxLength || 110;
    const text = String(markdown || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`]*`/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, ' ')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s{0,3}>\s?/gm, '')
      .replace(/^\s*[-*+]\s+(\[[ xX]\]\s*)?/gm, '')
      .replace(/[*_~`]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) return 'No additional text';
    return text.length > limit ? text.slice(0, limit).trim() + '…' : text;
  }

  function relativeTime(timestamp) {
    const then = Number(timestamp) || Date.now();
    const diff = Date.now() - then;
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;

    if (diff < 45 * 1000) return 'just now';
    if (diff < hour) return Math.round(diff / minute) + 'm ago';
    if (diff < day) return Math.round(diff / hour) + 'h ago';
    if (diff < 7 * day) return Math.round(diff / day) + 'd ago';

    const date = new Date(then);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: sameYear ? undefined : 'numeric',
    });
  }

  function fullTimestamp(timestamp) {
    return new Date(Number(timestamp) || Date.now()).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function isMobileViewport() {
    return window.innerWidth < MOBILE_BREAKPOINT;
  }

  /* =======================================================================
     5. Toast + save indicator
     ======================================================================= */

  function showToast(message, iconName) {
    if (!els.toast) return;
    els.toastText.textContent = message;

    if (els.toastIcon) {
      const replacement = document.createElement('i');
      replacement.id = 'toast-icon';
      replacement.setAttribute('data-lucide', iconName || 'check-circle-2');
      replacement.className = 'h-3.5 w-3.5 text-emerald-600 dark:text-emerald-500';
      els.toastIcon.replaceWith(replacement);
      els.toastIcon = replacement;
      refreshIcons();
    }

    els.toast.classList.remove('hidden');
    els.toast.classList.remove('animate-toast-in');
    void els.toast.offsetWidth;
    els.toast.classList.add('animate-toast-in');

    window.clearTimeout(timers.toast);
    timers.toast = window.setTimeout(function () {
      els.toast.classList.add('hidden');
    }, 2400);
  }

  /** @param {'idle'|'saving'|'saved'|'error'} status */
  function setSaveStatus(status, label) {
    if (!els.saveStatus) return;
    const labels = { idle: 'Saved', saving: 'Saving…', saved: 'Saved', error: 'Save failed' };
    els.saveStatus.setAttribute('data-state', status);
    els.saveText.textContent = label || labels[status] || 'Saved';
  }

  function flashSaved(label) {
    setSaveStatus('saved', label || 'Saved');
    window.clearTimeout(timers.saved);
    timers.saved = window.setTimeout(function () {
      setSaveStatus('idle');
    }, 1800);
  }

  /* =======================================================================
     6. Persistence
     ======================================================================= */

  function persistNotes() {
    const saved = NoteStorage.saveNotes(state.notes);
    state.notes = saved;

    const err = NoteStorage.getLastError();
    if (err && (err.type === 'quota' || err.type === 'write')) {
      setSaveStatus('error', err.type === 'quota' ? 'Storage full' : 'Save failed');
      showToast(err.message || 'Could not save to this browser', 'alert-triangle');
      return false;
    }
    return true;
  }

  function persistPrefs() {
    NoteStorage.savePrefs({ theme: state.theme, view: state.view, activeId: state.activeId });
  }

  function getActiveNote() {
    return NoteStorage.findNote(state.notes, state.activeId);
  }

  /**
   * The active note as the user currently sees it. Auto-save is debounced, so
   * `state.notes` lags the textarea — display paths read through this helper.
   */
  function getLiveActiveNote() {
    const note = getActiveNote();
    if (!note) return null;
    if (!els.editor || els.editor.disabled) return note;
    return Object.assign({}, note, {
      title: els.titleInput ? els.titleInput.value : note.title,
      content: els.editor.value,
    });
  }

  function resolveActiveNote() {
    if (state.activeId) {
      const found = NoteStorage.findNote(state.notes, state.activeId);
      if (found) return found;
    }
    const first = state.notes[0] || null;
    state.activeId = first ? first.id : null;
    return first;
  }

  /* =======================================================================
     7. Theme
     ======================================================================= */

  function applyTheme(theme, silent) {
    state.theme = theme === 'dark' ? 'dark' : 'light';
    els.html.classList.toggle('dark', state.theme === 'dark');
    els.html.style.colorScheme = state.theme;
    els.themeToggle?.setAttribute(
      'aria-label',
      state.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
    );
    if (!silent) {
      persistPrefs();
      showToast(state.theme === 'dark' ? 'Dark mode on' : 'Light mode on', state.theme === 'dark' ? 'moon' : 'sun');
    }
  }

  function toggleTheme() {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  }

  /* =======================================================================
     8. View mode (Edit | Split | Preview)
     ======================================================================= */

  function applyView(view, silent) {
    let next = view === 'edit' || view === 'preview' || view === 'split' ? view : 'split';
    if (state.isMobile && next === 'split') next = 'edit';
    state.view = next;

    const showEditor = next === 'edit' || next === 'split';
    const showPreview = next === 'preview' || next === 'split';

    els.paneEditor.classList.toggle('hidden', !showEditor);
    els.paneEditor.classList.toggle('flex', showEditor);
    els.panePreview.classList.toggle('hidden', !showPreview);

    // Split is meaningless on phones: hide the tab entirely.
    const splitTab = els.viewTabs.find((tab) => tab.getAttribute('data-view') === 'split');
    if (splitTab) {
      splitTab.classList.toggle('hidden', state.isMobile);
      splitTab.classList.toggle('inline-flex', !state.isMobile);
      if (state.isMobile) splitTab.setAttribute('tabindex', '-1');
    }

    els.viewTabs.forEach(function (tab) {
      const isActive = tab.getAttribute('data-view') === next;
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
      if (!(state.isMobile && tab.getAttribute('data-view') === 'split')) {
        tab.setAttribute('tabindex', isActive ? '0' : '-1');
      }
    });

    // Scroll sync only makes sense when both panes are visible.
    if (scrollSync) scrollSync.setEnabled(next === 'split' && !state.isMobile);

    if (!silent) persistPrefs();
    if (showPreview) renderPreviewNow();
  }

  function isSplitAvailable() {
    return !state.isMobile;
  }

  /* =======================================================================
     9. Sidebar
     ======================================================================= */

  function openSidebar() {
    if (!state.isMobile) return;
    els.sidebar.classList.remove('hidden');
    els.sidebar.classList.add('flex');
    els.sidebar.style.animation = prefersReducedMotion()
      ? 'none'
      : 'slide-in-left 220ms cubic-bezier(0.32, 0.72, 0, 1) both';
    els.sidebarBackdrop.classList.remove('hidden');
    els.menuButton?.setAttribute('aria-expanded', 'true');
    document.body.style.overflow = 'hidden';
    window.setTimeout(function () {
      els.searchInput?.focus({ preventScroll: true });
    }, 120);
  }

  function closeSidebar() {
    if (!els.sidebar || els.sidebar.classList.contains('hidden')) return;
    if (state.isMobile) {
      els.sidebar.style.animation = prefersReducedMotion()
        ? 'none'
        : 'slide-out-left 180ms cubic-bezier(0.32, 0.72, 0, 1) both';
      window.setTimeout(function () {
        if (!state.isMobile) return;
        els.sidebar.classList.add('hidden');
        els.sidebar.classList.remove('flex');
        els.sidebar.style.animation = '';
      }, prefersReducedMotion() ? 0 : 180);
    }
    els.sidebarBackdrop.classList.add('hidden');
    els.menuButton?.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
  }

  /* =======================================================================
     10. Sidebar rendering
     ======================================================================= */

  /** The collection with the active note overlaid by live editor values. */
  function displayNotes() {
    const live = getLiveActiveNote();
    if (!live) return state.notes;
    return state.notes.map(function (note) {
      if (note.id !== live.id) return note;
      return Object.assign({}, note, { title: live.title, content: live.content });
    });
  }

  /**
   * Pure filter used by both the UI and the test suite.
   * Matches case-insensitively against title OR content.
   */
  function filterNotes(notes, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return (notes || []).slice();
    return (notes || []).filter(function (note) {
      return (
        String(note.title || '').toLowerCase().indexOf(q) > -1 ||
        String(note.content || '').toLowerCase().indexOf(q) > -1
      );
    });
  }

  /** Notes currently visible in the sidebar (query applied). */
  function visibleNotes() {
    return filterNotes(displayNotes(), state.query);
  }

  function highlight(text, query) {
    const safe = escapeHtml(text);
    const q = String(query || '').trim();
    if (!q) return safe;
    const pattern = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return safe.replace(
        new RegExp('(' + pattern + ')', 'gi'),
        '<mark class="rounded-[2px] bg-amber-200/70 px-0.5 text-inherit dark:bg-amber-500/30">$1</mark>'
      );
    } catch (err) {
      return safe;
    }
  }

  function noteCardHtml(note) {
    const active = note.id === state.activeId;
    const title = note.title && note.title.trim() ? note.title : 'Untitled note';
    return (
      '<div role="listitem" class="mb-0.5">' +
      '<div role="button" tabindex="0" ' +
      'data-note-id="' + escapeHtml(note.id) + '" ' +
      'aria-current="' + (active ? 'true' : 'false') + '" ' +
      'class="note-card group relative w-full cursor-pointer rounded-md border border-transparent px-2.5 py-2 text-left hover:bg-white/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 dark:hover:bg-zinc-800/60">' +
        '<div class="flex items-start gap-2">' +
          '<div class="min-w-0 flex-1">' +
            '<div class="flex items-center gap-1.5">' +
              (note.isPinned ? '<i data-lucide="pin" class="h-3 w-3 shrink-0 text-zinc-400 dark:text-zinc-500"></i>' : '') +
              '<p class="note-title truncate text-[13px] font-medium leading-5 text-zinc-900 dark:text-zinc-100">' +
                highlight(title, state.query) +
              '</p>' +
            '</div>' +
            '<p class="note-card-preview mt-0.5 text-[11px] leading-[1.45] text-zinc-500 dark:text-zinc-400">' +
              highlight(excerpt(note.content), state.query) +
            '</p>' +
            '<p class="mt-1 text-[10px] font-medium uppercase tracking-wide text-zinc-400 dark:text-zinc-500">' +
              relativeTime(note.updatedAt) +
            '</p>' +
          '</div>' +
          '<div class="flex shrink-0 items-center gap-0.5">' +
            '<button type="button" data-action="pin" data-note-id="' + escapeHtml(note.id) + '" ' +
              'aria-label="' + (note.isPinned ? 'Unpin note' : 'Pin note') + '" ' +
              'title="' + (note.isPinned ? 'Unpin note' : 'Pin to top') + '" ' +
              'class="inline-flex h-6 w-6 items-center justify-center rounded text-zinc-400 opacity-0 transition-all hover:bg-zinc-200/70 hover:text-zinc-900 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 group-hover:opacity-100 dark:hover:bg-zinc-700/60 dark:hover:text-zinc-100 ' +
              (note.isPinned ? 'opacity-100 text-zinc-700 dark:text-zinc-300' : '') + '">' +
              '<i data-lucide="pin" class="h-3 w-3"></i>' +
            '</button>' +
            '<button type="button" data-action="delete" data-note-id="' + escapeHtml(note.id) + '" ' +
              'aria-label="Delete note" title="Delete note" ' +
              'class="inline-flex h-6 w-6 items-center justify-center rounded text-zinc-400 opacity-0 transition-all hover:bg-red-100 hover:text-red-600 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400 group-hover:opacity-100 dark:hover:bg-red-950/50 dark:hover:text-red-400">' +
              '<i data-lucide="trash-2" class="h-3 w-3"></i>' +
            '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '</div>'
    );
  }

  function sectionLabelHtml(text, count) {
    return (
      '<div class="flex items-center gap-1.5 px-2.5 pb-1 pt-2">' +
      '<span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">' +
      escapeHtml(text) +
      '</span>' +
      '<span class="h-px flex-1 bg-zinc-200 dark:bg-zinc-800"></span>' +
      '<span class="text-[10px] tabular-nums text-zinc-400 dark:text-zinc-500">' + count + '</span>' +
      '</div>'
    );
  }

  function renderSidebar() {
    if (!els.notesList) return;

    const visible = visibleNotes();
    els.noteCount.textContent = String(visible.length);
    els.clearSearch.classList.toggle('hidden', !state.query);
    els.clearSearch.classList.toggle('flex', Boolean(state.query));

    if (state.notes.length === 0) {
      els.notesList.innerHTML =
        '<div class="px-3 py-10 text-center">' +
        '<p class="text-xs font-medium text-zinc-600 dark:text-zinc-400">No notes yet</p>' +
        '<p class="mt-1 text-[11px] leading-relaxed text-zinc-400 dark:text-zinc-500">Create your first note to get started.</p>' +
        '</div>';
      return;
    }

    if (visible.length === 0) {
      els.notesList.innerHTML =
        '<div class="px-3 py-10 text-center">' +
        '<p class="text-xs font-medium text-zinc-600 dark:text-zinc-400">No matches</p>' +
        '<p class="mt-1 text-[11px] leading-relaxed text-zinc-400 dark:text-zinc-500">Nothing found for “' +
        escapeHtml(state.query) + '”.</p>' +
        '</div>';
      return;
    }

    const pinned = visible.filter((n) => n.isPinned);
    const rest = visible.filter((n) => !n.isPinned);

    let html = '';
    if (pinned.length) {
      html += sectionLabelHtml('Pinned', pinned.length);
      html += pinned.map(noteCardHtml).join('');
    }
    if (rest.length) {
      if (pinned.length) html += '<div class="h-1"></div>';
      html += sectionLabelHtml(pinned.length ? 'Notes' : 'All notes', rest.length);
      html += rest.map(noteCardHtml).join('');
    }

    els.notesList.innerHTML = html;
    refreshIcons();
  }

  /* =======================================================================
     11. Editor + preview rendering
     ======================================================================= */

  function renderEditor(note) {
    if (!els.editor) return;
    els.titleInput.value = note ? note.title : '';
    els.editor.value = note ? note.content : '';
    els.editor.disabled = !note;
    els.titleInput.disabled = !note;
    els.pinButton.disabled = !note;
    els.deleteButton.disabled = !note;
    els.exportMdButton.disabled = !note;
    updateStats();
  }

  /** Immediate preview paint (used on note switch / view switch). */
  function renderPreviewNow() {
    const note = getLiveActiveNote();
    const html = note ? NoteEditor.render(note.content) : '';
    els.preview.innerHTML = html;
    NoteEditor.activateCheckboxes(els.preview);
    refreshIcons(); // no-op unless the HTML introduced icon placeholders
  }

  const renderPreviewDebounced = NoteEditor.debounce(renderPreviewNow, TIMING.render);

  /** Called from the typing path — debounced so marked runs at most ~7×/s. */
  function renderPreview() {
    renderPreviewDebounced();
  }

  function updateStats() {
    const note = getLiveActiveNote();
    const s = NoteEditor.stats(note ? note.content : '');

    els.statWords.textContent = s.wordCount + (s.wordCount === 1 ? ' word' : ' words');
    els.statChars.textContent = s.charCount + (s.charCount === 1 ? ' char' : ' chars');
    els.statReading.textContent = s.readingTime + ' min read';
    els.statChars.title = s.charCount + ' characters (' + s.charCountNoSpaces + ' without spaces)';
  }

  const updateStatsDebounced = NoteEditor.debounce(updateStats, TIMING.stats);

  function updateCursorStat(position) {
    if (!els.statCursor || !position) return;
    els.statCursor.textContent = 'Ln ' + position.line + ', Col ' + position.column;
  }

  /**
   * Sync chrome with the active note AND compute the empty states.
   * main area shows: no-notes empty state / no-search-results state / panes.
   */
  function syncChrome() {
    const note = getActiveNote();
    const hasNote = Boolean(note);
    const hasAnyNotes = state.notes.length > 0;
    const visible = visibleNotes();
    const showNoResults = hasAnyNotes && visible.length === 0 && Boolean(state.query.trim());
    const showEmpty = !hasAnyNotes;

    els.emptyState.classList.toggle('hidden', !showEmpty);
    els.emptyState.classList.toggle('flex', showEmpty);

    if (els.noResultsState) {
      els.noResultsState.classList.toggle('hidden', !showNoResults);
      els.noResultsState.classList.toggle('flex', showNoResults);
      if (showNoResults && els.noResultsQuery) {
        els.noResultsQuery.textContent = '“' + state.query.trim() + '”';
      }
    }

    // Toolbar is inert without an active note.
    if (els.toolbarButtons) {
      els.toolbarButtons.classList.toggle('pointer-events-none', !hasNote);
      els.toolbarButtons.classList.toggle('opacity-40', !hasNote);
      els.toolbarButtons.setAttribute('aria-disabled', hasNote ? 'false' : 'true');
    }

    if (!hasNote && els.statCursor) els.statCursor.textContent = 'Ln 1, Col 1';

    if (note) {
      // Never clobber what the user is typing: the title input is only synced
      // when it isn't the focused element (its `input` handler owns it).
      if (document.activeElement !== els.titleInput) {
        els.titleInput.value = note.title;
      }
      els.pinButton.setAttribute('aria-pressed', note.isPinned ? 'true' : 'false');
      els.pinButton.title = note.isPinned ? 'Unpin note' : 'Pin note';
      els.pinButton.setAttribute('aria-label', note.isPinned ? 'Unpin note' : 'Pin note');
      els.pinButton.classList.toggle('text-zinc-900', note.isPinned);
      els.pinButton.classList.toggle('dark:text-zinc-100', note.isPinned);
      els.pinButton.classList.toggle('bg-zinc-100', note.isPinned);
      els.pinButton.classList.toggle('dark:bg-zinc-800', note.isPinned);

      els.statUpdated.textContent = 'Edited ' + fullTimestamp(note.updatedAt);
      els.statUpdated.title = fullTimestamp(note.updatedAt);
    } else {
      els.pinButton.setAttribute('aria-pressed', 'false');
      els.statUpdated.textContent = '—';
    }

    renderPinIcon(note ? note.isPinned : false);
  }

  function renderPinIcon(isPinned) {
    if (!els.pinButton) return;
    const existing = els.pinButton.querySelector('i, svg');
    if (existing) existing.remove();
    const icon = document.createElement('i');
    icon.setAttribute('data-lucide', 'pin');
    icon.className = 'h-4 w-4';
    if (isPinned) icon.classList.add('fill-current');
    els.pinButton.appendChild(icon);
    refreshIcons();
  }

  /* =======================================================================
     12. Note operations
     ======================================================================= */

  function selectNote(id, options) {
    const opts = options || {};
    const note = NoteStorage.findNote(state.notes, id);
    if (!note) return;

    state.activeId = id;
    persistPrefs();

    renderEditor(note);
    renderPreviewNow();
    renderSidebar();
    syncChrome();
    setSaveStatus('idle');

    if (state.isMobile) closeSidebar();

    if (opts.focus) {
      if (opts.focus === 'title') {
        els.titleInput.focus();
        els.titleInput.select();
      } else {
        els.editor.focus();
        const end = els.editor.value.length;
        els.editor.setSelectionRange(end, end);
      }
    }
  }

  function createNote() {
    const note = NoteStorage.createNote({ title: '', content: '', isPinned: false });
    state.notes = NoteStorage.sortNotes(state.notes.concat([note]));
    const ok = persistNotes();
    if (!ok) setSaveStatus('error');

    state.activeId = note.id;
    persistPrefs();

    renderSidebar();
    selectNote(note.id, { focus: 'title' });

    if (state.isMobile && state.view === 'preview') applyView('edit', true);
    showToast('New note created', 'file-plus');
    return note;
  }

  /* --- save pipeline ---------------------------------------------------- */

  function scheduleSave() {
    setSaveStatus('saving');
    window.clearTimeout(timers.save);
    timers.save = window.setTimeout(function () {
      commitSave();
    }, TIMING.save);
  }

  /** Flush helper for Cmd/Ctrl+S, blur, pagehide and beforeunload. */
  function commitSave() {
    window.clearTimeout(timers.save);
    timers.save = null;

    const note = getActiveNote();
    if (!note) return;

    const title = els.titleInput.value.trim();
    const content = els.editor.value;

    if (title === note.title && content === note.content) {
      setSaveStatus('saved');
      window.clearTimeout(timers.saved);
      timers.saved = window.setTimeout(function () {
        setSaveStatus('idle');
      }, 1200);
      return;
    }

    state.notes = NoteStorage.updateNote(state.notes, note.id, {
      title: title,
      content: content,
      updatedAt: Date.now(),
    });
    state.notes = NoteStorage.sortNotes(state.notes);

    const ok = persistNotes();
    if (!ok) return;

    setSaveStatus('saved');
    window.clearTimeout(timers.saved);
    timers.saved = window.setTimeout(function () {
      setSaveStatus('idle');
    }, 1400);

    patchActiveCard();
    syncChrome();
  }

  function forceSave() {
    // Flush any pending preview paint so the DOM matches storage.
    renderPreviewDebounced.flush();
    commitSave();
    const err = NoteStorage.getLastError();
    if (err && (err.type === 'quota' || err.type === 'write')) {
      setSaveStatus('error');
      showToast(err.message || 'Could not save', 'alert-triangle');
      return false;
    }
    flashSaved('Saved to this browser');
    showToast('Note saved', 'check-circle-2');
    return true;
  }

  function togglePin(id) {
    const note = NoteStorage.findNote(state.notes, id);
    if (!note) return;

    state.notes = NoteStorage.sortNotes(NoteStorage.togglePin(state.notes, id));
    persistNotes();
    renderSidebar();
    syncChrome();
    showToast(note.isPinned ? 'Note unpinned' : 'Note pinned to top', 'pin');
  }

  /* =======================================================================
     13. Delete dialog
     ======================================================================= */

  function openDeleteDialog(id) {
    const note = NoteStorage.findNote(state.notes, id);
    if (!note) return;

    state.pendingDeleteId = id;
    const label = note.title && note.title.trim() ? note.title : 'Untitled note';
    els.deleteDialogNoteTitle.textContent = '“' + label + '”';

    els.deleteDialog.classList.remove('hidden');
    els.deleteDialog.classList.add('flex');
    document.body.style.overflow = 'hidden';

    window.setTimeout(function () {
      els.deleteCancel.focus();
    }, 30);
  }

  function closeDeleteDialog() {
    state.pendingDeleteId = null;
    els.deleteDialog.classList.add('hidden');
    els.deleteDialog.classList.remove('flex');
    document.body.style.overflow = '';
  }

  function confirmDelete() {
    const id = state.pendingDeleteId;
    if (!id) return;

    const wasActive = id === state.activeId;
    state.notes = NoteStorage.deleteNote(state.notes, id);
    persistNotes();
    closeDeleteDialog();

    if (wasActive) {
      const next = state.notes[0] || null;
      state.activeId = next ? next.id : null;
      persistPrefs();

      if (next) {
        selectNote(next.id);
      } else {
        renderEditor(null);
        renderPreviewNow();
        renderSidebar();
        syncChrome();
        // Nothing left to show in the panes — reveal the empty state.
        els.paneEditor.classList.add('hidden');
      }
    } else {
      renderSidebar();
      syncChrome();
    }

    showToast('Note deleted', 'trash-2');
  }

  /* =======================================================================
     14. Import / export
     ======================================================================= */

  function handleExportMarkdown() {
    const note = getActiveNote();
    if (!note) {
      showToast('No note to export', 'alert-triangle');
      return;
    }
    commitSave();
    NoteStorage.exportNoteAsMarkdown(getLiveActiveNote());
    showToast('Exported as .md', 'download');
  }

  function handleBackupJson() {
    commitSave();
    if (!state.notes.length) {
      showToast('Nothing to back up yet', 'alert-triangle');
      return;
    }
    NoteStorage.exportBackup(state.notes);
    showToast('Backup downloaded (' + state.notes.length + ' notes)', 'hard-drive-download');
  }

  function handleImportClick() {
    els.importInput.value = '';
    els.importInput.click();
  }

  function handleImportFile(file) {
    if (!file) return;

    NoteStorage.importFile(file, state.notes)
      .then(function (result) {
        state.notes = NoteStorage.sortNotes(result.notes);
        if (!persistNotes()) return;

        const imported = result.added + result.updated;
        const touched = (result.ids || [])
          .map((id) => NoteStorage.findNote(state.notes, id))
          .filter(Boolean)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        const target = touched[0] || state.notes[0] || null;

        renderSidebar();
        if (target) selectNote(target.id);
        else {
          renderEditor(null);
          renderPreviewNow();
          syncChrome();
        }

        showToast(
          imported === 1 && result.title
            ? 'Imported “' + result.title + '”'
            : 'Imported ' + imported + ' note' + (imported === 1 ? '' : 's'),
          'upload'
        );
      })
      .catch(function (err) {
        showToast(err && err.message ? err.message : 'Import failed', 'alert-triangle');
      });
  }

  /* =======================================================================
     15. Toolbar
     ======================================================================= */

  function buildToolbar() {
    if (!els.toolbarButtons) return;
    els.toolbarButtons.innerHTML = NoteEditor.buildToolbarHtml(escapeHtml);
    refreshIcons();
  }

  function handleToolbarClick(event) {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const actionName = button.getAttribute('data-action');
    if (!NoteEditor.ACTIONS[actionName]) return;

    NoteEditor.applyAction(els.editor, actionName);

    // Show the change immediately; the save + sidebar stay debounced.
    renderPreviewNow();
    updateStats();
    scheduleSave();
  }

  /* =======================================================================
     16. Preview checkbox wiring
     ======================================================================= */

  function handleTaskToggle(taskIndex, checked) {
    const note = getActiveNote();
    if (!note) return;

    const nextContent = NoteEditor.toggleTaskAt(els.editor.value, taskIndex);
    if (nextContent === els.editor.value) return; // stale click, no-op

    els.editor.value = nextContent;
    commitSave();          // persist right away — this is a deliberate action
    renderPreviewNow();    // re-render so the box + any derived styles update
    updateStats();
    showToast(checked ? 'Marked complete' : 'Marked incomplete', 'check-square');
  }

  /* =======================================================================
     17. Search
     ======================================================================= */

  function applySearch(query) {
    state.query = String(query || '');
    renderSidebar();
    syncChrome();
    if (state.isMobile) closeSidebar();
  }

  const applySearchDebounced = NoteEditor.debounce(applySearch, TIMING.search);

  function clearSearch() {
    els.searchInput.value = '';
    applySearchDebounced.cancel();
    applySearch('');
    els.searchInput.focus();
  }

  /* =======================================================================
     18. Global keyboard shortcuts
     ======================================================================= */

  function handleGlobalKeydown(event) {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const key = (event.key || '').toLowerCase();

    if (event.key === 'Escape') {
      if (!els.deleteDialog.classList.contains('hidden')) {
        event.preventDefault();
        closeDeleteDialog();
        return;
      }
      if (state.isMobile && !els.sidebar.classList.contains('hidden')) {
        event.preventDefault();
        closeSidebar();
        return;
      }
      if (els.searchInput === document.activeElement && state.query) {
        event.preventDefault();
        clearSearch();
      }
      return;
    }

    if (!mod) return;

    if (key === 'n') { event.preventDefault(); createNote(); return; }

    if (key === 'f') {
      event.preventDefault();
      if (state.isMobile) openSidebar();
      els.searchInput.focus();
      els.searchInput.select();
      return;
    }

    if (key === 's') { event.preventDefault(); forceSave(); return; }

    if (key === '1') { event.preventDefault(); applyView('edit'); return; }
    if (key === '2') { event.preventDefault(); if (isSplitAvailable()) applyView('split'); return; }
    if (key === '3') { event.preventDefault(); applyView('preview'); return; }

    if (key === 'd' && event.shiftKey) { event.preventDefault(); toggleTheme(); }
  }

  /* =======================================================================
     19. Event listeners
     ======================================================================= */

  let scrollSync = null;
  let detachCheckboxes = null;

  /**
   * Cheap, synchronous patch of the *active* card only.
   *
   * Typing used to rebuild the whole list (innerHTML for every note + a
   * lucide re-scan). With a few hundred notes that is the main source of
   * input lag, so the hot path now rewrites two text nodes and leaves the
   * structural rebuild to the trailing debounce below.
   */
  function patchActiveCard() {
    if (!els.notesList) return;
    const note = getActiveNote();
    if (!note) return;

    const card = els.notesList.querySelector(
      '[data-note-id="' + (window.CSS && CSS.escape ? CSS.escape(note.id) : note.id) + '"]'
    );
    if (!card) return; // card not rendered yet (first keystroke of a new note)

    const titleNode = card.querySelector('.note-title');
    const previewNode = card.querySelector('.note-card-preview');

    const liveTitle = els.titleInput ? els.titleInput.value.trim() : note.title;
    const liveContent = els.editor ? els.editor.value : note.content;

    if (titleNode) titleNode.textContent = liveTitle || 'Untitled note';
    if (previewNode) previewNode.textContent = excerpt(liveContent);
  }

  /** Trailing-debounced structural rebuild for high-frequency callers. */
  const scheduleSidebarRender = NoteEditor.debounce(renderSidebar, TIMING.sidebar);

  function bindEvents() {
    /* ---- mobile drawer ---- */
    els.menuButton?.addEventListener('click', openSidebar);
    els.sidebarBackdrop?.addEventListener('click', closeSidebar);
    els.sidebarClose?.addEventListener('click', closeSidebar);

    /* ---- new note ---- */
    els.newNoteButton?.addEventListener('click', createNote);
    els.emptyNewNote?.addEventListener('click', createNote);
    els.noResultsClear?.addEventListener('click', clearSearch);

    /* ---- theme ---- */
    els.themeToggle?.addEventListener('click', toggleTheme);

    /* ---- view switcher ---- */
    els.viewTabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        applyView(tab.getAttribute('data-view'));
      });
    });

    /* ---- title ---- */
    els.titleInput?.addEventListener('input', function () {
      patchActiveCard();
      scheduleSidebarRender();
      scheduleSave();
    });

    els.titleInput?.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        els.editor.focus();
        els.editor.setSelectionRange(0, 0);
      }
    });

    els.titleInput?.addEventListener('blur', function () {
      if (timers.save) commitSave();
    });

    els.pinButton?.addEventListener('click', function () {
      if (state.activeId) togglePin(state.activeId);
    });

    els.deleteButton?.addEventListener('click', function () {
      if (state.activeId) openDeleteDialog(state.activeId);
    });

    /* ---- editor typing: every heavy task is debounced ---- */
    els.editor?.addEventListener('input', function () {
      patchActiveCard();       // ~0.1 ms — two text nodes
      renderPreview();         // 150 ms debounce
      updateStatsDebounced();  // 100 ms debounce
      scheduleSidebarRender(); // 220 ms trailing rebuild
      scheduleSave();          // 400 ms debounce
    });

    els.editor?.addEventListener('blur', function () {
      if (timers.save) commitSave();
    });

    /* ---- toolbar ---- */
    els.toolbarButtons?.addEventListener('click', handleToolbarClick);
    els.toolbarButtons?.addEventListener('mousedown', function (event) {
      if (event.target.closest('button')) event.preventDefault();
    });

    /* ---- sidebar list (delegated) ---- */
    els.notesList?.addEventListener('click', function (event) {
      const actionButton = event.target.closest('button[data-action]');
      if (actionButton) {
        event.stopPropagation();
        const id = actionButton.getAttribute('data-note-id');
        const action = actionButton.getAttribute('data-action');
        if (action === 'pin') togglePin(id);
        if (action === 'delete') openDeleteDialog(id);
        return;
      }
      const card = event.target.closest('[data-note-id]');
      if (card) selectNote(card.getAttribute('data-note-id'));
    });

    els.notesList?.addEventListener('keydown', function (event) {
      const card = event.target.closest('[data-note-id][role="button"]');
      if (!card) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectNote(card.getAttribute('data-note-id'));
      }
    });

    /* ---- search (debounced filtering) ---- */
    els.searchInput?.addEventListener('input', function (event) {
      const value = event.target.value;
      state.query = value; // keep state immediate so the clear button reacts
      els.clearSearch.classList.toggle('hidden', !value);
      els.clearSearch.classList.toggle('flex', Boolean(value));
      applySearchDebounced(value);
    });

    els.clearSearch?.addEventListener('click', clearSearch);

    /* ---- import / export ---- */
    els.exportMdButton?.addEventListener('click', handleExportMarkdown);
    els.backupJsonButton?.addEventListener('click', handleBackupJson);
    els.importButton?.addEventListener('click', handleImportClick);
    els.importInput?.addEventListener('change', function (event) {
      const file = event.target.files && event.target.files[0];
      handleImportFile(file);
    });

    /* ---- delete dialog ---- */
    els.deleteCancel?.addEventListener('click', closeDeleteDialog);
    els.deleteDialogBackdrop?.addEventListener('click', closeDeleteDialog);
    els.deleteConfirm?.addEventListener('click', confirmDelete);

    els.deleteDialog?.addEventListener('keydown', function (event) {
      if (event.key !== 'Tab') return;
      const focusables = [els.deleteCancel, els.deleteConfirm].filter(Boolean);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });

    /* ---- global shortcuts ---- */
    document.addEventListener('keydown', handleGlobalKeydown);

    /* ---- preview checkboxes (delegated, survives re-renders) ---- */
    detachCheckboxes = NoteEditor.attachCheckboxInteractions(els.preview, handleTaskToggle);

    /* ---- proportional scroll sync ---- */
    scrollSync = NoteEditor.attachScrollSync(els.editor, els.panePreview);
    scrollSync.setEnabled(false);

    /* ---- viewport ---- */
    window.addEventListener('resize', NoteEditor.debounce(handleViewportChange, 150));
    window.addEventListener('orientationchange', function () {
      window.setTimeout(handleViewportChange, 200);
    });

    /* ---- flush pending work before the page goes away ---- */
    const flushAll = function () {
      renderPreviewDebounced.cancel();
      if (timers.save) commitSave();
    };
    window.addEventListener('beforeunload', flushAll);
    window.addEventListener('pagehide', flushAll);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flushAll();
    });
  }

  /* =======================================================================
     20. Responsive behaviour
     ======================================================================= */

  function handleViewportChange() {
    const wasMobile = state.isMobile;
    state.isMobile = isMobileViewport();

    if (wasMobile === state.isMobile) return;

    if (state.isMobile) {
      els.sidebar.classList.add('hidden');
      els.sidebar.classList.remove('flex');
      els.sidebar.style.animation = '';
      els.sidebarBackdrop.classList.add('hidden');
      document.body.style.overflow = '';
      els.menuButton?.setAttribute('aria-expanded', 'false');
      applyView(state.view === 'split' ? 'edit' : state.view, true);
    } else {
      els.sidebar.classList.remove('hidden');
      els.sidebar.classList.add('flex');
      els.sidebar.style.animation = '';
      els.sidebarBackdrop.classList.add('hidden');
      document.body.style.overflow = '';
      applyView(state.view, true);
    }
  }

  /* =======================================================================
     21. Boot sequence
     ======================================================================= */

  function init() {
    state.isMobile = isMobileViewport();
    const prefs = NoteStorage.loadPrefs();

    // Theme — the inline pre-paint script already set the class.
    state.theme = els.html.classList.contains('dark') ? 'dark' : 'light';
    if (prefs.theme === 'dark' || prefs.theme === 'light') state.theme = prefs.theme;
    applyTheme(state.theme, true);

    // Notes
    state.notes = NoteStorage.loadNotes();
    state.activeId = prefs.activeId || null;

    // Markdown engine
    NoteEditor.configureMarked();

    // Chrome + listeners
    buildToolbar();
    bindEvents();

    // View
    const initialView = state.isMobile
      ? prefs.view === 'preview' ? 'preview' : 'edit'
      : prefs.view || 'split';
    applyView(initialView, true);

    // Drawer default state
    if (state.isMobile) {
      els.sidebar.classList.add('hidden');
      els.sidebar.classList.remove('flex');
    } else {
      els.sidebar.classList.remove('hidden');
      els.sidebar.classList.add('flex');
    }

    // First paint
    const active = resolveActiveNote();
    renderSidebar();
    if (active) {
      selectNote(active.id);
    } else {
      renderEditor(null);
      renderPreviewNow();
      syncChrome();
    }
    setSaveStatus('idle');

    // Storage health check
    if (!NoteStorage.isStorageAvailable()) {
      showToast('This browser blocks local storage — notes will not persist', 'alert-triangle');
    }

    // Editor behaviour
    NoteEditor.attach(els.editor, {
      onChange: function () {
        patchActiveCard();
        renderPreview();
        updateStatsDebounced();
        scheduleSidebarRender();
        scheduleSave();
      },
      onSave: forceSave,
      onSelectionChange: updateCursorStat,
    });

    refreshIcons();
    window.addEventListener('load', refreshIcons);

    state.initialized = true;

    if (!prefs.activeId && state.notes.length === 1 && state.notes[0].isPinned) {
      window.setTimeout(function () {
        showToast('Welcome note loaded — press New to start writing', 'sparkles');
      }, 700);
    }

    // Small debug/testing surface (harmless in production).
    window.MarkdownNotes = {
      state: state,
      els: els,
      TIMING: TIMING,
      selectNote: selectNote,
      createNote: createNote,
      saveNow: forceSave,
      setView: applyView,
      setTheme: applyTheme,
      applySearch: applySearch,
      filterNotes: filterNotes,
      visibleNotes: visibleNotes,
      renderPreviewNow: renderPreviewNow,
      renderSidebar: renderSidebar,
      patchActiveCard: patchActiveCard,
      syncChrome: syncChrome,
      togglePin: togglePin,
      deleteActive: function () {
        if (!state.activeId) return;
        openDeleteDialog(state.activeId);
      },
      confirmDelete: confirmDelete,
      /**
       * Drain every pending debounced task: preview paint, statistics,
       * sidebar rebuild, search filter and the auto-save.
       * Used by tests (and handy in DevTools) to reach a deterministic state
       * without waiting on timers.
       */
      flush: function () {
        renderPreviewDebounced.flush();
        updateStatsDebounced.flush();
        scheduleSidebarRender.flush();
        applySearchDebounced.flush();
        window.clearTimeout(timers.save);
        timers.save = null;
        commitSave();
      },
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
