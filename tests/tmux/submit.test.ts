import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runFile, runFileWithInput } from '../../src/platform/process.js';
import { TmuxController } from '../../src/tmux/controller.js';
vi.mock('../../src/platform/process.js', () => ({ runFile: vi.fn(), runFileWithInput: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers(); vi.mocked(runFile).mockReset().mockResolvedValue({ stdout: '', stderr: '' });
  vi.mocked(runFileWithInput).mockReset().mockResolvedValue({ stdout: '', stderr: '' });
});
afterEach(() => vi.useRealTimers());
const enters = () => vi.mocked(runFile).mock.calls.filter(([, args]) => args[0] === 'send-keys');
describe('paste submission', () => {
  it('requests bracketed paste and sends exactly one Enter after the paste guard', async () => {
    const operation = new TmuxController().sendText('%1', 'one\ntwo');
    await vi.advanceTimersByTimeAsync(299);
    expect(runFile).toHaveBeenCalledWith('tmux', expect.arrayContaining(['paste-buffer', '-p']));
    expect(enters()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); await operation;
    expect(enters().map(([, args]) => args)).toEqual([['send-keys', '-t', '%1', 'Enter']]);
  });
  it('does not submit or wait when only typing is requested', async () => {
    await new TmuxController().sendText('%1', 'draft', false);
    expect(enters()).toHaveLength(0); expect(vi.getTimerCount()).toBe(0);
  });
  it('checks the destination inside the queue immediately before paste and again after 300 ms', async () => {
    const steps: string[] = [];
    vi.mocked(runFile).mockImplementation(async (_file, args) => {
      steps.push(args[0]!);
      return { stdout: '', stderr: '' };
    });
    const operation = new TmuxController().sendText('%1', 'answer', true, async (step) => {
      steps.push(`check-${step}`);
    });
    await vi.advanceTimersByTimeAsync(299);
    expect(steps).toEqual(['check-paste', 'paste-buffer', 'delete-buffer']);
    await vi.advanceTimersByTimeAsync(1);
    await operation;
    expect(steps.slice(3)).toEqual(['check-enter', 'send-keys']);
  });
  it.each(['paste', 'enter'])('stops before %s, cleans up the buffer and releases the next write', async (stop) => {
    const controller = new TmuxController();
    const blocked = controller.sendText('%1', 'first', true, async (step) => {
      if (step === stop) throw new Error('target lost');
    });
    const rejection = expect(blocked).rejects.toThrow('target lost');
    const next = controller.sendText('%2', 'second');
    await vi.runAllTimersAsync();
    await Promise.all([rejection, next]);
    const commands = vi.mocked(runFile).mock.calls.map(([, args]) => args);
    expect(commands.filter(([name]) => name === 'paste-buffer')).toHaveLength(stop === 'paste' ? 1 : 2);
    expect(commands.filter(([name]) => name === 'delete-buffer')).toHaveLength(2);
    expect(enters().map(([, args]) => args)).toEqual([['send-keys', '-t', '%2', 'Enter']]);
  });
  it('keeps consecutive message pastes serialized through submission', async () => {
    const controller = new TmuxController();
    const a = controller.sendText('%1', 'first'); const b = controller.sendText('%1', 'second');
    await vi.advanceTimersByTimeAsync(299);
    expect(runFileWithInput).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(enters()).toHaveLength(1); expect(runFileWithInput).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300); await Promise.all([a,b]);
    expect(enters()).toHaveLength(2);
  });
  it('does not submit when paste fails', async () => {
    vi.mocked(runFile).mockImplementation(async (_file, args) => {
      if (args[0] === 'paste-buffer') throw new Error('paste failed');
      return { stdout: '', stderr: '' };
    });
    await expect(new TmuxController().sendText('%1', 'hello')).rejects.toThrow('paste failed');
    expect(enters()).toHaveLength(0);
  });
});
