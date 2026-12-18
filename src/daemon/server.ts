import { loginAgent } from './autostart.js';
import { launchMaintenance, readUpdateStatus } from '../update/manager.js';
import { trackPendingQuestion, type PendingQuestion } from './pending-question.js';
import { appendFile, chmod, open, readFile, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { basename } from 'node:path';
import { runFile } from '../platform/process.js';
import type { ScreenDetection } from '../screen/detector.js';
import { sameInputTarget } from '../screen/input-target.js';
import { tailScreen } from '../screen/normalize.js';
import { AppStore, createBindCode, hashBindCode } from '../core/store.js';
import type { AppConfig, ManagedSession, SessionExitEvent, SessionState } from '../core/model.js';
import type { AppPaths } from '../core/paths.js';
import { AppError, isAppError, serializeAppError, systemErrorCode } from '../core/errors.js';
import { validateStartSessionRequest, type StartSessionRequest } from '../session/start-request.js';
import { sessionStartupFailure } from '../session/startup-failure.js';
import { SessionStartCoordinator, type SessionStartContext, type SessionStartSource } from '../session/start-coordinator.js';
import { SessionReconciler } from '../session/reconciler.js';
import { resolveNativeAgentSessionId } from '../session/native-session.js';
import { newSessionPromptReady, startupProgress, startupRollbackTarget } from '../session/startup-recovery.js';
import { TmuxController, type TextWriteGuard } from '../tmux/controller.js';
import type { DaemonRequest, DaemonResult, RuntimeSessionStatus, RuntimeStatus } from './protocol.js';
import { getAgentAdapter } from '../agents/registry.js';
import type { AgentId, AgentResume, AgentSessionStartedCandidate, TurnCompleteCandidate } from '../agents/types.js';
import { validSessionStartCandidate, validTurnCompleteCandidate } from '../agents/stop-event.js';
import { LarkGateway, type GatewayFactory, type LarkActionResult, type RemoteGateway } from '../lark/gateway.js';
import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel';
import type { SignedAction } from '../lark/action-signing.js';
import { verifyBindCode } from '../core/store.js';
import {
  CHOICE_FORM_SUBMIT_ACTION,
  MANUAL_TEXT_FIELD,
  SESSION_CREATE_AGENT_FIELD,
  SESSION_CREATE_CWD_FIELD,
  SESSION_CREATE_MANUAL_VALUE,
  SESSION_CREATE_NAME_FIELD,
  SESSION_CREATE_PROJECT_FIELD,
  SESSION_CREATE_RESUME_FIELD,
  choiceFormFieldName,
  inlineInputName,
  manualTarget,
  type ManualControlState,
  type ManualControlView,
} from '../lark/cards.js';
import { parseStartCommand } from '../lark/start-command.js';
import { normalizeAgentId } from '../agents/types.js';
import { parseResumePicker, type ResumePickerView } from '../screen/resume-picker.js';
import { startupTerminalExcerpt } from '../terminal/startup-error.js';
import { MANUAL_KEYS, manualTmuxKey } from '../terminal/manual-keys.js';
import { discoverWorkspaces } from '../workspace/discovery.js';
import { rememberRecentWorkspace } from '../workspace/recent.js';
import { WorkspaceSnapshotStore, type WorkspaceSnapshot } from '../workspace/snapshot.js';
import {
  emptySessionCreateDraft,
  type SessionCreateDraft,
  type SessionCreateView,
} from '../workspace/session-create.js';

class ManualSubmitCancelled extends Error {
  constructor(step: 'paste' | 'enter', readonly screen?: ScreenDetection) {
    super(step === 'paste'
      ? '无法确认原输入位置，未粘贴文字，也未发送 Enter。请发送 /manual 核对当前画面。'
      : '已粘贴文字，但无法确认仍在原输入位置，未发送 Enter。请核对终端内容，避免重复输入。');
  }
}

export class AssistantDaemon {
  private config!: AppConfig;
  private state!: SessionState;
  private tmux!: TmuxController;
  private reconciler!: SessionReconciler;
  private screen?: ScreenDetection;
  private previousScreen?: ScreenDetection;
  private readonly completedEvents = new Set<string>();
  private pendingCompletion?: TurnCompleteCandidate;
  private pendingCompletionAt = 0;
  private outputStableSince = Date.now();
  private timer?: NodeJS.Timeout;
  private pollInFlight?: Promise<void>;
  private ownsRuntimeFiles = false;
  private closing = false;
  private gateway?: RemoteGateway;
  private readonly pendingMessages: string[] = [];
  private interactionNotificationsSuppressed = 0;
  private unresolvedCandidate?: { key: string; since: number };
  private readonly unresolvedNotified = new Set<string>();
  private unresolvedLastSentAt = new Map<string, number>();
  private lastSessionDiscoverAt = 0;
  private pendingQuestion?: PendingQuestion;
  private readonly closedManualCards = new Set<string>();
  private readonly pendingAgentSessionClaims = new Map<string, AgentSessionStartedCandidate>();
  private readonly pendingResumePickers = new Map<string, StartSessionRequest>();
  private readonly startupOperations = new Set<string>();
  private readonly deliveredResumePickers = new Map<string, string>();
  private startupRefreshInFlight?: Promise<void>;
  private nativeClaimRefreshAt = 0;
  private readonly pendingStartupConflicts = new Map<string, { request: StartSessionRequest; ownerSessionId: string }>();
  private readonly workspaceSnapshots = new WorkspaceSnapshotStore();
  private readonly sessionStarts: SessionStartCoordinator;
  private startStateWrites: Promise<void> = Promise.resolve();
  private pendingInteractionInput?: {
    sessionId: string;
    interactionId: string;
    controlId: string;
    role: 'custom-input' | 'chat';
    label: string;
    cardMessageId: string;
    submitOnInput: boolean;
    action: SignedAction;
  };
  private readonly attachAttempts = new Map<string, number[]>();
  private server = createServer((socket) => this.handleSocket(socket));

  constructor(
    private readonly store: AppStore,
    private readonly paths: AppPaths,
    private readonly gatewayFactory: GatewayFactory = (config, secrets, handler) => new LarkGateway(config, secrets, handler),
    private readonly sessionName = 'lark-coding-assistant',
    private readonly stopHookCommand = 'lark-coding-assistant-hook',
    private readonly completionQuietMs = 2_500,
    private readonly appVersion = 'dev',
    sessionStartTimeoutMs = 30_000,
  ) {
    this.sessionStarts = new SessionStartCoordinator(sessionStartTimeoutMs, (message) => this.log(message));
  }

  async start(): Promise<void> {
    await this.store.ensure();
    const config = await this.store.loadConfig();
    if (!config) throw new Error('not initialized; run lark-coding-assistant init first');
    this.config = config;
    this.state = await this.store.loadState();
    this.tmux = new TmuxController(config.tmuxBinary);
    this.reconciler = new SessionReconciler(
      this.tmux,
      this.sessionName,
      3,
      (message) => this.log(message),
      async (agent, signal) => {
        const adapter = getAgentAdapter(agent);
        return (await runFile(adapter.binary(this.config), [...adapter.versionArgs], { signal })).stdout.trim();
      },
    );
    const secrets = await this.store.loadSecrets();
    if (!secrets) throw new Error('missing secrets; run lark-coding-assistant init again');
    await this.acquireRuntimeFiles();
    try {
      await this.reconcileSessions(true);
      this.lastSessionDiscoverAt = Date.now();
      await rm(this.paths.socket, { force: true });
      await new Promise<void>((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.paths.socket, () => resolve());
      });
      await chmod(this.paths.socket, 0o600);
      this.gateway = this.gatewayFactory(config, secrets, {
        onMessage: (message) => this.onLarkMessage(message),
        onAction: (event, action) => this.onLarkAction(event, action),
        onResumePickerDeliveryFailure: (session) => this.handleResumePickerDeliveryFailure(session),
      });
      await this.gateway.connect();
      await this.refreshNativeAgentSessionClaims();
      this.schedulePoll();
      await this.log('daemon started');
    } catch (error) {
      await this.releaseRuntimeFiles();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.log('daemon stopping').catch(() => undefined);
    if (this.timer) clearTimeout(this.timer);
    await this.pollInFlight?.catch(() => undefined);
    await this.gateway?.disconnect().catch(() => undefined);
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.releaseRuntimeFiles();
  }

  private async acquireRuntimeFiles(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const pidFile = await open(this.paths.pid, 'wx', 0o600);
        try {
          await pidFile.writeFile(`${process.pid}\n`);
        } finally {
          await pidFile.close();
        }
        this.ownsRuntimeFiles = true;
        return;
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        const existingPid = Number.parseInt(await readFile(this.paths.pid, 'utf8').catch(() => ''), 10);
        if (Number.isInteger(existingPid) && processIsAlive(existingPid)) {
          throw new Error(`daemon is already running with PID ${existingPid}`);
        }
        await rm(this.paths.pid, { force: true });
      }
    }
    throw new Error('failed to acquire daemon PID file');
  }

  private async releaseRuntimeFiles(): Promise<void> {
    if (!this.ownsRuntimeFiles) return;
    const ownerPid = Number.parseInt(await readFile(this.paths.pid, 'utf8').catch(() => ''), 10);
    if (ownerPid === process.pid) {
      await Promise.all([rm(this.paths.socket, { force: true }), rm(this.paths.pid, { force: true })]);
    }
    this.ownsRuntimeFiles = false;
  }

  private handleSocket(socket: Socket): void {
    socket.setEncoding('utf8');
    let buffer = '';
    let dispatched = false;
    socket.on('data', (chunk) => {
      if (dispatched) return;
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      dispatched = true;
      const line = buffer.slice(0, newline);
      void Promise.resolve()
        .then(() => JSON.parse(line) as DaemonRequest)
        .then((request) => this.dispatch(request))
        .then((response) => socket.end(`${JSON.stringify(response)}\n`))
        .catch((error) => socket.end(`${JSON.stringify(fail(error))}\n`));
    });
    socket.on('end', () => {
      if (!dispatched) socket.end();
    });
  }

  private async dispatch(request: DaemonRequest): Promise<DaemonResult> {
    switch (request.method) {
      case 'maintenanceComplete':
        if (this.state.boundChatId && this.gateway) {
          // The first upgrade may still be driven by a pre-autostart worker.
          const notice = await loginAgent(this.paths)?.takeNotice();
          await this.gateway.sendText(this.state.boundChatId, request.message + (notice || ''));
        }
        return { ok: true };
      case 'ping': return { ok: true, value: { version: this.appVersion, pid: process.pid } };
      case 'shutdown': {
        setTimeout(() => void this.close(), 25);
        return { ok: true };
      }
      case 'start': return this.startSession(request.sessionId, request.cwd, request.agent, request.resume);
      case 'reconcile': {
        await this.reconcileSessions(true);
        return { ok: true };
      }
      case 'status': return { ok: true, value: await this.runtimeStatus(request.sessionId) };
      case 'tail': return { ok: true, value: await this.tail(request.lines ?? 80) };
      case 'send': return this.send(request.text);
      case 'key': return this.key(request.key, request.fingerprint);
      case 'stop': return this.stopSession(request.sessionId);
      case 'useSession': return this.useSession(request.sessionId);
      case 'bindCode': return this.rotateBindCode();
      case 'resetOwner': return this.resetOwner();
      case 'agentSessionStarted': return this.handleAgentSessionStarted(request.candidate);
      case 'turnComplete': return this.handleTurnComplete(request.candidate);
    }
  }

  private async startSession(
    sessionId: string,
    cwd: string,
    agentId: AgentId,
    resume?: AgentResume,
    source: SessionStartSource = 'cli',
  ): Promise<DaemonResult> {
    try {
      const validated = await validateStartSessionRequest({ sessionId, cwd, agent: agentId, resume });
      cwd = validated.cwd;
    } catch (error) {
      return fail(error);
    }
    let createdSessionName: string | undefined;
    const outcome = await this.sessionStarts.run(
      { sessionId, cwd, agent: agentId, resume, source },
      async (context) => {
        const result = await this.startSessionCore(
          sessionId,
          cwd,
          agentId,
          resume,
          context,
          (sessionName) => { createdSessionName = sessionName; },
        );
        if (!result.ok) throw daemonResultAppError(result);
        return result.value;
      },
      async (_context, error) => this.cleanupStartTransaction(sessionId, createdSessionName, error),
    );
    return outcome.ok ? { ok: true, value: outcome.value } : fail(outcome.error);
  }

  private async startSessionCore(
    sessionId: string,
    cwd: string,
    agentId: AgentId,
    resume: AgentResume | undefined,
    context: SessionStartContext,
    created: (sessionName: string) => void,
  ): Promise<DaemonResult> {
    await context.stage('reconcile', () => this.reconcileSessions(true, context.signal));
    const existing = this.state.sessions?.[sessionId];
    if (existing) {
      return fail(new AppError(
        'SESSION_EXISTS',
        `managed coding-agent session is already running: ${sessionId}`,
        { sessionId },
      ));
    }
    const becomesActive = !this.state.activeSessionId;
    if (becomesActive) {
      this.pendingMessages.length = 0;
      this.previousScreen = undefined;
      this.completedEvents.clear();
      this.clearPendingCompletion();
    }
    const adapter = getAgentAdapter(agentId);
    const binary = adapter.binary(this.config);
    let agentVersion: string;
    try {
      agentVersion = (await context.stage('agent-version', () => runFile(binary, [...adapter.versionArgs], {
        timeoutMs: context.remainingMs(),
        signal: context.signal,
      }))).stdout.trim();
    } catch (error) {
      return fail(isAppError(error)
        ? error
        : systemErrorCode(error) === 'ENOENT'
        ? new AppError('BINARY_NOT_FOUND', `command not found: ${binary}`, { binary }, { cause: error })
        : new AppError('START_FAILED', `failed to inspect agent binary: ${binary}`, { sessionId }, { cause: error }));
    }
    const tmuxSessionName = `${this.sessionName}-${sessionId}`;
    let pane;
    try {
      pane = await context.stage('tmux-create', () => this.tmux.create({
        sessionName: tmuxSessionName,
        cwd,
        binary,
        args: adapter.buildLaunchArgs({
          resume,
          stopHookCommand: this.stopHookCommand,
        }),
        env: {
          LARK_CODING_ASSISTANT_SOCKET: this.paths.socket,
          LARK_CODING_ASSISTANT_SESSION_ID: sessionId,
          LARK_CODING_ASSISTANT_AGENT: agentId,
        },
        preserveOnExit: true,
        signal: context.signal,
      }));
      created(pane.sessionName);
    } catch (error) {
      return fail(isAppError(error)
        ? error
        : new AppError('START_FAILED', 'failed to create tmux session', { sessionId }, { cause: error }));
    }
    const binding = this.createSessionBinding();
    const session: ManagedSession = {
      id: sessionId,
      agent: agentId,
      sessionName: pane.sessionName,
      paneId: pane.paneId,
      cwd,
      agentVersion,
      updatedAt: Date.now(),
    };
    if (context.source === 'lark') {
      const previous = this.activeSession();
      session.startupRecovery = {
        phase: resume?.mode === 'picker' ? 'picker' : resume ? 'identity' : 'manual', resume,
        previousSessionId: previous?.id, previousPaneId: previous?.paneId,
      };
    }
    if (resume && resume.mode !== 'picker') {
      const initialClaim = await context.stage(
        'agent-identity',
        () => this.waitForInitialAgentSessionClaim(session, pane.pid, context.signal),
      );
      if (!initialClaim.ok) {
        if (context.source !== 'lark' || initialClaim.errorCode !== 'AGENT_IDENTITY_TIMEOUT') return initialClaim;
        session.startupRecovery!.phase = 'manual';
      }
      if (session.agentSessionId) session.startupRecovery = undefined;
    } else {
      const stable = await context.stage(
        'startup-stability',
        () => this.waitForStartupStability(session, 500, context.signal),
      );
      if (!stable.ok) {
        return stable;
      }
    }
    if (!resume && context.source === 'lark') {
      const ready = await context.stage('startup-prompt', () => this.waitForNewSessionPrompt(
        session, Math.min(2_500, Math.max(100, context.remainingMs() - 1_000)), context.signal,
      ));
      if (ready) {
        const agentSessionId = await context.stage('agent-identity', () => resolveNativeAgentSessionId(
          session.agent, pane.pid, undefined, context.signal,
        ).catch(() => undefined));
        if (agentSessionId) {
          const claimed = this.claimStartingAgentSession(session, {
            sessionId, agent: session.agent, cwd: session.cwd, agentSessionId, source: 'startup-prompt',
          });
          if (!claimed.ok) return claimed;
        }
        session.startupRecovery = undefined;
      }
    }
    const resumePicker = resume?.mode === 'picker' && context.source === 'lark'
      ? await context.stage('resume-picker', async () => {
          const picker = await this.waitForResumePicker(
            session,
            undefined,
            Math.min(2_500, Math.max(100, context.remainingMs() - 1_000)),
            context.signal,
          );
          if (!picker) {
            const current = await this.tmux.inspect(session.paneId, context.signal);
            if (!current || current.dead) throw await this.startupExitedError(session, current);
            session.startupRecovery!.phase = 'manual';
          }
          return picker;
        })
      : undefined;
    if (resume?.mode !== 'picker' && !session.startupRecovery) {
      await this.tmux.preserveOnExit(session.sessionName, false, context.signal).catch((error) => this.log(
        `failed to disable startup preservation for ${sessionId}: ${errorMessage(error)}`,
      ));
      await this.rememberSessionWorkspace(session.cwd);
    }
    try {
      await context.stage('metadata', () => this.tmux.writeMetadata(pane.sessionName, {
        managed: true,
        sessionId,
        agent: agentId,
        cwd,
        agentVersion,
        agentSessionId: session.agentSessionId,
        startupRecovery: session.startupRecovery,
      }, context.signal));
      await context.stage('state', () => this.commitStartedSession(session, binding));
      await this.clearSessionExitEvent(sessionId, context.startedAt);
    } catch (error) {
      return fail(isAppError(error)
        ? error
        : new AppError('START_FAILED', 'failed to persist completed session', { sessionId }, { cause: error }));
    }
    const postCommitClaim = this.pendingAgentSessionClaims.get(sessionId);
    if (postCommitClaim) {
      const claimed = await this.handleAgentSessionStarted(postCommitClaim);
      if (!claimed.ok) return claimed;
    }
    await this.log(
      `session created: session=${session.id} agent=${session.agent} pane=${session.paneId} active=${this.state.activeSessionId === session.id}`,
    );
    return {
      ok: true,
      value: { pane, session, binding, active: this.state.activeSessionId === sessionId, resumePicker },
    };
  }

  private async cleanupStartTransaction(
    sessionId: string,
    createdSessionName: string | undefined,
    error: AppError,
  ): Promise<void> {
    const session = this.state.sessions?.[sessionId];
    const ownsSession = Boolean(createdSessionName && session?.sessionName === createdSessionName);
    const createdPane = createdSessionName
      ? await this.tmux.findBySession(createdSessionName, AbortSignal.timeout(750)).catch(() => undefined)
      : undefined;
    const paneId = ownsSession ? session?.paneId : createdPane?.paneId;
    if (paneId && !error.context.terminalExcerpt) {
      const terminalExcerpt = await this.tmux.capture(paneId, 40, AbortSignal.timeout(1_000))
        .then((output) => startupTerminalExcerpt(tailScreen(output, 40).slice(-3_000)))
        .catch(() => '');
      if (terminalExcerpt) error.context.terminalExcerpt = terminalExcerpt;
    }
    if (session && ownsSession) {
      await this.stopSession(sessionId, AbortSignal.timeout(2_000)).catch((cleanupError) => this.log(
        `session start state cleanup failed: session=${sessionId} detail=${errorMessage(cleanupError)}`,
      ));
      if (this.state.sessions?.[sessionId]?.sessionName === createdSessionName) {
        await this.forgetSessionState(sessionId).catch((cleanupError) => this.log(
          `session start forced state cleanup failed: session=${sessionId} detail=${errorMessage(cleanupError)}`,
        ));
      }
    } else if (createdSessionName) {
      await this.tmux.killSession(createdSessionName, AbortSignal.timeout(2_000)).catch((cleanupError) => this.log(
        `session start tmux cleanup failed: session=${sessionId} detail=${errorMessage(cleanupError)}`,
      ));
    }
    this.pendingAgentSessionClaims.delete(sessionId);
    this.pendingResumePickers.delete(sessionId);
    this.pendingStartupConflicts.delete(sessionId);
  }

  private commitStartedSession(
    session: ManagedSession,
    binding:
      | { mode: 'reused' }
      | { mode: 'awaiting-owner-message' }
      | { mode: 'code'; bindCode: string; expiresInSeconds: number },
  ): Promise<void> {
    const commit = async (): Promise<void> => {
      if (this.state.sessions?.[session.id]) {
        throw new AppError('SESSION_EXISTS', `managed coding-agent session is already running: ${session.id}`, {
          sessionId: session.id,
        });
      }
      const nextState: SessionState = {
        ...this.state,
        sessions: { ...this.state.sessions, [session.id]: session },
        activeSessionId: this.state.activeSessionId ?? session.id,
        boundChatId: binding.mode === 'reused' ? this.state.boundChatId : undefined,
        bindCodeHash: binding.mode === 'code' ? hashBindCode(binding.bindCode) : undefined,
        bindCodeExpiresAt: binding.mode === 'code' ? Date.now() + 10 * 60_000 : undefined,
        updatedAt: Date.now(),
      };
      await this.store.saveState(nextState);
      this.state = nextState;
    };
    const pending = this.startStateWrites.then(commit, commit);
    this.startStateWrites = pending.catch(() => undefined);
    return pending;
  }

  private createSessionBinding():
    | { mode: 'reused' }
    | { mode: 'awaiting-owner-message' }
    | { mode: 'code'; bindCode: string; expiresInSeconds: number } {
    if (this.state.ownerOpenId && this.state.boundChatId && !this.state.autoBindDisabled) {
      return { mode: 'reused' };
    }
    if (this.state.ownerOpenId && !this.state.autoBindDisabled) {
      return { mode: 'awaiting-owner-message' };
    }
    return { mode: 'code', bindCode: createBindCode(), expiresInSeconds: 600 };
  }

  private async runtimeStatus(sessionId?: string): Promise<RuntimeStatus> {
    const selectedSessionId = sessionId ?? this.state.activeSessionId;
    const selected = selectedSessionId ? this.state.sessions?.[selectedSessionId] : undefined;
    const requestedSessions = sessionId
      ? (selected ? [selected] : [])
      : Object.values(this.state.sessions ?? {});
    const sessions = await Promise.all(requestedSessions.map((session) => this.sessionRuntimeStatus(session)));
    const selectedRuntime = selected
      ? sessions.find(({ session }) => session.id === selected.id)
        ?? await this.sessionRuntimeStatus(selected)
      : undefined;
    return {
      state: this.state,
      daemonVersion: this.appVersion,
      update: await readUpdateStatus(this.paths),
      session: selected,
      screen: selectedRuntime?.screen,
      paneAlive: selectedRuntime?.paneAlive === true,
      sessions,
    };
  }

  private async sessionRuntimeStatus(session: ManagedSession): Promise<RuntimeSessionStatus> {
    const active = session.id === this.state.activeSessionId;
    try {
      const pane = await this.tmux.inspect(session.paneId);
      if (!pane || pane.dead) {
        return {
          session,
          screen: getAgentAdapter(session.agent).detectScreen('', false),
          paneAlive: false,
          active,
        };
      }
      const screen = active && this.screen
        ? this.screen
        : getAgentAdapter(session.agent).detectScreen(
          await this.tmux.capture(session.paneId, 160),
          true,
          { x: pane.cursorX, y: pane.cursorY },
        );
      return { session, screen, paneAlive: true, active };
    } catch {
      return { session, active };
    }
  }

  private async tail(lines: number): Promise<string> {
    const session = this.activeSession();
    if (!session) throw new Error('no active managed session');
    return tailScreen(await this.tmux.capture(session.paneId, lines), lines);
  }

  private async send(text: string): Promise<DaemonResult> {
    const session = this.activeSession();
    if (!session) return { ok: false, error: 'no active managed session' };
    await this.poll();
    if (this.screen?.state === 'approval') return { ok: false, error: 'approval is pending' };
    if (this.screen?.asyncQuestion) return { ok: false, error: '当前有待答问题，请使用 /manual 处理。' };
    if (this.screen?.hasDraftInput) return { ok: false, error: 'local draft input detected' };
    if (!this.screen || this.screen.state === 'unknown') return { ok: false, error: 'screen state is unknown' };
    this.clearPendingCompletion();
    await this.tmux.sendText(session.paneId, text);
    return { ok: true };
  }

  private commandLogText(text: string): string {
    if (/^\/(?:type|submit)\s/.test(text)) {
      return text.replace(/^(\/(?:type|submit))\s+[\s\S]*$/, '$1 <redacted>');
    }
    if (/^\/attach\s+/.test(text)) return '/attach <redacted>';
    return text.slice(0, 160);
  }

  private isKnownCommandText(text: string): boolean {
    return /^\/(?:update|restart|start|tail|manual|key|type|submit|status|sessions|use|detach|stop|attach)(?:\s|$)/.test(text);
  }

  private splitMergedText(text: string): string[] | undefined {
    if (this.pendingInteractionInput) return undefined;
    if (!text.includes('\n\n')) return undefined;
    const segments = text.split(/\n{2,}/).map((segment) => segment.trim()).filter(Boolean);
    if (segments.length < 2) return undefined;
    // Only split when at least one segment is a known command. Plain
    // multi-line prompts keep their original blank-line structure even when
    // they contain paths such as /usr/bin/env.
    if (!segments.some((segment) => this.isKnownCommandText(segment))) return undefined;
    return segments;
  }

  private async reportSendFailure(
    message: NormalizedMessage,
    command: string,
    error: unknown,
    fallback: string,
  ): Promise<void> {
    const detail = errorMessage(error);
    await this.log(`${command} response failed: message=${message.messageId} error=${detail}`);
    await this.gateway?.sendText(message.chatId, fallback)
      .catch((sendError) => this.log(`${command} fallback text failed: message=${message.messageId} error=${errorMessage(sendError)}`));
  }

  private async onLarkMessage(message: NormalizedMessage): Promise<void> {
    if (message.chatType !== 'p2p' || message.senderIsBot || message.senderType === 'bot') return;
    const text = message.content.trim();
    const attachCode = text.match(/^\/attach\s+([^\s]+)\s*$/)?.[1];
    if (!this.state.boundChatId) {
      if (this.canAutoBind(message)) {
        await this.bindChat(message, true);
      } else {
        if (!attachCode) return;
        await this.handleAttach(message, attachCode);
        return;
      }
    }
    if (message.senderId !== this.state.ownerOpenId || message.chatId !== this.state.boundChatId) return;

    // @larksuite/channel merges rapid text messages with "\n\n" before
    // dispatch. Command bursts such as /tail 30 + /manual + /status would
    // otherwise be seen as one unknown message and silently dropped.
    const mergedSegments = this.splitMergedText(text);
    if (mergedSegments) {
      for (const segment of mergedSegments) {
        await this.onLarkMessage({ ...message, content: segment });
      }
      return;
    }
    if (this.isKnownCommandText(text)) {
      await this.log(`command received: message=${message.messageId} chat=${message.chatId} text=${JSON.stringify(this.commandLogText(text))}`);
    }

    if (text === '/update' || text === '/restart') {
      try {
        await this.gateway?.sendText(message.chatId, text === '/update' ? '正在检查并升级，完成后自动重启 daemon。' : '正在重启 daemon，现有会话将保留。');
        await launchMaintenance(this.paths, text === '/update' ? 'update' : 'restart');
      } catch (error) { await this.gateway?.sendText(message.chatId, errorMessage(error)); }
      return;
    }
    if (text === '/start') {
      try {
        await this.gateway?.sendSessionCreate(message.chatId, await this.createSessionWorkspaceView(message.chatId));
      } catch (error) {
        await this.log(`session create card failed: ${errorMessage(error)}`);
        await this.gateway?.sendText(message.chatId, '新建 Session 表单发送失败。请使用 /start <name> --agent <agent> --cwd <绝对路径>。');
      }
      return;
    }
    if (text.startsWith('/start ')) {
      let request: StartSessionRequest;
      try {
        request = parseStartCommand(text);
      } catch (error) {
        await this.gateway?.sendText(message.chatId, remoteError(fail(error)));
        return;
      }
      const result = await this.startRemoteSession(request);
      if (!result.ok) {
        const failure = sessionStartupFailure(result.error, request);
        if (failure) await this.gateway?.sendSessionStartupFailure(message.chatId, failure);
        else await this.gateway?.sendText(message.chatId, remoteError(result.error));
      }
      else if (result.state === 'picker') {
        try {
          await this.gateway?.sendResumePicker(message.chatId, result.session, result.picker);
        } catch (error) {
          await this.handleResumePickerDeliveryFailure(result.session);
          await this.log(`resume picker notification failed: session=${result.session.id} error=${errorMessage(error)}`);
          await this.gateway?.sendText(message.chatId, 'Resume Picker 卡片发送失败，终端已保留。可发送 /manual，或通过 /sessions 重新连接。');
        }
      }
      else if (result.state === 'manual') await this.sendStartupManual(result.session);
      else if (result.state === 'conflict') await this.gateway?.sendStartupConflict(message.chatId, result.request, result.owner);
      else await this.gateway?.sendText(message.chatId, remoteStartSuccess(result.session));
      return;
    }

    const tailMatch = text.match(/^\/tail(?:\s+(\d+))?$/);
    if (tailMatch) {
      const lines = tailMatch[1] ? Number(tailMatch[1]) : 80;
      if (!Number.isInteger(lines) || lines < 20 || lines > 300) {
        await this.gateway?.sendText(message.chatId, '用法：/tail [20-300]');
        return;
      }
      const output = await this.tail(lines).catch((error) => `读取失败：${errorMessage(error)}`);
      const session = this.activeSession();
      const metadata = session
        ? `**${session.id} · ${getAgentAdapter(session.agent).displayName}**  ·  状态 \`${this.screen?.state ?? 'unknown'}\`  ·  ${manualTimestamp()}`
        : '**当前没有 active session**';
      try {
        await this.gateway?.sendMarkdown(message.chatId, `${metadata}\n\n\`\`\`text\n${escapeFence(output).slice(-6800)}\n\`\`\``);
        await this.log(`command handled: message=${message.messageId} command=tail lines=${lines}`);
      } catch (error) {
        await this.reportSendFailure(message, 'tail', error, 'Tail 输出发送失败，请稍后重试；也可发送 /tail 20 减少内容。');
      }
      return;
    }
    if (text.startsWith('/tail')) {
      await this.gateway?.sendText(message.chatId, '用法：/tail [20-300]');
      return;
    }
    if (text === '/manual') {
      await this.withInteractionNotificationsSuppressed(() => this.poll());
      const view = this.currentManualView();
      if (!view) await this.gateway?.sendText(message.chatId, '当前没有可遥控的 active tmux session。');
      else {
        try {
          await this.gateway?.sendManual(message.chatId, view);
          if (this.pendingQuestion && this.pendingQuestion.id === view.screen.questionId) this.pendingQuestion.delivered = true;
          await this.log(`command handled: message=${message.messageId} command=manual`);
        } catch (error) {
          await this.log(`manual card failed: ${errorMessage(error)}`);
          await this.gateway?.sendText(
            message.chatId,
            '手动遥控卡发送失败。可使用 /tail 120 查看终端，或使用 /key、/type、/submit 操作。',
          ).catch((sendError) => this.log(`manual fallback text failed: ${errorMessage(sendError)}`));
        }
      }
      return;
    }
    const manualKey = text.match(/^\/key\s+(\S+)$/i)?.[1]?.toLowerCase().replace('+', '-');
    if (manualKey && Object.hasOwn(MANUAL_KEYS, manualKey)) {
      await this.executeManualCommand(message.chatId, `按键 ${manualKey}`, async (session) => {
        if (this.pendingQuestion && getAgentAdapter(session.agent).questionShortcuts?.some(
          ({ action, reveal }) => action === manualKey && reveal,
        )) {
          this.pendingQuestion.revealAttempted = true;
        }
        await this.tmux.sendKey(session.paneId, manualTmuxKey(manualKey));
      });
      return;
    }
    if (text.startsWith('/key')) {
      await this.gateway?.sendText(message.chatId, `用法：/key ${Object.keys(MANUAL_KEYS).join('|')}`);
      return;
    }
    const typeMatch = text.match(/^\/(type|submit)\s+([\s\S]+)$/);
    if (typeMatch?.[1] && typeMatch[2]?.trim()) {
      const submit = typeMatch[1] === 'submit';
      await this.executeManualCommand(message.chatId, submit ? '输入并提交' : '仅输入', async (session, screen) => {
        if (submit) await this.submitManualText(session, screen, typeMatch[2]!);
        else await this.tmux.sendText(session.paneId, typeMatch[2]!, false);
      });
      return;
    }
    if (text === '/type' || text === '/submit') {
      await this.gateway?.sendText(message.chatId, `用法：${text} <文本>`);
      return;
    }
    if (text === '/status') {
      const status = await this.runtimeStatus(this.state.activeSessionId);
      try {
        await this.gateway?.sendStatus(message.chatId, status);
        await this.log(`command handled: message=${message.messageId} command=status`);
      } catch (error) {
        await this.reportSendFailure(message, 'status', error, '状态卡片发送失败，请稍后重试。');
      }
      return;
    }
    if (text === '/sessions') {
      const sessions = await this.reconcileSessionsForListing();
      try {
        await this.gateway?.sendSessionPicker(
          message.chatId,
          sessions,
          this.state.activeSessionId,
        );
        await this.log(`command handled: message=${message.messageId} command=sessions count=${sessions.length}`);
      } catch (error) {
        await this.log(`session picker notification failed: ${errorMessage(error)}`);
        await this.gateway?.sendText(
          message.chatId,
          'Session 选择卡片发送失败，请稍后重试；也可以发送 /use <session 名称> 进行切换。',
        ).catch((sendError) => this.log(`session picker fallback text failed: ${errorMessage(sendError)}`));
      }
      return;
    }
    const useSessionId = text.match(/^\/use\s+([a-zA-Z0-9_-]+)\s*$/)?.[1];
    if (useSessionId) {
      const result = await this.useSession(useSessionId);
      const target = this.state.sessions?.[useSessionId];
      const reply = result.ok
        ? `已连接到 ${target ? getAgentAdapter(target.agent).displayName : 'coding agent'} session：${useSessionId}`
        : `切换失败：${result.error}`;
      await this.gateway?.sendText(
        message.chatId,
        reply,
      );
      return;
    }
    if (text === '/detach') {
      this.setPendingQuestion(undefined);
      this.pendingMessages.length = 0;
      this.pendingInteractionInput = undefined;
      this.unresolvedCandidate = undefined;
      this.unresolvedNotified.clear();
      this.state = {
        ...this.state,
        boundChatId: undefined,
        autoBindDisabled: true,
        updatedAt: Date.now(),
      };
      await this.store.saveState(this.state);
      await this.gateway?.sendText(message.chatId, '已解除本次飞书绑定；coding agent 和 tmux 仍在运行。');
      return;
    }
    if (text === '/stop') {
      await this.poll();
      const session = this.activeSession();
      if (!session || !this.screen) {
        await this.gateway?.sendText(message.chatId, '当前没有可停止的 coding agent 会话。');
      } else {
        await this.gateway?.sendStopConfirmation(message.chatId, session.paneId, this.screen.fingerprint, session.agent);
      }
      return;
    }

    const pendingInput = this.pendingInteractionInput;
    if (pendingInput) {
      const session = this.activeSession();
      if (!session || session.id !== pendingInput.sessionId) {
        this.pendingInteractionInput = undefined;
        await this.gateway?.sendText(message.chatId, '交互会话已经变化，请重新操作。');
        return;
      }
      await this.tmux.sendText(session.paneId, text, pendingInput.submitOnInput);
      this.pendingInteractionInput = undefined;
      if (pendingInput.submitOnInput) {
        await this.waitForInteractionChange(pendingInput.interactionId);
        if (this.screen?.interaction?.interactionId === pendingInput.interactionId) {
          await this.gateway?.sendText(message.chatId, '补充内容已输入，但终端仍停留在原问题，请用 /tail 检查。');
          return;
        }
        const content = `已向 ${getAgentAdapter(session.agent).displayName} 提交补充内容。`;
        await this.gateway?.completeChoiceInput(pendingInput.cardMessageId, pendingInput.action, content);
        await this.flushPending();
        return;
      }
      if (pendingInput.role === 'custom-input') {
        const refreshed = await this.withInteractionNotificationsSuppressed(async () => {
          await this.waitForCustomInputValue(pendingInput.interactionId, pendingInput.controlId, text);
          const current = this.screen;
          if (current?.interaction?.semantics && (current.interaction.actionConfidence ?? 0) >= 0.85) {
            await this.gateway?.updateChoice(
              pendingInput.cardMessageId,
              message.chatId,
              session.paneId,
              current,
              session.agent,
            );
            return true;
          }
          return false;
        });
        if (refreshed) return;
      }
      await this.gateway?.sendText(message.chatId, `已向 ${getAgentAdapter(session.agent).displayName} 提交补充内容。`);
      return;
    }

    void this.gateway?.startProcessing(message);
    await this.poll();
    if (this.shouldQueueMessage()) {
      if (this.pendingMessages.length >= 100) {
        await this.gateway?.sendText(message.chatId, '待发送队列已满，请先处理当前终端状态。');
        return;
      }
      this.pendingMessages.push(text);
      await this.gateway?.sendText(message.chatId, `当前终端暂不可安全写入，消息已排队（${this.pendingMessages.length} 条）。`);
      return;
    }
    const result = await this.send(text);
    if (!result.ok) await this.gateway?.sendText(message.chatId, `未发送：${result.error}`);
  }

  private async handleAttach(message: NormalizedMessage, code: string): Promise<void> {
    if (this.state.ownerOpenId && message.senderId !== this.state.ownerOpenId) return;
    if (!this.allowAttachAttempt(message.senderId)) return;
    const valid = Boolean(
      this.state.bindCodeHash
      && this.state.bindCodeExpiresAt
      && this.state.bindCodeExpiresAt >= Date.now()
      && verifyBindCode(code, this.state.bindCodeHash),
    );
    if (!valid) {
      await this.gateway?.sendText(message.chatId, '绑定失败：绑定码无效或已过期。');
      return;
    }
    await this.bindChat(message, false);
  }

  private canAutoBind(message: NormalizedMessage): boolean {
    return !this.state.autoBindDisabled
      && Boolean(this.state.ownerOpenId)
      && message.senderId === this.state.ownerOpenId;
  }

  private async bindChat(message: NormalizedMessage, automatic: boolean): Promise<void> {
    this.state = {
      ...this.state,
      ownerOpenId: this.state.ownerOpenId ?? message.senderId,
      boundChatId: message.chatId,
      autoBindDisabled: false,
      bindCodeHash: undefined,
      bindCodeExpiresAt: undefined,
      updatedAt: Date.now(),
    };
    await this.store.saveState(this.state);
    await this.gateway?.sendText(
      message.chatId,
      automatic
        ? '已自动连接当前 coding agent 会话。之后直接发送普通消息即可。'
        : '绑定成功。之后的普通消息会发送到当前 tmux 中的 coding agent；可用 /tail、/status、/sessions、/detach、/stop。',
    );
    this.previousScreen = undefined;
    await this.poll();
  }

  private allowAttachAttempt(senderId: string): boolean {
    const cutoff = Date.now() - 60_000;
    const attempts = (this.attachAttempts.get(senderId) ?? []).filter((time) => time >= cutoff);
    if (attempts.length >= 5) return false;
    attempts.push(Date.now());
    this.attachAttempts.set(senderId, attempts);
    return true;
  }

  private shouldQueueMessage(): boolean {
    return !this.screen
      || Boolean(this.screen.asyncQuestion)
      || this.screen.state === 'approval'
      || this.screen.state === 'unknown'
      || this.screen.state === 'failed'
      || this.screen.state === 'exited'
      || this.screen.hasDraftInput;
  }

  private async onLarkAction(
    event: CardActionEvent,
    action: SignedAction,
  ): Promise<LarkActionResult> {
    if (event.operator.openId !== this.state.ownerOpenId || event.chatId !== this.state.boundChatId) {
      return { type: 'error', content: '无权操作当前会话。' };
    }
    if (action.kind === 'session-page') {
      return this.sessionPickerActionResult(
        `已切换到第 ${(action.page ?? 0) + 1} 页。`,
        undefined,
        action.page ?? 0,
      );
    }
    if (action.kind === 'session') {
      const target = this.state.sessions?.[action.action];
      if (!target
        || target.agent !== action.agent
        || target.paneId !== action.paneId
        || String(target.updatedAt) !== action.fingerprint) {
        return { type: 'error', content: '目标 session 已变化，请重新发送 /sessions。' };
      }
      if (target.startupRecovery?.phase === 'interrupted') return this.startupManualResult(target);
      const result = await this.useSession(target.id);
      if (result.ok && this.state.sessions?.[target.id]?.startupRecovery) {
        return this.startupManualResult(this.state.sessions[target.id]!);
      }
      return result.ok
        ? { type: 'success', content: `已连接到 ${target.id}` }
        : { type: 'error', content: result.error };
    }
    if (action.kind === 'session-stop') return this.handleSessionStopAction(action);
    if (action.kind === 'session-start-error') {
      if (action.action === 'create') return {
        type: 'session-create-form', content: '请填写启动信息。',
        view: await this.createSessionWorkspaceView(event.chatId),
      };
      if (action.action === 'sessions') {
        await this.reconcileSessionsForListing();
        return this.sessionPickerActionResult('已发送最新 Sessions。');
      }
      return { type: 'error', content: '无法识别启动失败卡片操作。' };
    }
    if (action.kind === 'startup-conflict') return this.handleStartupConflictAction(action);
    if (action.kind === 'resume-picker') return this.handleResumePickerAction(action);
    if (action.kind === 'session-create') {
      if (action.action === 'open') {
        return {
          type: 'session-create-form',
          content: '请填写启动信息。',
          view: await this.createSessionWorkspaceView(event.chatId),
          sessions: Object.values(this.state.sessions ?? {}),
          activeSessionId: this.state.activeSessionId,
        };
      }
      const snapshot = action.snapshotId
        ? this.workspaceSnapshots.get(action.snapshotId, event.chatId, event.operator.openId)
        : undefined;
      if (!snapshot && action.snapshotId) {
        return {
          type: 'session-create-form', content: '项目目录列表已过期，已重新加载。',
          view: await this.createSessionWorkspaceView(event.chatId),
        };
      }
      if (action.action !== 'submit') return { type: 'error', content: '无法识别新建 Session 操作。' };
      if (!event.action.formValue) {
        return { type: 'error', content: '无法识别新建 Session 表单，请重新发送 /sessions。' };
      }
      const submittedResumeMode = formString(event.action.formValue[SESSION_CREATE_RESUME_FIELD]) || 'new';
      if (submittedResumeMode === 'last') {
        return { type: 'error', content: '飞书已不再支持“恢复上次会话”，请重新打开表单并使用 Resume Picker。' };
      }
      if (submittedResumeMode !== 'new' && submittedResumeMode !== 'picker') {
        return { type: 'error', content: '无法识别启动方式，请重新打开新建 Session 表单。' };
      }
      const submittedAgent = formString(event.action.formValue[SESSION_CREATE_AGENT_FIELD]);
      if (!normalizeAgentId(submittedAgent)) {
        return { type: 'error', content: '请选择有效的 Agent：codex、traex 或 claude。' };
      }
      const draft = sessionCreateDraftFromForm(event.action.formValue);
      const submittedProject = formString(event.action.formValue[SESSION_CREATE_PROJECT_FIELD]);
      const manualForm = action.fingerprint === 'manual';
      const selectedProject = submittedProject !== SESSION_CREATE_MANUAL_VALUE ? submittedProject : '';
      if (selectedProject && !manualForm && (!snapshot
        || !snapshot.candidates.some((candidate) => candidate.cwd === selectedProject))) {
        return {
          type: 'session-create-form', content: '项目目录列表已变化，已重新加载。',
          view: await this.createSessionWorkspaceView(event.chatId),
        };
      }
      const request = startRequestFromDraft(draft);
      if (!request.ok) {
        return {
          type: 'session-create-form', content: request.error,
          view: this.sessionCreateRetryView(snapshot, draft),
        };
      }
      const result = await this.startRemoteSession(request.value);
      if (!result.ok) return larkStartupError(result.error, request.value);
      if (result.state === 'picker') {
        return { type: 'resume-picker', content: '请选择要恢复的历史 Session。', session: result.session, picker: result.picker };
      }
      if (result.state === 'manual') return this.startupManualResult(result.session);
      if (result.state === 'conflict') {
        return { type: 'startup-conflict', content: '目标原生 Session 已由现有 LCA Session 连接。', request: result.request, owner: result.owner };
      }
      return { type: 'session-created', content: remoteStartSuccess(result.session), session: result.session };
    }
    if (action.kind === 'manual') {
      const wasCurrentQuestion = action.questionId && action.questionId === this.pendingQuestion?.id;
      const result = await this.withInteractionNotificationsSuppressed(() => this.handleManualAction(action, event));
      // Polls during manual input suppress notifications. The next question or
      // approval needs its own card when the previous one has been retired.
      if (wasCurrentQuestion && this.screen && this.screen.questionId !== action.questionId
        && !this.pendingQuestion?.delivered && safeStructuredInteraction(this.screen)) {
        this.previousScreen = undefined;
      }
      return result;
    }
    await this.poll();
    const session = this.activeSession();
    if (action.kind === 'choice') {
      return this.withInteractionNotificationsSuppressed(() => this.handleChoiceAction(action, session, event));
    }
    if (action.paneId !== session?.paneId || action.agent !== session.agent || action.fingerprint !== this.screen?.fingerprint) {
      return { type: 'error', content: '会话画面已变化，请重新发送 /stop。' };
    }
    const result = await this.stopSession(session.id);
    return result.ok
      ? { type: 'success', content: `${getAgentAdapter(session.agent).displayName} 会话已停止。` }
      : { type: 'error', content: result.error };
  }

  private async handleManualAction(action: SignedAction, event: CardActionEvent): Promise<LarkActionResult> {
    await this.poll();
    // Refresh may update the focus or draft of the original question, but
    // must never turn an old question card into a new terminal remote.
    if (action.questionId && action.questionId !== this.screen?.questionId) {
      return { type: 'error', content: '原问题已结束或已切换，遥控卡已失效。请使用最新卡片或发送 /manual。' };
    }
    // A new /manual may have completed while we were reading the terminal.
    if (this.gateway?.isCurrentManualCard?.(event, action) === false) {
      return { type: 'error', content: '遥控卡已失效，未执行操作。请使用最新卡片或发送 /manual。' };
    }
    const interrupted = action.sessionId ? this.state.sessions?.[action.sessionId] : undefined;
    if (interrupted?.startupRecovery?.phase === 'interrupted') {
      return this.handleInterruptedStartupAction(interrupted, action);
    }
    const session = this.activeSession();
    const screen = this.screen;
    if (!session || !screen || action.sessionId !== session.id || action.agent !== session.agent || action.paneId !== session.paneId) {
      return { type: 'error', content: '手动遥控对应的 session 已变化，请重新发送 /manual。' };
    }
    if (this.closedManualCards.has(event.messageId)) {
      return {
        type: 'manual', content: '该手动遥控卡已经结束。',
        view: this.manualView(session, screen, 'exited', undefined, '结束遥控', action.manualMode),
      };
    }
    const target = manualTarget(session, screen);
    if (action.action !== 'refresh' && (action.fingerprint !== target.fingerprint
      || (action.interactionKind === 'question' && target.interactionKind !== 'question'))) {
      return {
        type: 'manual', content: '终端画面已变化，旧操作未执行。',
        view: this.manualView(session, screen, 'stale', '请确认最新终端画面后重试。', undefined, action.manualMode),
      };
    }
    if (action.action === 'cancel-create' && session.startupRecovery) {
      const stopped = await this.stopSession(session.id);
      return stopped.ok
        ? { type: 'success', content: `已取消创建 ${session.id}。` }
        : { type: 'error', content: remoteError(stopped) };
    }
    if (action.action === 'exit') {
      remember(this.closedManualCards, event.messageId, 256);
      return {
        type: 'manual', content: '已结束手动遥控。',
        view: this.manualView(session, screen, 'exited', undefined, '结束遥控', action.manualMode),
      };
    }
    if (screen.asyncQuestion?.mode === 'collapsed' && action.action !== 'refresh'
      && !getAgentAdapter(session.agent).questionShortcuts?.some(({ action: key }) => key === action.action)) {
      return { type: 'manual', content: '请先展开问题。', view: this.manualView(session, screen, 'active', undefined, undefined, action.manualMode) };
    }
    let operation = '刷新终端输出';
    try {
      if (action.action === 'type' || action.action === 'submit') {
        const value = event.action.formValue?.[MANUAL_TEXT_FIELD];
        if (typeof value !== 'string' || !value.trim()) return { type: 'error', content: '请输入要发送到终端的文本。' };
        const submit = action.action === 'submit';
        operation = submit ? '输入文本并提交' : '仅输入文本';
        if (submit) await this.submitManualText(session, screen, value, { event, action });
        else await this.tmux.sendText(session.paneId, value, false);
      } else if (action.action !== 'refresh') {
        const key = manualTmuxKey(action.action);
        operation = `按键 ${action.action}`;
        await this.tmux.sendKey(session.paneId, key);
      }
      if (action.action === 'refresh') await this.poll();
      else await this.settleManualScreen();
    } catch (error) {
      if (error instanceof ManualSubmitCancelled) {
        if (!error.screen || error.screen.questionId !== action.questionId
          || this.gateway?.isCurrentManualCard?.(event, action) === false) {
          return {
            type: 'error', content: error.message,
            notifyIfRetired: event.chatId === this.state.boundChatId && event.operator.openId === this.state.ownerOpenId,
          };
        }
        return {
          type: 'manual', content: error.message,
          view: this.manualView(session, error.screen, 'error', error.message, '已取消自动提交', action.manualMode),
        };
      }
      await this.poll().catch(() => undefined);
      if (action.questionId && action.questionId !== this.screen?.questionId) {
        return { type: 'error', content: '无法再确认原问题，遥控卡已失效。请发送 /manual 查看。' };
      }
      const current = this.screen ?? screen;
      return {
        type: 'manual', content: '手动操作失败。',
        view: this.manualView(session, current, 'error', errorMessage(error), operation, action.manualMode),
      };
    }
    if (action.questionId && action.questionId !== this.screen?.questionId) {
      return { type: 'success', content: `${operation}已执行，原问题已结束或已切换。` };
    }
    const current = this.screen ?? screen;
    const latest = this.state.sessions?.[session.id];
    if (latest?.startupRecovery?.phase === 'interrupted') return this.startupManualResult(latest);
    if (latest?.startupRecovery?.phase === 'picker') {
      const picker = await this.readResumePicker(latest);
      if (picker) return { type: 'resume-picker', content: '请选择要恢复的历史 Session。', session: latest, picker };
    }
    if (session.startupRecovery && !latest?.startupRecovery) {
      return latest
        ? { type: 'session-created', content: remoteStartSuccess(latest), session: latest }
        : { type: 'error', content: '启动终端已退出，请查看 /sessions。' };
    }
    if (this.pendingQuestion && current.questionId === this.pendingQuestion.id) this.pendingQuestion.delivered = true;
    if (!latest?.startupRecovery && action.manualMode !== 'explicit' && safeStructuredInteraction(current)) {
      try {
        await this.gateway?.sendChoice(event.chatId, session.paneId, current, session.agent);
      } catch (error) {
        await this.log(`choice card recovery failed: ${errorMessage(error)}`);
        return {
          type: 'manual', content: '选项卡发送失败，可继续使用遥控卡。',
          view: this.manualView(session, current, 'active', '选项卡发送失败，可继续手动操作。', operation, 'explicit'),
        };
      }
      return {
        type: 'manual', content: '已恢复结构化识别。',
        view: this.manualView(session, current, 'recovered', undefined, operation, action.manualMode),
      };
    }
    return {
      type: 'manual', content: `${operation}已执行。`,
      view: this.manualView(latest ?? session, current, 'active', undefined, operation, action.manualMode),
    };
  }

  private async handleSessionStopAction(action: SignedAction): Promise<LarkActionResult> {
    const sessionId = action.sessionId ?? '';
    const target = this.state.sessions?.[sessionId];
    if (!target
      || target.agent !== action.agent
      || target.paneId !== action.paneId
      || String(target.updatedAt) !== action.fingerprint) {
      return { type: 'error', content: '目标 session 已变化，请重新发送 /sessions。' };
    }
    if (action.action === 'request') {
      return this.sessionPickerActionResult(`请确认是否关闭 ${target.id}。`, target.id, action.page);
    }
    if (action.action === 'cancel') {
      return this.sessionPickerActionResult(`已取消关闭 ${target.id}。`, undefined, action.page);
    }
    if (action.action !== 'confirm') return { type: 'error', content: '无法识别关闭操作，请重新发送 /sessions。' };
    if (this.startupOperations.has(target.id)) return { type: 'error', content: 'Session 正在启动，请稍候再关闭。' };
    const stopped = await this.stopSession(target.id);
    if (!stopped.ok) return { type: 'error', content: remoteError(stopped) };
    return this.sessionPickerActionResult(`已关闭 ${target.id}。`, undefined, action.page);
  }

  private async handleStartupConflictAction(action: SignedAction): Promise<LarkActionResult> {
    const requestedSessionId = action.sessionId ?? '';
    const pending = this.pendingStartupConflicts.get(requestedSessionId);
    const owner = pending ? this.state.sessions?.[pending.ownerSessionId] : undefined;
    if (!pending || !owner || pending.request.agent !== action.agent
      || owner.paneId !== action.paneId || String(owner.updatedAt) !== action.fingerprint) {
      return { type: 'error', content: 'Session 冲突状态已变化，请重新创建 Session。' };
    }
    if (action.action === 'cancel') {
      this.pendingStartupConflicts.delete(requestedSessionId);
      return { type: 'success', content: `已取消创建 ${requestedSessionId}。` };
    }
    if (action.action === 'connect') {
      const selected = await this.useSession(owner.id);
      if (!selected.ok) return { type: 'error', content: remoteError(selected) };
      this.pendingStartupConflicts.delete(requestedSessionId);
      return { type: 'session-created', content: `已连接现有 session「${owner.id}」。`, session: owner };
    }
    if (action.action !== 'new') return { type: 'error', content: '无法识别冲突处理操作。' };
    this.pendingStartupConflicts.delete(requestedSessionId);
    const result = await this.startRemoteSession({ ...pending.request, resume: undefined });
    if (!result.ok) return larkStartupError(result.error, pending.request);
    if (result.state === 'manual') return this.startupManualResult(result.session);
    if (result.state !== 'ready') return { type: 'error', content: '启动新会话时出现了意外恢复状态，请重试。' };
    return { type: 'session-created', content: remoteStartSuccess(result.session), session: result.session };
  }

  private sessionPickerActionResult(content: string, confirmingStopSessionId?: string, page?: number): LarkActionResult {
    return {
      type: 'session-picker',
      content,
      sessions: Object.values(this.state.sessions ?? {}),
      activeSessionId: this.state.activeSessionId,
      confirmingStopSessionId,
      page,
    };
  }

  private async handleResumePickerAction(action: SignedAction): Promise<LarkActionResult> {
    const sessionId = action.sessionId ?? '';
    if (this.startupOperations.has(sessionId)) return { type: 'error', content: 'Session 正在恢复，请稍候。' };
    this.startupOperations.add(sessionId);
    try {
      return await this.handleResumePickerActionCore(action);
    } finally {
      this.startupOperations.delete(sessionId);
    }
  }

  private async handleResumePickerActionCore(action: SignedAction): Promise<LarkActionResult> {
    const sessionId = action.sessionId ?? '';
    const session = this.state.sessions?.[sessionId];
    const request = this.pendingResumePickers.get(sessionId) ?? (session?.startupRecovery
      ? { sessionId, agent: session.agent, cwd: session.cwd, resume: session.startupRecovery.resume }
      : undefined);
    if (!request || !session || session.agent !== action.agent || session.paneId !== action.paneId) {
      return { type: 'error', content: 'Resume Picker 已变化，请重新创建 Session。' };
    }
    if (action.action === 'cancel') {
      this.pendingResumePickers.delete(sessionId);
      const stopped = await this.stopSession(sessionId);
      return stopped.ok
        ? { type: 'success', content: `已取消创建 ${sessionId}。` }
        : { type: 'error', content: remoteError(stopped) };
    }
    let picker = await this.readResumePicker(session);
    if (!picker) {
      this.pendingResumePickers.delete(sessionId);
      const pane = await this.tmux.inspect(session.paneId);
      if (!pane || pane.dead) {
        await this.stopSession(session.id);
        return { type: 'error', content: '启动终端已退出，请查看 /sessions。' };
      }
      const manual = await this.setStartupPhase(session, 'manual');
      return this.startupManualResult(manual);
    }
    if (action.action !== 'refresh' && picker.fingerprint !== action.fingerprint) {
      return { type: 'resume-picker', content: 'Picker 已变化，已刷新为最新内容。', session, picker };
    }
    if (action.action === 'refresh') {
      return { type: 'resume-picker', content: '已刷新 Resume Picker。', session, picker };
    }
    if (action.action === 'previous' || action.action === 'next') {
      await this.tmux.sendKey(session.paneId, action.action === 'previous' ? 'PPage' : 'NPage');
      picker = await this.waitForResumePicker(session, picker.fingerprint) ?? picker;
      return { type: 'resume-picker', content: '已切换 Picker 页面。', session, picker };
    }
    const optionId = action.action.startsWith('select:') ? action.action.slice('select:'.length) : '';
    const option = picker.options.find((candidate) => candidate.id === optionId);
    if (!option) return { type: 'resume-picker', content: '所选项已变化，已刷新。', session, picker };
    const restored = await this.sessionStarts.run(
      { sessionId, agent: session.agent, cwd: session.cwd, resume: request.resume, source: 'resume-picker' },
      async (context) => {
        const restoringSession = { ...session };
        const delta = option.visibleIndex - picker.selectedIndex;
        const key = delta < 0 ? 'Up' : 'Down';
        await context.stage('resume-selection', async () => {
          for (let step = 0; step < Math.abs(delta); step += 1) {
            await this.tmux.sendKey(session.paneId, key, context.signal);
          }
          const pane = await this.tmux.inspect(session.paneId, context.signal);
          if (!pane || pane.dead) throw await this.startupExitedError(session, pane);
          await this.tmux.sendKey(session.paneId, 'Enter', context.signal);
          this.pendingResumePickers.delete(sessionId);
          await this.setStartupPhase(session, 'identity');
          const claimed = await this.waitForInitialAgentSessionClaim(restoringSession, pane.pid, context.signal);
          if (!claimed.ok) {
            if (claimed.errorCode !== 'AGENT_IDENTITY_TIMEOUT') throw daemonResultAppError(claimed);
            await this.setStartupPhase(this.state.sessions?.[sessionId] ?? session, 'manual');
            return;
          }
          if (restoringSession.agentSessionId) {
            const persisted = await this.handleAgentSessionStarted({
              sessionId,
              agent: session.agent,
              agentSessionId: restoringSession.agentSessionId,
              cwd: session.cwd,
              source: 'resume-picker',
            });
            if (!persisted.ok) throw daemonResultAppError(persisted);
          }
          await this.tmux.preserveOnExit(session.sessionName, false, context.signal);
        });
        return session;
      },
      async (_context, error) => {
        // The terminal is already committed and controllable. A timeout or
        // transient inspection failure must not destroy an interactive resume.
        let pane;
        try {
          pane = await this.tmux.inspect(session.paneId);
        } catch {
          await this.setStartupPhase(this.state.sessions?.[sessionId] ?? session, 'manual');
          return;
        }
        if (pane && !pane.dead && error.code !== 'AGENT_SESSION_IN_USE') {
          await this.setStartupPhase(this.state.sessions?.[sessionId] ?? session, 'manual');
        } else {
          await this.cleanupStartTransaction(sessionId, session.sessionName, error);
        }
      },
    );
    if (!restored.ok) {
      const retained = this.state.sessions?.[sessionId];
      if (retained?.startupRecovery?.phase === 'manual') return this.startupManualResult(retained);
      const failed = fail(restored.error);
      if (restored.error.code === 'AGENT_SESSION_IN_USE') {
        const ownerSessionId = typeof restored.error.context.ownerSessionId === 'string'
          ? restored.error.context.ownerSessionId
          : undefined;
        const owner = ownerSessionId ? this.state.sessions?.[ownerSessionId] : undefined;
        if (owner) {
          this.pendingStartupConflicts.set(sessionId, { request, ownerSessionId: owner.id });
          return {
            type: 'startup-conflict',
            content: '所选原生 Session 已由现有 LCA Session 连接。',
            request,
            owner,
          };
        }
      }
      return larkStartupError(failed, request);
    }
    const latest = this.state.sessions?.[sessionId];
    if (!latest) return { type: 'error', content: '启动终端已退出，请查看 /sessions。' };
    if (latest.startupRecovery) return this.startupManualResult(latest);
    await this.rememberSessionWorkspace(session.cwd);
    return { type: 'session-created', content: remoteStartSuccess(latest), session: latest };
  }

  private async readResumePicker(session: ManagedSession, signal?: AbortSignal): Promise<ResumePickerView | undefined> {
    const pane = await this.tmux.inspect(session.paneId, signal);
    if (!pane || pane.dead) return undefined;
    const raw = await this.tmux.capture(session.paneId, 120, signal).catch(() => '');
    return parseResumePicker(raw, session.agent);
  }

  private async readStartupScreen(session: ManagedSession, signal?: AbortSignal): Promise<ScreenDetection | undefined> {
    const pane = await this.tmux.inspect(session.paneId, signal);
    if (!pane || pane.dead) return undefined;
    const raw = await this.tmux.capture(session.paneId, 160, signal);
    return getAgentAdapter(session.agent).detectScreen(raw, true, { x: pane.cursorX, y: pane.cursorY });
  }

  private async waitForNewSessionPrompt(session: ManagedSession, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason;
      const screen = await this.readStartupScreen(session, signal);
      if (!screen) throw await this.startupExitedError(session);
      if (newSessionPromptReady(screen)) return true;
      await abortableDelay(100, signal);
    }
    // The process must still be alive before committing a manual startup.
    const pane = await this.tmux.inspect(session.paneId, signal);
    if (!pane || pane.dead) throw await this.startupExitedError(session, pane);
    return false;
  }

  private async handleResumePickerDeliveryFailure(candidate: ManagedSession): Promise<void> {
    const current = this.state.sessions?.[candidate.id];
    if (!current || current.paneId !== candidate.paneId || !current.startupRecovery) return;
    await this.log(`resume picker delivery failed; preserving controllable session: session=${candidate.id} pane=${candidate.paneId}`);
    const manual = await this.setStartupPhase(current, 'manual');
    await this.sendStartupManual(manual);
  }

  private async waitForResumePicker(
    session: ManagedSession,
    previousFingerprint?: string,
    timeoutMs = 2_500,
    signal?: AbortSignal,
  ): Promise<ResumePickerView | undefined> {
    const deadline = Date.now() + timeoutMs;
    let latest: ResumePickerView | undefined;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason;
      latest = await this.readResumePicker(session, signal);
      if (latest && (!previousFingerprint || latest.fingerprint !== previousFingerprint)) return latest;
      await abortableDelay(100, signal);
    }
    return latest;
  }

  private currentManualView(): ManualControlView | undefined {
    const session = this.activeSession();
    if (!session || !this.screen || this.screen.state === 'exited') return undefined;
    return this.manualView(session, this.screen, 'active', undefined, undefined, 'explicit');
  }

  private async submitManualText(
    session: ManagedSession,
    original: ScreenDetection,
    value: string,
    card?: { event: CardActionEvent; action: SignedAction },
  ): Promise<void> {
    const { id, paneId, agent, agentSessionId } = session;
    const startupPhase = session.startupRecovery?.phase;
    const { connectionRevision } = this.state;
    const boundChatId = card?.event.chatId ?? this.state.boundChatId;
    const ownerOpenId = card?.event.operator.openId ?? this.state.ownerOpenId;
    const stillCurrent = () => {
      const active = this.activeSession();
      return !this.closing && active?.id === id && active.paneId === paneId && active.agent === agent
        && (!agentSessionId || active.agentSessionId === agentSessionId)
        && active.startupRecovery?.phase === startupPhase && this.state.connectionRevision === connectionRevision
        && this.state.boundChatId === boundChatId && this.state.ownerOpenId === ownerOpenId
        && (!card || this.gateway?.isCurrentManualCard?.(card.event, card.action) !== false);
    };
    let processId: number | undefined;
    const guard: TextWriteGuard = async (step) => {
      if (!stillCurrent()) throw new ManualSubmitCancelled(step);
      // Never call poll() from the tmux write queue. It can reveal a prompt,
      // flush pending messages and wait for another write on this very queue.
      const pane = await this.tmux.inspect(paneId).catch(() => undefined);
      if (!pane || pane.dead || !stillCurrent() || (step === 'enter' && pane.pid !== processId)) {
        throw new ManualSubmitCancelled(step);
      }
      processId = pane.pid;
      const raw = await this.tmux.capture(paneId, 160).catch(() => undefined);
      if (raw === undefined || !stillCurrent()) throw new ManualSubmitCancelled(step);
      this.updateScreen(getAgentAdapter(agent).detectScreen(raw, true, { x: pane.cursorX, y: pane.cursorY }));
      const current = this.screen;
      // An unrecognized but unchanged manual screen may accept text. Automatic
      // Enter always requires a positively identified destination.
      const unchanged = step === 'paste' && original.fingerprint === current?.fingerprint
        && original.questionId === current.questionId && original.state === current.state
        && !original.interaction && original.state !== 'failed' && original.state !== 'exited';
      if (!current || !stillCurrent() || (!unchanged && !sameInputTarget(original, current))) {
        throw new ManualSubmitCancelled(step, current);
      }
    };
    await this.tmux.sendText(paneId, value, true, guard);
  }

  private async settleManualScreen(): Promise<void> {
    let previousFingerprint: string | undefined;
    const deadline = Date.now() + 900;
    do {
      await new Promise((resolve) => setTimeout(resolve, 120));
      await this.poll();
      const fingerprint = this.screen?.fingerprint;
      if (fingerprint && fingerprint === previousFingerprint) return;
      previousFingerprint = fingerprint;
    } while (Date.now() < deadline);
  }

  private manualView(
    session: ManagedSession,
    screen: ScreenDetection,
    state: ManualControlState = 'active',
    notice?: string,
    lastOperation?: string,
    mode: ManualControlView['mode'] = 'fallback',
  ): ManualControlView {
    return {
      session,
      screen,
      output: screen.asyncQuestion ? screen.evidence.join('\n') : tailScreen(screen.normalized, 40),
      capturedAt: new Date(),
      state,
      notice: notice ?? (session.startupRecovery ? `终端已连接，${startupProgress(session)}。可手动处理提示，或取消创建。` : undefined),
      lastOperation,
      mode,
      needsConnection: this.state.activeSessionId !== session.id,
    };
  }

  private async setStartupPhase(session: ManagedSession, phase: 'picker' | 'manual' | 'identity'): Promise<ManagedSession> {
    const current = this.state.sessions?.[session.id];
    if (!current || current.paneId !== session.paneId || !current.startupRecovery) return current ?? session;
    const updated = { ...current, startupRecovery: { ...current.startupRecovery, phase }, updatedAt: Date.now() };
    this.state = { ...this.state, sessions: { ...this.state.sessions, [session.id]: updated }, updatedAt: Date.now() };
    if (phase !== 'picker') this.pendingResumePickers.delete(session.id);
    await this.persistStartupSession(updated);
    return updated;
  }

  private async persistStartupSession(session: ManagedSession): Promise<void> {
    await this.store.saveState(this.state);
    await this.tmux.writeMetadata(session.sessionName, {
      managed: true, sessionId: session.id, agent: session.agent, cwd: session.cwd,
      agentVersion: session.agentVersion, agentSessionId: session.agentSessionId,
      startupRecovery: session.startupRecovery,
    });
  }

  private async handleInterruptedStartupAction(session: ManagedSession, action: SignedAction): Promise<LarkActionResult> {
    if (action.agent !== session.agent || action.paneId !== session.paneId
      || action.fingerprint !== String(session.updatedAt)) return this.startupManualResult(session);
    if (this.startupOperations.has(session.id)) return { type: 'error', content: 'Session 正在重新启动，请稍候。' };
    if (action.action === 'view-startup' || action.action === 'refresh') return this.startupManualResult(session);
    if (action.action === 'cancel-create') {
      this.startupOperations.add(session.id);
      try {
        await this.tmux.killSession(session.sessionName);
        await this.forgetSessionState(session.id);
        return { type: 'success', content: `已取消创建 ${session.id}。` };
      } finally { this.startupOperations.delete(session.id); }
    }
    if (action.action !== 'retry-create') return this.startupManualResult(session);
    this.startupOperations.add(session.id);
    const connection = { previous: this.activeSession(), revision: this.state.connectionRevision ?? 0 };
    try {
      await this.tmux.killSession(session.sessionName);
      // Keep the saved creation record available for recovery if this attempt fails.
      await this.forgetSessionState(session.id);
      const result = await this.startRemoteSessionCore({ sessionId: session.id, agent: session.agent,
        cwd: session.cwd, resume: session.startupRecovery?.resume }, connection);
      if (!result.ok) {
        await this.log(`startup retry failed: session=${session.id} detail=${remoteError(result.error)}`);
        this.state = { ...this.state, sessions: { ...this.state.sessions,
          [session.id]: this.state.sessions?.[session.id] ?? { ...session, updatedAt: Date.now() } } };
        await this.store.saveState(this.state);
        return this.startupManualResult(this.state.sessions![session.id]!);
      }
      if (result.state === 'picker') return { type: 'resume-picker', content: '请选择要恢复的历史 Session。', session: result.session, picker: result.picker };
      if (result.state === 'manual') return this.startupManualResult(result.session);
      if (result.state === 'conflict') return { type: 'startup-conflict', content: '目标原生 Session 已连接。', request: result.request, owner: result.owner };
      return { type: 'session-created', content: remoteStartSuccess(result.session), session: result.session };
    } catch (error) {
      if (!this.state.sessions?.[session.id]) {
        this.state = { ...this.state, sessions: { ...this.state.sessions, [session.id]: session } };
        await this.store.saveState(this.state);
      }
      await this.log(`startup retry failed: session=${session.id} detail=${errorMessage(error)}`);
      return this.startupManualResult(this.state.sessions![session.id]!);
    } finally {
      this.startupOperations.delete(session.id);
    }
  }

  private async startupManualResult(session: ManagedSession): Promise<LarkActionResult> {
    if (session.startupRecovery?.phase === 'interrupted') {
      const screen = getAgentAdapter(session.agent).detectScreen(session.startupRecovery.terminalOutput ?? '', false);
      return { type: 'manual', content: '进程已退出，创建尚未完成，可重新启动。',
        view: this.manualView(session, screen, 'active', this.state.activeSessionId
          ? `当前连接：${this.state.activeSessionId}。创建记录已保留，可点击重新启动继续。`
          : '当前未连接其他 Session。创建记录已保留，可重新启动或通过 /sessions 选择连接。') };
    }

    const pane = await this.tmux.inspect(session.paneId);
    if (!pane || pane.dead) {
      await this.reconcileSessions();
      return { type: 'error', content: '启动终端已退出，请查看 /sessions。' };
    }
    const raw = await this.tmux.capture(session.paneId, 160);
    const screen = getAgentAdapter(session.agent).detectScreen(raw, true, { x: pane.cursorX, y: pane.cursorY });
    // The form response and watchdog share the same screen-delivery dedup key.
    remember(this.unresolvedNotified, `${session.id}:${session.paneId}:${screen.fingerprint}`, 256);
    return {
      type: 'manual', content: `终端已连接，${startupProgress(session)}，可手动继续。`,
      view: this.manualView(session, screen, 'active', this.state.activeSessionId === session.id
        ? undefined : `${startupProgress(session)}。当前连接在其他 Session，请先点击“连接并继续”再操作。`),
    };
  }

  private async sendStartupManual(session: ManagedSession): Promise<void> {
    const chatId = this.state.boundChatId;
    if (!chatId || !this.gateway) return;
    try {
      const result = await this.startupManualResult(session);
      if (result.type === 'manual') await this.gateway.sendManual(chatId, result.view);
      else await this.gateway.sendText(chatId, result.content);
    } catch (error) {
      await this.log(`resume manual delivery failed: session=${session.id} detail=${errorMessage(error)}`);
      await this.gateway.sendText(chatId,
        `Session「${session.id}」终端已保留，${startupProgress(session)}。请通过 /sessions 连接，再发送 /manual。`,
      ).catch(() => undefined);
    }
  }

  private async refreshStartupRecovery(): Promise<void> {
    if (this.startupRefreshInFlight) return this.startupRefreshInFlight;
    const operation = this.refreshStartupRecoveryCore();
    this.startupRefreshInFlight = operation;
    try { await operation; }
    finally { if (this.startupRefreshInFlight === operation) this.startupRefreshInFlight = undefined; }
  }

  private async refreshStartupRecoveryCore(): Promise<void> {
    for (const candidate of Object.values(this.state.sessions ?? {})) {
      if (!candidate.startupRecovery || candidate.startupRecovery.phase === 'interrupted' || this.startupOperations.has(candidate.id)) continue;
      const pane = await this.tmux.inspect(candidate.paneId);
      if (!pane || pane.dead) continue;
      if (!candidate.startupRecovery.resume) {
        const screen = await this.readStartupScreen(candidate);
        if (!screen || !newSessionPromptReady(screen) || this.state.sessions?.[candidate.id] !== candidate
          || this.startupOperations.has(candidate.id)) continue;
        const agentSessionId = await this.resolvePaneNativeAgentSessionId(candidate);
        if (agentSessionId) {
          await this.handleAgentSessionStarted({
            sessionId: candidate.id, agent: candidate.agent, cwd: candidate.cwd,
            agentSessionId, source: 'startup-prompt',
          });
        } else {
          // New CLI sessions may not allocate a native ID until the first
          // prompt. A recognized empty input prompt is sufficient to proceed.
          await this.completeNewSessionStartup(candidate);
        }
        continue;
      }
      const picker = await this.readResumePicker(candidate);
      if (this.state.sessions?.[candidate.id] !== candidate || this.startupOperations.has(candidate.id)) continue;
      if (picker) {
        const session = candidate.startupRecovery.phase === 'picker'
          ? candidate : await this.setStartupPhase(candidate, 'picker');
        if (!session.startupRecovery || this.state.sessions?.[session.id] !== session) continue;
        this.pendingResumePickers.set(session.id, {
          sessionId: session.id, agent: session.agent, cwd: session.cwd, resume: session.startupRecovery!.resume,
        });
        if (this.state.boundChatId && this.gateway
          && this.deliveredResumePickers.get(session.id) !== picker.fingerprint) {
          this.deliveredResumePickers.set(session.id, picker.fingerprint);
          try {
            await this.gateway.sendResumePicker(this.state.boundChatId, session, picker);
          } catch {
            await this.handleResumePickerDeliveryFailure(session);
          }
        }
      } else if (candidate.startupRecovery.phase === 'picker') {
        const session = await this.setStartupPhase(candidate, 'manual');
        if (this.state.activeSessionId === session.id) await this.sendStartupManual(session);
      }
    }
  }

  private async completeNewSessionStartup(session: ManagedSession): Promise<void> {
    const current = this.state.sessions?.[session.id];
    if (current !== session || !current.startupRecovery || current.startupRecovery.resume) return;
    const updated = { ...current, startupRecovery: undefined, updatedAt: Date.now() };
    this.state = { ...this.state, sessions: { ...this.state.sessions, [session.id]: updated }, updatedAt: Date.now() };
    await this.persistStartupSession(updated);
    await this.tmux.preserveOnExit(session.sessionName, false);
    await this.rememberSessionWorkspace(session.cwd);
    if (!this.startupOperations.has(session.id) && this.state.boundChatId) {
      await this.gateway?.sendText(this.state.boundChatId, remoteStartSuccess(updated))
        .catch((error) => this.log(`startup completion notification failed: ${errorMessage(error)}`));
    }
  }

  private async executeManualCommand(
    chatId: string,
    operation: string,
    execute: (session: ManagedSession, screen: ScreenDetection) => Promise<void>,
  ): Promise<void> {
    const owner = this.state.ownerOpenId;
    await this.withInteractionNotificationsSuppressed(() => this.poll());
    if (this.state.boundChatId !== chatId || this.state.ownerOpenId !== owner) return;
    const session = this.activeSession();
    if (!session || !this.screen || this.screen.state === 'exited') {
      await this.gateway?.sendText(chatId, '当前没有可遥控的 active tmux session。');
      return;
    }
    try {
      await execute(session, this.screen);
      await new Promise((resolve) => setTimeout(resolve, 120));
      await this.poll();
      const output = this.screen ? tailScreen(this.screen.normalized, 60) : '无法读取最新终端画面。';
      await this.gateway?.sendMarkdown(chatId, `**手动操作：${operation}**\n\n\`\`\`text\n${escapeFence(output).slice(-6500)}\n\`\`\``);
    } catch (error) {
      await this.gateway?.sendText(chatId, `手动操作失败：${errorMessage(error)}`);
    }
  }

  private async handleChoiceAction(action: SignedAction, session: ManagedSession | undefined, event: CardActionEvent): Promise<LarkActionResult> {
    if (action.paneId !== session?.paneId || action.agent !== session.agent) return { type: 'error', content: '会话已变化。' };
    if (event.action.formValue) {
      if (action.action !== CHOICE_FORM_SUBMIT_ACTION) return { type: 'error', content: '无法识别该表单操作，请使用最新卡片。' };
      return this.handleToggleFormSubmit(action, session, event.action.formValue);
    }
    const before = this.screen?.interaction;
    if (!before || (before.revision ?? this.screen?.fingerprint) !== action.fingerprint || before.kind !== action.interactionKind) {
      return { type: 'error', content: '终端问题已变化，旧操作未执行。请使用最新卡片或发送 /manual。' };
    }
    const target = this.screen?.actions.find(({ key }) => key === action.action);
    const customAlreadySelected = target?.role === 'custom-input'
      && (target.marker === 'checked' || target.marker === 'selected');
    const opensEditor = target?.role === 'custom-input' && target.editor;
    let result: DaemonResult;
    if (customAlreadySelected) {
      result = { ok: true, value: `继续填写：${target.label}` };
    } else if (opensEditor && before?.interactionId) {
      const navigation = await this.navigateToControl(session.paneId, target.id, before.interactionId);
      if (!navigation.ok) return { type: 'error', content: navigation.error };
      if (opensEditor.openKey) await this.tmux.sendKey(session.paneId, opensEditor.openKey);
      result = { ok: true, value: `继续填写：${target.label}` };
    } else {
      result = await this.submitChoice(action.action, action.fingerprint, action.interactionKind);
    }
    if (!result.ok) return { type: 'error', content: result.error };
    if (before?.semantics?.activation === 'toggle' && target?.role === 'answer') {
      await this.waitForControlMarker(before.interactionId, target.id, target.marker);
      const currentScreen = this.screen;
      const currentTarget = currentScreen?.actions.find(({ id }) => id === target.id);
      if (!currentScreen || !currentTarget || currentScreen.interaction?.interactionId !== before.interactionId || currentTarget.marker === target.marker) {
        return { type: 'error', content: '终端选择状态没有按预期更新，请用 /tail 检查。' };
      }
      return {
        type: 'refresh', content: `${currentTarget.marker === 'checked' || currentTarget.marker === 'selected' ? '已选择' : '已取消'}：${target.label}`,
        screen: currentScreen, paneId: session.paneId, agent: session.agent,
      };
    }
    if (target?.role === 'custom-input' || target?.role === 'chat') {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await this.poll();
      if (!before?.interactionId) return { type: 'error', content: '无法确认当前交互，请用 /tail 检查。' };
      this.pendingInteractionInput = {
        sessionId: session.id,
        interactionId: this.screen?.interaction?.interactionId ?? before.interactionId,
        controlId: target.id,
        role: target.role,
        label: target.label,
        cardMessageId: event.messageId,
        submitOnInput: target.role === 'chat' || before.semantics?.activation === 'submit',
        action,
      };
      return { type: 'awaiting-input', content: '请发送下一条普通消息。', agent: session.agent, label: target.label };
    }
    await this.waitForInteractionChange(before?.interactionId);
    if (this.screen?.interaction
      && this.screen.interaction.interactionId !== before?.interactionId
      && this.screen.interaction.semantics
      && (this.screen.interaction.actionConfidence ?? 0) >= 0.85) {
      return {
        type: 'refresh',
        content: '已进入下一步确认。',
        screen: this.screen,
        paneId: session.paneId,
        agent: session.agent,
      };
    }
    if ((target?.role === 'submit' || before?.semantics?.commit.mode === 'immediate')
      && this.screen?.interaction?.interactionId === before?.interactionId) {
      return { type: 'error', content: '终端仍停留在原问题，未确认提交成功。' };
    }
    await this.flushPending();
    return { type: 'success', content: result.value as string };
  }

  private async handleToggleFormSubmit(
    action: SignedAction,
    session: ManagedSession,
    formValue: Record<string, unknown>,
  ): Promise<LarkActionResult> {
    const initialScreen = this.screen;
    const interaction = initialScreen?.interaction;
    if (!initialScreen || !interaction?.interactionId || interaction.semantics?.activation !== 'toggle'
      || (interaction.revision ?? initialScreen.fingerprint) !== action.fingerprint
      || interaction.kind !== action.interactionKind) {
      return { type: 'error', content: '卡片状态已变化，请使用最新卡片。' };
    }
    const synced = await this.syncToggleFormState(session.paneId, initialScreen, formValue);
    if (!synced.ok) return { type: 'error', content: synced.error };

    if (synced.committed) {
      await this.waitForInteractionChange(interaction.interactionId);
      if (this.screen?.interaction?.interactionId === interaction.interactionId) {
        return { type: 'error', content: '自定义内容已同步，但终端仍停留在原问题。' };
      }
      if (this.screen?.interaction?.semantics && (this.screen.interaction.actionConfidence ?? 0) >= 0.85) {
        return {
          type: 'refresh', content: '答案已提交，已进入下一步确认。', screen: this.screen,
          paneId: session.paneId, agent: session.agent,
        };
      }
      await this.flushPending();
      return { type: 'success', content: `已向 ${getAgentAdapter(session.agent).displayName} 提交答案。` };
    }

    await this.poll();
    const current = this.screen;
    if (!current?.interaction || current.interaction.interactionId !== interaction.interactionId) {
      return { type: 'error', content: '终端问题在提交前已经变化，请使用最新卡片。' };
    }
    const commit = current.interaction.semantics?.commit;
    if (!commit || commit.mode === 'immediate') return { type: 'error', content: '无法确定终端提交方式，请用 /tail 检查。' };
    if (commit.mode === 'key') {
      await this.tmux.sendKey(session.paneId, commit.key);
    } else {
      const submit = current.actions.find(({ id }) => id === commit.controlId);
      if (!submit) return { type: 'error', content: '终端提交按钮已经变化，请使用最新卡片。' };
      const navigation = await this.navigateToControl(session.paneId, submit.id, interaction.interactionId);
      if (!navigation.ok) return { type: 'error', content: navigation.error };
      await this.tmux.sendKey(session.paneId, 'Enter');
    }

    await this.waitForInteractionChange(interaction.interactionId);
    if (this.screen?.interaction?.interactionId === interaction.interactionId) {
      return { type: 'error', content: '终端仍停留在原问题，未确认提交成功。' };
    }
    if (this.screen?.interaction?.semantics && (this.screen.interaction.actionConfidence ?? 0) >= 0.85) {
      return {
        type: 'refresh', content: '答案已提交，已进入下一步确认。', screen: this.screen,
        paneId: session.paneId, agent: session.agent,
      };
    }
    await this.flushPending();
    return { type: 'success', content: `已向 ${getAgentAdapter(session.agent).displayName} 提交答案。` };
  }

  private async withInteractionNotificationsSuppressed<T>(operation: () => Promise<T>): Promise<T> {
    this.interactionNotificationsSuppressed += 1;
    try {
      return await operation();
    } finally {
      this.interactionNotificationsSuppressed -= 1;
    }
  }

  private async key(key: string, fingerprint: string): Promise<DaemonResult> {
    return this.submitChoice(key, fingerprint);
  }

  private async submitChoice(
    choice: string,
    fingerprint: string,
    expectedKind?: 'approval' | 'question' | 'choice',
  ): Promise<DaemonResult> {
    const session = this.activeSession();
    if (!session) return { ok: false, error: 'no active managed session' };
    await this.poll();
    const screen = this.screen;
    const interaction = screen?.interaction;
    const revision = interaction?.revision ?? screen?.fingerprint;
    if (!screen || !interaction?.semantics || !interaction.actionConfidence || interaction.actionConfidence < 0.85
      || revision !== fingerprint || screen.actions.length === 0
      || (expectedKind && interaction.kind !== expectedKind)) {
      return { ok: false, error: 'choice screen changed; refusing stale action' };
    }
    const target = screen.actions.find((action) => action.key === choice);
    if (!target) return { ok: false, error: 'option is not valid for current choice' };
    if (target.shortcut && (target.role === 'custom-input' || target.role === 'chat')) {
      await this.tmux.sendKey(session.paneId, target.shortcut);
    } else {
      const navigation = await this.navigateToControl(session.paneId, target.id, interaction.interactionId);
      if (!navigation.ok) return navigation;
      await this.tmux.sendKey(session.paneId, 'Enter');
    }
    const verb = interaction.kind === 'approval' ? '提交审批选择' : interaction.kind === 'question' ? '提交答案' : '提交选择';
    return { ok: true, value: `已向 ${getAgentAdapter(session.agent).displayName} ${verb}：${target.label}` };
  }

  private async navigateToControl(paneId: string, targetId: string, interactionId?: string): Promise<DaemonResult> {
    for (let step = 0; step < 24; step += 1) {
      const screen = this.screen;
      if (!screen?.interaction || screen.interaction.interactionId !== interactionId) {
        return { ok: false, error: 'interaction changed while navigating; refusing action' };
      }
      const focusedIndex = screen.actions.findIndex(({ focused }) => focused);
      const targetIndex = screen.actions.findIndex(({ id }) => id === targetId);
      if (focusedIndex === -1 || targetIndex === -1) return { ok: false, error: 'cannot determine current or target focus' };
      if (focusedIndex === targetIndex) return { ok: true };
      const direction = targetIndex > focusedIndex ? 'Down' : 'Up';
      await this.tmux.sendKey(paneId, direction);
      const moved = await this.waitForFocusMove(interactionId, focusedIndex);
      if (!moved.ok) return moved;
    }
    return { ok: false, error: 'terminal focus navigation exceeded its safe step limit' };
  }

  private async waitForFocusMove(interactionId: string | undefined, previousIndex: number): Promise<DaemonResult> {
    const deadline = Date.now() + 1_200;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      await this.poll();
      const interaction = this.screen?.interaction;
      if (!interaction || interaction.interactionId !== interactionId) {
        return { ok: false, error: 'interaction changed while navigating; refusing action' };
      }
      const focusedIndex = this.screen?.actions.findIndex(({ focused }) => focused) ?? -1;
      if (focusedIndex !== -1 && focusedIndex !== previousIndex) return { ok: true };
    }
    return { ok: false, error: 'terminal focus did not move before the navigation timeout' };
  }

  private async waitForInteractionChange(interactionId?: string): Promise<void> {
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 75));
      await this.poll();
      const current = this.screen?.interaction;
      if (!current || current.interactionId !== interactionId) return;
    }
  }

  private async waitForControlMarker(interactionId: string | undefined, controlId: string, marker: import('../screen/interaction-types.js').SelectionMarker | undefined): Promise<void> {
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 75));
      await this.poll();
      const current = this.screen?.interaction;
      const control = this.screen?.actions.find(({ id }) => id === controlId);
      if (!current || current.interactionId !== interactionId || control?.marker !== marker) return;
    }
  }

  private async waitForCustomInputValue(interactionId: string, controlId: string, input: string): Promise<void> {
    const expected = input.trim();
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 75));
      await this.poll();
      const control = this.screen?.actions.find(({ id }) => id === controlId);
      if (this.screen?.interaction?.interactionId === interactionId
        && control?.inputValue
        && (control.inputValue === expected || expected.startsWith(control.inputValue))) return;
    }
  }

  private async syncToggleFormState(
    paneId: string,
    initialScreen: ScreenDetection,
    formValue: Record<string, unknown>,
  ): Promise<{ ok: true; committed: boolean } | { ok: false; error: string }> {
    const interactionId = initialScreen.interaction?.interactionId;
    if (!interactionId) return { ok: false, error: '无法确定当前终端问题。' };
    const desiredControls = initialScreen.actions.flatMap((control, index) => {
      if (control.role !== 'answer' && control.role !== 'custom-input') return [];
      const selected = formChecked(formValue[choiceFormFieldName(index)]);
      const rawInput = formValue[inlineInputName(index)];
      const input = control.role === 'custom-input' && typeof rawInput === 'string'
        ? rawInput.trim()
        : undefined;
      return [{ id: control.id, role: control.role, selected, input, editor: control.editor }];
    }).sort((left, right) => Number(left.role === 'custom-input') - Number(right.role === 'custom-input'));
    const emptyCustom = desiredControls.find(({ role, selected, input }) => role === 'custom-input' && selected && !input);
    if (emptyCustom) return { ok: false, error: '已勾选自定义输入，但内容为空。请填写内容后再提交。' };

    const toggleKey = initialScreen.interaction?.semantics?.toggleKey ?? 'Enter';
    for (const desired of desiredControls) {
      await this.poll();
      let control = this.screen?.actions.find(({ id }) => id === desired.id);
      if (!control || this.screen?.interaction?.interactionId !== interactionId) {
        return { ok: false, error: '终端选项已经变化，请使用最新卡片。' };
      }
      const currentlySelected = control.marker === 'checked' || control.marker === 'selected';
      if (currentlySelected !== desired.selected) {
        const navigation = await this.navigateToControl(paneId, control.id, interactionId);
        if (!navigation.ok) return navigation;
        const previousMarker = control.marker;
        await this.tmux.sendKey(paneId, toggleKey);
        await this.waitForControlMarker(interactionId, control.id, previousMarker);
        control = this.screen?.actions.find(({ id }) => id === desired.id);
        const selectedAfterToggle = control?.marker === 'checked' || control?.marker === 'selected';
        if (!control || selectedAfterToggle !== desired.selected) {
          return { ok: false, error: `终端选项“${control?.label ?? desired.id}”没有按预期更新。` };
        }
      }
      if (desired.role !== 'custom-input' || !desired.selected || desired.input === undefined) continue;
      control = this.screen?.actions.find(({ id }) => id === desired.id);
      if (control?.inputValue?.trim() === desired.input) continue;
      const navigation = await this.navigateToControl(paneId, desired.id, interactionId);
      if (!navigation.ok) return navigation;
      if (desired.editor) {
        if (desired.editor.openKey) await this.tmux.sendKey(paneId, desired.editor.openKey);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await this.tmux.sendKey(paneId, 'C-u');
        await this.tmux.sendKey(paneId, 'C-k');
        await this.tmux.sendText(paneId, desired.input, false);
        await this.tmux.sendKey(paneId, desired.editor.submitKey);
        return { ok: true, committed: desired.editor.commitsInteraction };
      }
      await this.tmux.sendKey(paneId, 'C-u');
      await this.tmux.sendKey(paneId, 'C-k');
      await this.tmux.sendText(paneId, desired.input, false);
      await this.waitForCustomInputValue(interactionId, desired.id, desired.input);
      control = this.screen?.actions.find(({ id }) => id === desired.id);
      if (!control?.inputValue || !(desired.input === control.inputValue || desired.input.startsWith(control.inputValue))) {
        return { ok: false, error: '自定义内容没有完整同步到终端，请重试。' };
      }
    }
    return { ok: true, committed: false };
  }

  private async stopSession(sessionId = this.state.activeSessionId, signal?: AbortSignal): Promise<DaemonResult> {
    if (!sessionId) {
      return fail(new AppError('SESSION_NOT_FOUND', 'no active managed session', { sessionId: 'default' }));
    }
    const session = this.state.sessions?.[sessionId];
    if (!session) {
      return fail(new AppError('SESSION_NOT_FOUND', `unknown session: ${sessionId}`, { sessionId }));
    }
    await this.tmux.killSession(session.sessionName, signal);
    await this.forgetSessionState(sessionId);
    return { ok: true };
  }

  private async forgetSessionState(sessionId: string): Promise<void> {
    const sessions = { ...this.state.sessions };
    delete sessions[sessionId];
    this.pendingResumePickers.delete(sessionId);
    this.deliveredResumePickers?.delete(sessionId);
    this.pendingStartupConflicts.delete(sessionId);
    for (const [pendingId, conflict] of this.pendingStartupConflicts) {
      if (conflict.ownerSessionId === sessionId) this.pendingStartupConflicts.delete(pendingId);
    }
    const wasActive = this.state.activeSessionId === sessionId;
    const removed = this.state.sessions?.[sessionId];
    const activeSessionId = wasActive
      ? removed?.startupRecovery
        ? startupRollbackTarget(this.state, removed, sessions)
        : Object.values(sessions).find((session) => session.startupRecovery?.phase !== 'interrupted')?.id
      : this.state.activeSessionId;
    this.state = {
      ...this.state,
      sessions,
      activeSessionId,
      updatedAt: Date.now(),
    };
    if (wasActive) {
      this.setPendingQuestion(undefined);
      this.screen = undefined;
      this.previousScreen = undefined;
      this.completedEvents.clear();
      this.clearPendingCompletion();
      this.pendingMessages.length = 0;
      this.pendingInteractionInput = undefined;
      this.unresolvedCandidate = undefined;
      this.unresolvedNotified.clear();
    }
    await this.store.saveState(this.state);
    if (wasActive && removed?.startupRecovery) await this.notifyStartupRollback(activeSessionId);
  }

  private async notifyStartupRollback(target?: string): Promise<void> {
    const chatId = this.state.boundChatId;
    if (!chatId || !this.gateway) return;
    const session = target ? this.state.sessions?.[target] : undefined;
    const pane = session ? await this.tmux.inspect(session.paneId).catch(() => undefined) : undefined;
    if (session && pane && !pane.dead) {
      const raw = await this.tmux.capture(session.paneId, 160).catch(() => '');
      if (this.state.activeSessionId !== target) return;
      this.updateScreen(getAgentAdapter(session.agent).detectScreen(raw, true, { x: pane.cursorX, y: pane.cursorY }));
      await this.gateway.sendText(chatId, `新 Session 未完成创建，已恢复连接到「${session.id}」。`)
        .catch((error) => this.log(`resume rollback notification failed: ${errorMessage(error)}`));
    } else {
      if (this.state.activeSessionId !== target) return;
      this.state = { ...this.state, activeSessionId: undefined, updatedAt: Date.now() };
      await this.store.saveState(this.state);
      await this.gateway.sendText(chatId, '新 Session 未完成创建，原 Session 已不可用，请重新选择连接。').catch(() => undefined);
      await this.gateway.sendSessionPicker(chatId, Object.values(this.state.sessions ?? {}), undefined).catch(() => undefined);
    }
  }

  private async clearSessionExitEvent(sessionId: string, before: number): Promise<void> {
    const event = this.state.recentSessionExits?.[sessionId];
    if (!event || event.occurredAt >= before) return;
    const recentSessionExits = { ...this.state.recentSessionExits };
    delete recentSessionExits[sessionId];
    this.state = { ...this.state, recentSessionExits, updatedAt: Date.now() };
    await this.store.saveState(this.state);
  }

  private async rememberSessionExitEvent(event: SessionExitEvent): Promise<void> {
    const cutoff = Date.now() - 24 * 60 * 60 * 1_000;
    const recentSessionExits = Object.fromEntries(Object.entries(this.state.recentSessionExits ?? {})
      .filter(([, value]) => value.occurredAt >= cutoff));
    recentSessionExits[event.sessionId] = event;
    const retained = Object.entries(recentSessionExits)
      .sort(([, left], [, right]) => right.occurredAt - left.occurredAt)
      .slice(0, 20);
    this.state = {
      ...this.state,
      recentSessionExits: Object.fromEntries(retained),
      updatedAt: Date.now(),
    };
    await this.store.saveState(this.state);
  }

  private async resetOwner(): Promise<DaemonResult> {
    this.setPendingQuestion(undefined);
    this.pendingMessages.length = 0;
    this.pendingInteractionInput = undefined;
    this.unresolvedCandidate = undefined;
    this.unresolvedNotified.clear();
    this.state = {
      ...this.state,
      ownerOpenId: undefined,
      boundChatId: undefined,
      autoBindDisabled: true,
      updatedAt: Date.now(),
    };
    await this.store.saveState(this.state);
    return { ok: true };
  }

  private async rotateBindCode(): Promise<DaemonResult> {
    if (Object.keys(this.state.sessions ?? {}).length === 0) return { ok: false, error: 'no managed coding-agent session is running' };
    const bindCode = createBindCode();
    this.setPendingQuestion(undefined);
    this.state = {
      ...this.state,
      boundChatId: undefined,
      autoBindDisabled: true,
      bindCodeHash: hashBindCode(bindCode),
      bindCodeExpiresAt: Date.now() + 10 * 60_000,
      updatedAt: Date.now(),
    };
    await this.store.saveState(this.state);
    return { ok: true, value: { bindCode, expiresInSeconds: 600 } };
  }

  private schedulePoll(): void {
    if (this.closing) return;
    this.timer = setTimeout(() => {
      void this.runScheduledPoll();
    }, this.config.pollIntervalMs);
  }

  private async runScheduledPoll(): Promise<void> {
    const operation = this.poll().catch(async (error) => {
      if (!this.closing) await this.log(`poll failed: ${errorMessage(error)}`);
    });
    this.pollInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.pollInFlight === operation) this.pollInFlight = undefined;
      if (!this.closing) this.schedulePoll();
    }
  }

  private async poll(): Promise<void> {
    const session = this.activeSession();
    const paneId = session?.paneId;
    if (!paneId) {
      await this.reconcileSessions();
      await this.refreshStartupRecovery();
      await this.refreshNativeAgentSessionClaimsThrottled();
      return;
    }
    const pane = await this.tmux.inspect(paneId);
    if (this.activeSession()?.paneId !== paneId) return;
    const adapter = getAgentAdapter(session.agent);
    if (!pane || pane.dead) {
      this.updateScreen(adapter.detectScreen('', false));
      await this.notifyTransition();
      await this.maybeNotifyUnresolved();
      await this.maybeNotifyCompletion();
      await this.reconcileSessions();
      return;
    }
    const raw = await this.tmux.capture(paneId, 160);
    if (this.activeSession()?.paneId !== paneId) return;
    this.updateScreen(adapter.detectScreen(raw, true, { x: pane.cursorX, y: pane.cursorY }));
    await this.maybeRevealAsyncQuestion(session);
    if (this.activeSession()?.paneId !== paneId) return;
    await this.notifyTransition();
    await this.maybeNotifyUnresolved();
    await this.maybeNotifyCompletion();
    await this.flushPending();
    await this.reconcileSessions();
    await this.refreshStartupRecovery();
    await this.refreshNativeAgentSessionClaimsThrottled();
  }

  private async maybeRevealAsyncQuestion(session: ManagedSession): Promise<void> {
    const question = this.pendingQuestion;
    const editor = this.screen?.asyncQuestion;
    if (!question || editor?.mode !== 'collapsed' || question.revealAttempted || question.delivered
      || this.interactionNotificationsSuppressed > 0 || !this.gateway || !this.state.boundChatId
      || session.startupRecovery || this.pendingResumePickers?.has(session.id)) return;
    question.revealAttempted = true;
    try {
      await this.tmux.sendKey(session.paneId, editor.key);
      // Capture the editor in the same poll. A folded queue still gets the
      // retry button, but a withdrawn question must not be sent from history.
      await new Promise((resolve) => setTimeout(resolve, 120));
      const raw = await this.tmux.capture(session.paneId, 160);
      if (this.pendingQuestion !== question || this.activeSession()?.paneId !== session.paneId) return;
      const updated = getAgentAdapter(session.agent).detectScreen(raw, true);
      this.updateScreen(updated);
    } catch (error) {
      await this.log(`async question reveal failed: session=${session.id} pane=${session.paneId} error=${errorMessage(error)}`);
    }
  }

  private async notifyTransition(): Promise<void> {
    const current = this.screen;
    const previous = this.previousScreen;
    this.previousScreen = current;
    const session = this.activeSession();
    const chatId = this.state.boundChatId;
    if (!current || !session || !this.gateway || !chatId) return;
    const agentName = getAgentAdapter(session.agent).displayName;
    if (previous?.state === current.state && previous.fingerprint === current.fingerprint
      && selectionSnapshot(previous) === selectionSnapshot(current)) return;
    if (this.interactionNotificationsSuppressed > 0 && current.interaction) return;
    try {
      if (safeStructuredInteraction(current)) {
        await this.gateway.sendChoice(chatId, session.paneId, current, session.agent);
        if (this.pendingQuestion && this.pendingQuestion.id === current.questionId) this.pendingQuestion.delivered = true;
      } else if (current.state === 'failed' && previous?.state !== 'failed') {
        await this.gateway.sendText(chatId, `${agentName} 检测到失败状态，请用 /tail 查看。`);
      } else if (current.state === 'exited' && previous?.state !== 'exited' && !session.startupRecovery) {
        await this.gateway.sendText(chatId, `${agentName}/tmux pane 已退出。`);
      }
    } catch (error) {
      await this.log(`notification failed: ${errorMessage(error)}`);
      if (!current.questionId || this.pendingQuestion?.id !== current.questionId
        || this.state.boundChatId !== chatId || this.activeSession()?.paneId !== session.paneId) return;
      await this.gateway.sendManual(chatId, this.manualView(session, current, 'active',
        '选项卡发送失败，可在此选择或输入答案。', undefined, 'explicit'))
        .catch(() => this.gateway?.sendText(chatId, '当前有待答问题，请发送 /manual 查看。'))
        .catch((sendError) => this.log(`question fallback failed: ${errorMessage(sendError)}`));
    }
  }

  private async maybeNotifyUnresolved(): Promise<void> {
    const screen = this.screen;
    const session = this.activeSession();
    const chatId = this.state.boundChatId;
    if (this.interactionNotificationsSuppressed > 0 || !screen || !session || !this.gateway || !chatId
      || session.startupRecovery
      || this.pendingResumePickers?.has(session.id)
      || screen.autoManual === false
      || (screen.state !== 'input' && screen.state !== 'unknown') || safeStructuredInteraction(screen)) {
      this.unresolvedCandidate = undefined;
      return;
    }
    const question = screen.asyncQuestion ? this.pendingQuestion : undefined;
    const key = `${session.id}:${session.paneId}:${screen.fingerprint}`;
    if (question) {
      this.unresolvedCandidate = undefined;
      if (question.delivered || question.notifying || (question.retryAt ?? 0) > Date.now()) return;
      question.notifying = true;
    } else {
      if (this.unresolvedCandidate?.key !== key) {
        this.unresolvedCandidate = { key, since: Date.now() };
        return;
      }
      // Rate-limit unidentified screens only. A new pending question must
      // reach the user even if a fallback card was just sent for this pane.
      const now = Date.now();
      if (now - this.unresolvedCandidate.since < 3_000 || this.unresolvedNotified.has(key)) return;
      const cooldownKey = `${session.id}:${session.paneId}`;
      const lastSentAt = this.unresolvedLastSentAt ??= new Map<string, number>();
      const previous = lastSentAt.get(cooldownKey);
      if (previous !== undefined && now - previous < 60_000) return;
      lastSentAt.set(cooldownKey, now);
      if (lastSentAt.size > 256) {
        const oldest = lastSentAt.keys().next().value;
        if (oldest !== undefined) lastSentAt.delete(oldest);
      }
      remember(this.unresolvedNotified, key, 256);
    }
    try {
      await this.gateway.sendManual(
        chatId,
        this.manualView(session, screen, 'active', question
          ? '任务可继续执行。原题仍在时可稍后回答，或发送 /manual 重新打开遥控卡。'
          : '当前终端交互无法安全识别，已自动进入手动遥控兜底。'),
      );
      if (question) question.delivered = true;
      await this.log(
        `manual fallback sent: session=${session.id} agent=${session.agent} pane=${session.paneId} state=${screen.state} fingerprint=${screen.fingerprint}`,
      );
    } catch (error) {
      await this.log(`manual fallback card failed: ${errorMessage(error)}`);
      if (this.state.boundChatId !== chatId || this.activeSession()?.paneId !== session.paneId
        || (question && question !== this.pendingQuestion)) return;
      if (question) {
        const firstFailure = !question.retryAt;
        question.retryAt = Date.now() + 10_000;
        if (!firstFailure) return;
      }
      await this.gateway.sendText(
        chatId,
        question ? '当前有待答问题，遥控卡发送失败。请发送 /manual 重试。'
          : '当前终端交互无法安全识别，且手动遥控卡发送失败。可使用 /tail 120、/key、/type 或 /submit 处理。',
      ).catch((sendError) => this.log(`manual fallback text failed: ${errorMessage(sendError)}`));
    } finally {
      if (question) question.notifying = false;
    }
  }

  private async handleTurnComplete(candidate: TurnCompleteCandidate): Promise<DaemonResult> {
    if (!validTurnCompleteCandidate(candidate)) return { ok: false, error: 'invalid turn-complete candidate' };
    const completingSession = this.state.sessions?.[candidate.sessionId];
    if (completingSession) {
      const claimed = await this.handleAgentSessionStarted({
        sessionId: candidate.sessionId,
        agent: completingSession.agent,
        agentSessionId: candidate.agentSessionId,
        cwd: candidate.cwd,
        source: 'Stop',
      });
      if (!claimed.ok) return claimed;
    }
    const eventKey = `${candidate.agentSessionId}:${candidate.eventId}`;
    if (this.completedEvents.has(eventKey)) return { ok: true };
    remember(this.completedEvents, eventKey, 256);
    if (candidate.sessionId !== this.state.activeSessionId) return { ok: true };
    if (!this.activeSession() || !this.state.boundChatId || !this.gateway) return { ok: true };
    this.pendingCompletion = candidate;
    this.pendingCompletionAt = Date.now();
    return { ok: true };
  }

  private async handleAgentSessionStarted(candidate: AgentSessionStartedCandidate): Promise<DaemonResult> {
    if (!validSessionStartCandidate(candidate)) return { ok: false, error: 'invalid agent-session candidate' };
    const session = this.state.sessions?.[candidate.sessionId];
    if (session && session.agent !== candidate.agent) {
      return { ok: false, error: 'agent-session candidate does not match managed session' };
    }
    if (!session) {
      this.pendingAgentSessionClaims.set(candidate.sessionId, candidate);
      await this.log(
        `agent session hook candidate awaiting managed session: session=${candidate.sessionId} agent=${candidate.agent} agentSession=${candidate.agentSessionId}`,
      );
      return { ok: true };
    }
    if (session.startupRecovery?.phase === 'interrupted') return { ok: true };
    if (session.startupRecovery?.phase === 'picker'
      || (session.startupRecovery?.phase === 'manual' && await this.readResumePicker(session))) {
      this.pendingAgentSessionClaims.set(candidate.sessionId, candidate);
      return { ok: true };
    }
    if (session.startupRecovery && !session.startupRecovery.resume) {
      const screen = await this.readStartupScreen(session);
      if (!screen || !newSessionPromptReady(screen)) {
        this.pendingAgentSessionClaims.set(candidate.sessionId, candidate);
        return { ok: true };
      }
    }
    if (session.agentSessionId) {
      this.pendingAgentSessionClaims.delete(session.id);
      if (session.agentSessionId !== candidate.agentSessionId) {
        await this.log(
          `ignored agent session hook candidate: session=${session.id} agent=${session.agent} hookSession=${candidate.agentSessionId} confirmedSession=${session.agentSessionId}`,
        );
      }
      return { ok: true };
    }

    // Hook payloads are only candidates. A resumed agent can report an old
    // native ID during its early hook lifecycle, so never bind or reject a
    // session until the ID is corroborated by the current tmux pane PID.
    this.pendingAgentSessionClaims.set(candidate.sessionId, candidate);
    const agentSessionId = await this.resolvePaneNativeAgentSessionId(session);
    if (!agentSessionId) return { ok: true };
    if (agentSessionId !== candidate.agentSessionId) {
      await this.log(
        `ignored stale agent session hook candidate: session=${session.id} agent=${session.agent} hookSession=${candidate.agentSessionId} pidSession=${agentSessionId}`,
      );
    }
    const confirmed = { ...candidate, agentSessionId, source: 'pid-confirmed' };
    const owner = this.findAgentSessionOwner(session.agent, agentSessionId, session.id);
    if (owner) {
      await this.log(
        `confirmed agent session conflict: session=${session.id} agent=${session.agent} agentSession=${agentSessionId} owner=${owner.id}`,
      );
      await this.rejectDuplicateAgentSession(confirmed, owner);
      return fail(agentSessionInUse(session.id, owner.id, agentSessionId));
    }

    return this.persistConfirmedAgentSessionClaim(session, confirmed);
  }

  private async resolvePaneNativeAgentSessionId(session: ManagedSession): Promise<string | undefined> {
    let pane;
    try {
      pane = await this.tmux.inspect(session.paneId);
    } catch (error) {
      void this.log(`failed to inspect pane for native session: session=${session.id} error=${errorMessage(error)}`);
      return undefined;
    }
    if (!pane || pane.dead) return undefined;
    return resolveNativeAgentSessionId(session.agent, pane.pid).catch((error) => {
      void this.log(`failed to resolve native agent session for ${session.id}: ${errorMessage(error)}`);
      return undefined;
    });
  }

  private async persistConfirmedAgentSessionClaim(
    session: ManagedSession,
    candidate: AgentSessionStartedCandidate,
  ): Promise<DaemonResult> {
    const current = this.state.sessions?.[session.id];
    if (!current || current.paneId !== session.paneId || current.agentSessionId) return { ok: true };
    session = current;
    const recovering = Boolean(session.startupRecovery);
    const updated = { ...session, agentSessionId: candidate.agentSessionId, startupRecovery: undefined, updatedAt: Date.now() };
    this.state = {
      ...this.state,
      sessions: { ...this.state.sessions, [session.id]: updated },
      updatedAt: Date.now(),
    };
    this.pendingAgentSessionClaims.delete(session.id);
    this.pendingResumePickers.delete(session.id);
    this.deliveredResumePickers?.delete(session.id);
    await this.store.saveState(this.state);
    await this.tmux.writeMetadata(session.sessionName, {
      managed: true,
      sessionId: session.id,
      agent: session.agent,
      cwd: session.cwd,
      agentVersion: session.agentVersion,
      agentSessionId: candidate.agentSessionId,
      startupRecovery: undefined,
    }).catch((error) => this.log(`failed to persist agent session claim for ${session.id}: ${errorMessage(error)}`));
    await this.log(
      `agent session claimed: session=${session.id} agent=${session.agent} agentSession=${candidate.agentSessionId}`,
    );
    if (recovering) {
      await this.tmux.preserveOnExit(session.sessionName, false).catch((error) => this.log(`resume preservation cleanup failed: ${errorMessage(error)}`));
      await this.rememberSessionWorkspace(session.cwd);
      if (!this.startupOperations.has(session.id) && this.state.boundChatId) {
        await this.gateway?.sendText(this.state.boundChatId, remoteStartSuccess(updated))
          .catch((error) => this.log(`resume completion notification failed: ${errorMessage(error)}`));
      }
    }
    return { ok: true };
  }

  private async refreshNativeAgentSessionClaimsThrottled(): Promise<void> {
    const now = Date.now();
    if (now - this.nativeClaimRefreshAt < 15_000) return;
    this.nativeClaimRefreshAt = now;
    await this.refreshNativeAgentSessionClaims();
  }

  private async refreshNativeAgentSessionClaims(): Promise<void> {
    for (const session of Object.values(this.state.sessions ?? {})) {
      if (session.agentSessionId) continue;
      if (session.startupRecovery?.phase === 'picker' || session.startupRecovery?.phase === 'interrupted' || this.startupOperations?.has(session.id)) continue;
      const agentSessionId = await this.resolvePaneNativeAgentSessionId(session);
      if (!agentSessionId) continue;
      await this.handleAgentSessionStarted({
        sessionId: session.id,
        agent: session.agent,
        agentSessionId,
        cwd: session.cwd,
        source: 'runtime-discovery',
      });
    }
  }

  private async waitForInitialAgentSessionClaim(
    session: ManagedSession,
    panePid: number,
    signal?: AbortSignal,
  ): Promise<DaemonResult> {
    const deadline = Date.now() + 3_500;
    while (Date.now() < deadline) {
      if (session.agentSessionId) return { ok: true };
      const committedClaim = this.state.sessions?.[session.id]?.agentSessionId;
      if (committedClaim) {
        session.agentSessionId = committedClaim;
        return { ok: true };
      }
      if (signal?.aborted) throw signal.reason;
      const pane = await this.tmux.inspect(session.paneId, signal);
      if (signal?.aborted) throw signal.reason;
      if (!pane || pane.dead) return fail(await this.startupExitedError(session, pane));
      const agentSessionId = await resolveNativeAgentSessionId(
        session.agent,
        panePid,
        undefined,
        signal,
      ).catch(() => undefined);
      if (agentSessionId) {
        return this.claimStartingAgentSession(session, {
          sessionId: session.id,
          agent: session.agent,
          agentSessionId,
          cwd: session.cwd,
          source: 'startup-discovery',
        });
      }
      await abortableDelay(100, signal);
    }
    const pane = await this.tmux.inspect(session.paneId, signal);
    if (signal?.aborted) throw signal.reason;
    if (!pane || pane.dead) return fail(await this.startupExitedError(session, pane));
    const committedClaim = this.state.sessions?.[session.id]?.agentSessionId;
    if (committedClaim) {
      session.agentSessionId = committedClaim;
      return { ok: true };
    }
    if (session.agentSessionId) return { ok: true };
    return fail(new AppError(
      'AGENT_IDENTITY_TIMEOUT',
      `unable to identify resumed native session: ${session.id}`,
      { sessionId: session.id, agent: session.agent },
    ));
  }

  private claimStartingAgentSession(
    session: ManagedSession,
    candidate: AgentSessionStartedCandidate,
  ): DaemonResult {
    if (candidate.agent !== session.agent) {
      return fail(new AppError('START_FAILED', 'agent-session candidate does not match starting session', {
        sessionId: session.id,
        agent: session.agent,
      }));
    }
    const owner = this.findAgentSessionOwner(candidate.agent, candidate.agentSessionId, session.id);
    if (owner) {
      this.pendingAgentSessionClaims.delete(session.id);
      return fail(agentSessionInUse(session.id, owner.id, candidate.agentSessionId));
    }
    session.agentSessionId = candidate.agentSessionId;
    session.updatedAt = Date.now();
    this.pendingAgentSessionClaims.delete(session.id);
    return { ok: true };
  }

  private async startupExitedError(session: ManagedSession, pane?: { exitStatus?: number }): Promise<AppError> {
    const terminalTail = await this.tmux.capture(session.paneId, 40)
      .then((output) => tailScreen(output, 40).slice(-3_000))
      .catch(() => '');
    return new AppError(
      'AGENT_EXITED_DURING_STARTUP',
      `agent exited during startup: ${session.id}`,
      {
        sessionId: session.id,
        agent: session.agent,
        terminalExcerpt: startupTerminalExcerpt(terminalTail),
        exitStatus: pane?.exitStatus,
      },
    );
  }

  private async waitForStartupStability(
    session: ManagedSession,
    durationMs: number,
    signal?: AbortSignal,
  ): Promise<DaemonResult> {
    const deadline = Date.now() + durationMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason;
      const pane = await this.tmux.inspect(session.paneId, signal);
      if (signal?.aborted) throw signal.reason;
      if (!pane || pane.dead) return fail(await this.startupExitedError(session, pane));
      await abortableDelay(80, signal);
    }
    return { ok: true };
  }

  private findAgentSessionOwner(
    agent: AgentId,
    agentSessionId: string,
    excludeSessionId: string,
  ): Pick<ManagedSession, 'id'> | undefined {
    const persisted = Object.values(this.state.sessions ?? {}).find((candidate) => (
      candidate.id !== excludeSessionId
      && candidate.agent === agent
      && candidate.agentSessionId === agentSessionId
    ));
    if (persisted) return persisted;
    const pending = [...this.pendingAgentSessionClaims.values()].find((candidate) => (
      candidate.sessionId !== excludeSessionId
      && candidate.agent === agent
      && candidate.agentSessionId === agentSessionId
    ));
    return pending ? { id: pending.sessionId } : undefined;
  }

  private async rejectDuplicateAgentSession(
    candidate: AgentSessionStartedCandidate,
    owner: Pick<ManagedSession, 'id'>,
  ): Promise<void> {
    await this.rememberSessionExitEvent({
      sessionId: candidate.sessionId,
      agent: candidate.agent,
      reason: 'agent-session-conflict',
      agentSessionId: candidate.agentSessionId,
      ownerSessionId: owner.id,
      occurredAt: Date.now(),
    });
    const duplicate = this.state.sessions?.[candidate.sessionId];
    if (duplicate) await this.stopSession(duplicate.id).catch((error) => this.log(
      `failed to stop duplicate agent session ${duplicate.id}: ${errorMessage(error)}`,
    ));
    else {
      const sessionName = `${this.sessionName}-${candidate.sessionId}`;
      if (await this.tmux.hasSession(sessionName)) await this.tmux.killSession(sessionName).catch(() => undefined);
    }
    this.pendingAgentSessionClaims.delete(candidate.sessionId);
    if (this.state.boundChatId) {
      await this.gateway?.sendText(
        this.state.boundChatId,
        `${candidate.agent} 原生 session「${candidate.agentSessionId}」已由 LCA session「${owner.id}」连接；已停止重复创建的「${candidate.sessionId}」。请用 /sessions 连接「${owner.id}」。`,
      ).catch((error) => this.log(`agent session conflict notification failed: ${errorMessage(error)}`));
    }
  }

  private setPendingQuestion(next: PendingQuestion | undefined): void {
    const previous = this.pendingQuestion;
    if (previous === next) return;
    this.pendingQuestion = next;
    if (previous && (previous.chatId !== next?.chatId || previous.sessionId !== next?.sessionId)) {
      this.gateway?.syncManualQuestion?.(previous.chatId, previous.sessionId, undefined);
    }
    if (next) this.gateway?.syncManualQuestion?.(next.chatId, next.sessionId, next.id);
  }

  private updateScreen(next: ScreenDetection): void {
    this.setPendingQuestion(trackPendingQuestion(this.pendingQuestion, this.state.boundChatId, this.activeSession(), next));
    if (this.pendingQuestion) next = { ...next, questionId: this.pendingQuestion.id };
    if (this.screen?.fingerprint !== next.fingerprint || this.screen.state !== next.state) {
      this.outputStableSince = Date.now();
    }
    this.screen = next;
  }

  private async maybeNotifyCompletion(): Promise<void> {
    const candidate = this.pendingCompletion;
    const session = this.activeSession();
    if (!candidate || !session || !this.state.boundChatId || !this.gateway) return;
    if (this.screen?.state === 'approval' || this.screen?.state === 'input'
      || this.screen?.state === 'failed' || this.screen?.state === 'exited') {
      this.clearPendingCompletion();
      return;
    }
    // The Stop hook is the authoritative turn-complete signal. A screen that
    // is still unknown after the quiet period should not swallow the final
    // answer; send it with a /manual hint instead of falling back to a manual
    // control card.
    if (this.screen?.state !== 'idle' && this.screen?.state !== 'unknown') return;
    if (Date.now() - this.pendingCompletionAt < this.completionQuietMs) return;

    // Clear before sending so a slow Lark request cannot duplicate the notification.
    this.clearPendingCompletion();
    this.unresolvedCandidate = undefined;
    const adapter = getAgentAdapter(session.agent);
    const output = candidate.lastAssistantMessage.trim();
    if (!output) return;
    const hint = this.screen?.state === 'unknown'
      ? '\n\n_当前终端画面未识别，可发送 /manual 继续操作。_'
      : '';
    await this.gateway.sendMarkdown(
      this.state.boundChatId,
      `**${adapter.displayName} 等待用户输入**\n\n${output}${hint}`,
    ).catch((error) => this.log(`completion notification failed: ${errorMessage(error)}`));
  }

  private clearPendingCompletion(): void {
    this.pendingCompletion = undefined;
    this.pendingCompletionAt = 0;
  }

  private async flushPending(): Promise<void> {
    const session = this.activeSession();
    if (!session || this.shouldQueueMessage()) return;
    while (this.pendingMessages.length > 0 && !this.shouldQueueMessage()) {
      const message = this.pendingMessages[0];
      if (!message) {
        this.pendingMessages.shift();
        continue;
      }
      this.clearPendingCompletion();
      await this.tmux.sendText(session.paneId, message);
      this.pendingMessages.shift();
    }
    if (this.pendingMessages.length === 0 && this.state.boundChatId) {
      // Intentionally no per-message acknowledgement; transition notifications remain concise.
    }
  }

  private activeSession(): ManagedSession | undefined {
    return this.state.activeSessionId ? this.state.sessions?.[this.state.activeSessionId] : undefined;
  }

  private async reconcileSessionsForListing(): Promise<ManagedSession[]> {
    const now = Date.now();
    const last = this.lastSessionDiscoverAt ?? 0;
    const discover = now - last >= 10_000;
    if (discover) this.lastSessionDiscoverAt = now;
    return this.reconcileSessions(discover);
  }

  private async reconcileSessions(discover = false, signal?: AbortSignal): Promise<ManagedSession[]> {
    const input = this.state;
    const previousActive = this.state.activeSessionId;
    const result = await this.reconciler.reconcile(input, discover, signal);
    // Inspection can overlap a user switch, claim, or creation. A later poll
    // can retry reconciliation; applying this stale snapshot would undo it.
    if (this.state !== input) return Object.values(this.state.sessions ?? {});
    if (!result.changed) return result.liveSessions;
    const activeChanged = result.state.activeSessionId !== previousActive;
    const previousScreenState = this.previousScreen?.state;
    // Commit before logging/notifying: either can yield to an explicit switch.
    this.state = result.state;
    await this.store.saveState(this.state);
    if (activeChanged) {
      this.setPendingQuestion(undefined);
      this.screen = undefined;
      this.previousScreen = undefined;
      this.completedEvents.clear();
      this.clearPendingCompletion();
      this.pendingMessages.length = 0;
      this.pendingInteractionInput = undefined;
      this.unresolvedCandidate = undefined;
      this.unresolvedNotified.clear();
    }
    if (result.removedActive) {
      await this.log(
        `session removed: session=${result.removedActive.id} agent=${result.removedActive.agent} pane=${result.removedActive.paneId} wasActive=true nextActive=${result.state.activeSessionId ?? '-'}`,
      );
    }
    if (activeChanged && result.removedActive && !result.removedActive.startupRecovery
      && previousScreenState !== 'exited' && this.state.boundChatId) {
      await this.gateway?.sendText(
        this.state.boundChatId,
        `${getAgentAdapter(result.removedActive.agent).displayName}/tmux pane 已退出。`,
      ).catch((error) => this.log(`exit notification failed: ${errorMessage(error)}`));
    }
    for (const removed of result.removedSessions) {
      const interrupted = this.state.sessions?.[removed.session.id];
      if (interrupted?.startupRecovery?.phase === 'interrupted' && this.interactionNotificationsSuppressed === 0) await this.sendStartupManual(interrupted);
      const exitStatus = removed.pane?.exitStatus;
      if (exitStatus === undefined || exitStatus === 0) continue;
      const terminalExcerpt = startupTerminalExcerpt(tailScreen(removed.terminalOutput ?? '', 80).slice(-3_000));
      await this.rememberSessionExitEvent({
        sessionId: removed.session.id,
        agent: removed.session.agent,
        reason: 'agent-exited',
        exitStatus,
        terminalExcerpt: terminalExcerpt || undefined,
        occurredAt: Date.now(),
      });
      await this.log(
        `agent exited: session=${removed.session.id} agent=${removed.session.agent} exit=${exitStatus}`,
      );
    }
    for (const sessionId of this.pendingResumePickers.keys()) {
      if (!this.state.sessions?.[sessionId]) this.pendingResumePickers.delete(sessionId);
    }
    for (const sessionId of this.deliveredResumePickers.keys()) {
      if (!this.state.sessions?.[sessionId]) this.deliveredResumePickers.delete(sessionId);
    }
    for (const [sessionId, conflict] of this.pendingStartupConflicts) {
      if (!this.state.sessions?.[conflict.ownerSessionId]) this.pendingStartupConflicts.delete(sessionId);
    }
    await this.store.saveState(this.state);
    if (activeChanged && result.removedActive?.startupRecovery
      && this.state.sessions?.[result.removedActive.id]?.startupRecovery?.phase !== 'interrupted'
      && this.state.connectionRevision === input.connectionRevision) {
      await this.notifyStartupRollback(result.state.activeSessionId);
    }
    return result.liveSessions;
  }

  private async useSession(sessionId: string, temporary = false, expectedRevision?: number): Promise<DaemonResult> {
    let session = this.state.sessions?.[sessionId];
    if (!session) return fail(new AppError('SESSION_NOT_FOUND', `unknown session: ${sessionId}`, { sessionId }));
    const pane = await this.tmux.inspect(session.paneId);
    if (!pane || pane.dead) return fail(await this.startupExitedError(session, pane));
    const latest = this.state.sessions?.[sessionId];
    if (!latest || latest.paneId !== session.paneId) {
      return fail(new AppError('SESSION_NOT_FOUND', '目标 Session 已变化，请重新选择。', { sessionId }));
    }
    session = latest;
    if (temporary && expectedRevision !== undefined && (this.state.connectionRevision ?? 0) !== expectedRevision) {
      return { ok: true, value: session };
    }
    const connectionRevision = (this.state.connectionRevision ?? 0)
      + (temporary || this.state.activeSessionId !== sessionId ? 1 : 0);
    if (temporary && session.startupRecovery) {
      session = { ...session, startupRecovery: { ...session.startupRecovery, activationRevision: connectionRevision } };
    }
    this.state = {
      ...this.state, activeSessionId: sessionId, connectionRevision,
      sessions: { ...this.state.sessions, [sessionId]: session }, updatedAt: Date.now(),
    };
    this.setPendingQuestion(undefined);
    this.screen = undefined;
    this.previousScreen = undefined;
    this.completedEvents.clear();
    this.clearPendingCompletion();
    this.pendingMessages.length = 0;
    this.pendingInteractionInput = undefined;
    this.unresolvedCandidate = undefined;
    this.unresolvedNotified.clear();
    await this.store.saveState(this.state);
    if (temporary && session.startupRecovery) await this.persistStartupSession(session);
    await this.poll();
    await this.log(`session activated: session=${session.id} agent=${session.agent} pane=${session.paneId}`);
    return { ok: true, value: session };
  }

  private async startRemoteSession(
    request: StartSessionRequest,
  ): ReturnType<AssistantDaemon['startRemoteSessionCore']> {
    if (this.startupOperations.has(request.sessionId)) return { ok: false, error: fail(new AppError('SESSION_STARTING', 'Session 正在启动。')) };
    this.startupOperations.add(request.sessionId);
    try {
      return await this.startRemoteSessionCore(request);
    } finally {
      this.startupOperations.delete(request.sessionId);
    }
  }

  private async startRemoteSessionCore(
    request: StartSessionRequest,
    connection?: { previous?: ManagedSession; revision: number },
  ): Promise<
    | { ok: true; state: 'ready'; session: ManagedSession }
    | { ok: true; state: 'manual'; session: ManagedSession }
    | { ok: true; state: 'picker'; session: ManagedSession; picker: ResumePickerView }
    | { ok: true; state: 'conflict'; request: StartSessionRequest; owner: ManagedSession }
    | { ok: false; error: DaemonResult }
  > {
    const previous = connection ? connection.previous : this.activeSession();
    const revisionAtStart = connection?.revision ?? (this.state.connectionRevision ?? 0);
    await this.log(
      `remote session create requested: session=${request.sessionId} agent=${request.agent} resume=${request.resume?.mode ?? 'new'}`,
    );
    const started = await this.startSession(request.sessionId, request.cwd, request.agent, request.resume, 'lark');
    if (!started.ok) {
      await this.log(`remote session create failed: session=${request.sessionId} code=${started.errorCode ?? 'UNKNOWN'}`);
      if (started.errorCode === 'AGENT_SESSION_IN_USE') {
        const ownerSessionId = typeof started.errorContext?.ownerSessionId === 'string'
          ? started.errorContext.ownerSessionId
          : undefined;
        const owner = ownerSessionId ? this.state.sessions?.[ownerSessionId] : undefined;
        if (owner) {
          this.pendingStartupConflicts.set(request.sessionId, { request, ownerSessionId: owner.id });
          return { ok: true, state: 'conflict', request, owner };
        }
      }
      return { ok: false, error: started };
    }
    const created = this.state.sessions?.[request.sessionId];
    if (created?.startupRecovery) {
      const updated = { ...created, startupRecovery: {
        ...created.startupRecovery, previousSessionId: previous?.id, previousPaneId: previous?.paneId,
      } };
      this.state = { ...this.state, sessions: { ...this.state.sessions, [created.id]: updated } };
      await this.persistStartupSession(updated);
    }
    const selected: DaemonResult = (this.state.connectionRevision ?? 0) === revisionAtStart
      ? await this.useSession(request.sessionId, true, revisionAtStart)
      : { ok: true, value: this.state.sessions?.[request.sessionId] };
    if (!selected.ok) {
      await this.log(`remote session activation failed: session=${request.sessionId} code=${selected.errorCode ?? 'UNKNOWN'}`);
      return { ok: false, error: selected };
    }
    const session = selected.value as ManagedSession;
    if (request.resume?.mode === 'picker') {
      const picker = (started.value as { resumePicker?: ResumePickerView }).resumePicker;
      if (picker) {
        this.pendingResumePickers.set(session.id, request);
        this.deliveredResumePickers.set(session.id, picker.fingerprint);
        return { ok: true, state: 'picker', session, picker };
      }
    }
    if (session.startupRecovery) return { ok: true, state: 'manual', session };
    return { ok: true, state: 'ready', session };
  }

  private async createSessionWorkspaceView(
    chatId: string,
    draft: SessionCreateDraft = emptySessionCreateDraft(),
  ): Promise<SessionCreateView> {
    await this.reconcileSessions(true);
    const latestConfig = await this.store.loadConfig();
    const discovered = await discoverWorkspaces({
      workspaceRoots: latestConfig?.workspaceRoots ?? this.config.workspaceRoots,
      activeSessions: Object.values(this.state.sessions ?? {}),
      recentWorkspaces: this.state.recentWorkspaces ?? [],
    });
    for (const warning of discovered.warnings) await this.log(`workspace discovery warning: ${warning}`);
    const snapshot = this.workspaceSnapshots.create({
      chatId,
      ownerOpenId: this.state.ownerOpenId ?? '',
      candidates: discovered.candidates,
      warnings: discovered.warnings,
      partial: discovered.partial,
    });
    return discovered.candidates.length > 0
      ? this.sessionWorkspaceView(snapshot, draft)
      : this.manualSessionCreateView(snapshot, draft);
  }

  private sessionWorkspaceView(snapshot: WorkspaceSnapshot, draft: SessionCreateDraft): SessionCreateView {
    const visibleCandidates = snapshot.candidates.slice(0, 99);
    return {
      mode: 'projects', snapshotId: snapshot.id, page: 0, pageCount: 1,
      hasProjectCandidates: snapshot.candidates.length > 0,
      candidates: visibleCandidates,
      warnings: snapshot.warnings,
      partial: snapshot.partial || visibleCandidates.length < snapshot.candidates.length,
      draft,
    };
  }

  private sessionCreateRetryView(snapshot: WorkspaceSnapshot | undefined, draft: SessionCreateDraft): SessionCreateView {
    return snapshot && snapshot.candidates.length > 0
      ? this.sessionWorkspaceView(snapshot, draft)
      : this.manualSessionCreateView(snapshot, draft);
  }

  private manualSessionCreateView(
    snapshot: WorkspaceSnapshot | undefined,
    draft: SessionCreateDraft,
    requestedPage = 0,
  ): SessionCreateView {
    const pageCount = Math.max(1, Math.ceil((snapshot?.candidates.length ?? 0) / 20));
    const page = Math.max(0, Math.min(pageCount - 1, requestedPage));
    const noCandidates = snapshot && snapshot.candidates.length === 0
      ? ['尚未发现可选项目；请手动填写路径，或在本机运行 lca workspace add ~/workspace。']
      : [];
    return {
      mode: 'manual', snapshotId: snapshot?.id, page,
      hasProjectCandidates: (snapshot?.candidates.length ?? 0) > 0,
      pageCount, candidates: [],
      warnings: [...(snapshot?.warnings ?? []), ...noCandidates], partial: snapshot?.partial ?? false,
      draft: { ...draft, manualCwd: draft.manualCwd ?? (draft.cwd !== SESSION_CREATE_MANUAL_VALUE ? draft.cwd : undefined) },
    };
  }

  private async rememberSessionWorkspace(cwd: string): Promise<void> {
    this.state = {
      ...this.state,
      recentWorkspaces: rememberRecentWorkspace(this.state.recentWorkspaces, cwd),
      updatedAt: Date.now(),
    };
    await this.store.saveState(this.state).catch((error) => this.log(
      `failed to persist recent workspace: cwd=${cwd} error=${errorMessage(error)}`,
    ));
  }

  private async log(message: string): Promise<void> {
    // Logging must never break command handling (for example when a test
    // harness or a partially initialized runtime has no logs directory yet).
    await appendFile(this.paths.logFile, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 })
      .catch(() => undefined);
  }
}

function fail(error: unknown): DaemonResult {
  return { ok: false, ...serializeAppError(error) };
}

function daemonResultAppError(result: Extract<DaemonResult, { ok: false }>): AppError {
  return new AppError(
    result.errorCode ?? 'START_FAILED',
    result.error,
    result.errorContext ?? {},
  );
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', aborted, { once: true });
  });
}

function agentSessionInUse(sessionId: string, ownerSessionId: string, agentSessionId?: string): AppError {
  return new AppError(
    'AGENT_SESSION_IN_USE',
    `agent session is already managed by ${ownerSessionId}`,
    { sessionId, ownerSessionId, agentSessionId },
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function remember(values: Set<string>, value: string, limit: number): void {
  values.add(value);
  while (values.size > limit) {
    const oldest = values.values().next().value as string | undefined;
    if (oldest === undefined) break;
    values.delete(oldest);
  }
}

function sessionCreateDraftFromForm(values: Record<string, unknown>): SessionCreateDraft {
  const sessionId = formString(values[SESSION_CREATE_NAME_FIELD]);
  const agentValue = formString(values[SESSION_CREATE_AGENT_FIELD]);
  const projectCwd = formString(values[SESSION_CREATE_PROJECT_FIELD]);
  const manualCwd = formString(values[SESSION_CREATE_CWD_FIELD]);
  const resumeMode = formString(values[SESSION_CREATE_RESUME_FIELD]) || 'new';
  const cwd = projectCwd === SESSION_CREATE_MANUAL_VALUE
    ? manualCwd
    : projectCwd || manualCwd;
  return {
    sessionId: sessionId || undefined,
    agent: normalizeAgentId(agentValue) ?? 'codex',
    resumeMode: resumeMode === 'picker' ? 'picker' : 'new',
    cwd: cwd || undefined,
    projectCwd: projectCwd || undefined,
    manualCwd: manualCwd || undefined,
  };
}

function startRequestFromDraft(
  draft: SessionCreateDraft,
): { ok: true; value: StartSessionRequest } | { ok: false; error: string } {
  const sessionId = draft.sessionId?.trim() ?? '';
  if (!sessionId) return { ok: false, error: '请填写 Session 名称。' };
  if (!draft.cwd || draft.cwd === SESSION_CREATE_MANUAL_VALUE) return { ok: false, error: '请选择或填写项目目录。' };
  let resume: AgentResume | undefined;
  if (draft.resumeMode === 'picker') resume = { mode: 'picker' };
  return { ok: true, value: { sessionId, agent: draft.agent, cwd: draft.cwd, resume } };
}

function formString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).value === 'string') {
    return ((value as Record<string, unknown>).value as string).trim();
  }
  return '';
}

function remoteStartSuccess(session: ManagedSession): string {
  return `已启动并连接 ${getAgentAdapter(session.agent).displayName} session「${session.id}」。`;
}

function larkStartupError(result: DaemonResult, request: Pick<StartSessionRequest, 'sessionId' | 'agent'>): LarkActionResult {
  const failure = sessionStartupFailure(result, request);
  return failure
    ? { type: 'session-start-failed', content: `${failure.agent} 启动失败。`, failure }
    : { type: 'error', content: remoteError(result) };
}

function remoteError(result: DaemonResult): string {
  if (result.ok) return '操作已完成。';
  const context = result.errorContext ?? {};
  const sessionId = typeof context.sessionId === 'string' ? context.sessionId : '该名称';
  switch (result.errorCode) {
    case 'SESSION_EXISTS': return context.source === 'tmux'
      ? `无法启动 session「${sessionId}」：检测到同名 tmux 会话，但它未登记为可连接的 LCA session。请换一个名称，或在本机检查 tmux 会话。`
      : `无法启动 session「${sessionId}」：该 session 已在运行。请换一个名称，或用 /sessions 连接现有 session。`;
    case 'SESSION_STARTING':
      return `session「${sessionId}」正在启动，请等待当前操作完成后再试。`;
    case 'SESSION_START_TIMEOUT': {
      const agent = typeof context.agent === 'string' ? context.agent : 'Agent';
      const cwd = typeof context.cwd === 'string' ? context.cwd : '未知目录';
      const stage = typeof context.stage === 'string' ? context.stage : 'unknown';
      const excerpt = typeof context.terminalExcerpt === 'string' && context.terminalExcerpt.trim()
        ? `\n\n最近终端输出：\n${context.terminalExcerpt}`
        : '';
      return `无法启动 session「${sessionId}」：${agent} 启动超过 30 秒，已取消并清理。\n\n工作目录：${cwd}\n超时阶段：${stage}${excerpt}`;
    }
    case 'AGENT_SESSION_IN_USE': {
      const ownerSessionId = typeof context.ownerSessionId === 'string' ? context.ownerSessionId : '现有 session';
      return `无法启动 session「${sessionId}」：该 Agent 原生 session 已由 LCA session「${ownerSessionId}」连接。请用 /sessions 连接现有 session。`;
    }
    case 'AGENT_EXITED_DURING_STARTUP': {
      const agent = typeof context.agent === 'string' ? context.agent : 'Agent';
      const exitStatus = typeof context.exitStatus === 'number' ? `（退出码 ${context.exitStatus}）` : '';
      const excerpt = typeof context.terminalExcerpt === 'string'
        ? context.terminalExcerpt
        : 'Agent 未输出可用错误信息。';
      return `无法启动 session「${sessionId}」：${agent} 启动后立即退出${exitStatus}。\n\n原始错误：\n${excerpt}`;
    }
    case 'AGENT_IDENTITY_TIMEOUT':
      return `无法恢复 session「${sessionId}」：Agent 仍在运行，但未能确认原生 session ID。请重试或启动新会话。`;
    case 'INVALID_SESSION_NAME': return 'Session 名称无效：只能包含字母、数字、下划线和短横线，长度为 1–40 个字符。';
    case 'INVALID_CWD': return `工作目录不可用：${typeof context.cwd === 'string' ? context.cwd : '请填写本机存在的绝对路径'}。`;
    case 'BINARY_NOT_FOUND': return `找不到 Agent 命令：${typeof context.binary === 'string' ? context.binary : '请检查安装与 PATH'}。`;
    case 'INVALID_OPTIONS':
    case 'INVALID_RESUME': return typeof context.reason === 'string' ? context.reason : '启动参数无效，请检查后重试。';
    case 'START_FAILED': return `无法启动 session「${sessionId}」。请检查工作目录、Agent 安装，或在本机运行 lca logs 查看日志。`;
    default: return '操作失败，请稍后重试；可在本机运行 lca status 和 lca logs 检查。';
  }
}

function escapeFence(value: string): string {
  return value.replace(/```/g, '``\\`');
}

function selectionSnapshot(screen: ScreenDetection): string {
  return screen.actions.map(({ id, marker, inputValue }) => `${id}:${marker ?? ''}:${inputValue ?? ''}`).join('|');
}

function formChecked(value: unknown): boolean {
  return value === true || value === 1 || value === 'true' || value === '1' || value === 'on' || value === 'checked';
}

function safeStructuredInteraction(screen: ScreenDetection): boolean {
  return Boolean(
    screen.interaction?.semantics
    && screen.interaction.actionConfidence
    && screen.interaction.actionConfidence >= 0.85
    && screen.actions.length > 0
    && screen.confidence >= 0.85,
  );
}

function manualTimestamp(): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date());
}
