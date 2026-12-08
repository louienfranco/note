/* ==========================================================================
   editor.js — Markdown engine + textarea behaviour
   --------------------------------------------------------------------------
   Responsibilities:
     1. marked.js configuration (breaks, gfm) + DOMPurify sanitisation
     2. Toolbar syntax insertion at the caret / selection
     3. Tab / Shift+Tab indentation (2 spaces, never lose focus)
     4. Keyboard shortcuts (Cmd/Ctrl + B / I / K / S, etc.)
     5. Word / character / reading-time statistics
     6. Interactive preview checkboxes (click → edit the Markdown source)
     7. Proportional editor ⇄ preview scroll synchronisation

   Hardening notes (v2):
     • `render()` runs every marked output through DOMPurify, so
       `<img onerror=...>`, `<script>` and `javascript:` URLs can never execute.
     • `debounce()` is exported and used by app.js for parsing / saving / search.
     • Pure helpers (`toggleTaskAt`, `countTasks`, `render`) are unit-testable
       without a DOM-driven app instance.

   Exposes a single global: window.NoteEditor
   ========================================================================== */

(function (global) {
  'use strict';

  /* ---------------------------------------------------------------------
     Debounce / throttle utilities
     --------------------------------------------------------------------- */

  /**
   * Trailing-edge debounce with a `.cancel()` method.
   * @param {Function} fn
   * @param {number} wait milliseconds
   */
  function debounce(fn, wait) {
    let timer = null;

    function debounced() {
      const args = arguments;
      const context = this;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        fn.apply(context, args);
      }, wait);
    }

    debounced.cancel = function () {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    /** Run immediately, ignoring any pending schedule. */
    debounced.flush = function () {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      fn.call(this);
    };

    debounced.pending = function () {
      return timer !== null;
    };

    return debounced;
  }

  /** Leading-edge throttle — at most one call per `wait` ms. */
  function throttle(fn, wait) {
    let last = 0;
    let timer = null;
    return function () {
      const args = arguments;
      const context = this;
      const now = Date.now();
      const remaining = wait - (now - last);
      if (remaining <= 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        last = now;
        fn.apply(context, args);
      } else if (!timer) {
        timer = setTimeout(function () {
          last = Date.now();
          timer = null;
          fn.apply(context, args);
        }, remaining);
      }
    };
  }

  /* ---------------------------------------------------------------------
     Markdown rendering (marked → DOMPurify)
     --------------------------------------------------------------------- */

  let markedReady = false;

  /** Configure marked once it has loaded from the CDN. */
  function configureMarked() {
    if (markedReady || typeof global.marked === 'undefined') return markedReady;

    try {
      global.marked.setOptions({
        gfm: true,        // tables, task lists, strikethrough, autolinks
        breaks: true,     // single newline becomes <br> — natural for notes
        pedantic: false,
        headerIds: false, // avoids duplicate-id warnings
        mangle: false,
      });
    } catch (err) {
      console.warn('[NoteEditor] marked.setOptions failed, using defaults.', err);
    }

    markedReady = true;
    return markedReady;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Last-resort sanitiser used only when DOMPurify failed to load.
   * It removes dangerous elements and every inline event handler, then strips
   * `javascript:` / `data:` URLs. Deliberately conservative.
   */
  function fallbackSanitize(html) {
    if (typeof document === 'undefined') return escapeHtml(html);
    const template = document.createElement('template');
    template.innerHTML = String(html);

    const BANNED = 'script,style,iframe,object,embed,form,link,meta,base,svg,math';
    template.content.querySelectorAll(BANNED).forEach((node) => node.remove());

    template.content.querySelectorAll('*').forEach((el) => {
      Array.from(el.attributes).forEach((attr) => {
        const name = attr.name.toLowerCase();
        const value = String(attr.value || '');
        if (name.startsWith('on')) el.removeAttribute(attr.name);
        if ((name === 'href' || name === 'src' || name === 'xlink:href') &&
            /^\s*(javascript|data|vbscript):/i.test(value)) {
          el.removeAttribute(attr.name);
        }
      });
    });

    return template.innerHTML;
  }

  /** Is DOMPurify available? */
  function hasPurifier() {
    return Boolean(global.DOMPurify && typeof global.DOMPurify.sanitize === 'function');
  }

  /**
   * Coerce every <input> in a sanitised fragment down to a bare checkbox.
   * marked emits `<input checked="" disabled="" type="checkbox">` for task
   * lists; DOMPurify would otherwise strip inputs entirely (they are not in
   * its default allow-list). Rather than allow arbitrary inputs, we keep only
   * what the preview genuinely needs and rebuild the element with a **closed
   * whitelist of attributes** — anything a user wrote is discarded here.
   *
   * @param {string} html sanitised HTML string
   * @returns {string} HTML with normalised checkbox inputs
   */
  function normalizeCheckboxInputs(html) {
    if (typeof document === 'undefined') return html;
    if (String(html).toLowerCase().indexOf('<input') === -1) return html;

    const template = document.createElement('template');
    template.innerHTML = html;

    Array.prototype.forEach.call(template.content.querySelectorAll('input'), function (input) {
      const type = String(input.getAttribute('type') || '').toLowerCase();
      if (type !== 'checkbox') {
        input.remove();
        return;
      }
      const wasChecked = input.hasAttribute('checked');

      // Strip every attribute the author may have supplied…
      Array.prototype.slice.call(input.attributes).forEach(function (attr) {
        input.removeAttribute(attr.name);
      });

      // …then re-add only the three we control.
      input.setAttribute('type', 'checkbox');
      if (wasChecked) input.setAttribute('checked', '');
      input.setAttribute('disabled', '');
    });

    return template.innerHTML;
  }

  /**
   * Sanitise untrusted HTML.
   * Removes script/style/iframe/form, all inline event handlers and
   * `javascript:` / `data:` URLs, then normalises checkbox inputs.
   */
  function sanitize(html) {
    const dirty = String(html == null ? '' : html);

    if (!hasPurifier()) {
      console.warn('[NoteEditor] DOMPurify unavailable — using conservative fallback.');
      return normalizeCheckboxInputs(fallbackSanitize(dirty));
    }

    const clean = global.DOMPurify.sanitize(dirty, {
      ALLOWED_URI_REGEXP:
        /^(?:(?:https?|mailto|tel|ftp):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
      ADD_TAGS: ['input'],
      ADD_ATTR: ['target', 'rel', 'class', 'checked', 'disabled', 'type'],
      FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'option'],
      FORBID_ATTR: ['style', 'srcdoc', 'formaction', 'onerror', 'onload', 'onclick'],
    });

    return normalizeCheckboxInputs(clean);
  }

  /** Raw (unsanitised) markdown → HTML. Only for debugging/tests. */
  function renderRaw(markdown) {
    const source = String(markdown || '');
    if (!source.trim()) return '';
    if (!configureMarked()) return '<pre>' + escapeHtml(source) + '</pre>';
    try {
      return global.marked.parse(source);
    } catch (err) {
      console.error('[NoteEditor] Markdown parse error.', err);
      return '<pre>' + escapeHtml(source) + '</pre>';
    }
  }

  /**
   * Render markdown → **sanitised** HTML, ready for innerHTML.
   * Falls back to an escaped <pre> if the parser CDN failed.
   */
  function render(markdown) {
    const source = String(markdown || '');
    if (!source.trim()) return '';

    if (!configureMarked()) {
      return '<pre class="!bg-transparent !p-0 whitespace-pre-wrap">' + escapeHtml(source) + '</pre>';
    }

    return sanitize(renderRaw(source));
  }

  /* ---------------------------------------------------------------------
     Statistics
     --------------------------------------------------------------------- */

  /**
   * Compute writing statistics for a markdown string.
   * Code blocks, inline code, HTML tags and markdown punctuation are stripped
   * so the word count reflects the prose a reader actually sees.
   * Reading time assumes 200 words per minute.
   */
  function stats(markdown) {
    const raw = String(markdown || '');

    const prose = raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`]*`/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[#>*_~\-|]/g, ' ')
      .trim();

    const words = prose ? prose.split(/\s+/).filter(Boolean) : [];
    const wordCount = words.length;
    const charCount = raw.length;
    const charCountNoSpaces = raw.replace(/\s/g, '').length;
    const readingTime = wordCount === 0 ? 0 : Math.max(1, Math.ceil(wordCount / 200));

    return {
      wordCount,
      charCount,
      charCountNoSpaces,
      readingTime,
      lineCount: raw ? raw.split('\n').length : 0,
    };
  }

  /* ---------------------------------------------------------------------
     Task-list (checkbox) helpers
     --------------------------------------------------------------------- */

  const TASK_RE = /^(\s*)([-*+])\s+\[([ xX])\]\s?/;

  /**
   * Count task-list items in a markdown string, skipping fenced code blocks
   * so a `- [ ]` inside a ``` fence isn't mistaken for a real checkbox.
   */
  function countTasks(markdown) {
    return taskLineIndices(markdown).length;
  }

  /** Returns [{line, index}] for every task line outside of code fences. */
  function taskLineIndices(markdown) {
    const lines = String(markdown || '').split('\n');
    const result = [];
    let inFence = false;
    let fenceMarker = '';

    lines.forEach((line, index) => {
      const fence = line.match(/^\s{0,3}(```+|~~~+)/);
      if (fence) {
        if (!inFence) {
          inFence = true;
          fenceMarker = fence[1][0];
        } else if (fence[1][0] === fenceMarker) {
          inFence = false;
          fenceMarker = '';
        }
        return;
      }
      if (inFence) return;
      if (TASK_RE.test(line)) result.push({ line, index });
    });

    return result;
  }

  /**
   * Toggle the checkbox at the given visual index (0-based, in render order)
   * and return the new markdown. Out-of-range indices return the input
   * unchanged, so a stale click can never corrupt a note.
   */
  function toggleTaskAt(markdown, taskIndex) {
    const source = String(markdown == null ? '' : markdown);
    const targets = taskLineIndices(source);
    if (taskIndex < 0 || taskIndex >= targets.length) return source;

    const lines = source.split('\n');
    const target = targets[taskIndex];
    const original = lines[target.index];
    const match = original.match(TASK_RE);
    if (!match) return source;

    const isChecked = match[3].toLowerCase() === 'x';
    const nextMark = isChecked ? ' ' : 'x';
    lines[target.index] = original.replace(TASK_RE, function (_all, indent, bullet, _mark) {
      return indent + bullet + ' [' + nextMark + '] ';
    });

    return lines.join('\n');
  }

  /* ---------------------------------------------------------------------
     Textarea primitives
     --------------------------------------------------------------------- */

  /** Replace the selection with `text` while keeping native undo history. */
  function replaceSelection(textarea, text, selectionStart, selectionEnd) {
    const start = selectionStart == null ? textarea.selectionStart : selectionStart;
    const end = selectionEnd == null ? textarea.selectionEnd : selectionEnd;

    textarea.focus();

    try {
      textarea.setSelectionRange(start, end);
      const ok = document.execCommand && document.execCommand('insertText', false, text);
      if (ok) return;
    } catch (err) {
      /* fall through to the manual splice */
    }

    const value = textarea.value;
    textarea.value = value.slice(0, start) + text + value.slice(end);
    textarea.setSelectionRange(start + text.length, start + text.length);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Expand the selection to whole lines and return {lineStart, lineEnd, block}. */
  function getSelectedLines(textarea) {
    const value = textarea.value;
    const selStart = textarea.selectionStart;
    const selEnd = textarea.selectionEnd;

    const lineStart = value.lastIndexOf('\n', selStart - 1) + 1;
    let lineEnd = value.indexOf('\n', selEnd);
    if (lineEnd === -1) lineEnd = value.length;
    if (selEnd > selStart && value[selEnd - 1] === '\n') lineEnd = selEnd - 1;

    return { lineStart, lineEnd, block: value.slice(lineStart, lineEnd) };
  }

  /* ---------------------------------------------------------------------
     Toolbar action definitions
     --------------------------------------------------------------------- */

  const ACTIONS = {
    bold: { type: 'inline', before: '**', after: '**', placeholder: 'bold text', tooltip: 'Bold (Cmd/Ctrl + B)' },
    italic: { type: 'inline', before: '*', after: '*', placeholder: 'italic text', tooltip: 'Italic (Cmd/Ctrl + I)' },
    strike: { type: 'inline', before: '~~', after: '~~', placeholder: 'struck text', tooltip: 'Strikethrough' },
    inlineCode: { type: 'inline', before: '`', after: '`', placeholder: 'code', tooltip: 'Inline code' },
    link: {
      type: 'inline',
      before: '[',
      after: '](https://)',
      placeholder: 'link text',
      tooltip: 'Link (Cmd/Ctrl + K)',
      // Caret lands between "https://" and ")" → 1 char back from the end.
      selectAfter: 1,
    },
    h1: { type: 'line', prefix: '# ', tooltip: 'Heading 1' },
    h2: { type: 'line', prefix: '## ', tooltip: 'Heading 2' },
    quote: { type: 'line', prefix: '> ', tooltip: 'Blockquote' },
    bullet: { type: 'line', prefix: '- ', tooltip: 'Bullet list' },
    checklist: { type: 'line', prefix: '- [ ] ', tooltip: 'Checklist' },
    ordered: { type: 'line', prefix: '1. ', tooltip: 'Numbered list' },
    codeBlock: { type: 'block', before: '```\n', after: '\n```', placeholder: 'code', tooltip: 'Code block' },
    hr: { type: 'block', before: '\n---\n', after: '', tooltip: 'Divider' },
  };

  const TOOLBAR = [
    'bold', 'italic', 'strike', 'inlineCode',
    'h1', 'h2', 'quote',
    'bullet', 'ordered', 'checklist',
    'link', 'codeBlock', 'hr',
  ];

  const ICONS = {
    bold: 'bold',
    italic: 'italic',
    strike: 'strikethrough',
    inlineCode: 'code',
    h1: 'heading-1',
    h2: 'heading-2',
    quote: 'quote',
    bullet: 'list',
    ordered: 'list-ordered',
    checklist: 'list-checks',
    link: 'link',
    codeBlock: 'square-code',
    hr: 'minus',
  };

  /** Visual grouping used when building the toolbar markup. */
  const TOOLBAR_GROUPS = [
    ['bold', 'italic', 'strike', 'inlineCode'],
    ['h1', 'h2', 'quote'],
    ['bullet', 'ordered', 'checklist'],
    ['link', 'codeBlock', 'hr'],
  ];

  /* ---------------------------------------------------------------------
     Pure text transforms (unit-testable without a textarea)
     --------------------------------------------------------------------- */

  /**
   * Apply an inline action to a raw string + selection.
   * @returns {{text: string, selectionStart: number, selectionEnd: number}}
   */
  function applyInlineToString(value, start, end, before, after, placeholder, selectAfter) {
    const source = String(value == null ? '' : value);
    const s = Math.max(0, Math.min(start, source.length));
    const e = Math.max(s, Math.min(end, source.length));
    const selected = source.slice(s, e) || placeholder || '';
    const text = source.slice(0, s) + before + selected + after + source.slice(e);
    const base = s + before.length;

    if (selectAfter != null) {
      // `after` is e.g. "](https://)"; start at the end of the inserted block
      // and walk back `selectAfter` characters to land inside the URL.
      const caret = base + selected.length + after.length - selectAfter;
      return { text: text, selectionStart: caret, selectionEnd: caret };
    }
    return { text: text, selectionStart: base, selectionEnd: base + selected.length };
  }

  /** Insert / toggle markdown syntax for the given action name. */
  function applyAction(textarea, actionName) {
    const action = ACTIONS[actionName];
    if (!textarea || !action) return;

    textarea.focus();

    if (action.type === 'inline') {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const selected = textarea.value.slice(start, end) || action.placeholder || '';

      replaceSelection(textarea, action.before + selected + action.after, start, end);

      const base = start + action.before.length;
      if (action.selectAfter != null) {
        const caret = base + selected.length + action.after.length - action.selectAfter;
        textarea.setSelectionRange(caret, caret);
      } else {
        textarea.setSelectionRange(base, base + selected.length);
      }
      return;
    }

    if (action.type === 'line') {
      const { lineStart, lineEnd, block } = getSelectedLines(textarea);
      const prefix = action.prefix;
      const lines = block.split('\n');
      const allPrefixed = lines.every((line) => {
        const trimmed = line.trimStart();
        return trimmed === '' || trimmed.startsWith(prefix.trimEnd());
      });

      const nextBlock = lines
        .map((line) => {
          if (!line.trim()) return line;
          if (allPrefixed) {
            const idx = line.indexOf(prefix.trimEnd());
            return idx > -1
              ? (line.slice(0, idx) + line.slice(idx + prefix.trimEnd().length)).replace(/^ /, '')
              : line;
          }
          return prefix + line;
        })
        .join('\n');

      replaceSelection(textarea, nextBlock, lineStart, lineEnd);
      return;
    }

    if (action.type === 'block') {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const selected = textarea.value.slice(start, end) || action.placeholder || '';
      replaceSelection(textarea, action.before + selected + action.after, start, end);
      const caret = start + action.before.length + selected.length;
      textarea.setSelectionRange(caret, caret);
    }
  }

  /**
   * Build the toolbar markup as a string (no DOM access → testable).
   * `escape` is injected so this module stays dependency-free.
   */
  function buildToolbarHtml(escape) {
    const esc = typeof escape === 'function' ? escape : escapeHtml;
    let html = '';
    TOOLBAR_GROUPS.forEach(function (group, index) {
      if (index > 0) html += '<span class="toolbar-divider" aria-hidden="true"></span>';
      group.forEach(function (name) {
        const action = ACTIONS[name];
        if (!action) return;
        html +=
          '<button type="button" data-action="' + esc(name) + '" ' +
          'title="' + esc(action.tooltip || name) + '" ' +
          'aria-label="' + esc(action.tooltip || name) + '" ' +
          'class="inline-flex h-8 w-8 items-center justify-center rounded-md text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:hover:text-zinc-100">' +
          '<i data-lucide="' + esc(ICONS[name] || 'type') + '" class="h-4 w-4"></i>' +
          '</button>';
      });
    });
    return html;
  }

  /* ---------------------------------------------------------------------
     Tab indentation
     --------------------------------------------------------------------- */

  const INDENT = '  '; // two spaces, per spec

  /** Insert two spaces at the caret, or indent every line of a selection. */
  function indent(textarea, outdent) {
    const value = textarea.value;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const isMultiLine = value.slice(start, end).includes('\n');

    if (!isMultiLine) {
      if (!outdent) {
        replaceSelection(textarea, INDENT, start, end);
        return;
      }
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const lead = value.slice(lineStart, start);
      const match = lead.match(/( {1,2}|\t)$/);
      const count = match ? match[0].length : 0;
      if (count > 0) replaceSelection(textarea, '', start - count, start);
      return;
    }

    const { lineStart, lineEnd, block } = getSelectedLines(textarea);
    const lines = block.split('\n').map((line) => {
      if (outdent) {
        if (line.startsWith(INDENT)) return line.slice(INDENT.length);
        if (line.startsWith('\t')) return line.slice(1);
        if (line.startsWith(' ')) return line.slice(1);
        return line;
      }
      return INDENT + line;
    });

    const delta = outdent ? -INDENT.length : INDENT.length;
    replaceSelection(textarea, lines.join('\n'), lineStart, lineEnd);

    const newStart = Math.max(lineStart, start + delta);
    const newEnd = Math.max(newStart, end + delta * lines.length);
    textarea.setSelectionRange(newStart, Math.min(newEnd, textarea.value.length));
  }

  /* ---------------------------------------------------------------------
     Interactive preview checkboxes
     --------------------------------------------------------------------- */

  /**
   * Make rendered task-list checkboxes clickable.
   * @param {HTMLElement} container preview element
   * @param {(taskIndex:number, checked:boolean) => void} onToggle
   * @returns {Function} detach
   */
  function attachCheckboxInteractions(container, onToggle) {
    if (!container) return function () {};

    function handleClick(event) {
      const box = event.target.closest('input[type="checkbox"]');
      if (!box || !container.contains(box)) return;

      event.preventDefault();
      event.stopPropagation();

      const boxes = Array.prototype.slice.call(
        container.querySelectorAll('input[type="checkbox"]')
      );
      const taskIndex = boxes.indexOf(box);
      if (taskIndex === -1) return;

      // Optimistic UI: flip immediately, the app then re-renders from source.
      box.checked = !box.checked;
      if (typeof onToggle === 'function') onToggle(taskIndex, box.checked);
    }

    container.addEventListener('click', handleClick);
    return function () {
      container.removeEventListener('click', handleClick);
    };
  }

  /**
   * Post-process a freshly rendered preview: re-enable the checkboxes marked
   * emits as `disabled`, and mark them as interactive for a11y + cursor.
   * Returns the number of task checkboxes found.
   */
  function activateCheckboxes(container) {
    if (!container) return 0;
    const boxes = container.querySelectorAll('input[type="checkbox"]');
    Array.prototype.forEach.call(boxes, function (box, index) {
      box.disabled = false;
      box.removeAttribute('disabled');
      box.removeAttribute('aria-hidden');
      box.setAttribute('tabindex', '0');
      box.setAttribute('data-task-index', String(index));
      box.setAttribute('aria-label', 'Toggle task ' + (index + 1));
      box.classList.add('task-checkbox');
    });
    return boxes.length;
  }

  /* ---------------------------------------------------------------------
     Proportional scroll sync
     --------------------------------------------------------------------- */

  function scrollRatio(el) {
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? el.scrollTop / max : 0;
  }

  /**
   * Keep the editor and the preview roughly aligned in split view.
   * Both directions are supported; a lock flag prevents the feedback loop
   * where setting scrollTop on one pane re-triggers its own scroll handler.
   */
  function attachScrollSync(editor, preview) {
    if (!editor || !preview) return { detach: function () {}, isEnabled: function () { return false; } };

    let lock = false;
    let enabled = true;

    function syncTo(source, target) {
      if (!enabled || lock) return;
      const targetMax = target.scrollHeight - target.clientHeight;
      if (targetMax <= 0) return;

      lock = true;
      target.scrollTop = scrollRatio(source) * targetMax;
      // Release on the next frame so the programmatic scroll is settled.
      requestAnimationFrame(function () {
        lock = false;
      });
    }

    const onEditorScroll = throttle(function () {
      syncTo(editor, preview);
    }, 40);

    const onPreviewScroll = throttle(function () {
      syncTo(preview, editor);
    }, 40);

    editor.addEventListener('scroll', onEditorScroll, { passive: true });
    preview.addEventListener('scroll', onPreviewScroll, { passive: true });

    return {
      detach: function () {
        editor.removeEventListener('scroll', onEditorScroll);
        preview.removeEventListener('scroll', onPreviewScroll);
      },
      setEnabled: function (value) {
        enabled = Boolean(value);
      },
      isEnabled: function () {
        return enabled;
      },
      /** Manual sync, used right after a re-render. */
      syncFromEditor: function () {
        syncTo(editor, preview);
      },
    };
  }

  /* ---------------------------------------------------------------------
     Editor wiring
     --------------------------------------------------------------------- */

  /**
   * Attach behaviour to the editor textarea.
   * @param {HTMLTextAreaElement} textarea
   * @param {{ onChange?: Function, onSave?: Function, onSelectionChange?: Function }} handlers
   */
  function attach(textarea, handlers) {
    if (!textarea) return { detach: function () {} };
    const opts = handlers || {};
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

    function handleKeydown(event) {
      const mod = isMac ? event.metaKey : event.ctrlKey;
      const key = event.key;

      /* --- Tab / Shift+Tab: indentation, never focus loss --- */
      if (key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        indent(textarea, event.shiftKey);
        if (typeof opts.onChange === 'function') opts.onChange();
        return;
      }

      /* --- Cmd/Ctrl + S: save (suppress browser dialog) --- */
      if (mod && (key === 's' || key === 'S')) {
        event.preventDefault();
        if (typeof opts.onSave === 'function') opts.onSave();
        return;
      }

      /* --- Cmd/Ctrl + B / I / K --- */
      if (mod && !event.shiftKey) {
        const lower = key.toLowerCase();
        if (lower === 'b' || lower === 'i' || lower === 'k') {
          event.preventDefault();
          applyAction(textarea, lower === 'b' ? 'bold' : lower === 'i' ? 'italic' : 'link');
          if (typeof opts.onChange === 'function') opts.onChange();
          return;
        }
      }

      /* --- Smart newline: continue lists / quotes / checkboxes --- */
      if (key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        const value = textarea.value;
        const caret = textarea.selectionStart;
        if (caret === textarea.selectionEnd) {
          const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
          const line = value.slice(lineStart, caret);

          const taskMatch = line.match(/^(\s*)(- \[[ xX]\] )(.*)$/);
          const bulletMatch = line.match(/^(\s*)([-*+] )(.*)$/);
          const orderedMatch = line.match(/^(\s*)(\d+)(\. )(.*)$/);
          const quoteMatch = line.match(/^(\s*)(> )(.*)$/);

          let continuation = null;

          if (taskMatch) {
            continuation = taskMatch[3].trim() ? '\n' + taskMatch[1] + '- [ ] ' : '\n';
            if (!taskMatch[3].trim()) {
              event.preventDefault();
              replaceSelection(textarea, '', lineStart, caret);
              return;
            }
          } else if (bulletMatch) {
            continuation = bulletMatch[3].trim() ? '\n' + bulletMatch[1] + bulletMatch[2] : '\n';
            if (!bulletMatch[3].trim()) {
              event.preventDefault();
              replaceSelection(textarea, '', lineStart, caret);
              return;
            }
          } else if (orderedMatch) {
            continuation = orderedMatch[4].trim()
              ? '\n' + orderedMatch[1] + (Number(orderedMatch[2]) + 1) + orderedMatch[3]
              : '\n';
            if (!orderedMatch[4].trim()) {
              event.preventDefault();
              replaceSelection(textarea, '', lineStart, caret);
              return;
            }
          } else if (quoteMatch) {
            continuation = quoteMatch[3].trim() ? '\n' + quoteMatch[1] + '> ' : '\n';
            if (!quoteMatch[3].trim()) {
              event.preventDefault();
              replaceSelection(textarea, '', lineStart, caret);
              return;
            }
          }

          if (continuation) {
            event.preventDefault();
            replaceSelection(textarea, continuation, caret, caret);
            if (typeof opts.onChange === 'function') opts.onChange();
            return;
          }
        }
      }
    }

    /** Track the caret line/column for the status bar. */
    function handleSelectionChange() {
      if (typeof opts.onSelectionChange !== 'function') return;
      const value = textarea.value;
      const caret = textarea.selectionStart;
      const line = value.slice(0, caret).split('\n').length;
      const column = caret - (value.lastIndexOf('\n', caret - 1) + 1) + 1;
      opts.onSelectionChange({ line, column });
    }

    textarea.addEventListener('keydown', handleKeydown);
    textarea.addEventListener('click', handleSelectionChange);
    textarea.addEventListener('keyup', handleSelectionChange);

    return {
      detach: function () {
        textarea.removeEventListener('keydown', handleKeydown);
        textarea.removeEventListener('click', handleSelectionChange);
        textarea.removeEventListener('keyup', handleSelectionChange);
      },
    };
  }

  /* ---------------------------------------------------------------------
     Public API
     --------------------------------------------------------------------- */
  global.NoteEditor = {
    // utilities
    debounce,
    throttle,
    escapeHtml,

    // rendering
    configureMarked,
    render,
    renderRaw,
    sanitize,
    normalizeCheckboxInputs,
    hasPurifier,

    // stats
    stats,

    // tasks
    countTasks,
    taskLineIndices,
    toggleTaskAt,
    attachCheckboxInteractions,
    activateCheckboxes,

    // scroll
    attachScrollSync,

    // textarea
    attach,
    applyAction,
    applyInlineToString,
    indent,
    replaceSelection,

    // toolbar
    ACTIONS,
    TOOLBAR,
    TOOLBAR_GROUPS,
    ICONS,
    buildToolbarHtml,
  };
})(window);
