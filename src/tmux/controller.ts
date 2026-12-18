import { randomBytes } from 'node:crypto';
import { runFile, runFileWithInput } from '../platform/process.js';
import { assertSafeTmuxTarget, sanitizeRemoteInput, shellQuote } from './input.js';
import type { TmuxCreateOptions, TmuxInspectResult, TmuxPane, TmuxSessionMetadata } from './types.js';
import { AppError } from '../core/errors.js';
import { parseStartupRecovery } from '../session/startup-recovery.js';

// TUI paste detection can briefly interpret Enter as a pasted newline.
const PASTE_SUBMIT_DELAY_MS = 300;

/** Throw to stop the queued write before the specified step. */
export type TextWriteGuard = (step: 'paste' | 'enter') => Promise<void>;

const PANE_FORMAT = '#{session_name}\t#{pane_id}\t#{pane_pid}\t#{pane_start_command}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_dead}\t#{pane_dead_status}\t#{cursor_x}\t#{cursor_y}';
const METADATA_OPTIONS = {
  managed: '@lca-managed',
  sessionId: '@lca-session-id',
  agent: '@lca-agent',
  cwd: '@lca-cwd',
  agentVersion: '@lca-agent-version',
  agentSessionId: '@lca-agent-session-id',
  startupRecovery: '@lca-resume-recovery', // Preserve the existing tmux metadata key.
} as const;

export class TmuxController {
  private writes: Promise<void> = Promise.resolve();

  constructor(readonly binary = 'tmux') {}

  async version(): Promise<string> {
    return (await runFile(this.binary, ['-V'])).stdout.trim();
  }

  async create(options: TmuxCreateOptions): Promise<TmuxPane> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.sessionName)) {
      throw new AppError(
        'INVALID_SESSION_NAME',
        'tmux session name must contain only letters, digits, underscore, or dash',
        { sessionId: options.sessionName },
      );
    }
    if (await this.hasSession(options.sessionName, options.signal)) {
      throw new AppError(
        'SESSION_EXISTS',
        `tmux session already exists: ${options.sessionName}`,
        { sessionId: displaySessionId(options.sessionName), source: 'tmux' },
      );
    }
    const environment = Object.entries(options.env ?? {}).map(([key, value]) => {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`unsafe tmux environment key: ${key}`);
      return `${key}=${value}`;
    });
    const command = [
      ...(environment.length > 0 ? ['/usr/bin/env', ...environment] : []),
      options.binary,
      ...(options.args ?? []),
    ].map(shellQuote).join(' ');
    const createArgs = [
      'new-session', '-d', '-s', options.sessionName, '-c', options.cwd,
      '-x', '120', '-y', '40', command,
    ];
    if (options.preserveOnExit) {
      createArgs.push(';', 'set-option', '-w', '-t', `=${options.sessionName}:`, 'remain-on-exit', 'on');
    }
    await runFile(this.binary, createArgs, { signal: options.signal });
    const pane = await this.findBySession(options.sessionName, options.signal);
    if (!pane) throw new Error('tmux created a session without a discoverable pane');
    return pane;
  }

  async hasSession(sessionName: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await runFile(this.binary, ['has-session', '-t', `=${sessionName}`], { signal });
      return true;
    } catch {
      return false;
    }
  }

  async findBySession(sessionName: string, signal?: AbortSignal): Promise<TmuxPane | undefined> {
    const { stdout } = await runFile(this.binary, [
      'list-panes', '-t', `=${sessionName}`, '-F', PANE_FORMAT,
    ], { signal });
    return stdout.split('\n').map(parsePane).find(Boolean);
  }

  async inspect(paneId: string, signal?: AbortSignal): Promise<TmuxPane | undefined> {
    const result = await this.inspectStatus(paneId, signal);
    return result.status === 'live' || result.status === 'dead' ? result.pane : undefined;
  }

  async inspectStatus(paneId: string, signal?: AbortSignal): Promise<TmuxInspectResult> {
    assertSafeTmuxTarget(paneId);
    try {
      const { stdout } = await runFile(this.binary, [
        'display-message', '-p', '-t', paneId, PANE_FORMAT,
      ], { signal });
      if (!stdout.trim()) return { status: 'missing' };
      const pane = parsePane(stdout.trim());
      if (!pane) return { status: 'unavailable', error: new Error('invalid tmux pane response') };
      return pane.dead ? { status: 'dead', pane } : { status: 'live', pane };
    } catch (error) {
      return inspectError(error);
    }
  }

  async inspectSession(sessionName: string, signal?: AbortSignal): Promise<TmuxInspectResult> {
    try {
      const pane = await this.findBySession(sessionName, signal);
      if (!pane) return { status: 'missing' };
      return pane.dead ? { status: 'dead', pane } : { status: 'live', pane };
    } catch (error) {
      return inspectError(error);
    }
  }

  async listSessions(prefix: string, signal?: AbortSignal): Promise<TmuxPane[]> {
    const { stdout } = await runFile(this.binary, ['list-panes', '-a', '-F', PANE_FORMAT], { signal }).catch(error => {
      if (serverMissing(error)) return { stdout: '' };
      throw error;
    });
    return stdout.split('\n')
      .map(parsePane)
      .filter((pane): pane is TmuxPane => Boolean(pane?.sessionName.startsWith(prefix)));
  }

  async writeMetadata(sessionName: string, metadata: TmuxSessionMetadata, signal?: AbortSignal): Promise<void> {
    const values: Partial<Record<keyof typeof METADATA_OPTIONS, string>> = {
      managed: '1',
      sessionId: metadata.sessionId,
      agent: metadata.agent,
      cwd: metadata.cwd,
      agentVersion: metadata.agentVersion,
      agentSessionId: metadata.agentSessionId,
      startupRecovery: metadata.startupRecovery ? JSON.stringify(metadata.startupRecovery) : undefined,
    };
    for (const [key, option] of Object.entries(METADATA_OPTIONS) as [keyof typeof METADATA_OPTIONS, string][]) {
      const value = values[key];
      if (value === undefined) {
        await runFile(this.binary, ['set-option', '-u', '-t', sessionName, option], { signal }).catch(() => undefined);
      } else {
        await runFile(this.binary, ['set-option', '-t', sessionName, option, value], { signal });
      }
    }
  }

  async readMetadata(sessionName: string, signal?: AbortSignal): Promise<TmuxSessionMetadata | undefined> {
    const format = Object.values(METADATA_OPTIONS).map((option) => `#{${option}}`).join('\u001f');
    const batched = await runFile(
      this.binary,
      ['display-message', '-p', '-t', sessionName, format],
      { signal },
    ).catch(() => undefined);
    if (batched) {
      const fields = batched.stdout.replace(/\r?\n$/, '').split('\u001f');
      if (fields.length === Object.keys(METADATA_OPTIONS).length) {
        const [managed, sessionId, agent, cwd, agentVersion, agentSessionId, startupRecovery] = fields;
        if (managed !== '1' || !sessionId || !cwd || !agentVersion
          || (agent !== 'codex' && agent !== 'traex' && agent !== 'claude')) return undefined;
        return {
          managed: true,
          sessionId,
          agent,
          cwd,
          agentVersion,
          agentSessionId: agentSessionId || undefined,
          startupRecovery: parseStartupRecovery(startupRecovery),
        };
      }
    }
    const values: Partial<Record<keyof typeof METADATA_OPTIONS, string>> = {};
    for (const [key, option] of Object.entries(METADATA_OPTIONS) as [keyof typeof METADATA_OPTIONS, string][]) {
      const result = await runFile(this.binary, ['show-options', '-t', sessionName, '-v', option], { signal }).catch(() => undefined);
      if (!result) {
        if (key === 'agentSessionId' || key === 'startupRecovery') continue;
        return undefined;
      }
      values[key] = result.stdout.trim();
    }
    if (values.managed !== '1' || !values.sessionId || !values.cwd || !values.agentVersion
      || (values.agent !== 'codex' && values.agent !== 'traex' && values.agent !== 'claude')) return undefined;
    return {
      managed: true,
      sessionId: values.sessionId,
      agent: values.agent,
      cwd: values.cwd,
      agentVersion: values.agentVersion,
      agentSessionId: values.agentSessionId || undefined,
      startupRecovery: parseStartupRecovery(values.startupRecovery),
    };
  }

  async capture(paneId: string, lines = 200, signal?: AbortSignal): Promise<string> {
    assertSafeTmuxTarget(paneId);
    const { stdout } = await runFile(this.binary, [
      'capture-pane', '-p', '-J', '-e', '-t', paneId, '-S', `-${Math.max(1, lines)}`,
    ], { signal });
    return stdout;
  }

  async preserveOnExit(sessionName: string, enabled: boolean, signal?: AbortSignal): Promise<void> {
    await runFile(this.binary, [
      'set-option', '-w', '-t', `=${sessionName}:`, 'remain-on-exit', enabled ? 'on' : 'off',
    ], { signal });
  }

  sendText(paneId: string, input: string, submit = true, guard?: TextWriteGuard): Promise<void> {
    assertSafeTmuxTarget(paneId);
    const text = sanitizeRemoteInput(input);
    if (!text.trim()) return Promise.reject(new Error('message is empty after sanitization'));
    const operation = async (): Promise<void> => {
      const bufferName = `lca-${process.pid}-${randomBytes(6).toString('hex')}`;
      await runFileWithInput(this.binary, ['load-buffer', '-b', bufferName, '-'], text);
      try {
        if (guard) await guard('paste');
        await runFile(this.binary, ['paste-buffer', '-p', '-r', '-b', bufferName, '-d', '-t', paneId]);
      } finally {
        await runFile(this.binary, ['delete-buffer', '-b', bufferName]).catch(() => undefined);
      }
      if (submit) {
        await new Promise((resolve) => setTimeout(resolve, PASTE_SUBMIT_DELAY_MS));
        if (guard) await guard('enter');
        await runFile(this.binary, ['send-keys', '-t', paneId, 'Enter']);
      }
    };
    this.writes = this.writes.then(operation, operation);
    return this.writes;
  }

  async sendKey(paneId: string, key: string, signal?: AbortSignal): Promise<void> {
    assertSafeTmuxTarget(paneId);
    if (!/^(Enter|Escape|Space|Tab|BSpace|Up|Down|Left|Right|S-Left|S-Right|M-Up|PPage|NPage|C-c|C-u|C-k|C-Enter|[yandpcq1-9])$/.test(key)) {
      throw new Error(`unsupported tmux key: ${key}`);
    }
    await runFile(this.binary, ['send-keys', '-t', paneId, key], { signal });
  }

  async killSession(sessionName: string, signal?: AbortSignal): Promise<void> {
    try {
      await runFile(this.binary, ['kill-session', '-t', `=${sessionName}`], { signal });
    } catch (error) {
      if (!tmuxTargetMissing(error)) throw error;
    }
  }
}

function displaySessionId(sessionName: string): string {
  return sessionName.replace(/^lark-coding-assistant-/, '');
}

function parsePane(line: string): TmuxPane | undefined {
  const [sessionName, paneId, pidText, startCommand, currentCommand, cwd, deadText, exitStatusText, cursorXText, cursorYText] = line.trim().split('\t');
  const pid = Number(pidText);
  const cursorX = Number(cursorXText);
  const cursorY = Number(cursorYText);
  if (!sessionName || !paneId || !Number.isInteger(pid) || !startCommand || !currentCommand || (!cwd && deadText !== '1')
    || !Number.isInteger(cursorX) || !Number.isInteger(cursorY)) return undefined;
  const exitStatus = exitStatusText === '' ? undefined : Number(exitStatusText);
  return {
    sessionName, paneId, pid, startCommand, currentCommand, cwd: cwd || '/', dead: deadText === '1',
    exitStatus: Number.isInteger(exitStatus) ? exitStatus : undefined,
    cursorX, cursorY,
  };
}

function diagnostic(error: unknown): string {
  const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
  return stderr || (error instanceof Error ? error.message : String(error));
}

function serverMissing(error: unknown): boolean {
  return /no server running|error connecting to [^\n]+ \(No such file or directory\)/i.test(diagnostic(error));
}

function tmuxTargetMissing(error: unknown): boolean {
  return serverMissing(error) || /can't find (?:pane|session|window)|no such (?:pane|session|window)|(?:pane|session|window) not found/i.test(diagnostic(error));
}

function inspectError(error: unknown): TmuxInspectResult {
  if (serverMissing(error)) return { status: 'missing', confirmed: true };
  return tmuxTargetMissing(error) ? { status: 'missing' } : { status: 'unavailable', error };
}
