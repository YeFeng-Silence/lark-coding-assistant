import { expect, it, vi } from 'vitest';
import { runFile } from '../../src/platform/process.js';
import { TmuxController } from '../../src/tmux/controller.js';
import { SessionReconciler } from '../../src/session/reconciler.js';

vi.mock('../../src/platform/process.js', () => ({ runFile: vi.fn() }));

const old = { id: 'old', agent: 'codex' as const, paneId: '%0', sessionName: 'lark-coding-assistant-old',
  cwd: '/work', agentVersion: '1', updatedAt: 1 };
const state = { schemaVersion: 2 as const, sessions: { old }, activeSessionId: 'old', updatedAt: 1 };

it.each(['error connecting to /private/tmp/tmux-502/default (No such file or directory)',
  'no server running on /tmp/tmux-502/default'])('clears stale sessions on first discovery for %s', async stderr => {
  vi.mocked(runFile).mockRejectedValue({ stderr });
  const log = vi.fn();
  const result = await new SessionReconciler(new TmuxController(), undefined, 3, log).reconcile(state, true);
  expect(result.liveSessions).toEqual([]);
  expect(result.state.sessions).toEqual({});
  expect(result.state.activeSessionId).toBeUndefined();
  expect(log).not.toHaveBeenCalled();
});

it.each(['error connecting to /tmp/tmux-502/default (Permission denied)', 'spawn tmux ENOENT'])(
  'preserves sessions when inspection fails with %s', async stderr => {
    vi.mocked(runFile).mockRejectedValue({ stderr });
    const reconciler = new SessionReconciler(new TmuxController());
    for (let i = 0; i < 4; i++) expect((await reconciler.reconcile(state, true)).state).toBe(state);
  });
