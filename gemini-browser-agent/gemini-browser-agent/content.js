// content.js — DOM Observer & Action Executor
(function () {
  // Clean up listener from previous injection so re-injection after navigation gets a fresh handler
  if (window.__geminiAgentListener) {
    chrome.runtime.onMessage.removeListener(window.__geminiAgentListener);
  }

  const AGENT_ATTR = 'data-agent-id';
  let counter = 0;

  function assignId(el) {
    let id = el.getAttribute(AGENT_ATTR);
    if (!id) {
      id = `el-${counter++}`;
      el.setAttribute(AGENT_ATTR, id);
    }
    return id;
  }

  function getSafeWindow(doc) {
    return doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  }

  function getComputedStyleSafe(el) {
    try {
      const win = getSafeWindow(el?.ownerDocument) || (typeof window !== 'undefined' ? window : null);
      if (win && typeof win.getComputedStyle === 'function') {
        return win.getComputedStyle(el);
      }
    } catch (_) {}
    return { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default', overflowY: 'visible' };
  }

  // Collect main document, open Shadow DOM roots, and accessible same-origin iframe documents
  function collectSearchRoots() {
    const roots = [];
    const seen = new Set();

    function visit(root) {
      if (!root || seen.has(root)) return;
      seen.add(root);
      roots.push(root);

      if (typeof root.querySelectorAll !== 'function') return;
      try {
        const all = root.querySelectorAll('*');
        for (const el of all) {
          if (el.shadowRoot) {
            visit(el.shadowRoot);
          }
          const tag = getSafeTagName(el);
          if (tag === 'iframe' || tag === 'frame') {
            try {
              const childDoc = el.contentDocument;
              if (childDoc && childDoc.body) {
                visit(childDoc);
              }
            } catch (_) {
              // Cross-origin iframe; handled by background.js allFrames aggregation
            }
          }
        }
      } catch (_) {}
    }

    if (typeof document !== 'undefined') {
      visit(document);
    }
    return roots;
  }

  function querySelectorAllDeep(selector) {
    const roots = collectSearchRoots();
    const results = [];
    const seen = new Set();
    for (const root of roots) {
      if (typeof root.querySelectorAll !== 'function') continue;
      try {
        const nodes = root.querySelectorAll(selector);
        for (const node of nodes) {
          if (!seen.has(node)) {
            seen.add(node);
            results.push(node);
          }
        }
      } catch (_) {}
    }
    return results;
  }

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = getComputedStyleSafe(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  }

  function isInViewport(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const win = getSafeWindow(el.ownerDocument);
    const vpW = win?.innerWidth || (typeof window !== 'undefined' ? window.innerWidth : 1280) || 1280;
    const vpH = win?.innerHeight || (typeof window !== 'undefined' ? window.innerHeight : 720) || 720;
    return rect.bottom > 0 && rect.top < vpH && rect.right > 0 && rect.left < vpW;
  }

  // Robust tag name extractor impervious to DOM clobbering (e.g. forms with <input name="tagName">)
  function getSafeTagName(el) {
    if (!el) return '';
    if (typeof el.tagName === 'string') return el.tagName.toLowerCase();
    if (typeof el.nodeName === 'string') return el.nodeName.toLowerCase();
    try {
      const raw = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get?.call(el) ||
        Object.getOwnPropertyDescriptor(Node.prototype, 'nodeName')?.get?.call(el);
      if (typeof raw === 'string') return raw.toLowerCase();
    } catch (_) { }
    return '';
  }

  // --- Generic Code Editor Detection & Input Handling ---
  const CODE_EDITOR_SELECTORS = [
    '.monaco-editor',
    '.cm-editor',
    '.CodeMirror',
    '.ace_editor',
    '[role="code"]',
    '[data-mode-id]',
    '.code-editor',
    '[class*="code-editor" i]'
  ].join(', ');

  function isCodeEditorElement(el) {
    if (!el || typeof el.matches !== 'function') return false;
    return el.matches(CODE_EDITOR_SELECTORS) || !!el.closest?.(CODE_EDITOR_SELECTORS);
  }

  function findCodeEditorContext(el) {
    if (!el) return null;

    // 1. Monaco Editor (VS Code / LeetCode / StackBlitz / Codespaces / etc.)
    const monaco = el.closest?.('.monaco-editor') || (el.classList?.contains('monaco-editor') ? el : el.querySelector?.('.monaco-editor'));
    if (monaco) {
      const inputarea = monaco.querySelector('textarea.inputarea') || monaco.querySelector('textarea');
      const lines = monaco.querySelector('.view-lines') || monaco;
      return {
        type: 'monaco',
        container: monaco,
        inputElement: inputarea || monaco,
        contentElement: lines,
        isContentEditable: false
      };
    }

    // 2. CodeMirror 6 (modern CodeMirror with contenteditable)
    const cm6 = el.closest?.('.cm-editor') || (el.classList?.contains('cm-editor') ? el : el.querySelector?.('.cm-editor'));
    if (cm6) {
      const content = cm6.querySelector('.cm-content[contenteditable="true"]') || cm6.querySelector('[contenteditable="true"]');
      return {
        type: 'codemirror6',
        container: cm6,
        inputElement: content || cm6,
        contentElement: content || cm6,
        isContentEditable: true
      };
    }

    // 3. CodeMirror 5 (classic CodeMirror with hidden textarea)
    const cm5 = el.closest?.('.CodeMirror') || (el.classList?.contains('CodeMirror') ? el : el.querySelector?.('.CodeMirror'));
    if (cm5) {
      const textarea = cm5.querySelector('textarea');
      const lines = cm5.querySelector('.CodeMirror-lines') || cm5;
      return {
        type: 'codemirror5',
        container: cm5,
        inputElement: textarea || cm5,
        contentElement: lines,
        isContentEditable: false
      };
    }

    // 4. Ace Editor
    const ace = el.closest?.('.ace_editor') || (el.classList?.contains('ace_editor') ? el : el.querySelector?.('.ace_editor'));
    if (ace) {
      const textarea = ace.querySelector('textarea.ace_text-input') || ace.querySelector('textarea');
      const lines = ace.querySelector('.ace_scroller') || ace;
      return {
        type: 'ace',
        container: ace,
        inputElement: textarea || ace,
        contentElement: lines,
        isContentEditable: false
      };
    }

    // 5. Generic Code Editor / [role="code"] / [data-mode-id]
    const generic = el.closest?.('[role="code"], [data-mode-id], .code-editor, [class*="code-editor" i]') ||
      (el.getAttribute?.('role') === 'code' ? el : el.querySelector?.('[role="code"]'));
    if (generic) {
      const innerInput = generic.querySelector('textarea, input, [contenteditable="true"]');
      return {
        type: 'generic-code',
        container: generic,
        inputElement: innerInput || generic,
        contentElement: generic,
        isContentEditable: !!(innerInput?.isContentEditable || generic.isContentEditable)
      };
    }

    return null;
  }

  function formatSolutionCode(rawText, existingText = '') {
    if (!rawText || typeof rawText !== 'string') return rawText;
    let code = rawText.trim();

    // Strip markdown code fences if present
    const fenced = code.match(/^```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```$/);
    if (fenced) {
      code = fenced[1].trim();
    }

    // If incoming code already defines a class or struct, return as is
    if (/^\s*(class\s+Solution|class\s+\w+|struct\s+\w+)/m.test(code)) {
      return code;
    }

    // Check if the current editor, DOM, or URL indicates a LeetCode or class Solution environment
    const hasClassSolution = /class\s+Solution/.test(existingText) ||
      /class\s+Solution/.test(document.body?.innerText || '') ||
      (typeof window !== 'undefined' && window.location?.hostname?.includes('leetcode'));

    if (hasClassSolution) {
      const isPython = /def\s+\w+\s*\(/.test(code);
      if (isPython) {
        const lines = code.split('\n');
        const indented = lines.map(line => line.trim().length > 0 ? '    ' + line : line).join('\n');
        return `class Solution:\n${indented}`;
      } else {
        // C++ / Java / C#
        const lines = code.split('\n');
        const indented = lines.map(line => line.trim().length > 0 ? '    ' + line : line).join('\n');
        return `class Solution {\npublic:\n${indented}\n};`;
      }
    }

    return code;
  }

  async function typeIntoCodeEditor(editorCtx, text) {
    const { container, inputElement, isContentEditable } = editorCtx;

    // 1. Scroll editor into view
    if (typeof container.scrollIntoView === 'function') {
      container.scrollIntoView({ block: 'center', behavior: 'instant' });
    }

    // 2. Dispatch pointer focus sequence to container and lines
    try {
      container.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      container.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
      container.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch (_) {}

    // 3. Focus the active input element
    const targetInput = inputElement || container;
    if (targetInput && typeof targetInput.focus === 'function') {
      targetInput.focus();
    }

    const existingContent = editorCtx.contentElement?.innerText || editorCtx.container?.innerText || '';
    const formattedText = formatSolutionCode(text, existingContent);

    // Micro-delay to allow browser focus and editor cursor positioning to settle
    await new Promise((r) => setTimeout(r, 40));

    let inserted = false;

    // 4. Primary MV3 method: Request Background Service Worker to execute in MAIN world
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        const resp = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ type: 'SET_EDITOR_VALUE_MAIN_WORLD', code: formattedText }, (r) => {
            if (chrome.runtime.lastError) resolve(null);
            else resolve(r);
          });
        });
        if (resp && resp.ok && resp.result && resp.result.ok) {
          inserted = true;
        }
      }
    } catch (_) {}

    // 5. Try native document.execCommand (Universal across Monaco, Ace, and CodeMirror when running in same execution world)
    if (!inserted) {
      try {
        if (typeof document.execCommand === 'function') {
          try {
            document.execCommand('selectAll', false, null);
          } catch (_) {}
          inserted = document.execCommand('insertText', false, formattedText);
        }
      } catch (_) {
        inserted = false;
      }
    }

    // 6. Fallback: Dispatch synthetic InputEvent (beforeinput + input)
    if (!inserted) {
      try {
        if (typeof InputEvent !== 'undefined') {
          const beforeInput = new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: formattedText
          });
          targetInput.dispatchEvent(beforeInput);

          const inputEvt = new InputEvent('input', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: formattedText
          });
          targetInput.dispatchEvent(inputEvt);
          inserted = true;
        }
      } catch (_) {}
    }

    // 7. Fallback for contenteditable code editors (e.g. CodeMirror 6)
    if (!inserted && isContentEditable && targetInput) {
      try {
        targetInput.textContent = formattedText;
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
        inserted = true;
      } catch (_) {}
    }

    // 8. Fallback for proxy textarea / input
    if (!inserted && targetInput && 'value' in targetInput) {
      try {
        const proto = targetInput instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(targetInput, formattedText);
        else targetInput.value = formattedText;
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
        inserted = true;
      } catch (_) {}
    }

    // 9. Fire final change and keyup events
    try {
      if (targetInput) {
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
        targetInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'End', code: 'End', bubbles: true }));
      }
      container.dispatchEvent(new Event('input', { bubbles: true }));
      container.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (_) {}

    return inserted;
  }

  // --- Semantic & Interactive Identification Helpers ---
  function computeAriaRole(el) {
    if (!el) return null;
    if (el.classList?.contains('monaco-editor') || el.classList?.contains('cm-editor') ||
        el.classList?.contains('CodeMirror') || el.classList?.contains('ace_editor')) {
      return 'code-editor';
    }
    const explicitRole = el.getAttribute ? el.getAttribute('role') : null;
    if (explicitRole) return explicitRole.trim().toLowerCase();

    const tag = getSafeTagName(el);
    switch (tag) {
      case 'a': return 'link';
      case 'button': return 'button';
      case 'input': {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'search') return 'searchbox';
        if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
        if (type === 'range') return 'slider';
        return 'textbox';
      }
      case 'select': return 'combobox';
      case 'textarea': return 'textbox';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': return 'heading';
      case 'nav': return 'navigation';
      case 'main': return 'main';
      case 'header': return 'banner';
      case 'footer': return 'contentinfo';
      case 'img': return 'img';
      case 'form': return 'form';
      case 'dialog': return 'dialog';
      case 'ul':
      case 'ol': return 'list';
      case 'li': return 'listitem';
      case 'table': return 'table';
      case 'details': return 'group';
      case 'summary': return 'button';
      default: return null;
    }
  }

  function getSemanticName(el) {
    if (!el) return '';
    if (isCodeEditorElement(el)) {
      const mode = el.getAttribute?.('data-mode-id') || el.closest?.('[data-mode-id]')?.getAttribute('data-mode-id');
      const editorTitle = el.getAttribute?.('aria-label') || el.getAttribute?.('title');
      if (editorTitle) return editorTitle.slice(0, 100);
      if (mode) return `${mode.toUpperCase()} Code Editor`;
      return 'Code Editor';
    }

    const labelledby = el.getAttribute ? el.getAttribute('aria-labelledby') : null;
    if (labelledby) {
      const labels = labelledby.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean);
      if (labels.length > 0) return labels.join(' ').slice(0, 100);
    }
    const ariaLabel = el.getAttribute ? el.getAttribute('aria-label') : null;
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim().slice(0, 100);

    const placeholder = el.getAttribute ? el.getAttribute('placeholder') : null;
    if (placeholder && placeholder.trim()) return placeholder.trim().slice(0, 100);

    const title = el.getAttribute ? el.getAttribute('title') : null;
    if (title && title.trim()) return title.trim().slice(0, 100);

    const alt = el.getAttribute ? el.getAttribute('alt') : null;
    if (alt && alt.trim()) return alt.trim().slice(0, 100);

    const text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    if (text) return text.slice(0, 100);

    if (el.value && typeof el.value === 'string' && el.value.trim()) return el.value.trim().slice(0, 100);

    return '';
  }

  function getSimplifiedDomPath(el) {
    const parts = [];
    let curr = el;
    let depth = 0;
    while (curr && depth < 5) {
      let tag = getSafeTagName(curr);
      if (!tag) break;
      if (curr.id && typeof curr.id === 'string') {
        parts.unshift(`${tag}#${curr.id}`);
        break;
      } else {
        parts.unshift(tag);
      }
      curr = curr.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  function isNaturallyInteractive(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (isCodeEditorElement(el)) return true;
    const tag = getSafeTagName(el);
    if (['a', 'button', 'input', 'select', 'textarea', 'summary', 'details'].includes(tag)) return true;
    if (el.hasAttribute && el.hasAttribute('role')) {
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (['button', 'link', 'checkbox', 'tab', 'searchbox', 'menuitem', 'option', 'combobox', 'switch', 'radio'].includes(role)) return true;
    }
    if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) return true;
    if (el.hasAttribute && el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    if (el.hasAttribute && (el.hasAttribute('onclick') || el.hasAttribute('aria-checked') || el.hasAttribute('aria-pressed') || el.hasAttribute('aria-expanded') || el.hasAttribute('aria-selected') || el.getAttribute('draggable') === 'true')) return true;
    const tag2 = getSafeTagName(el);
    if (tag2 === 'label' && (el.htmlFor || el.querySelector?.('input, select, textarea'))) return true;
    try {
      const style = getComputedStyleSafe(el);
      if (style.cursor === 'pointer' && (el.innerText || el.getAttribute?.('aria-label') || el.getAttribute?.('title'))) return true;
    } catch (_) {}
    return false;
  }

  function getNearestInteractiveAncestor(el) {
    let curr = el.parentElement;
    while (curr && curr !== document.body && curr !== document.documentElement) {
      if (isNaturallyInteractive(curr)) {
        return curr;
      }
      curr = curr.parentElement;
    }
    return null;
  }

  function getStructuralSignature(el) {
    if (!el) return '';
    const tag = getSafeTagName(el);
    const role = (el.getAttribute ? el.getAttribute('role') : null) || computeAriaRole(el) || '';
    const type = (el.getAttribute ? el.getAttribute('type') : null) || '';
    const name = (getSemanticName(el) || '').slice(0, 40);
    const href = (el.getAttribute ? el.getAttribute('href') : null) || '';
    const parentTag = el.parentElement ? getSafeTagName(el.parentElement) : '';
    const path = getSimplifiedDomPath(el);
    return `${tag}|${role}|${type}|${name}|${href}|parent:${parentTag}|path:${path}`;
  }

  function extractElements() {
    // Broad, generic interactive element selector (supports SPAs, LMS courses, quizzes, Shadow DOM & iframes)
    const selector = [
      'a',
      'button',
      'input',
      'select',
      'textarea',
      'summary',
      'details',
      'label',
      '[role="button"]',
      '[role="link"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[role="tab"]',
      '[role="searchbox"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[role="combobox"]',
      '[role="code"]',
      '[tabindex]:not([tabindex="-1"])',
      '[onclick]',
      '[aria-checked]',
      '[aria-pressed]',
      '[aria-expanded]',
      '[aria-selected]',
      '[draggable="true"]',
      '[contenteditable="true"]',
      '.monaco-editor',
      '.cm-editor',
      '.CodeMirror',
      '.ace_editor',
      '[data-mode-id]'
    ].join(', ');

    const nodes = querySelectorAllDeep(selector);
    const visibleNodes = nodes.filter(isVisible);

    // Prioritize in-viewport actionable controls so long sidebars never crowd out active buttons/quizzes
    const scored = visibleNodes.map((el, idx) => {
      const interactiveAncestor = getNearestInteractiveAncestor(el);
      const actionable = !interactiveAncestor || isNaturallyInteractive(el) || !!findCodeEditorContext(el);
      const inVp = isInViewport(el);
      const score = (inVp ? 4 : 0) + (actionable ? 2 : 0);
      return { el, idx, score, inVp };
    });
    scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));

    return scored
      .slice(0, 250)
      .map(({ el, inVp }) => {
        const text = (
          el.innerText ||
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          el.value ||
          ''
        )
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 80);

        const semanticName = getSemanticName(el);
        const role = computeAriaRole(el);
        const interactiveAncestor = getNearestInteractiveAncestor(el);
        const isActionable = !interactiveAncestor || isNaturallyInteractive(el);

        const editorCtx = findCodeEditorContext(el);
        const isEditorContainer = !!editorCtx && (editorCtx.container === el);

        let type = el.getAttribute('type') || role || '';
        if (isEditorContainer) {
          type = 'code-editor';
        }

        let elText = text;
        if (isEditorContainer && !elText) {
          const preview = (editorCtx.contentElement?.innerText || editorCtx.container?.innerText || '')
            .trim().replace(/\s+/g, ' ').slice(0, 120);
          elText = preview || semanticName || 'Code Editor';
        }

        const item = {
          target_id: assignId(el),
          tag: getSafeTagName(el),
          type,
          text: elText || semanticName || '',
          actionable: isActionable || isEditorContainer,
          clickable: isNaturallyInteractive(el) || !interactiveAncestor || isEditorContainer,
          in_viewport: inVp
        };

        if (el.checked || el.getAttribute?.('aria-checked') === 'true') {
          item.checked = true;
        }
        if (el.selected || el.getAttribute?.('aria-selected') === 'true') {
          item.selected = true;
        }
        if (el.getAttribute?.('aria-expanded') !== null && el.getAttribute?.('aria-expanded') !== undefined) {
          item.expanded = el.getAttribute('aria-expanded') === 'true';
        }

        if (semanticName && semanticName !== text) {
          item.accessible_name = semanticName;
        }

        if (interactiveAncestor) {
          item.interactive_ancestor = {
            target_id: assignId(interactiveAncestor),
            tag: getSafeTagName(interactiveAncestor),
            role: computeAriaRole(interactiveAncestor) || (isCodeEditorElement(interactiveAncestor) ? 'code-editor' : 'link'),
            name: getSemanticName(interactiveAncestor) || (interactiveAncestor.innerText || '').trim().slice(0, 40)
          };
        }

        item.structural_signature = getStructuralSignature(el);

        return item;
      });
  }

  // Lightweight DJB2 semantic hash for stable DOM state tracking
  // Includes scroll bucket + visible text digest so genuine scrolling advances state instead of being flagged NO_EFFECT.
  function computeSemanticHash(elements, scrollInfo = null, visibleText = null) {
    const elemRaw = (elements || [])
      .map((el) => `${el.tag || ''}|${el.type || ''}|${el.text || ''}|${el.checked ? '1' : ''}|${el.selected ? '1' : ''}|${el.structural_signature || ''}`)
      .join(';');
    const scrollBucket = scrollInfo ? Math.floor((scrollInfo.scrollTop || 0) / 120) : 0;
    const textDigest = Array.isArray(visibleText) ? visibleText.slice(0, 20).join('|') : '';
    const raw = `${elemRaw}::scroll:${scrollBucket}::text:${textDigest}`;

    let hash = 5381;
    for (let i = 0; i < raw.length; i++) {
      hash = ((hash << 5) + hash) + raw.charCodeAt(i);
      hash = hash & hash; // Convert to 32-bit integer
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function extractVisibleText() {
    if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
      return [];
    }
    const roots = collectSearchRoots();
    const inVpChunks = [];
    const offVpChunks = [];
    const seenTexts = new Set();

    for (const root of roots) {
      const scanRoot = root.body || root;
      if (!scanRoot) continue;
      let walker;
      try {
        walker = (root.ownerDocument || document).createTreeWalker(scanRoot, NodeFilter.SHOW_TEXT);
      } catch (_) {
        continue;
      }
      let node;
      while ((node = walker.nextNode()) && (inVpChunks.length + offVpChunks.length) < 250) {
        const parent = node.parentElement;
        if (!parent) continue;
        const pTag = getSafeTagName(parent);
        if (pTag === 'script' || pTag === 'style' || pTag === 'noscript' || pTag === 'svg') continue;
        if (!isVisible(parent)) continue;

        const t = (node.textContent || '').trim().replace(/\s+/g, ' ');
        if (!t || t.length <= 1 || seenTexts.has(t)) continue;
        seenTexts.add(t);

        const snippet = t.slice(0, 200);
        if (isInViewport(parent)) {
          if (inVpChunks.length < 80) inVpChunks.push(snippet);
        } else {
          if (offVpChunks.length < 60) offVpChunks.push(snippet);
        }
      }
    }
    return [...inVpChunks, ...offVpChunks].slice(0, 120);
  }

  function getScrollableCandidates() {
    const candidates = [];
    const seen = new Set();
    const roots = collectSearchRoots();

    function addCandidate(el, isDocRoot = false) {
      if (!el || seen.has(el)) return;
      seen.add(el);
      const scrollHeight = el.scrollHeight || 0;
      const clientHeight = el.clientHeight || 0;
      if (scrollHeight <= clientHeight + 8) return;

      if (!isDocRoot) {
        const style = getComputedStyleSafe(el);
        const overflowY = style.overflowY || '';
        if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') return;
        if (!isVisible(el)) return;
        const rect = el.getBoundingClientRect?.();
        if (rect && (rect.width < 180 || rect.height < 120)) return;
      }

      const rect = el.getBoundingClientRect?.();
      const area = rect ? Math.round(rect.width * rect.height) : (clientHeight * 800);
      const scrollTop = el.scrollTop || 0;
      const canScrollDown = scrollTop + clientHeight < scrollHeight - 2;
      const canScrollUp = scrollTop > 2;
      candidates.push({
        el,
        isDocRoot,
        area,
        scrollTop: Math.round(scrollTop),
        scrollHeight: Math.round(scrollHeight),
        clientHeight: Math.round(clientHeight),
        canScrollDown,
        canScrollUp,
        tag: getSafeTagName(el) || 'document'
      });
    }

    for (const root of roots) {
      const doc = root.nodeType === 9 ? root : root.ownerDocument;
      if (doc?.scrollingElement) {
        addCandidate(doc.scrollingElement, true);
      }
      if (typeof root.querySelectorAll === 'function') {
        try {
          const all = root.querySelectorAll('main, section, article, div, [role="main"]');
          for (const el of all) {
            addCandidate(el, false);
          }
        } catch (_) {}
      }
    }

    candidates.sort((a, b) => b.area - a.area);
    return candidates;
  }

  function getPrimaryScrollInfo(direction = null) {
    const candidates = getScrollableCandidates();
    if (!candidates.length) {
      const docEl = typeof document !== 'undefined' ? document.scrollingElement : null;
      return {
        scrollTop: Math.round((typeof window !== 'undefined' ? window.scrollY : 0) || docEl?.scrollTop || 0),
        scrollHeight: Math.round(docEl?.scrollHeight || 0),
        clientHeight: Math.round((typeof window !== 'undefined' ? window.innerHeight : 0) || docEl?.clientHeight || 0),
        canScrollDown: false,
        canScrollUp: false,
        containerTag: 'window'
      };
    }

    let picked = candidates[0];
    if (direction === 'down') {
      picked = candidates.find((c) => c.canScrollDown) || candidates[0];
    } else if (direction === 'up') {
      picked = candidates.find((c) => c.canScrollUp) || candidates[0];
    }
    return {
      scrollTop: picked.scrollTop,
      scrollHeight: picked.scrollHeight,
      clientHeight: picked.clientHeight,
      canScrollDown: picked.canScrollDown,
      canScrollUp: picked.canScrollUp,
      containerTag: picked.tag
    };
  }

  function findEl(targetId) {
    const esc = CSS.escape(targetId);
    for (const root of collectSearchRoots()) {
      if (typeof root.querySelector !== 'function') continue;
      const el = root.querySelector(`[${AGENT_ATTR}="${esc}"]`);
      if (el) return el;
    }
    throw new Error(`No element found for target_id "${targetId}"`);
  }

  async function executeAction(action) {
    switch (action.action) {
      case 'click': {
        const el = findEl(action.target_id);
        const editorCtx = findCodeEditorContext(el);
        if (editorCtx) {
          if (typeof editorCtx.container.scrollIntoView === 'function') {
            editorCtx.container.scrollIntoView({ block: 'center', behavior: 'instant' });
          }
          editorCtx.container.click();
          if (editorCtx.inputElement && typeof editorCtx.inputElement.focus === 'function') {
            editorCtx.inputElement.focus();
          }
          return;
        }
        const target = (!isNaturallyInteractive(el) && el.closest?.('a, button, label, [role="button"], [role="link"], [role="radio"], [role="checkbox"], [contenteditable="true"], .monaco-editor, .cm-editor, .CodeMirror, .ace_editor, [role="code"]')) || el;
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
        try {
          const win = getSafeWindow(target.ownerDocument) || window;
          if (typeof PointerEvent !== 'undefined') {
            target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: win }));
          }
          if (typeof MouseEvent !== 'undefined') {
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: win }));
          }
          if (typeof PointerEvent !== 'undefined') {
            target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, view: win }));
          }
          if (typeof MouseEvent !== 'undefined') {
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: win }));
          }
        } catch (_) {}
        if (typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }); } catch (_) {}
        }
        target.click();
        return;
      }
      case 'type': {
        const el = findEl(action.target_id);
        let editorCtx = findCodeEditorContext(el);
        if (!editorCtx && el) {
          const closestEditor = el.closest?.('.monaco-editor, .cm-editor, .CodeMirror, .ace_editor, [role="code"], [data-mode-id]');
          if (closestEditor) {
            editorCtx = findCodeEditorContext(closestEditor);
          }
        }
        if (editorCtx) {
          await typeIntoCodeEditor(editorCtx, action.value);
          return;
        }

        el.focus();
        if ('value' in el) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, action.value);
          else el.value = action.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (el.isContentEditable) {
          el.textContent = action.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          throw new Error('Target element is not editable');
        }
        return;
      }
      case 'press': {
        const el = findEl(action.target_id);
        const editorCtx = findCodeEditorContext(el);
        const targetEl = editorCtx?.inputElement || el;

        const keyMap = { ENTER: 'Enter', TAB: 'Tab', ESC: 'Escape', BACKSPACE: 'Backspace' };
        const key = keyMap[action.value] || action.value;
        const keyCode = key === 'Enter' ? 13 : key === 'Tab' ? 9 : key === 'Escape' ? 27 : 0;

        const opts = { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true };
        targetEl.dispatchEvent(new KeyboardEvent('keydown', opts));
        targetEl.dispatchEvent(new KeyboardEvent('keypress', opts));
        targetEl.dispatchEvent(new KeyboardEvent('keyup', opts));

        // Form submission fallback for Enter press in search fields
        if (key === 'Enter' && targetEl.form) {
          if (typeof targetEl.form.requestSubmit === 'function') {
            targetEl.form.requestSubmit();
          } else {
            targetEl.form.submit();
          }
        }
        return;
      }
      case 'scroll': {
        const dir = action.direction === 'up' ? -1 : 1;
        const candidates = getScrollableCandidates();
        let targetScroller = null;

        if (action.target_id) {
          try {
            let el = findEl(action.target_id);
            while (el && el.scrollHeight <= el.clientHeight + 8) {
              el = el.parentElement;
            }
            if (el) targetScroller = { el, clientHeight: el.clientHeight || 600 };
          } catch (_) {}
        }

        if (!targetScroller && candidates.length > 0) {
          targetScroller = candidates.find((c) => (dir > 0 ? c.canScrollDown : c.canScrollUp)) || candidates[0];
        }

        if (targetScroller && targetScroller.el) {
          const el = targetScroller.el;
          const step = Math.max(350, Math.round((targetScroller.clientHeight || 600) * 0.72)) * dir;
          if (typeof el.scrollBy === 'function') {
            el.scrollBy({ top: step, behavior: 'instant' });
          } else {
            el.scrollTop = (el.scrollTop || 0) + step;
          }
          try {
            el.dispatchEvent(new Event('scroll', { bubbles: true }));
          } catch (_) {}
        } else if (typeof window !== 'undefined' && typeof window.scrollBy === 'function') {
          window.scrollBy({ top: dir * 550, behavior: 'instant' });
        }
        await new Promise((r) => setTimeout(r, 150));
        return;
      }
      case 'wait': {
        await new Promise((r) => setTimeout(r, action.wait_ms || 1000));
        return;
      }
      default:
        throw new Error(`Unknown action "${action.action}"`);
    }
  }

  // --- Milestone M2: Semantic DOM Perception & Spatial Analysis ---
  function computeInteractivity(el, role) {
    const tag = getSafeTagName(el);
    const isCodeEditor = isCodeEditorElement(el);
    const interactiveTags = ['a', 'button', 'input', 'select', 'textarea', 'summary', 'details'];
    const interactiveRoles = ['button', 'link', 'checkbox', 'tab', 'searchbox', 'menuitem', 'option', 'combobox', 'switch', 'radio', 'textbox', 'slider', 'code-editor'];

    const isClickable = interactiveTags.includes(tag) || (role && interactiveRoles.includes(role)) ||
      el.hasAttribute('onclick') || window.getComputedStyle(el).cursor === 'pointer' || isCodeEditor;

    const isEditable = tag === 'textarea' ||
      (tag === 'input' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'hidden'].includes((el.type || '').toLowerCase())) ||
      el.isContentEditable || el.getAttribute('contenteditable') === 'true' || isCodeEditor;

    const isFocusable = isClickable || isEditable || (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') || isCodeEditor;
    const isEnabled = !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true';

    return {
      interactive: (isClickable || isEditable || isFocusable) && isEnabled,
      clickable: isClickable && isEnabled,
      editable: isEditable && isEnabled,
      focusable: isFocusable,
      enabled: isEnabled
    };
  }

  function computeVisibility(rect, style, vpWidth, vpHeight) {
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0 || (rect.width === 0 && rect.height === 0)) {
      return 'HIDDEN';
    }

    const inX = rect.right > 0 && rect.left < vpWidth;
    const inY = rect.bottom > 0 && rect.top < vpHeight;

    if (!inX || !inY) return 'OUTSIDE_VIEWPORT';

    if (rect.left >= 0 && rect.top >= 0 && rect.right <= vpWidth && rect.bottom <= vpHeight) {
      return 'VISIBLE';
    }

    return 'PARTIALLY_VISIBLE';
  }

  function testOcclusion(el, rect, visibility, vpWidth, vpHeight) {
    if (visibility !== 'VISIBLE' && visibility !== 'PARTIALLY_VISIBLE') {
      return 'UNKNOWN';
    }

    try {
      const cx = Math.max(1, Math.min(vpWidth - 2, rect.left + rect.width / 2));
      const cy = Math.max(1, Math.min(vpHeight - 2, rect.top + rect.height / 2));

      const hit = document.elementFromPoint(cx, cy);
      if (!hit) return 'UNKNOWN';

      if (hit === el || el.contains(hit) || hit.contains(el)) {
        return 'NOT_OCCLUDED';
      }

      const p1 = document.elementFromPoint(rect.left + rect.width * 0.25, rect.top + rect.height * 0.25);
      const p2 = document.elementFromPoint(rect.left + rect.width * 0.75, rect.top + rect.height * 0.75);

      const hitP1 = p1 && (p1 === el || el.contains(p1) || p1.contains(el));
      const hitP2 = p2 && (p2 === el || el.contains(p2) || p2.contains(el));

      if (hitP1 || hitP2) {
        return 'PARTIALLY_OCCLUDED';
      }

      return 'OCCLUDED';
    } catch (_) {
      return 'UNKNOWN';
    }
  }

  function analyzeSemanticDom() {
    const vpWidth = window.innerWidth;
    const vpHeight = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;

    const selector = [
      'a', 'button', 'input', 'select', 'textarea', 'summary', 'details',
      '[role]', '[contenteditable="true"]', '[tabindex]',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'nav', 'main', 'header', 'footer', 'form'
    ].join(', ');

    const rawNodes = Array.from(document.querySelectorAll(selector));
    const elements = [];
    const rolesSummary = {};
    let visibleCount = 0;
    let interactiveCount = 0;
    let editableCount = 0;
    let occludedCount = 0;
    let partiallyOccludedCount = 0;

    const elementIdMap = new Map();
    const maxElements = 350;
    const sample = rawNodes.slice(0, maxElements);

    for (const el of sample) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const role = computeAriaRole(el);
      const interactivity = computeInteractivity(el, role);
      const visibility = computeVisibility(rect, style, vpWidth, vpHeight);
      const occlusion = testOcclusion(el, rect, visibility, vpWidth, vpHeight);
      const semanticName = getSemanticName(el);
      const interactiveAncestor = getNearestInteractiveAncestor(el);
      const isActionable = !interactiveAncestor || isNaturallyInteractive(el);

      const targetId = assignId(el);
      elementIdMap.set(el, targetId);

      if (visibility === 'VISIBLE' || visibility === 'PARTIALLY_VISIBLE') visibleCount++;
      if (interactivity.interactive) interactiveCount++;
      if (interactivity.editable) editableCount++;
      if (occlusion === 'OCCLUDED') occludedCount++;
      if (occlusion === 'PARTIALLY_OCCLUDED') partiallyOccludedCount++;

      if (role) {
        rolesSummary[role] = (rolesSummary[role] || 0) + 1;
      }

      elements.push({
        target_id: targetId,
        tag: getSafeTagName(el),
        role: role || 'generic',
        semanticName: semanticName || '',
        text: (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
        actionable: isActionable,
        attributes: {
          type: el.getAttribute('type') || null,
          href: el.getAttribute('href') || null,
          placeholder: el.getAttribute('placeholder') || null,
          title: el.getAttribute('title') || null,
          name: el.getAttribute('name') || null,
          ariaLabel: el.getAttribute('aria-label') || null
        },
        state: {
          visibility,
          enabled: interactivity.enabled,
          interactive: interactivity.interactive,
          clickable: interactivity.clickable,
          editable: interactivity.editable,
          focusable: interactivity.focusable,
          checked: el.checked || el.getAttribute('aria-checked') === 'true' || null,
          selected: el.selected || el.getAttribute('aria-selected') === 'true' || null
        },
        spatial: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          bottom: Math.round(rect.bottom)
        },
        occlusion,
        hierarchy: {
          depth: 0,
          parent_id: null,
          children_ids: [],
          path: getSimplifiedDomPath(el),
          interactive_ancestor: interactiveAncestor ? {
            target_id: assignId(interactiveAncestor),
            tag: getSafeTagName(interactiveAncestor),
            role: computeAriaRole(interactiveAncestor) || 'link',
            name: getSemanticName(interactiveAncestor)
          } : null
        },
        structuralSignature: getStructuralSignature(el),
        _domNode: el
      });
    }

    for (const item of elements) {
      let p = item._domNode.parentElement;
      let depth = 0;
      while (p) {
        depth++;
        if (elementIdMap.has(p) && !item.hierarchy.parent_id) {
          item.hierarchy.parent_id = elementIdMap.get(p);
        }
        p = p.parentElement;
      }
      item.hierarchy.depth = depth;

      if (item.hierarchy.parent_id) {
        const parentItem = elements.find(x => x.target_id === item.hierarchy.parent_id);
        if (parentItem && !parentItem.hierarchy.children_ids.includes(item.target_id)) {
          parentItem.hierarchy.children_ids.push(item.target_id);
        }
      }

      delete item._domNode;
    }

    return {
      url: location.href,
      title: document.title,
      viewport: {
        width: vpWidth,
        height: vpHeight,
        devicePixelRatio: dpr,
        scrollX: Math.round(scrollX),
        scrollY: Math.round(scrollY)
      },
      counts: {
        total: elements.length,
        visible: visibleCount,
        interactive: interactiveCount,
        editable: editableCount,
        occluded: occludedCount,
        partiallyOccluded: partiallyOccludedCount
      },
      roles: rolesSummary,
      elements
    };
  }

  // --- Milestone M5: Avatar/Profile Image Region Discovery ---
  // Only discovers candidate BOUNDING BOXES here (no pixel access, no canvas).
  // The actual face detection + blur happens in the background service
  // worker on top of the M1 viewport screenshot (see m5-pii.js) — this keeps
  // content.js free of any cross-origin canvas taint concerns entirely.
  const AVATAR_SELECTOR = [
    'img[class*="avatar" i]', 'img[id*="avatar" i]',
    'img[class*="profile" i]', 'img[id*="profile" i]',
    'img[alt*="avatar" i]', 'img[alt*="profile" i]',
    'img[alt*="photo" i]', '[class*="avatar" i] img',
    '[class*="profile-pic" i] img', '[class*="user-photo" i] img'
  ].join(',');

  function findAvatarRegions() {
    const vpWidth = window.innerWidth;
    const vpHeight = window.innerHeight;
    const seen = new Set();
    const regions = [];

    function pushCandidate(img, matchType) {
      if (seen.has(img)) return;
      const rect = img.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) return;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vpWidth || rect.top >= vpHeight) return;
      const aspect = rect.width / rect.height;
      // Widened from 0.4-2.5 to 0.3-3.2 to keep sensitivity high per request —
      // catch cropped/tilted/side-profile images instead of discarding them early.
      if (aspect < 0.3 || aspect > 3.2) return;
      seen.add(img);
      regions.push({
        id: assignId(img),
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.round(Math.min(rect.width, vpWidth - rect.left)),
        height: Math.round(Math.min(rect.height, vpHeight - rect.top)),
        matchType,
        alt: img.getAttribute('alt') || ''
      });
    }

    document.querySelectorAll(AVATAR_SELECTOR).forEach((img) => pushCandidate(img, 'explicit'));

    const allImgs = Array.from(document.querySelectorAll('img'));
    for (const img of allImgs) {
      if (regions.length >= 20) break;
      if (seen.has(img)) continue;
      const rect = img.getBoundingClientRect();
      // Widened size window (was 24-400) so smaller thumbnails and larger
      // hero/profile photos both get evaluated instead of skipped.
      if (rect.width < 16 || rect.width > 700 || rect.height < 16 || rect.height > 700) continue;
      pushCandidate(img, 'heuristic');
    }

    return {
      viewport: { width: vpWidth, height: vpHeight, devicePixelRatio: window.devicePixelRatio || 1 },
      regions: regions.slice(0, 20)
    };
  }

  function onMessage(msg, sender, sendResponse) {
    (async () => {
      try {
        if (msg.type === 'GET_M2_DOM_ANALYSIS') {
          const domAnalysis = analyzeSemanticDom();
          sendResponse({
            ok: true,
            data: domAnalysis
          });
          return;
        }
        if (msg.type === 'GET_M5_AVATAR_REGIONS') {
          sendResponse({ ok: true, data: findAvatarRegions() });
          return;
        }
        if (msg.type === 'GET_VIEWPORT_METRICS') {
          sendResponse({
            ok: true,
            data: {
              width: window.innerWidth,
              height: window.innerHeight,
              devicePixelRatio: window.devicePixelRatio || 1,
              url: location.href,
              title: document.title
            }
          });
          return;
        }
        if (msg.type === 'GET_OBSERVATION') {
          const elements = extractElements();
          const visibleText = extractVisibleText();
          const scrollInfo = getPrimaryScrollInfo();
          const pageHash = computeSemanticHash(elements, scrollInfo, visibleText);
          sendResponse({
            ok: true,
            data: {
              url: location.href,
              title: document.title,
              elements,
              visibleText,
              scrollInfo,
              pageHash
            }
          });
        } else if (msg.type === 'EXECUTE_ACTION') {
          await executeAction(msg.action);
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true; // Keep message channel open for async response
  }

  if (typeof window !== 'undefined') {
    window.__ravenContentHelpers = {
      findCodeEditorContext,
      typeIntoCodeEditor,
      extractElements,
      extractVisibleText,
      computeSemanticHash,
      getScrollableCandidates,
      getPrimaryScrollInfo,
      executeAction,
      isNaturallyInteractive,
      computeInteractivity,
      isCodeEditorElement
    };
  }

  window.__geminiAgentListener = onMessage;
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener(onMessage);
  }
})();