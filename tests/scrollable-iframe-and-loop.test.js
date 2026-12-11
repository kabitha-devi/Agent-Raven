/**
 * tests/scrollable-iframe-and-loop.test.js
 * Verifies:
 * 1. Inner overflow-y:auto container scrolling when window.scrollBy does nothing
 * 2. computeSemanticHash changes across genuine scroll steps (preventing false NO_EFFECT pruning)
 * 3. Shadow DOM & same-origin iframe element discovery and click execution
 * 4. StateTreeMemory does not permanently blacklist 'wait' on a single NO_EFFECT
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StateTreeMemory } from '../gemini-browser-agent/gemini-browser-agent/state-tree-memory.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function makeNode(tag, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const style = {
    display: opts.style?.display || 'block',
    visibility: opts.style?.visibility || 'visible',
    opacity: opts.style?.opacity !== undefined ? String(opts.style.opacity) : '1',
    cursor: opts.style?.cursor || 'default',
    overflowY: opts.style?.overflowY || 'visible'
  };
  const children = [];
  let clicked = 0;

  const node = {
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    nodeType: 1,
    id: opts.id || '',
    innerText: opts.text || '',
    textContent: opts.text || '',
    scrollHeight: opts.scrollHeight || 0,
    clientHeight: opts.clientHeight || 0,
    scrollTop: opts.scrollTop || 0,
    shadowRoot: opts.shadowRoot || null,
    contentDocument: opts.contentDocument || null,
    parentElement: null,
    children,
    _style: style,
    get clickedCount() {
      return clicked;
    },
    getAttribute(k) { return attrs.get(k) || null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    hasAttribute(k) { return attrs.has(k); },
    getBoundingClientRect() {
      return {
        left: opts.rect?.left ?? 100,
        top: opts.rect?.top ?? 100,
        width: opts.rect?.width ?? 800,
        height: opts.rect?.height ?? 600,
        right: (opts.rect?.left ?? 100) + (opts.rect?.width ?? 800),
        bottom: (opts.rect?.top ?? 100) + (opts.rect?.height ?? 600)
      };
    },
    scrollBy({ top = 0 }) {
      const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
      this.scrollTop = Math.max(0, Math.min(maxTop, this.scrollTop + top));
    },
    scrollIntoView() {},
    focus() {},
    dispatchEvent() { return true; },
    click() { clicked++; },
    closest() { return null; },
    matches(sel) {
      return sel.split(',').some((s) => s.trim() === tag.toLowerCase());
    },
    querySelectorAll(sel) {
      const res = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (sel === '*' || c.matches?.(sel)) res.push(c);
          walk(c);
        }
      };
      walk(this);
      return res;
    },
    querySelector(sel) {
      const m = sel.match(/\[data-agent-id="([^"]+)"\]/);
      if (!m) return null;
      const targetId = m[1];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.getAttribute?.('data-agent-id') === targetId) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    },
    appendChild(c) {
      c.parentElement = this;
      children.push(c);
      return c;
    }
  };
  return node;
}

function loadContentHelpers(doc) {
  let windowScrollCalls = 0;
  const mockWin = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollY: 0,
    getComputedStyle: (el) => el._style || { display: 'block', visibility: 'visible', opacity: '1', cursor: 'default', overflowY: 'visible' },
    scrollBy() { windowScrollCalls++; }
  };

  globalThis.window = mockWin;
  globalThis.document = doc;
  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.Event = class { constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; } };
  globalThis.MouseEvent = globalThis.Event;
  globalThis.PointerEvent = globalThis.Event;
  globalThis.chrome = { runtime: { onMessage: { addListener() {} }, sendMessage() {} } };

  const code = fs.readFileSync(
    path.resolve(__dirname, '../gemini-browser-agent/gemini-browser-agent/content.js'),
    'utf8'
  );
  new Function(code)();
  return {
    helpers: globalThis.window.__ravenContentHelpers,
    getWindowScrollCalls: () => windowScrollCalls
  };
}

test('Inner overflow-y:auto container scrolls when window is static and updates semantic hash', async () => {
  const root = makeNode('body', { scrollHeight: 800, clientHeight: 800, rect: { left: 0, top: 0, width: 1280, height: 800 } });
  const scroller = makeNode('div', {
    id: 'course-main',
    style: { overflowY: 'auto' },
    scrollHeight: 2400,
    clientHeight: 700,
    scrollTop: 0,
    rect: { left: 260, top: 60, width: 960, height: 700 }
  });
  const btn = makeNode('button', { text: 'Continue', rect: { left: 400, top: 500, width: 140, height: 44 } });
  scroller.appendChild(btn);
  root.appendChild(scroller);

  const doc = {
    nodeType: 9,
    body: root,
    scrollingElement: root,
    defaultView: null,
    querySelectorAll: (s) => root.querySelectorAll(s),
    querySelector: (s) => root.querySelector(s)
  };

  const { helpers, getWindowScrollCalls } = loadContentHelpers(doc);
  doc.defaultView = globalThis.window;

  const infoBefore = helpers.getPrimaryScrollInfo();
  assert.equal(infoBefore.canScrollDown, true);
  assert.equal(infoBefore.scrollTop, 0);

  const els = helpers.extractElements();
  const hashBefore = helpers.computeSemanticHash(els, infoBefore, ['Intro text']);

  await helpers.executeAction({ action: 'scroll', direction: 'down' });
  assert.equal(getWindowScrollCalls(), 0, 'Should scroll inner container rather than static window');
  assert.ok(scroller.scrollTop > 0, `Expected inner scroller.scrollTop > 0, got ${scroller.scrollTop}`);

  const infoAfter = helpers.getPrimaryScrollInfo();
  const hashAfter = helpers.computeSemanticHash(els, infoAfter, ['Intro text']);
  assert.notEqual(hashBefore, hashAfter, 'pageHash must advance after genuine scroll');

  const outcome = StateTreeMemory.classifyOutcome(
    { url: 'https://example.com', elements: els, pageHash: hashBefore },
    { url: 'https://example.com', elements: els, pageHash: hashAfter },
    { action: 'scroll', direction: 'down' }
  );
  assert.equal(outcome, 'STATE_CHANGED');
});

test('Discovers and clicks elements inside Shadow DOM and same-origin iframe', async () => {
  const root = makeNode('body', { rect: { left: 0, top: 0, width: 1280, height: 800 } });

  const shadowBtn = makeNode('button', { text: 'Shadow Submit', rect: { left: 300, top: 200, width: 120, height: 40 } });
  const shadowHost = makeNode('div', {});
  shadowHost.shadowRoot = {
    querySelectorAll: (s) => (shadowBtn.matches(s) || s === '*' ? [shadowBtn] : []),
    querySelector: (s) => (s.includes(shadowBtn.getAttribute('data-agent-id')) ? shadowBtn : null)
  };
  root.appendChild(shadowHost);

  const iframeBody = makeNode('body', { rect: { left: 0, top: 0, width: 900, height: 600 } });
  const iframeBtn = makeNode('button', { text: 'Start Quiz', rect: { left: 320, top: 300, width: 150, height: 44 } });
  iframeBody.appendChild(iframeBtn);
  const iframeEl = makeNode('iframe', {
    contentDocument: {
      nodeType: 9,
      body: iframeBody,
      querySelectorAll: (s) => iframeBody.querySelectorAll(s),
      querySelector: (s) => iframeBody.querySelector(s)
    }
  });
  root.appendChild(iframeEl);

  const doc = {
    nodeType: 9,
    body: root,
    scrollingElement: root,
    querySelectorAll: (s) => root.querySelectorAll(s),
    querySelector: (s) => root.querySelector(s)
  };

  const { helpers } = loadContentHelpers(doc);
  const els = helpers.extractElements();
  const shadowItem = els.find((e) => e.text === 'Shadow Submit');
  const iframeItem = els.find((e) => e.text === 'Start Quiz');

  assert.ok(shadowItem, 'Expected Shadow DOM button to be extracted');
  assert.ok(iframeItem, 'Expected same-origin iframe button to be extracted');

  await helpers.executeAction({ action: 'click', target_id: shadowItem.target_id });
  await helpers.executeAction({ action: 'click', target_id: iframeItem.target_id });
  assert.equal(shadowBtn.clickedCount, 1);
  assert.equal(iframeBtn.clickedCount, 1);
});

test('StateTreeMemory does not permanently prune wait on a single NO_EFFECT', () => {
  const mem = new StateTreeMemory();
  const obs = { pageHash: 'abcd1234', url: 'https://example.com', title: 'Course', elements: [] };
  mem.recordState(obs);
  mem.recordTransition('abcd1234', 'abcd1234', { action: 'wait', wait_ms: 2000 }, null, 'NO_EFFECT');
  assert.equal(mem.getPrunedActionsForState('abcd1234').length, 0);
});
