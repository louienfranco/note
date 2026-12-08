/* ==========================================================================
   storage.js — Persistence layer (localStorage CRUD + Import / Export)
   --------------------------------------------------------------------------
   Exposes a single global: window.NoteStorage

   Hardening notes (v2):
     • Every localStorage access is wrapped in try/catch. QuotaExceededError,
       disabled storage and corrupted JSON are all recoverable — the app falls
       back to an in-memory collection so nothing crashes mid-session.
     • Storage keys are configurable via `configure()`, which lets the test
       suite run in an isolated namespace (`md_notes_test_env`) and restore the
       user's real keys afterwards.
     • `lastError` surfaces the most recent failure so the UI can react
       (e.g. show "Save failed" in the status bar) instead of failing silently.
   ========================================================================== */

(function (global) {
  'use strict';

  /* ---------------------------------------------------------------------
     Constants
     --------------------------------------------------------------------- */
  const DEFAULT_NOTES_KEY = 'mdnotes:notes:v1';
  const DEFAULT_PREFS_KEY = 'mdnotes:prefs:v1';
  const SCHEMA_VERSION = 2;

  /** Mutable so tests can point at an isolated namespace. */
  const keys = {
    notes: DEFAULT_NOTES_KEY,
    prefs: DEFAULT_PREFS_KEY,
  };

  /** Most recent storage failure (null when healthy). */
  let lastError = null;

  /* ---------------------------------------------------------------------
     Small helpers
     --------------------------------------------------------------------- */

  /** Collision-safe id generator (no external deps). */
  function uid() {
    const rand = Math.random().toString(36).slice(2, 8);
    return 'n_' + Date.now().toString(36) + '_' + rand;
  }

  /** Turn a title into a filesystem-friendly slug. */
  function slugify(text, fallback) {
    const slug = String(text || '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return slug || fallback || 'note';
  }

  /** Deterministic (rough) title extraction from raw markdown. */
  function deriveTitleFromMarkdown(markdown, filename) {
    const source = String(markdown || '');
    const headingMatch = source.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m);
    if (headingMatch && headingMatch[1]) return headingMatch[1].trim().slice(0, 120);

    const firstLine = source
      .split('\n')
      .map((l) => l.replace(/^[\s>*\-+]+/, '').trim())
      .find((l) => l.length > 0);
    if (firstLine) return firstLine.slice(0, 120);

    if (filename) return filename.replace(/\.[^.]+$/, '');
    return 'Untitled note';
  }

  /** True when localStorage is usable at all (Safari private mode etc.). */
  function isStorageAvailable() {
    try {
      const probe = '__mdnotes_probe__';
      global.localStorage.setItem(probe, '1');
      global.localStorage.removeItem(probe);
      return true;
    } catch (err) {
      return false;
    }
  }

  /* ---------------------------------------------------------------------
     Raw key access — the ONLY places that touch localStorage
     --------------------------------------------------------------------- */

  function readRaw(key) {
    try {
      return global.localStorage.getItem(key);
    } catch (err) {
      lastError = { type: 'read', message: String(err && err.message), error: err };
      return null;
    }
  }

  function writeRaw(key, value) {
    try {
      global.localStorage.setItem(key, value);
      lastError = null;
      return true;
    } catch (err) {
      const isQuota =
        err &&
        (err.name === 'QuotaExceededError' ||
          err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
          err.code === 22 ||
          err.code === 1014);
      lastError = {
        type: isQuota ? 'quota' : 'write',
        message: isQuota
          ? 'Storage is full — export a backup and delete some notes.'
          : String(err && err.message),
        error: err,
      };
      return false;
    }
  }

  function removeRaw(key) {
    try {
      global.localStorage.removeItem(key);
      return true;
    } catch (err) {
      lastError = { type: 'remove', message: String(err && err.message), error: err };
      return false;
    }
  }

  /* ---------------------------------------------------------------------
     Configuration (used by the test suite for data isolation)
     --------------------------------------------------------------------- */

  /**
   * Point the module at a different namespace.
   * @param {{notesKey?: string, prefsKey?: string}} options
   */
  function configure(options) {
    const opts = options || {};
    keys.notes = opts.notesKey || DEFAULT_NOTES_KEY;
    keys.prefs = opts.prefsKey || DEFAULT_PREFS_KEY;
    return { notesKey: keys.notes, prefsKey: keys.prefs };
  }

  /**
   * Support `index.html?storageNS=<namespace>` for a fully isolated instance.
   *
   * This exists so the automated test suite can boot the real app in an iframe
   * against throw-away keys — the user's real notes are never touched. It also
   * doubles as a lightweight "profiles" feature (e.g. ?storageNS=work).
   */
  function applyNamespaceFromUrl() {
    try {
      if (typeof location === 'undefined' || !location.search) return null;
      const ns = new URLSearchParams(location.search).get('storageNS');
      if (!ns) return null;
      const safe = String(ns).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
      if (!safe) return null;
      keys.notes = 'mdnotes:' + safe + ':notes:v1';
      keys.prefs = 'mdnotes:' + safe + ':prefs:v1';
      return { notesKey: keys.notes, prefsKey: keys.prefs };
    } catch (err) {
      return null;
    }
  }

  /** Explicitly list the keys this module currently owns (for diagnostics). */
  function ownKeys() {
    return [keys.notes, keys.prefs];
  }

  function keys_() {
    return { notesKey: keys.notes, prefsKey: keys.prefs };
  }

  function getLastError() {
    return lastError;
  }

  /* ---------------------------------------------------------------------
     Default content — one comprehensive welcome note
     --------------------------------------------------------------------- */
  const WELCOME_MARKDOWN = [
    '# Welcome to Markdown Notes',
    '',
    'A clean, local-first writing space built with **Vanilla JavaScript**, **Tailwind CSS** and a strictly shadcn/ui inspired interface. Everything is stored in your browser — nothing leaves this device.',
    '',
    '## Getting started',
    '',
    '1. Press **New note** in the sidebar (or `Cmd/Ctrl + N`).',
    '2. Write in the left pane — the preview refreshes as you type.',
    '3. Toggle the header tabs between **Edit**, **Split** and **Preview**.',
    '4. Your work is saved automatically. Press `Cmd/Ctrl + S` to force a save.',
    '',
    '## Text formatting',
    '',
    'You can make text **bold**, *italic*, ***both at once***, ~~struck through~~, or `inline code`.',
    'Links look like this: [shadcn/ui documentation](https://ui.shadcn.com).',
    '',
    '> Good writing is clear thinking made visible.',
    '> — paraphrasing William Zinsser',
    '',
    '## Lists',
    '',
    '- Unordered item one',
    '- Unordered item two',
    '  - Nested item',
    '  - Another nested item',
    '',
    '1. Ordered item one',
    '2. Ordered item two',
    '3. Ordered item three',
    '',
    '### Checklists',
    '',
    'Click these boxes in the **Preview** pane — the Markdown updates itself.',
    '',
    '- [x] Install the formatting toolbar',
    '- [x] Wire up auto-save to `localStorage`',
    '- [ ] Write your first real note',
    '- [ ] Export a backup to JSON',
    '',
    '## Code',
    '',
    'Inline code uses single backticks: `const answer = 42`.',
    '',
    '```js',
    '// Fenced code blocks get syntax-friendly typography',
    'function readingTime(wordCount, wpm = 200) {',
    '  return Math.max(1, Math.ceil(wordCount / wpm));',
    '}',
    '',
    'console.log(readingTime(420)); // 3',
    '```',
    '',
    '## Tables',
    '',
    '| Shortcut | Action |',
    '| --- | --- |',
    '| `Cmd/Ctrl + B` | Bold |',
    '| `Cmd/Ctrl + I` | Italic |',
    '| `Cmd/Ctrl + S` | Save |',
    '| `Tab` | Indent 2 spaces |',
    '',
    '## Keyboard shortcuts',
    '',
    '- `Cmd/Ctrl + B` — **bold**',
    '- `Cmd/Ctrl + I` — *italic*',
    '- `Cmd/Ctrl + S` — save (browser save dialog is suppressed)',
    '- `Tab` / `Shift + Tab` — indent / outdent',
    '- `Esc` — close the mobile sidebar or an open dialog',
    '',
    '## Data portability',
    '',
    'Everything you write belongs to you.',
    '',
    '- **Export .md** — downloads the active note as plain Markdown.',
    '- **Backup JSON** — downloads every note as a JSON archive.',
    '- **Import JSON/MD** — restores an archive, or adds a `.md` file as a new note.',
    '',
    '---',
    '',
    '### Markdown cheat sheet',
    '',
    '```md',
    '# H1          ## H2          ### H3',
    '**bold**      *italic*       ~~strike~~',
    '> quote       `code`         [label](url)',
    '- bullet      - [ ] task     | a | b |',
    '```',
    '',
    'Happy writing. ✍️',
  ].join('\n');

  /** Factory so the welcome note always gets a fresh id + timestamp. */
  function createWelcomeNote() {
    return {
      id: uid(),
      title: 'Welcome to Markdown Notes',
      content: WELCOME_MARKDOWN,
      updatedAt: Date.now(),
      isPinned: true,
    };
  }

  /* ---------------------------------------------------------------------
     Normalisation — never trust data coming out of localStorage / imports
     --------------------------------------------------------------------- */
  function normalizeNote(raw) {
    const note = raw && typeof raw === 'object' ? raw : {};
    const content = typeof note.content === 'string' ? note.content : '';
    const updatedAt = Number.isFinite(Number(note.updatedAt))
      ? Number(note.updatedAt)
      : Date.now();

    // `title` is kept verbatim when it is a string — including "" for a brand
    // new note, which must keep showing the "Untitled note" placeholder.
    // Only a missing/non-string title is derived from the content.
    const title =
      typeof note.title === 'string'
        ? note.title.trim().slice(0, 200)
        : deriveTitleFromMarkdown(content);

    return {
      id: typeof note.id === 'string' && note.id ? note.id : uid(),
      title: title,
      content,
      updatedAt,
      isPinned: Boolean(note.isPinned),
    };
  }

  /* ---------------------------------------------------------------------
     Notes CRUD
     --------------------------------------------------------------------- */

  /**
   * Read the full note collection.
   * Seeds the welcome note on the very first load (or if storage is corrupt).
   */
  function loadNotes() {
    const raw = readRaw(keys.notes);
    let parsed = null;

    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        // Corrupted payload: keep a forensic copy before reseeding so the user
        // can still recover their text manually.
        writeRaw(keys.notes + ':corrupt:' + Date.now(), raw);
        lastError = { type: 'parse', message: 'Saved notes were corrupted; reseeded.', error: err };
        parsed = null;
      }
    }

    if (!Array.isArray(parsed)) {
      const seeded = [createWelcomeNote()];
      // Capture the parse failure first: writeNotes() clears lastError on a
      // successful write, but callers still need to know a recovery happened.
      const previousError = lastError;
      writeNotes(seeded);
      if (previousError && previousError.type === 'parse') lastError = previousError;
      return seeded;
    }

    return parsed.filter((n) => n && typeof n === 'object').map(normalizeNote);
  }

  /** Low-level write. Returns true on success. */
  function writeNotes(notes) {
    return writeRaw(keys.notes, JSON.stringify(notes));
  }

  /** Persist a collection and return the normalised, sorted copy. */
  function saveNotes(notes) {
    const clean = (Array.isArray(notes) ? notes : []).map(normalizeNote);
    const ok = writeNotes(clean);
    return ok ? sortNotes(clean) : sortNotes(clean); // data is still usable in-memory
  }

  /** Pinned first, then most recently updated. */
  function sortNotes(notes) {
    return (notes || []).slice().sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  /** Create a normalised note (empty title is preserved by normalizeNote). */
  function createNote(partial) {
    const now = Date.now();
    return normalizeNote(
      Object.assign({ id: uid(), title: '', content: '', updatedAt: now, isPinned: false }, partial || {})
    );
  }

  function findNote(notes, id) {
    return (notes || []).find((n) => n.id === id) || null;
  }

  /** Returns a new collection with the patch applied. */
  function updateNote(notes, id, patch) {
    return (notes || []).map((note) => {
      if (note.id !== id) return note;
      const nextUpdated =
        patch && Object.prototype.hasOwnProperty.call(patch, 'updatedAt')
          ? patch.updatedAt
          : Date.now();
      return normalizeNote(Object.assign({}, note, patch, { id: note.id, updatedAt: nextUpdated }));
    });
  }

  function deleteNote(notes, id) {
    return (notes || []).filter((note) => note.id !== id);
  }

  function togglePin(notes, id) {
    return (notes || []).map((note) =>
      note.id === id ? Object.assign({}, note, { isPinned: !note.isPinned }) : note
    );
  }

  /* ---------------------------------------------------------------------
     Preferences (theme, view mode, last active note)
     --------------------------------------------------------------------- */
  const DEFAULT_PREFS = { theme: 'light', view: 'split', activeId: null };

  function loadPrefs() {
    const raw = readRaw(keys.prefs);
    if (!raw) return Object.assign({}, DEFAULT_PREFS);
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return Object.assign({}, DEFAULT_PREFS);
      return Object.assign({}, DEFAULT_PREFS, parsed);
    } catch (err) {
      lastError = { type: 'parse', message: 'Preferences were corrupted; using defaults.', error: err };
      removeRaw(keys.prefs);
      return Object.assign({}, DEFAULT_PREFS);
    }
  }

  function savePrefs(prefs) {
    return writeRaw(keys.prefs, JSON.stringify(Object.assign({}, DEFAULT_PREFS, prefs || {})));
  }

  /* ---------------------------------------------------------------------
     Downloads
     --------------------------------------------------------------------- */

  /** Trigger a browser download for arbitrary text content. */
  function downloadFile(filename, content, mime) {
    try {
      const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (err) {
      lastError = { type: 'download', message: String(err && err.message), error: err };
      return false;
    }
  }

  /** Pure builder for the .md payload (separated out so tests can assert on it). */
  function buildMarkdownPayload(note) {
    if (!note) return '';
    const body = String(note.content || '').replace(/^\uFEFF/, '');
    const hasHeading = /^\s{0,3}#{1,6}\s+/.test(body);
    const title = (note.title || 'Untitled note').trim();
    return hasHeading ? body : '# ' + title + '\n\n' + body;
  }

  function markdownFilename(note) {
    const title = (note && note.title) || 'Untitled note';
    const date = new Date((note && note.updatedAt) || Date.now()).toISOString().slice(0, 10);
    return `${slugify(title, 'note')}-${date}.md`;
  }

  /** Export one note as a `.md` file. */
  function exportNoteAsMarkdown(note) {
    if (!note) return false;
    return downloadFile(
      markdownFilename(note),
      buildMarkdownPayload(note),
      'text/markdown;charset=utf-8'
    );
  }

  /** Pure builder for the JSON backup archive (testable without downloading). */
  function buildBackupPayload(notes) {
    return {
      app: 'Markdown Notes',
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      count: (notes || []).length,
      notes: sortNotes((notes || []).map(normalizeNote)),
    };
  }

  function backupFilename() {
    return `markdown-notes-backup-${new Date().toISOString().slice(0, 10)}.json`;
  }

  /** Export the whole collection as a JSON backup archive. */
  function exportBackup(notes) {
    return downloadFile(
      backupFilename(),
      JSON.stringify(buildBackupPayload(notes), null, 2),
      'application/json;charset=utf-8'
    );
  }

  /* ---------------------------------------------------------------------
     Import (.json archive or raw .md file)
     --------------------------------------------------------------------- */

  /**
   * Parse text content into notes (synchronous, pure → easy to unit test).
   * @param {string} text raw file content
   * @param {string} filename used for the mime guess + md fallback title
   * @param {Array} existingNotes current collection
   */
  function parseImport(text, filename, existingNotes) {
    const source = String(text == null ? '' : text);
    const lowerName = String(filename || '').toLowerCase();
    const looksJson =
      lowerName.endsWith('.json') ||
      lowerName.endsWith('.mdnotes') ||
      /^\s*[[{]/.test(source);

    const notes = Array.isArray(existingNotes) ? existingNotes.slice() : [];
    const touchedIds = [];
    let added = 0;
    let updated = 0;
    let skipped = 0;
    let title = '';

    if (looksJson) {
      let data;
      try {
        data = JSON.parse(source);
      } catch (err) {
        // Explicit, typed error so the UI can show a precise message.
        const error = new Error('That file is not valid JSON.');
        error.code = 'INVALID_JSON';
        throw error;
      }

      const incoming = Array.isArray(data)
        ? data
        : Array.isArray(data && data.notes)
        ? data.notes
        : null;

      if (!incoming) {
        const error = new Error('No notes array found in that JSON file.');
        error.code = 'INVALID_SHAPE';
        throw error;
      }

      incoming.forEach((rawNote) => {
        if (!rawNote || typeof rawNote !== 'object' || Array.isArray(rawNote)) {
          skipped += 1;
          return;
        }
        const note = normalizeNote(rawNote);
        if (Number.isFinite(Number(rawNote.updatedAt))) {
          note.updatedAt = Number(rawNote.updatedAt);
        }
        const index = notes.findIndex((n) => n.id === note.id);
        if (index > -1) {
          notes[index] = note;
          updated += 1;
        } else {
          notes.push(note);
          added += 1;
        }
        touchedIds.push(note.id);
      });
      title = `Imported ${added + updated} note${added + updated === 1 ? '' : 's'}`;
    } else {
      const importedTitle = deriveTitleFromMarkdown(source, filename);
      const note = createNote({ title: importedTitle, content: source, updatedAt: Date.now() });
      notes.push(note);
      touchedIds.push(note.id);
      added = 1;
      title = importedTitle;
    }

    return {
      notes: sortNotes(notes.map(normalizeNote)),
      added,
      updated,
      skipped,
      title,
      ids: touchedIds,
    };
  }

  /**
   * Read a File and merge it into the current collection.
   * Resolves with { notes, added, updated, skipped, title, ids }.
   */
  function importFile(file, existingNotes) {
    return new Promise((resolve, reject) => {
      if (!file) {
        reject(new Error('No file selected.'));
        return;
      }

      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read the selected file.'));
      reader.onload = () => {
        try {
          resolve(parseImport(String(reader.result || ''), file.name, existingNotes));
        } catch (err) {
          reject(err);
        }
      };
      reader.readAsText(file);
    });
  }

  /** Remove the keys used by this app (kept for a future "reset" action). */
  function clearAll() {
    const a = removeRaw(keys.notes);
    const b = removeRaw(keys.prefs);
    return a && b;
  }

  /* ---------------------------------------------------------------------
     Public API
     --------------------------------------------------------------------- */

  // Honour ?storageNS=...# before the app's first read.
  applyNamespaceFromUrl();

  global.NoteStorage = {
    // config / diagnostics
    configure,
    applyNamespaceFromUrl,
    ownKeys,
    keys: keys_,
    getLastError,
    isStorageAvailable,
    DEFAULT_NOTES_KEY,
    DEFAULT_PREFS_KEY,
    SCHEMA_VERSION,
    WELCOME_MARKDOWN,

    // notes
    uid,
    createWelcomeNote,
    normalizeNote,
    loadNotes,
    saveNotes,
    writeNotes,
    sortNotes,
    createNote,
    findNote,
    updateNote,
    deleteNote,
    togglePin,

    // prefs
    loadPrefs,
    savePrefs,

    // portability
    downloadFile,
    buildMarkdownPayload,
    markdownFilename,
    exportNoteAsMarkdown,
    buildBackupPayload,
    backupFilename,
    exportBackup,
    parseImport,
    importFile,
    clearAll,

    // utilities
    slugify,
    deriveTitleFromMarkdown,
  };
})(window);
