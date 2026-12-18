import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentId } from '../../src/agents/types.js';
import { runFile, runFileWithInput } from '../../src/platform/process.js';
import { TmuxController } from '../../src/tmux/controller.js';
import { manualBridge } from './manual-bridge.js';

vi.mock('../../src/platform/process.js', () => ({ runFile: vi.fn(), runFileWithInput: vi.fn() }));

const editor = 'Which branch?\n\nType your answer\n\nenter submit   ⌃] skip   ⇧→ main prompt';
const folded = '? 1 question\n    ⇧← to answer\n\n› UNSENT DRAFT';
const approval = 'Would you like to grant these permissions?\n› 1. Yes, grant these permissions for this turn (y)\n  4. No, continue without permissions (d)\nPress enter to confirm or esc to cancel';
const structured = 'Question 1/1 (1 unanswered)\nProceed?\n❯ 1. Yes\n  2. No\ntab to add notes | enter to submit answer';
const claude = '☐ Choices\nProceed?\n❯ 1. Yes\n  2. No\n  3. Type something.\n────────────────────────\n  4. Chat about this\nEnter to select · ↑/↓ to navigate · Esc to cancel';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

// The daemon and tmux queue are real. Only intercept process execution, so we
// can change the pane between the actual paste-buffer and send-keys calls.
async function remote(raw: string, agent: AgentId = 'codex', auto = false) {
  const pane = { raw, pid: 152, dead: false, unreadable: false, pastes: 0, keys: [] as string[] };
  vi.mocked(runFileWithInput).mockResolvedValue({ stdout: '', stderr: '' });
  vi.mocked(runFile).mockImplementation(async (_binary, args) => {
    let stdout = '';
    switch (args[0]) {
      case 'display-message':
        stdout = ['test', '%42', pane.pid, agent, agent, '/tmp', Number(pane.dead), '', 2, 1].join('\t');
        break;
      case 'capture-pane':
        if (pane.unreadable) throw new Error('pane unavailable');
        stdout = pane.raw;
        break;
      case 'paste-buffer': pane.pastes++; break;
      case 'send-keys': pane.keys.push(args.at(-1)!); break;
    }
    return { stdout, stderr: '' };
  });
  const h = manualBridge('', { tmux: new TmuxController(), paneId: '%42' });
  h.session.agent = agent;
  if (auto) await h.poll();
  else await h.message('/manual');
  const view = h.lastView();
  const submit = () => h.act(view, 'submit', 'feature');
  return { ...h, pane, view, submit };
}

describe('manual text submission', () => {
  it.each([true, false])('blocks Enter when the editor folds over a local draft, automatic=%s', async (auto) => {
    const h = await remote(editor, 'codex', auto);
    const result = h.submit();
    await vi.advanceTimersByTimeAsync(299);
    expect(h.pane.pastes).toBe(1);
    expect(h.pane.keys).toEqual([]);
    h.pane.raw = folded;
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      type: 'manual', view: { state: 'error', notice: expect.stringContaining('未发送 Enter'),
        screen: { questionId: h.view.screen.questionId, asyncQuestion: { mode: 'collapsed' } } },
    });
    expect(h.pane.keys).toEqual([]);
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
  });

  it('checks again after loading the buffer and never pastes into an already folded editor', async () => {
    const h = await remote(editor);
    vi.mocked(runFileWithInput).mockImplementationOnce(async () => {
      h.pane.raw = folded;
      return { stdout: '', stderr: '' };
    });
    expect(await h.submit()).toMatchObject({ type: 'manual', view: { notice: expect.stringContaining('未粘贴') } });
    expect(h.pane.pastes).toBe(0);
    expect(h.pane.keys).toEqual([]);
  });

  it.each([
    ['codex', editor, '• Working (3s • esc to interrupt)\n' + editor.replace('Type your answer', 'feature')],
    ['codex', '› ', '• Working (5s • esc to interrupt)\n› feature'],
    ['traex', '❯ draft', 'new output\n❯ draftfeature'],
    ['claude', '❯ ', '❯ feature'],
    ['traex', structured, structured.replace('❯ 1.', '  1.').replace('  2.', '❯ 2.')],
    ['claude', claude, claude.replace('Type something.', 'Type feature.')],
  ] as const)('allows the same %s input after a normal repaint of %s', async (agent, before, after) => {
    const h = await remote(before, agent);
    const result = h.submit();
    await vi.advanceTimersByTimeAsync(299);
    h.pane.raw = after;
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ type: 'manual', view: { state: 'active' } });
    expect(h.pane.pastes).toBe(1);
    expect(h.pane.keys).toEqual(['Enter']);
  });

  it.each([
    ['codex', editor, editor.replace('Which branch?', 'Which repository?')],
    ['codex', editor, '› UNSENT DRAFT'],
    ['codex', editor, approval],
    ['codex', editor, '• Working (1s • esc to interrupt)'],
    ['codex', '› ', editor],
    ['codex', '› ', approval],
    ['codex', '› ', 'Select workspace\n› 1. First\n  2. Second'],
    ['codex', '› ', '› old message\n• Working (7s • esc to interrupt)'],
    ['codex', approval, approval.replace('› 1.', '  1.').replace('  4.', '› 4.')],
    ['traex', structured, structured.replace('Proceed?', 'Continue?')],
    ['claude', claude, '❯ main prompt'],
    ['claude', '❯ ', 'unrecognized screen'],
    ['traex', 'Unrecognized prompt', 'Unrecognized prompt'],
  ] as const)('withholds Enter when %s switches to %s -> %s', async (agent, before, after) => {
    const h = await remote(before, agent);
    const result = h.submit();
    await vi.advanceTimersByTimeAsync(299);
    h.pane.raw = after;
    await vi.runAllTimersAsync();
    expect((await result).content).toContain('已粘贴文字');
    expect(h.pane.keys).toEqual([]);
  });

  it('blocks an identical new question when a scheduled poll observed the old one disappear', async () => {
    const h = await remote(editor);
    const result = h.submit();
    await vi.advanceTimersByTimeAsync(150);
    h.pane.raw = '› ';
    await h.poll();
    h.pane.raw = editor;
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ type: 'error', content: expect.stringContaining('未发送 Enter') });
    expect(h.pane.keys).toEqual([]);
  });

  it.each(['active session', 'pane', 'connection', 'process', 'exit', 'read failure', 'card', 'detach'])(
    'does not commit after a change to %s', async (change) => {
      const h = await remote(editor);
      const result = h.submit();
      await vi.advanceTimersByTimeAsync(299);
      switch (change) {
        case 'active session': h.state.activeSessionId = 'other'; break;
        case 'pane': h.session.paneId = '%43'; break;
        case 'connection': h.state.connectionRevision = 2; break;
        case 'process': h.pane.pid++; break;
        case 'exit': h.pane.dead = true; break;
        case 'read failure': h.pane.unreadable = true; break;
        case 'card': h.gateway.isCurrentManualCard.mockReturnValue(false); break;
        case 'detach': h.state.boundChatId = undefined; break;
      }
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({ type: 'error', content: expect.stringContaining('未发送 Enter') });
      expect(h.pane.pastes).toBe(1);
      expect(h.pane.keys).toEqual([]);
    },
  );

  it('guards a /submit batched with /manual when the question is already folded', async () => {
    const h = await remote(folded);
    h.gateway.sendManual.mockClear();
    await h.message('/manual\n\n/submit feature');
    await h.poll();
    expect(h.gateway.sendManual).toHaveBeenCalledTimes(1);
    expect(h.gateway.sendText).toHaveBeenCalledWith('chat', expect.stringContaining('未粘贴'));
    expect(h.pane.pastes).toBe(0);
    expect(h.pane.keys).toEqual([]);
  });

  it('also guards the equivalent /submit command and does not duplicate a pasted draft', async () => {
    const h = await remote(editor);
    const command = h.message('/submit feature');
    await vi.advanceTimersByTimeAsync(299);
    h.pane.raw = folded;
    await vi.runAllTimersAsync();
    await command;
    expect(h.pane.pastes).toBe(1);
    expect(h.pane.keys).toEqual([]);
    expect(h.gateway.sendText).toHaveBeenCalledWith('chat', expect.stringContaining('未发送 Enter'));
  });
});
