import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { manualBridge as bridge } from './manual-bridge.js';
import { runFile } from '../../src/platform/process.js';
import { TmuxController } from '../../src/tmux/controller.js';

const preview = '? Which environment?\n  • Testing\n  • Staging\n    ▸ 19 tool calls · Sent terminal input';
const queue = '  ? 1 question · 15s\n    ⇧← to answer';
const editor = 'Which environment?\n\n› 1. Testing\n  2. Staging\n  3. Other\n\nenter submit   ⌃] skip   ⇧→ main prompt';
const moved = editor.replace('› 1.', '  1.').replace('  2.', '› 2.');
const freeText = 'Which branch?\n\nType your answer\n\nenter submit   ⌃] skip   ⇧→ main prompt';
const structured = 'Question 1/1 (1 unanswered)\nWhich option?\n› 1. A\n  2. B\nenter to submit answer';
const approval = 'Would you like to grant these permissions?\n› 1. Yes, grant these permissions for this turn (y)\n  4. No, continue without permissions (d)\nPress enter to confirm or esc to cancel';

describe('live Codex follow-up questions', () => {
  it('sends the current question on the first poll and ignores background work, focus and collapse', async () => {
    const h = bridge(preview);
    h.terminal.sendKey.mockImplementation(async () => { h.terminal.raw = editor; });
    await h.poll();
    expect(h.terminal.sendKey).toHaveBeenCalledWith('%42', 'S-Left');
    expect(h.lastView().output).toContain('› 1. Testing');
    for (const raw of [`• Working (33s • esc to interrupt)\n${editor}`, moved, preview.replace('19', '22'), editor]) {
      h.terminal.raw = raw;
      await h.poll();
    }
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    expect(h.terminal.sendKey).toHaveBeenCalledTimes(1);
    h.terminal.raw = freeText;
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
    expect(h.lastView().output).toContain('Which branch?');
  });

  it('delivers a question immediately during the fallback cooldown without resetting it', async () => {
    vi.useFakeTimers();
    try {
      const h = bridge('Unrecognized terminal A');
      await h.poll();
      await vi.advanceTimersByTimeAsync(3_000);
      await h.poll();
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
      expect(h.lastView().screen.state).toBe('unknown');

      await vi.advanceTimersByTimeAsync(1_000);
      h.terminal.raw = freeText;
      await h.poll();
      expect(h.lastView().screen.questionId).toBeTruthy();
      await h.poll();
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);

      h.terminal.raw = 'Unrecognized terminal B';
      await h.poll();
      await vi.advanceTimersByTimeAsync(58_999);
      await h.poll();
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await h.poll();
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(3);
      expect(h.lastView().output).toContain('Unrecognized terminal B');
    } finally { vi.useRealTimers(); }
  });

  it('does not deduplicate a later occurrence of the same question forever', async () => {
    const h = bridge(queue);
    await h.poll();
    h.terminal.raw = queue.replace('15s', '10s');
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    h.terminal.raw = '› ';
    await h.poll();
    h.terminal.raw = queue;
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
    expect(h.terminal.sendKey).toHaveBeenCalledTimes(2);
  });

  it('never sends a withdrawn question from the pre-reveal snapshot', async () => {
    const h = bridge(queue);
    h.terminal.sendKey.mockImplementation(async () => { h.terminal.raw = '• Working (4s • esc to interrupt)\n› '; });
    await h.poll();
    await h.poll();
    expect(h.terminal.sendKey).toHaveBeenCalledTimes(1);
    expect(h.gateway.sendManual).not.toHaveBeenCalled();
    expect(h.gateway.syncManualQuestion).toHaveBeenLastCalledWith('chat', 'test', undefined);
  });

  it('keeps the same card when Codex replaces the Other label with typed text', async () => {
    const focused = editor.replace('› 1.', '  1.').replace('  3.', '› 3.');
    const h = bridge(focused);
    await h.poll();
    h.terminal.sendText.mockImplementation(async () => { h.terminal.raw = focused.replace('Other', 'test-branch'); });
    const original = h.lastView();
    const updated = await h.press(original, 'type', 'test-branch');
    expect(updated.output).toContain('› 3. test-branch');
    expect(updated.screen.questionId).toEqual(original.screen.questionId);
    expect((await h.press(original, 'enter')).state).toBe('stale');
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    expect(h.terminal.sendKey).not.toHaveBeenCalled();
  });

  it('keeps a single alert and a usable open button when the transcript preview scrolls away', async () => {
    const withPreview = `${preview}\n• Queued follow-up inputs\n${queue}`;
    const h = bridge(withPreview);
    await h.poll();
    const first = h.lastView();
    h.terminal.raw = queue;
    await h.poll();
    expect(h.terminal.sendKey).toHaveBeenCalledTimes(1);
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    expect((await h.press(first, 'shift-left')).state).toBe('active');
    h.terminal.raw = withPreview.replace('Which environment?', 'Which project?');
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
  });

  it('does not invalidate a pending answer when the queue heading moves in and out of view', async () => {
    const h = bridge(freeText);
    await h.poll();
    const first = h.lastView();
    h.terminal.raw = `• Working (20s • esc to interrupt)\n• Queued follow-up inputs\n\n  ${freeText}`;
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    await h.press(first, 'submit', 'main');
    expect(h.terminal.sendText).toHaveBeenCalledWith('%42', 'main', true, expect.any(Function));
  });

  it('keeps a draft in the same occurrence but rejects submitting a stale draft', async () => {
    const h = bridge(freeText);
    await h.poll();
    const original = h.lastView();
    h.terminal.raw = freeText.replace('Type your answer', 'local edit');
    const stale = await h.press(original, 'submit', 'old draft');
    expect(stale.state).toBe('stale');
    expect(stale.output).toContain('local edit');
    expect(stale.screen.questionId).toBe(original.screen.questionId);
    expect(h.terminal.sendText).not.toHaveBeenCalled();
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    expect(h.gateway.syncManualQuestion).toHaveBeenCalledTimes(1);
  });

  it.each(['› ', '• Working (20s • esc to interrupt)', 'fatal error', 'unrecognized output'])(
    'retires a manually opened question automatically when the terminal moves on to %s', async (raw) => {
      const h = bridge(editor);
      await h.message('/manual');
      const original = h.lastView();
      expect(h.gateway.syncManualQuestion).toHaveBeenLastCalledWith('chat', 'test', original.screen.questionId);
      h.terminal.raw = raw;
      await h.poll();
      await h.poll();
      expect(h.gateway.syncManualQuestion).toHaveBeenLastCalledWith('chat', 'test', undefined);
      for (const key of ['refresh', 'enter', 'type', 'submit']) {
        expect(await h.act(original, key, 'old')).toMatchObject({ type: 'error', content: expect.stringContaining('已失效') });
      }
      expect(h.gateway.syncManualQuestion).toHaveBeenCalledTimes(2);
      expect(h.terminal.sendKey).not.toHaveBeenCalled();
      expect(h.terminal.sendText).not.toHaveBeenCalled();
    },
  );

  it.each([freeText, editor.replace('Staging', 'Production')])(
    'rechecks the original title and choices after a count-only collapse before accepting answers: %s', async (next) => {
      const h = bridge(editor);
      await h.poll();
      const first = h.lastView();
      h.terminal.raw = queue;
      const folded = await h.press(first, 'refresh');
      expect(folded.screen.questionId).toBe(first.screen.questionId);
      await h.press(folded, 'submit', 'not in the main prompt');
      expect(h.terminal.sendText).not.toHaveBeenCalled();
      h.terminal.sendKey.mockImplementation(async () => { h.terminal.raw = next; });
      expect(await h.act(folded, 'shift-left')).toMatchObject({ type: 'success' });
      await h.poll();
      expect(h.lastView().screen.questionId).not.toBe(first.screen.questionId);
      expect(await h.act(first, 'refresh')).toMatchObject({ type: 'error' });
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
      expect(h.terminal.sendKey.mock.calls).toEqual([['%42', 'S-Left']]);
    },
  );

  it('identifies different positions with identical wording in a multi-question editor', async () => {
    const h = bridge(`1 of 2\n${editor}`);
    await h.poll();
    const first = h.lastView();
    h.terminal.raw = `2 of 2\n${editor}`;
    await h.poll();
    expect(h.lastView().screen.questionId).not.toBe(first.screen.questionId);
    expect(await h.act(first, 'enter')).toMatchObject({ type: 'error' });
    expect(h.terminal.sendKey).not.toHaveBeenCalled();
  });

  it.each([structured, approval])('preserves the next structured notification after a manual answer: %s', async (next) => {
    const h = bridge(editor);
    await h.poll();
    const first = h.lastView();
    h.terminal.sendKey.mockImplementation(async () => { h.terminal.raw = next; });
    expect(await h.act(first, 'enter')).toMatchObject({ type: 'success' });
    await h.poll();
    await h.poll();
    expect(h.gateway.sendChoice).toHaveBeenCalledTimes(1);
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    expect(await h.act(first, 'refresh')).toMatchObject({ type: 'error' });
    await h.poll();
    expect(h.gateway.sendChoice).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['traex', 'Question 1/1 (1 unanswered)\nProceed?\n❯ 1. Yes  Continue\n  2. No   Stop\ntab to add notes | enter to submit answer | esc to interrupt'],
    ['claude', '☐ Choice\nProceed?\n❯ 1. Yes\n  2. No\n  3. Type something.\n────────────────────────\n  4. Chat about this\nEnter to select · ↑/↓ to navigate · Esc to cancel'],
  ] as const)('shares the question lifetime with %s without sending Codex keys', async (agent, raw) => {
    const h = bridge(raw);
    h.session.agent = agent;
    await h.message('/manual');
    const first = h.lastView();
    expect(first.screen.questionId).toBeTruthy();
    expect(first.screen.asyncQuestion).toBeUndefined();
    const refreshed = await h.press(first, 'refresh');
    expect(refreshed.screen.questionId).toBe(first.screen.questionId);
    h.terminal.raw = raw.replace('Proceed?', 'Other question?');
    expect(await h.act(first, 'refresh')).toMatchObject({ type: 'error' });
    await h.poll();
    expect(h.gateway.sendChoice).toHaveBeenCalledTimes(1);
    expect(h.terminal.sendKey).not.toHaveBeenCalled();
  });

  it('rejects an old answer when the exact same question is asked again after clearing', async () => {
    const h = bridge(freeText);
    await h.poll();
    const first = h.lastView();
    h.terminal.raw = '› ';
    await h.poll();
    h.terminal.raw = freeText;
    await h.poll();
    const second = h.lastView();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
    expect(first.screen.questionId).toBeTruthy();
    expect(second.screen.questionId).not.toBe(first.screen.questionId);
    expect(await h.act(first, 'submit', 'old branch')).toMatchObject({ type: 'error', content: expect.stringContaining('已失效') });
    expect(await h.act(first, 'refresh')).toMatchObject({ type: 'error' });
    expect(h.terminal.sendText).not.toHaveBeenCalled();
    await h.press(second, 'submit', 'new branch');
    expect(h.terminal.sendText).toHaveBeenCalledWith('%42', 'new branch', true, expect.any(Function));
  });

  it('delivers the preview even if auto-open fails, then lets the owner reopen it or request a new card', async () => {
    const h = bridge(preview);
    h.terminal.sendKey.mockRejectedValueOnce(new Error('keypress failed'));
    await h.poll();
    expect(h.lastView().output).toContain('Which environment?');
    expect(h.lastView().output).not.toContain('Sent terminal input');
    await h.message('/manual');
    expect(h.lastView().mode).toBe('explicit');
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
    h.terminal.sendKey.mockImplementation(async () => { h.terminal.raw = editor; });
    const updated = await h.press(h.lastView(), 'alt-up');
    expect(h.terminal.sendKey.mock.calls.map(([, key]) => key)).toEqual(['S-Left', 'M-Up']);
    expect(updated.screen.asyncQuestion?.mode).toBe('expanded');
    expect(updated.output).toContain('Which environment?');
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
  });

  it('answers from a second /manual card after a missed alert and a deliberate collapse', async () => {
    const h = bridge(queue);
    h.terminal.sendKey.mockImplementation(async (_pane, key) => {
      if (key === 'S-Left') h.terminal.raw = editor;
      if (key === 'S-Right') h.terminal.raw = queue.replace(' · 15s', '');
      if (key === 'Down') h.terminal.raw = moved;
      if (key === 'Enter' && h.terminal.raw === moved) h.terminal.raw = '› ';
    });
    // The user arrives without a notification. No prior automatic poll or card.
    await h.message('/manual');
    const first = h.lastView();
    expect(h.terminal.sendKey).not.toHaveBeenCalled();
    expect(first.screen.asyncQuestion?.mode).toBe('collapsed');
    const opened = await h.press(first, 'shift-left');
    expect(opened.output).toContain('Which environment?');
    expect((await h.press(opened, 'shift-right')).screen.asyncQuestion?.mode).toBe('collapsed');
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    await h.message('/manual');
    const second = h.lastView();
    expect(second.screen.asyncQuestion?.mode).toBe('collapsed');
    const reopened = await h.press(second, 'shift-left');
    expect(reopened.output).toBe(opened.output);
    const selected = await h.press(reopened, 'down');
    expect(selected.output).toContain('› 2. Staging');
    expect(await h.act(selected, 'enter')).toMatchObject({ type: 'success' });
    expect(h.gateway.syncManualQuestion).toHaveBeenLastCalledWith('chat', 'test', undefined);
    expect(await h.act(selected, 'refresh')).toMatchObject({ type: 'error' });
    expect(h.terminal.sendKey.mock.calls.map(([, key]) => key)).toEqual(['S-Left', 'S-Right', 'S-Left', 'Down', 'Enter']);
    expect(h.gateway.sendManual.mock.calls.map(([, view]) => view.mode)).toEqual(['explicit', 'explicit']);
    expect(h.gateway.sendChoice).not.toHaveBeenCalled();
  });

  it('refreshes stale focus but permanently expires the old remote when the question changes', async () => {
    const h = bridge(editor);
    await h.poll();
    const old = h.lastView();
    h.terminal.raw = moved;
    expect((await h.press(old, 'enter')).state).toBe('stale');
    h.terminal.raw = freeText;
    expect(await h.act(old, 'submit', 'wrong answer')).toMatchObject({ type: 'error' });
    expect(await h.act(old, 'refresh')).toMatchObject({ type: 'error' });
    expect(h.terminal.sendKey).not.toHaveBeenCalled();
    expect(h.terminal.sendText).not.toHaveBeenCalled();
    await h.poll();
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
    const fresh = h.lastView();
    expect(fresh.screen.questionId).not.toBe(old.screen.questionId);
    await h.press(fresh, 'submit', 'new answer');
    expect(h.terminal.sendText).toHaveBeenCalledWith('%42', 'new answer', true, expect.any(Function));
    h.terminal.raw = '› ';
    expect(await h.act(fresh, 'submit', 'too late')).toMatchObject({ type: 'error' });
    expect(h.terminal.sendText).toHaveBeenCalledTimes(1);
  });

  it('only auto-opens for the connected owner and does not press again during a manual command', async () => {
    const h = bridge(queue);
    h.state.boundChatId = undefined;
    await h.poll();
    expect(h.terminal.sendKey).not.toHaveBeenCalled();
    h.state.boundChatId = 'chat';
    h.terminal.sendKey.mockImplementation(async () => { h.terminal.raw = editor; });
    for (const name of ['shift-left', 'shift-right', 'alt-up', 'page-up', 'page-down', 'unrecognized']) {
      await h.message(`/key ${name}`);
    }
    expect(h.terminal.sendKey.mock.calls.map(([, key]) => key)).toEqual(['S-Left', 'S-Right', 'M-Up', 'PPage', 'NPage']);
  });

  it('queues ordinary text instead of pasting it into the answer editor', async () => {
    const h = bridge(freeText);
    await h.message('ordinary message');
    expect(h.terminal.sendText).not.toHaveBeenCalled();
    h.terminal.raw = '› ';
    await h.poll();
    expect(h.terminal.sendText).toHaveBeenCalledWith('%42', 'ordinary message');
  });

  it('does not double-press when the manual open command reaches a slow editor first', async () => {
    const h = bridge(queue);
    await h.message('/key shift+left');
    await h.poll();
    expect(h.terminal.sendKey.mock.calls).toEqual([['%42', 'S-Left']]);
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
  });

  it('leaves the current manual card active if sending the recovered choice card fails', async () => {
    const h = bridge(queue);
    await h.poll();
    h.terminal.sendKey.mockImplementation(async () => {
      h.terminal.raw = structured;
    });
    h.gateway.sendChoice.mockRejectedValueOnce(new Error('unsupported card'));
    const view = await h.press(h.lastView(), 'shift-left');
    expect(view).toMatchObject({ state: 'active', mode: 'explicit', output: expect.stringContaining('Which option?') });
    expect(h.gateway.sendChoice).toHaveBeenCalledTimes(1);
    await h.press(view, 'down');
    expect(h.terminal.sendKey).toHaveBeenLastCalledWith('%42', 'Down');
  });

  it('retries a failed delivery with backoff while keeping the text alert and auto-open single-shot', async () => {
    vi.useFakeTimers();
    try {
      const h = bridge(queue);
      h.gateway.sendManual.mockRejectedValueOnce(new Error('offline'));
      const first = h.poll();
      await vi.advanceTimersByTimeAsync(200);
      await first;
      await h.poll();
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
      expect(h.gateway.sendText).toHaveBeenCalledWith('chat', expect.stringContaining('/manual'));
      await vi.advanceTimersByTimeAsync(10_000);
      await h.poll();
      await h.poll();
      expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
      expect(h.gateway.sendText).toHaveBeenCalledTimes(1);
      expect(h.terminal.sendKey).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('preserves structured choice delivery and falls back to a manual card on send failure', async () => {
    const h = bridge(queue);
    h.terminal.sendKey.mockImplementation(async () => {
      h.terminal.raw = structured;
    });
    h.gateway.sendChoice.mockRejectedValueOnce(new Error('unsupported card'));
    await h.poll();
    expect(h.gateway.sendChoice).toHaveBeenCalledTimes(1);
    expect(h.lastView().mode).toBe('explicit');
    expect(h.lastView().output).toContain('Which option?');
  });
});

const hasTmux = await runFile('tmux', ['-V']).then(() => true, () => false);

it.runIf(hasTmux)('does not send Enter to a real tmux composer exposed by folding during paste', async () => {
  const tmux = new TmuxController();
  const sessionName = `lca-fold-${process.pid}-${Date.now()}`;
  const folded = `${queue}\n\n› UNSENT-MAIN-DRAFT`;
  const fixture = [
    'process.stdin.setRawMode(true); process.stdin.setEncoding("utf8");',
    'const paint = text => process.stdout.write("\\x1b[2J\\x1b[H" + text);',
    `process.stdout.write("\\x1b[?2004h"); paint(${JSON.stringify(freeText)});`,
    'let data = ""; process.stdin.on("data", chunk => { data += chunk;',
    'if (data.includes("\\r")) paint("UNEXPECTED SUBMIT");',
    `else if (data.includes("branch-name")) paint(${JSON.stringify(folded)});`,
    '});',
  ].join(' ');
  const pane = await tmux.create({ sessionName, cwd: tmpdir(), binary: process.execPath, args: ['-e', fixture] });
  try {
    await vi.waitFor(async () => expect(await tmux.capture(pane.paneId)).toContain('Type your answer'), { timeout: 3000 });
    const h = bridge('', { tmux, paneId: pane.paneId });
    await h.message('/manual');
    const view = await h.press(h.lastView(), 'submit', 'branch-name');
    expect(view.state).toBe('error');
    expect(view.notice).toContain('未发送 Enter');
    expect(view.screen.asyncQuestion?.mode).toBe('collapsed');
    const raw = await tmux.capture(pane.paneId);
    expect(raw).toContain('UNSENT-MAIN-DRAFT');
    expect(raw).not.toContain('UNEXPECTED SUBMIT');
  } finally {
    await tmux.killSession(sessionName);
  }
}, 10_000);

it.runIf(hasTmux)('operates a live tmux question editor through the manual-card callback', async () => {
  const tmux = new TmuxController();
  const sessionName = `lca-question-${process.pid}-${Date.now()}`;
  // A raw terminal fixture only reacts to real key sequences. It keeps working
  // in the background while the user waits, then accepts a choice and a paste.
  const fixture = [
    'process.stdin.setRawMode(true); process.stdin.setEncoding("utf8");',
    `const panels = ${JSON.stringify({ queue, editor, moved, freeText })};`,
    'let panel = "queue", ticks = 0, answer = "", choice = "";',
    'const paint = () => process.stdout.write("\\x1b[2J\\x1b[H• Working (" + (++ticks) + "s • esc to interrupt)\\n\\n" +',
    '(panels[panel] || ("RECEIVED " + choice + " " + answer + "\\n› ")));',
    'process.stdout.write("\\x1b[?2004h"); paint(); setInterval(paint, 250);',
    'process.stdin.on("data", key => {',
    'if (key === "\\x1b[1;2D" || key === "\\x1b[1;3A") panel = "editor";',
    'else if (key === "\\x1b[1;2C") panel = "queue";',
    'else if (key === "\\x1b[B") panel = "moved";',
    'else if (key === "\\r" && panel === "moved") { choice = "Staging"; panel = "freeText"; }',
    'else if (key === "\\r" && panel === "freeText") panel = "done";',
    'else if (panel === "freeText") answer += key.replace("\\x1b[200~", "").replace("\\x1b[201~", "");',
    'paint(); });',
  ].join(' ');
  const pane = await tmux.create({ sessionName, cwd: tmpdir(), binary: process.execPath, args: ['-e', fixture] });
  try {
    await vi.waitFor(async () => expect(await tmux.capture(pane.paneId)).toContain('to answer'), { timeout: 3000 });
    const h = bridge('', { tmux, paneId: pane.paneId });
    await h.poll();
    let view = h.lastView();
    expect(view.output).toContain('› 1. Testing');
    view = await h.press(view, 'shift-right');
    expect(view.output).toContain('to answer');
    view = await h.press(view, 'alt-up');
    expect(view.output).toContain('› 1. Testing');
    view = await h.press(view, 'down');
    expect(view.output).toContain('› 2. Staging');
    expect(await h.act(view, 'enter')).toMatchObject({ type: 'success' });
    await h.poll();
    expect(await h.act(view, 'refresh')).toMatchObject({ type: 'error' });
    view = h.lastView();
    expect(view.output).toContain('Which branch?');
    expect(await h.act(view, 'submit', 'feature/verify')).toMatchObject({ type: 'success' });
    expect(await tmux.capture(pane.paneId)).toContain('RECEIVED Staging feature/verify');
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(2);
    expect(h.gateway.syncManualQuestion).toHaveBeenLastCalledWith('chat', 'test', undefined);
  } finally {
    await tmux.killSession(sessionName);
  }
}, 15_000);
