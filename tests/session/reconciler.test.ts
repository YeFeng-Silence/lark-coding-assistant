import { describe, expect, it } from 'vitest';
import type { ManagedSession, SessionState } from '../../src/core/model.js';
import { SessionReconciler, inferLegacyAgent, type SessionTmux } from '../../src/session/reconciler.js';
import type { TmuxInspectResult, TmuxPane, TmuxSessionMetadata } from '../../src/tmux/types.js';

describe('SessionReconciler', () => {
  it.each(['codex', 'traex', 'claude'] as const)('restores the original %s connection when a pending resume dies', async (agent) => {
    const tmux = new FakeTmux();
    const first = session('first', agent);
    const previous = { ...session('previous', agent), paneId: '%3' };
    const pending = { ...session('pending', agent), paneId: '%4', startupRecovery: {
      phase: 'manual' as const, resume: { mode: 'picker' as const }, previousSessionId: previous.id,
      previousPaneId: previous.paneId, activationRevision: 8,
    } };
    const livePane = pane(previous.sessionName, previous.paneId, agent);
    const dead = { ...pane(pending.sessionName, pending.paneId, agent), dead: true, exitStatus: 7 };
    tmux.inspectStatus = async (id) => id === pending.paneId ? { status: 'dead', pane: dead }
      : { status: 'live', pane: { ...livePane, sessionName: id === first.paneId ? first.sessionName : previous.sessionName, paneId: id ?? '%2' } };
    tmux.inspectSession = async () => ({ status: 'dead', pane: dead });
    const result = await new SessionReconciler(tmux).reconcile({
      schemaVersion: 2, sessions: { first, previous, pending }, updatedAt: 1,
      activeSessionId: pending.id, connectionRevision: 8,
    });
    expect(result.state.activeSessionId).toBe('previous');
    expect(result.state.sessions?.pending?.startupRecovery).toMatchObject({ phase: 'interrupted', exitStatus: 7 });
    expect(tmux.killed).not.toContain(pending.sessionName);
    expect(result.liveSessions.map((session) => session.id)).not.toContain('pending');
    const repeated = await new SessionReconciler(tmux).reconcile(JSON.parse(JSON.stringify(result.state)), true);
    expect(repeated.state.sessions?.pending?.startupRecovery?.phase).toBe('interrupted');
    expect(repeated.removedSessions).toHaveLength(0);
    expect(result.state.sessions?.first).toBeDefined();
  });

  it.each(['codex', 'traex', 'claude'] as const)('retains a new %s startup after a successful process exit without changing another connection', async (agent) => {
    const tmux = new FakeTmux();
    const pending = { ...session('pending', agent), paneId: '%4', startupRecovery: { phase: 'manual' as const } };
    const previous = session('previous', agent);
    const dead = { ...pane(pending.sessionName, pending.paneId, agent), dead: true, exitStatus: 0 };
    tmux.terminalOutput = 'Update finished';
    tmux.inspectStatus = async (id) => id === pending.paneId ? { status: 'dead', pane: dead }
      : { status: 'live', pane: pane(previous.sessionName, previous.paneId, agent) };
    tmux.inspectSession = async () => ({ status: 'dead', pane: dead });
    const result = await new SessionReconciler(tmux).reconcile({ schemaVersion: 2,
      sessions: { previous, pending }, activeSessionId: 'previous', updatedAt: 1 });
    expect(result.state.activeSessionId).toBe('previous');
    expect(result.state.sessions?.pending?.startupRecovery).toEqual({ phase: 'interrupted', exitStatus: 0, terminalOutput: 'Update finished' });
    expect(tmux.killed).toEqual([]);
  });

  it('recovers pending resume phase and rollback identity from tmux metadata', async () => {
    const tmux = new FakeTmux();
    const startupRecovery = { phase: 'manual' as const, resume: { mode: 'picker' as const },
      previousSessionId: 'previous', previousPaneId: '%1', activationRevision: 2 };
    tmux.panes = [pane('lark-coding-assistant-docs', '%3', 'claude')];
    tmux.metadata.set('lark-coding-assistant-docs', {
      managed: true, sessionId: 'docs', agent: 'claude', cwd: '/work/docs', agentVersion: 'test', startupRecovery,
    });
    const result = await new SessionReconciler(tmux).reconcile({ schemaVersion: 2, sessions: {}, updatedAt: 1 }, true);
    expect(result.state.sessions?.docs?.startupRecovery).toEqual(startupRecovery);
  });

  it.each(['live', 'dead'] as const)('does not adopt or kill a reused %s pane after reboot', async status => {
    const tmux = new FakeTmux();
    tmux.inspectResult = { status, pane: { ...pane('unrelated', '%2', 'bash'), dead: status === 'dead' } };
    tmux.sessionResult = { status: 'missing' };
    const result = await new SessionReconciler(tmux).reconcile(stateWith(session('old', 'codex')), true);
    expect(result.liveSessions).toEqual([]);
    expect(result.state.activeSessionId).toBeUndefined();
    expect(tmux.killed).toEqual([]);
  });

  it('repairs a reused pane ID by looking up the original session name', async () => {
    const tmux = new FakeTmux();
    tmux.sessionResult = { status: 'live', pane: pane('lark-coding-assistant-old', '%9', 'codex') };
    const result = await new SessionReconciler(tmux).reconcile(stateWith(session('old', 'codex')));
    expect(result.state.sessions?.old?.paneId).toBe('%9');
  });

  it('keeps state on transient tmux failures', async () => {
    const tmux = new FakeTmux();
    tmux.inspectResult = { status: 'unavailable', error: new Error('temporary socket failure') };
    const reconciler = new SessionReconciler(tmux, 'lark-coding-assistant', 3);
    const result = await reconciler.reconcile(stateWith(session('helix', 'traex')));
    expect(result.state.sessions?.helix).toBeDefined();
    expect(result.changed).toBe(false);
  });

  it('requires three independently confirmed misses before removal', async () => {
    const tmux = new FakeTmux();
    tmux.inspectResult = { status: 'missing' };
    tmux.sessionResult = { status: 'missing' };
    const reconciler = new SessionReconciler(tmux, 'lark-coding-assistant', 3);
    let state = stateWith(session('helix', 'traex'));
    state = (await reconciler.reconcile(state)).state;
    expect(state.sessions?.helix).toBeDefined();
    state = (await reconciler.reconcile(state)).state;
    expect(state.sessions?.helix).toBeDefined();
    const result = await reconciler.reconcile(state);
    expect(result.state.sessions?.helix).toBeUndefined();
    expect(result.removedActive?.id).toBe('helix');
  });

  it('removes a confirmed dead session immediately and cleans its tmux container', async () => {
    const tmux = new FakeTmux();
    const deadPane = { ...pane('lark-coding-assistant-test', '%9', 'trae-cli'), dead: true, exitStatus: 0 };
    tmux.inspectResult = { status: 'dead', pane: deadPane };
    tmux.sessionResult = { status: 'dead', pane: deadPane };
    tmux.terminalOutput = 'Error: native session is already active';
    const reconciler = new SessionReconciler(tmux);
    const result = await reconciler.reconcile(stateWith(session('test', 'traex')));
    expect(result.state.sessions?.test).toBeUndefined();
    expect(result.removedActive?.id).toBe('test');
    expect(result.removedSessions).toMatchObject([{
      session: { id: 'test' },
      pane: { paneId: '%9', exitStatus: 0 },
      terminalOutput: 'Error: native session is already active',
    }]);
    expect(tmux.killed).toEqual(['lark-coding-assistant-test']);
  });

  it('cleans an orphaned dead LCA tmux session during discovery', async () => {
    const tmux = new FakeTmux();
    tmux.panes = [{ ...pane('lark-coding-assistant-test', '%9', 'trae-cli'), dead: true, exitStatus: 0 }];
    const reconciler = new SessionReconciler(tmux);
    const result = await reconciler.reconcile({ schemaVersion: 2, sessions: {}, updatedAt: 1 }, true);
    expect(result.state.sessions?.test).toBeUndefined();
    expect(tmux.killed).toEqual(['lark-coding-assistant-test']);
  });

  it('recovers a marked orphan session and chooses it as active', async () => {
    const tmux = new FakeTmux();
    tmux.panes = [pane('lark-coding-assistant-docs', '%3', 'claude')];
    tmux.metadata.set('lark-coding-assistant-docs', {
      managed: true, sessionId: 'docs', agent: 'claude', cwd: '/work/docs', agentVersion: '2.1.237',
    });
    const reconciler = new SessionReconciler(tmux);
    const result = await reconciler.reconcile({ schemaVersion: 2, sessions: {}, updatedAt: 1 }, true);
    expect(result.state.sessions?.docs).toMatchObject({ agent: 'claude', paneId: '%3', cwd: '/work/docs' });
    expect(result.state.activeSessionId).toBe('docs');
  });

  it('recovers and marks a legacy Trae session', async () => {
    const tmux = new FakeTmux();
    tmux.panes = [pane('lark-coding-assistant-helix', '%282', "'/usr/bin/env' 'trae-cli' 'resume'", 'traex')];
    const reconciler = new SessionReconciler(tmux, 'lark-coding-assistant', 3, async () => undefined, async () => '0.201.4');
    const result = await reconciler.reconcile({ schemaVersion: 2, sessions: {}, updatedAt: 1 }, true);
    expect(result.state.sessions?.helix).toMatchObject({ agent: 'traex', paneId: '%282', agentVersion: '0.201.4' });
    expect(tmux.metadata.get('lark-coding-assistant-helix')).toMatchObject({ sessionId: 'helix', agent: 'traex' });
  });
});

describe('inferLegacyAgent', () => {
  it('only recognizes supported agent commands', () => {
    expect(inferLegacyAgent({ startCommand: "'trae-cli' resume", currentCommand: 'traex' })).toBe('traex');
    expect(inferLegacyAgent({ startCommand: "'claude' --continue", currentCommand: 'claude' })).toBe('claude');
    expect(inferLegacyAgent({ startCommand: "'codex'", currentCommand: 'codex' })).toBe('codex');
    expect(inferLegacyAgent({ startCommand: "'bash'", currentCommand: 'zsh' })).toBeUndefined();
  });
});

class FakeTmux implements SessionTmux {
  inspectResult: TmuxInspectResult = { status: 'live', pane: pane('lark-coding-assistant-helix', '%2', 'trae-cli') };
  sessionResult: TmuxInspectResult = this.inspectResult;
  panes: TmuxPane[] = [];
  metadata = new Map<string, TmuxSessionMetadata>();
  killed: string[] = [];
  terminalOutput = '';

  async inspectStatus(_paneId?: string): Promise<TmuxInspectResult> { return this.inspectResult; }
  async inspectSession(_name?: string): Promise<TmuxInspectResult> { return this.sessionResult; }
  async listSessions(): Promise<TmuxPane[]> { return this.panes; }
  async readMetadata(name: string): Promise<TmuxSessionMetadata | undefined> { return this.metadata.get(name); }
  async writeMetadata(name: string, metadata: TmuxSessionMetadata): Promise<void> { this.metadata.set(name, metadata); }
  async capture(): Promise<string> { return this.terminalOutput; }
  async killSession(name: string): Promise<void> { this.killed.push(name); }
}

function pane(sessionName: string, paneId: string, startCommand: string, currentCommand = startCommand): TmuxPane {
  return { sessionName, paneId, pid: 1, startCommand, currentCommand, cwd: '/work/helix', dead: false, cursorX: 0, cursorY: 0 };
}

function session(id: string, agent: ManagedSession['agent']): ManagedSession {
  return { id, agent, sessionName: `lark-coding-assistant-${id}`, paneId: '%2', cwd: '/work', agentVersion: 'v', updatedAt: 1 };
}

function stateWith(value: ManagedSession): SessionState {
  return { schemaVersion: 2, sessions: { [value.id]: value }, activeSessionId: value.id, updatedAt: 1 };
}
