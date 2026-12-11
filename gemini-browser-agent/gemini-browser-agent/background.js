// --- Minimal Presentation-Layer Telemetry Forwarder ---
async function broadcastAgentTelemetry(payload) {
  try {
    chrome.runtime.sendMessage(payload).catch(() => {});
    const debugTabs = await chrome.tabs.query({
      url: ['*://localhost:5173/*', '*://127.0.0.1:5173/*', '*://localhost:5174/*', '*://127.0.0.1:5174/*', '*://localhost:5175/*', '*://127.0.0.1:5175/*', '*://localhost:5176/*', '*://127.0.0.1:5176/*', '*://localhost:5177/*', '*://127.0.0.1:5177/*', '*://localhost:5178/*', '*://127.0.0.1:5178/*', '*://localhost:5179/*', '*://127.0.0.1:5179/*']
    });
    for (const tab of debugTabs) {
      chrome.tabs.sendMessage(tab.id, { ravenTelemetry: true, payload }).catch(() => {});
    }
  } catch (_) {}
  try {
    fetch('http://localhost:8765/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {});
  } catch (_) {}
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      new BroadcastChannel('raven-telemetry').postMessage(payload);
    }
  } catch (_) {}
}

import { GeminiClient } from './gemini-client.js';
import { captureViewportM1 } from './m1-capture.js';
import { runM2DomAnalysis } from './m2-dom.js';
import { runM3VisualAnalysis, getLastM3Result } from './m3-vision.js';
import { runM4Ocr, getLastM4Result } from './m4-ocr.js';
import { runM5PiiAnalysis, getLastM5Result } from './m5-pii.js';
import { runM6PerceptionFusion, getLastM6Result } from './m6-fusion.js';
import { StateTreeMemory } from './state-tree-memory.js';

const client = new GeminiClient();
const MAX_ITERATIONS = 60;
const STEP_DELAY_MS = 400;
const MAX_STEP_RETRIES = 3;

// Prevent duplicate loops running on the same tab in the same service worker instance
const activeLoops = new Set();

// --- Storage Wrappers ---
async function getTaskState(tabId) {
  const res = await chrome.storage.local.get(`task_${tabId}`);
  return res[`task_${tabId}`] || null;
}

async function setTaskState(tabId, state) {
  await chrome.storage.local.set({ [`task_${tabId}`]: state });
}

// --- Target Tab Resolution ---------------------------------------------
// FIX: Manual triggers (the "Scan Now" / M1 / M2 buttons in the Debug
// Center) fire from localhost:5173. Whoever clicks them is LOOKING AT the
// Debug Center tab at that moment, so `chrome.tabs.query({active:true,
// lastFocusedWindow:true})` used to resolve to the Debug Center itself
// instead of the page you actually want scanned — that's why "Scan Now"
// found ~0 faces or errored out. This resolves the real target instead:
//   1. The tab a RAVEN task/loop is currently running on (most reliable —
//      that IS the page being monitored).
//   2. Otherwise, the most recently active tab that ISN'T the Debug Center.
//   3. Last resort: old behavior (active tab in the focused window).
// FIX: was hardcoded to :5173 only. Vite's dev server auto-increments the
// port (strictPort:false) whenever 5173 is already taken, so the Debug
// Center commonly ends up on 5174/5175/5176/etc. With the old regex,
// a Debug Center running on any port other than 5173 was NOT recognized
// as the Debug Center — resolveTargetTabId() would then treat the Debug
// Center tab as a normal page to scan, and M5 would run face detection
// against the Debug Center's own UI (which has no faces) instead of the
// real target site. This is the most likely reason "face blurring isn't
// applied" when the Debug Center is open on a non-5173 port. Widened to
// match the whole 5170-5179 auto-increment range.
const DEBUG_CENTER_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1):517\d\//;

async function resolveTargetTabId(explicitTabId) {
  if (explicitTabId) return explicitTabId;

  // 1. Prefer the tab a RAVEN task/loop is actively running on.
  try {
    const all = await chrome.storage.local.get(null);
    for (const [key, state] of Object.entries(all)) {
      if (key.startsWith('task_') && state && state.status === 'running' && !state.stopped) {
        const tid = parseInt(key.replace('task_', ''), 10);
        if (!Number.isNaN(tid)) {
          try {
            await chrome.tabs.get(tid); // throws if the tab no longer exists
            return tid;
          } catch (_) {
            // tab closed since; keep looking at other running tasks
          }
        }
      }
    }
  } catch (_) {}

  // 2. Fall back to the most recently active tab that ISN'T the Debug Center.
  try {
    const active = await chrome.tabs.query({ active: true });
    const nonDebugCenter = active.find((t) => !DEBUG_CENTER_URL_RE.test(t.url || ''));
    if (nonDebugCenter) return nonDebugCenter.id;
  } catch (_) {}

  // 3. Last resort: whatever's active in the focused window (may still be
  //    the Debug Center if nothing else is open).
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return activeTab?.id;
  } catch (_) {
    return undefined;
  }
}

// --- Message Handling ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  return true; 
});

async function handleMessage(msg, sender) {
  switch (msg.type) {
    case 'START_TASK':
      return startTask(msg.tabId, msg.task);
    case 'STOP_TASK':
      return stopTask(msg.tabId);
    case 'TRIGGER_M1': {
      const tabId = await resolveTargetTabId(msg.tabId);
      return captureViewportM1(tabId);
    }
    case 'TRIGGER_M2': {
      const tabId = await resolveTargetTabId(msg.tabId);
      return runM2DomAnalysis(tabId);
    }
    case 'TRIGGER_M3': {
      const tabId = await resolveTargetTabId(msg.tabId);
      const m1Res = await captureViewportM1(tabId);
      if (m1Res?.ok && (m1Res.data?.screenshot || m1Res.data?.dataUrl)) {
        return runM3VisualAnalysis(m1Res.data.screenshot || m1Res.data.dataUrl, { tabId });
      }
      return { ok: false, error: 'Failed to obtain viewport screenshot for M3' };
    }
    case 'TRIGGER_M5': {
      const tabId = await resolveTargetTabId(msg.tabId);
      return runM5PiiAnalysis(tabId);
    }
    case 'TRIGGER_M4': {
      const tabId = await resolveTargetTabId(msg.tabId);
      const obs = await sendToContent(tabId, { type: 'GET_OBSERVATION' });
      return runM4Ocr({ elements: obs?.elements, tabId });
    }
    case 'TRIGGER_M6': {
      const tabId = await resolveTargetTabId(msg.tabId);
      const obs = await sendToContent(tabId, { type: 'GET_OBSERVATION' });
      return runM6PerceptionFusion({
        observation: obs,
        m3Result: getLastM3Result(),
        m4Result: getLastM4Result(),
        m5Result: getLastM5Result(),
        perceptionCycleId: `manual-${Date.now()}`
      });
    }
    case 'SET_EDITOR_VALUE_MAIN_WORLD': {
      const tabId = sender?.tab?.id || (await resolveTargetTabId(msg.tabId));
      if (!tabId) return { ok: false, error: 'No active tab for editor injection' };
      try {
        const targetOpts = typeof sender?.frameId === 'number'
          ? { tabId, frameIds: [sender.frameId] }
          : { tabId };
        const results = await chrome.scripting.executeScript({
          target: targetOpts,
          world: 'MAIN',
          func: (code) => {
            try {
              // 1. Monaco Editor (LeetCode, VS Code Web, StackBlitz, Codespaces)
              if (window.monaco && window.monaco.editor) {
                const models = window.monaco.editor.getModels ? window.monaco.editor.getModels() : [];
                if (models && models.length > 0) {
                  models[0].setValue(code);
                  return { ok: true, engine: 'monaco-models' };
                }
                const editors = window.monaco.editor.getEditors ? window.monaco.editor.getEditors() : [];
                for (const ed of editors) {
                  if (typeof ed.setValue === 'function') {
                    ed.setValue(code);
                    if (typeof ed.focus === 'function') ed.focus();
                    return { ok: true, engine: 'monaco-editors' };
                  }
                }
              }

              // Monaco fallback via require if present
              if (!window.monaco && typeof window.require === 'function') {
                try {
                  const m = window.require('vs/editor/editor.main');
                  const models = m?.editor?.getModels ? m.editor.getModels() : [];
                  if (models && models.length > 0) {
                    models[0].setValue(code);
                    return { ok: true, engine: 'monaco-require-models' };
                  }
                } catch (_) {}
              }

              // 2. CodeMirror 5
              const cm5 = document.querySelector('.CodeMirror')?.CodeMirror;
              if (cm5 && typeof cm5.setValue === 'function') {
                cm5.setValue(code);
                return { ok: true, engine: 'codemirror5' };
              }

              // 3. CodeMirror 6
              const cm6 = document.querySelector('.cm-editor');
              if (cm6 && cm6.cmView && cm6.cmView.view) {
                const view = cm6.cmView.view;
                view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: code } });
                return { ok: true, engine: 'codemirror6' };
              }

              // 4. Ace Editor
              if (window.ace) {
                const aceEl = document.querySelector('.ace_editor');
                if (aceEl && window.ace.edit) {
                  window.ace.edit(aceEl).setValue(code);
                  return { ok: true, engine: 'ace' };
                }
              }

              return { ok: false, error: 'No recognized code editor found in page context' };
            } catch (err) {
              return { ok: false, error: String(err) };
            }
          },
          args: [msg.code]
        });
        return { ok: true, result: results?.[0]?.result };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    }
    case 'GET_STATUS':
      return { ok: true, status: await getTaskState(msg.tabId) };
    default:
      return { ok: false, error: `Unknown message type: ${msg.type}` };
  }
}

// --- Task Lifecycle ---
async function injectContentScripts(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
  } catch (_allFramesErr) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  }
}

async function startTask(tabId, task) {
  if (!task || !task.trim()) return { ok: false, error: 'Task text is empty.' };

  await injectContentScripts(tabId);

  const initialState = {
    task: task.trim(),
    history: [],
    iteration: 0,
    stopped: false,
    status: 'running',
    visitedHashes: {},
    treeMemory: new StateTreeMemory().toJSON(),
    lastAction: null,
    lastHash: null,
    lastElement: null
  };
  await setTaskState(tabId, initialState);
  broadcastAgentTelemetry({
    type: 'TASK_START',
    task: task.trim(),
    iteration: 0,
    status: 'running'
  });
  
  runLoop(tabId); 
  return { ok: true };
}

async function stopTask(tabId) {
  const state = await getTaskState(tabId);
  if (state && state.status === 'running') {
    state.stopped = true;
    state.status = 'stopped';
    await setTaskState(tabId, state);
    await notifyPopup(tabId);
  }
  return { ok: true };
}

// --- The Core Loop (Auto-Resuming) ---
async function runLoop(tabId) {
  if (activeLoops.has(tabId)) return; 
  activeLoops.add(tabId);

  try {
    let state = await getTaskState(tabId);
    if (!state) return;

    while (!state.stopped && state.iteration < MAX_ITERATIONS && state.status === 'running') {
      state.iteration += 1;
      await setTaskState(tabId, state);

      // Milestone M1: Real Viewport / Screenshot Capture (local only, never sent to Gemini)
      let m1Result = null;
      try {
        m1Result = await captureViewportM1(tabId, { iteration: state.iteration });
      } catch (m1Err) {
        console.warn('[M1 Capture] Non-fatal capture failure during loop:', m1Err);
      }

      // Milestone M2: Semantic DOM Perception & Spatial Analysis (local only, never sent to Gemini)
      try {
        await runM2DomAnalysis(tabId, { iteration: state.iteration });
      } catch (m2Err) {
        console.warn('[M2 DOM] Non-fatal DOM analysis error during loop:', m2Err);
      }

      // Milestone M3: Local Visual Perception
      try {
        if (m1Result?.data?.screenshot) {
          await runM3VisualAnalysis(m1Result.data.screenshot, { iteration: state.iteration, tabId });
        }
      } catch (m3Err) {
        console.warn('[M3 Vision] Non-fatal visual analysis error during loop:', m3Err);
      }

      // Milestone M5: Face & PII / Sensitive Content Detection (local only, blurs
      // faces on the M1 screenshot before any data leaves the page)
      try {
        await runM5PiiAnalysis(tabId, { iteration: state.iteration });
      } catch (m5Err) {
        console.warn('[M5 PII] Non-fatal face/PII detection error during loop:', m5Err);
      }

      let stepSucceeded = false;
      let lastErr = '';

      for (let attempt = 1; attempt <= MAX_STEP_RETRIES; attempt++) {
        try {
          let observation;
          let frameContext = { frameMap: {}, scrollFrames: [] };
          try {
            const agg = await collectMultiFrameObservation(tabId);
            observation = agg.observation;
            frameContext = agg.frameContext;
          } catch (_obsErr) {
            await waitForTabLoad(tabId);
            await injectContentScripts(tabId);
            await sleep(500);
            const agg = await collectMultiFrameObservation(tabId);
            observation = agg.observation;
            frameContext = agg.frameContext;
          }

          // Milestone M4: Local Optical Character Recognition (OCR)
          let m4Result = null;
          try {
            m4Result = await runM4Ocr({ elements: observation.elements, tabId });
          } catch (m4Err) {
            console.warn('[M4 OCR] Non-fatal OCR error during loop:', m4Err);
          }

          // Milestone M6: Perception Fusion, PII Sanitization & Fail-Closed Gate
          const m3Result = getLastM3Result();
          const m5Result = getLastM5Result();
          const m6Result = await runM6PerceptionFusion({
            m1Result,
            m2Result: { data: { elements: observation.elements } },
            m3Result,
            m4Result,
            m5Result,
            observation,
            perceptionCycleId: `cycle-${state.iteration}-${Date.now()}`
          });

          if (!m6Result.ok || !m6Result.data?.privacyGatePassed) {
            const gateErr = m6Result.error || m6Result.blockedReason || 'Privacy Gate blocked unredacted observation release';
            throw new Error(`[M6 Privacy Gate FAIL-CLOSED] ${gateErr}`);
          }

          // Use strictly sanitized observation for memory and Gemini LLM boundary
          const sanitizedObservation = m6Result.data.sanitizedObservation;

          if (!state.visitedHashes) {
            state.visitedHashes = {};
          }
          state.visitedHashes[sanitizedObservation.pageHash] = (state.visitedHashes[sanitizedObservation.pageHash] || 0) + 1;
          const visitCount = state.visitedHashes[sanitizedObservation.pageHash];

          // Rehydrate and advance StateTreeMemory
          const treeMemory = StateTreeMemory.fromJSON(state.treeMemory);

          // If there was a previous action, classify real outcome and record transition
          if (state.lastAction && (state.lastObservation || state.lastHash)) {
            const outcome = StateTreeMemory.classifyOutcome(
              state.lastObservation,
              sanitizedObservation,
              state.lastAction
            );
            treeMemory.recordTransition(
              state.lastHash || state.lastObservation?.pageHash,
              sanitizedObservation.pageHash,
              state.lastAction,
              state.lastElement,
              outcome
            );
          }

          // Register current page state node in tree
          treeMemory.recordState(sanitizedObservation);

          // Generate prompt-safe structured memory block
          const treeMemoryContext = treeMemory.getPromptContext(sanitizedObservation);

          // Update treeMemory in task state
          state.treeMemory = treeMemory.toJSON();

          // CRITICAL PRIVACY GUARD: Verify that outbound visual context is strictly M6-sanitized
          const rawM1Screenshot = m1Result?.data?.screenshot || m1Result?.screenshot;
          const outboundScreenshot = sanitizedObservation.sanitizedScreenshot?.dataUrl || sanitizedObservation.sanitizedScreenshot?.base64;
          if (m5Result?.facesDetected > 0 && rawM1Screenshot && outboundScreenshot && (rawM1Screenshot === outboundScreenshot)) {
            throw new Error('[SECURITY FATAL] Outbound visual observation is unredacted raw M1 screenshot! Aborted before Gemini transmission.');
          }

          const action = await client.chooseNextAction(
            state.task,
            {
              ...sanitizedObservation,
              sanitizedScreenshot: sanitizedObservation.sanitizedScreenshot || m6Result.data?.sanitizedScreenshot || null,
              pageHash: sanitizedObservation.pageHash,
              visitCount,
              actionHistory: state.history,
              treeMemoryContext
            }
          );

          // Extract targeted element for semantic transition tracking on next iteration
          const targetEl = (sanitizedObservation.elements || []).find((el) => el.target_id === action.target_id) || null;
          state.lastAction = action;
          state.lastHash = sanitizedObservation.pageHash;
          state.lastObservation = sanitizedObservation;
          state.lastElement = targetEl ? {
            tag: targetEl.tag,
            type: targetEl.type,
            text: targetEl.text,
            structural_signature: targetEl.structural_signature,
            actionable: targetEl.actionable
          } : null;

          if (action.memory) delete action.memory;
          state.history.push(action);
          
          await setTaskState(tabId, state);
          await notifyPopup(tabId);

          if (action.action === 'done') {
            state.status = 'done';
            await setTaskState(tabId, state);
            await notifyPopup(tabId);
            return;
          }

          await executeMultiFrameAction(tabId, action, frameContext);
          stepSucceeded = true;
          break;
        } catch (err) {
          lastErr = messageOf(err);
          if (attempt < MAX_STEP_RETRIES) await sleep(1000);
        }
      }

      if (!stepSucceeded) {
        await fail(tabId, `Step ${state.iteration} failed after ${MAX_STEP_RETRIES} retries: ${lastErr}`);
        return;
      }
      
      await sleep(STEP_DELAY_MS);
      
      // Refresh state from storage in case the user clicked Stop during the sleep
      state = await getTaskState(tabId);
      if (!state) return;
    }

    if (!state.stopped && state.status === 'running') {
      state.status = 'max_iterations';
      await setTaskState(tabId, state);
      await notifyPopup(tabId);
    }
  } finally {
    activeLoops.delete(tabId);
  }
}

// --- Auto-Resume Hooks ---

// 1. Wake up loop if the browser navigates to a new page
chrome.webNavigation.onCompleted.addListener(async (details) => {
  if (details.frameId !== 0) return; // Ignore iframe loads
  const tabId = details.tabId;
  const state = await getTaskState(tabId);
  
  if (state && state.status === 'running' && !state.stopped) {
    await sleep(500);
    try {
      await injectContentScripts(tabId);
    } catch(e) {
      console.warn("Auto-reinject skipped/failed:", e);
    }
    if (!activeLoops.has(tabId)) runLoop(tabId);
  }
});

// 2. Wake up loop if the Service Worker restarts
chrome.runtime.onStartup.addListener(resumeAllActiveTasks);
chrome.runtime.onInstalled.addListener(resumeAllActiveTasks);

async function resumeAllActiveTasks() {
  const all = await chrome.storage.local.get(null);
  for (const [key, state] of Object.entries(all)) {
    if (key.startsWith('task_') && state.status === 'running' && !state.stopped) {
      const tabId = parseInt(key.replace('task_', ''), 10);
      if (!activeLoops.has(tabId)) runLoop(tabId);
    }
  }
}

// --- Utilities ---
async function waitForTabLoad(tabId, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') return;
    } catch(e) { return; } // Tab closed
    await sleep(500);
  }
}

async function fail(tabId, error) {
  const state = await getTaskState(tabId);
  if (!state) return;
  state.status = 'error';
  state.error = error;
  await setTaskState(tabId, state);
  await notifyPopup(tabId);
}

function sendToContent(tabId, message, frameId = undefined) {
  return new Promise((resolve, reject) => {
    const callback = (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response || response.ok === false) {
        reject(new Error(response?.error || 'No response from content script'));
        return;
      }
      resolve(response.data);
    };
    if (typeof frameId === 'number') {
      chrome.tabs.sendMessage(tabId, message, { frameId }, callback);
    } else {
      chrome.tabs.sendMessage(tabId, message, callback);
    }
  });
}

function hashStrings(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) + str.charCodeAt(i);
    hash = hash & hash;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

async function collectMultiFrameObservation(tabId) {
  let frames = [];
  try {
    if (chrome.webNavigation?.getAllFrames) {
      frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
    }
  } catch (_) {}

  const validFrames = frames.filter((f) => f && !f.errorOccurred && f.url && !f.url.startsWith('about:blank') && !f.url.startsWith('javascript:'));
  if (!validFrames.length) {
    const obs = await sendToContent(tabId, { type: 'GET_OBSERVATION' });
    const frameMap = {};
    for (const el of obs.elements || []) {
      frameMap[el.target_id] = { frameId: 0, localTargetId: el.target_id };
    }
    return {
      observation: obs,
      frameContext: {
        frameMap,
        scrollFrames: obs.scrollInfo ? [{ frameId: 0, ...obs.scrollInfo }] : []
      }
    };
  }

  const frameResults = await Promise.all(
    validFrames.map(async (f) => {
      try {
        const obs = await sendToContent(tabId, { type: 'GET_OBSERVATION' }, f.frameId);
        return { frameId: f.frameId, obs };
      } catch (_) {
        try {
          await chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, files: ['content.js'] });
          const obs = await sendToContent(tabId, { type: 'GET_OBSERVATION' }, f.frameId);
          return { frameId: f.frameId, obs };
        } catch (_retryErr) {
          return null;
        }
      }
    })
  );

  const succeeded = frameResults.filter((r) => r && r.obs);
  if (!succeeded.length) {
    const obs = await sendToContent(tabId, { type: 'GET_OBSERVATION' });
    return { observation: obs, frameContext: { frameMap: {}, scrollFrames: [] } };
  }

  if (succeeded.length === 1 && succeeded[0].frameId === 0) {
    const obs = succeeded[0].obs;
    const frameMap = {};
    for (const el of obs.elements || []) {
      frameMap[el.target_id] = { frameId: 0, localTargetId: el.target_id };
    }
    return {
      observation: obs,
      frameContext: {
        frameMap,
        scrollFrames: obs.scrollInfo ? [{ frameId: 0, ...obs.scrollInfo }] : []
      }
    };
  }

  // Merge top frame + cross-origin subframes cleanly
  succeeded.sort((a, b) => a.frameId - b.frameId);
  const topObs = succeeded.find((r) => r.frameId === 0)?.obs || succeeded[0].obs;
  const frameMap = {};
  const mergedElements = [];
  const seenText = new Set();
  const mergedText = [];
  const scrollFrames = [];
  const frameHashes = [];

  for (const { frameId, obs } of succeeded) {
    frameHashes.push(`${frameId}:${obs.pageHash || ''}`);
    if (obs.scrollInfo) {
      scrollFrames.push({ frameId, ...obs.scrollInfo });
    }
    for (const t of obs.visibleText || []) {
      if (!seenText.has(t) && mergedText.length < 120) {
        seenText.add(t);
        mergedText.push(t);
      }
    }
    for (const el of obs.elements || []) {
      const globalId = frameId === 0 ? el.target_id : `f${frameId}:${el.target_id}`;
      frameMap[globalId] = { frameId, localTargetId: el.target_id };
      const cloned = { ...el, target_id: globalId };
      if (frameId !== 0 && cloned.interactive_ancestor?.target_id) {
        const ancGlobal = `f${frameId}:${cloned.interactive_ancestor.target_id}`;
        frameMap[ancGlobal] = { frameId, localTargetId: cloned.interactive_ancestor.target_id };
        cloned.interactive_ancestor = { ...cloned.interactive_ancestor, target_id: ancGlobal };
      }
      mergedElements.push(cloned);
    }
  }

  mergedElements.sort((a, b) => {
    const aScore = (a.in_viewport ? 4 : 0) + (a.actionable ? 2 : 0);
    const bScore = (b.in_viewport ? 4 : 0) + (b.actionable ? 2 : 0);
    return bScore - aScore;
  });

  // Choose primary scroll frame (largest scrollable range, preferring non-zero content iframe when frame 0 is static)
  scrollFrames.sort((a, b) => {
    const aRange = Math.max(0, (a.scrollHeight || 0) - (a.clientHeight || 0));
    const bRange = Math.max(0, (b.scrollHeight || 0) - (b.clientHeight || 0));
    if (bRange !== aRange) return bRange - aRange;
    return b.frameId - a.frameId;
  });
  const primaryScroll = scrollFrames[0] || topObs.scrollInfo || null;

  return {
    observation: {
      url: topObs.url,
      title: topObs.title,
      elements: mergedElements.slice(0, 250),
      visibleText: mergedText,
      scrollInfo: primaryScroll,
      pageHash: hashStrings(frameHashes.join('|'))
    },
    frameContext: {
      frameMap,
      scrollFrames
    }
  };
}

async function executeMultiFrameAction(tabId, action, frameContext = {}) {
  const frameMap = frameContext.frameMap || {};
  const scrollFrames = frameContext.scrollFrames || [];

  if (action.target_id && frameMap[action.target_id]) {
    const { frameId, localTargetId } = frameMap[action.target_id];
    const routedAction = { ...action, target_id: localTargetId };
    return sendToContent(tabId, { type: 'EXECUTE_ACTION', action: routedAction }, frameId);
  }

  if (action.action === 'scroll' && scrollFrames.length > 0) {
    const dir = action.direction === 'up' ? 'up' : 'down';
    const targetScrollFrame = scrollFrames.find((sf) => (dir === 'down' ? sf.canScrollDown : sf.canScrollUp)) || scrollFrames[0];
    return sendToContent(tabId, { type: 'EXECUTE_ACTION', action }, targetScrollFrame.frameId);
  }

  return sendToContent(tabId, { type: 'EXECUTE_ACTION', action });
}

async function notifyPopup(tabId) {
  const state = await getTaskState(tabId);
  chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', tabId, state }).catch(() => {});
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}