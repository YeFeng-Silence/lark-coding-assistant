import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import type { ManagedSession, SessionState } from '../../src/core/model.js';
import { AppStore } from '../../src/core/store.js';
import { resolveAppPaths } from '../../src/core/paths.js';
import { AssistantDaemon } from '../../src/daemon/server.js';
import { detectTraeScreen } from '../../src/screen/detector.js';
import type { RemoteGateway } from '../../src/lark/gateway.js';

const IDLE_SCREEN = [
  'TraeCode CLI',
  '',
  'Worked for 2s',
  '',
  '❯ Improve documentation in @filename',
  '  DeepSeek-V4.1-Flash max · ~/core/p · Context 80% left',
].join('\n');

const MODEL_PICKER_SCREEN = [
  'Select Model',
  '',
  ' Session   Review   Plan',
  '',
  'Type to search models',
  '▲',
  ' Seed-2.1-Pro-0915                Available for reasoning and image input',
  ' Seed-2.1-Turbo                   Available for reasoning and image input',
  '❯ DeepSeek-V4.1-Flash (current)    Available for reasoning and image input',
  ' GLM-5.4                          Available for reasoning and image input',
  ' GPT-6.2-Astra                    Available for reasoning and image input, beta',
  ' GPT-6.2-Sol                      Available for reasoning and image input, beta',
  ' GPT-6.1-Sol                      Available for reasoning and image input, beta',
  ' GPT-6-Astra                      Available for reasoning and image input, beta',
  '▼',
  ' enter confirm  |  esc go back',
].join('\n');

type Call = Record<string, any>;

function createGateway(options: {
  failMarkdown?: boolean;
  failStatus?: boolean;
  failSessions?: boolean;
  failManual?: boolean;
} = {}) {
  const calls: Call[] = [];
  const record = (call: Call) => { calls.push(call); };
  const gateway: RemoteGateway = {
    connect: async () => undefined,
    disconnect: async () => undefined,
    startProcessing: async () => undefined,
    sendText: async (chatId, text) => { record({ type: 'text', chatId, text }); },
    sendMarkdown: async (chatId, markdown) => {
      if (options.failMarkdown) throw new Error('markdown send failed');
      record({ type: 'markdown', chatId, markdown });
    },
    sendChoice: async (chatId, paneId, screen, agent) => { record({ type: 'choice', chatId, paneId, screen, agent }); },
    updateChoice: async (messageId, chatId, paneId, screen, agent) => {
      record({ type: 'updateChoice', messageId, chatId, paneId, screen, agent });
    },
    completeChoiceInput: async (messageId, action, content) => {
      record({ type: 'completeChoiceInput', messageId, action, content });
    },
    sendManual: async (chatId, view) => {
      if (options.failManual) throw new Error('manual send failed');
      record({ type: 'manual', chatId, view });
    },
    sendStatus: async (chatId, status) => {
      if (options.failStatus) throw new Error('status send failed');
      record({ type: 'status', chatId, status });
    },
    sendSessionPicker: async (chatId, sessions, activeSessionId) => {
      if (options.failSessions) throw new Error('session picker send failed');
      record({ type: 'sessions', chatId, sessions, activeSessionId });
    },
    sendResumePicker: async (chatId, session, picker) => { record({ type: 'resumePicker', chatId, session, picker }); },
    sendStartupConflict: async (chatId, request, owner) => { record({ type: 'startupConflict', chatId, request, owner }); },
    sendSessionCreate: async (chatId, view) => {
      record({ type: 'sessionCreate', chatId, view });
      return { messageId: 'om_session_create' };
    },
    sendSessionStartupFailure: async (chatId, failure) => { record({ type: 'startupFailure', chatId, failure }); },
    sendStopConfirmation: async (chatId, paneId, fingerprint, agent) => {
      record({ type: 'stopConfirmation', chatId, paneId, fingerprint, agent });
    },
  };
  return { gateway, calls };
}

function createTmux(raw = IDLE_SCREEN) {
  const calls: Call[] = [];
  return {
    calls,
    tmux: {
      inspect: async (paneId: string) => {
        calls.push({ type: 'inspect', paneId });
        return { paneId, sessionName: 'lca-admin', pid: 1, dead: false, cursorX: 0, cursorY: 0 };
      },
      inspectStatus: async (paneId: string) => ({
        status: 'live',
        pane: { paneId, sessionName: 'lca-admin', pid: 1, dead: false, cursorX: 0, cursorY: 0 },
      }),
      inspectSession: async (sessionName: string) => ({
        status: 'live',
        pane: { paneId: '%1', sessionName, pid: 1, dead: false, cursorX: 0, cursorY: 0 },
      }),
      listSessions: async () => [],
      readMetadata: async () => undefined,
      writeMetadata: async () => undefined,
      capture: async (paneId: string) => {
        calls.push({ type: 'capture', paneId });
        return raw;
      },
      killSession: async () => undefined,
      sendKey: async () => undefined,
      sendText: async (paneId: string, text: string, submit?: boolean) => {
        calls.push({ type: 'sendText', paneId, text, submit });
      },
    },
  };
}

async function createHarness(options: Parameters<typeof createGateway>[0] = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lca-command-test-'));
  const paths = resolveAppPaths(root);
  const store = new AppStore(paths);
  const daemon = new AssistantDaemon(store, paths, undefined, 'lark-coding-assistant', 'hook', 0, 'test');
  const { gateway, calls } = createGateway(options);
  const { tmux, calls: tmuxCalls } = createTmux();
  const session: ManagedSession = {
    id: 'admin', agent: 'traex', sessionName: 'lca-admin', paneId: '%1',
    cwd: '/work/admin', agentVersion: '0.222.0', agentSessionId: 'native-1', updatedAt: Date.now(),
  };
  const state: SessionState = {
    schemaVersion: 2,
    sessions: { admin: session },
    activeSessionId: 'admin',
    updatedAt: Date.now(),
    ownerOpenId: 'ou_1',
    boundChatId: 'oc_1',
    autoBindDisabled: false,
    recentWorkspaces: [],
  };
  const daemonAny = daemon as any;
  daemonAny.config = {
    tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux',
    agentBinaries: { codex: 'codex', traex: 'traex', claude: 'claude' },
    pollIntervalMs: 650, workspaceRoots: [],
  };
  daemonAny.state = state;
  daemonAny.tmux = tmux;
  daemonAny.reconciler = {
    reconcile: async (input: SessionState) => ({
      state: input,
      liveSessions: Object.values(input.sessions ?? {}),
      removedSessions: [],
      changed: false,
    }),
  };
  daemonAny.gateway = gateway;
  daemonAny.store = { saveState: async () => undefined };
  daemonAny.log = async () => undefined;
  daemonAny.screen = detectTraeScreen(IDLE_SCREEN);
  daemonAny.previousScreen = detectTraeScreen(IDLE_SCREEN);
  daemonAny.nativeClaimRefreshAt = Date.now();
  daemonAny.lastSessionDiscoverAt = Date.now();
  return { daemon, daemonAny, calls, tmuxCalls, state };
}

function message(content: string, messageId = 'om_1'): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_1',
    chatType: 'p2p',
    senderId: 'ou_1',
    senderType: 'user',
    senderIsBot: false,
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  };
}

describe('Feishu command handling', () => {
  it('handles /status and only inspects the active session', async () => {
    const { daemon, calls } = await createHarness();
    await (daemon as any).onLarkMessage(message('/status'));
    const status = calls.find((call) => call.type === 'status');
    expect(status).toBeDefined();
    expect(status!.status.session.id).toBe('admin');
    expect(status!.status.sessions).toHaveLength(1);
  });

  it('handles /tail with captured output', async () => {
    const { daemon, calls } = await createHarness();
    await (daemon as any).onLarkMessage(message('/tail 30'));
    const markdown = calls.find((call) => call.type === 'markdown');
    expect(markdown).toBeDefined();
    expect(markdown!.markdown).toContain('admin · traex');
    expect(markdown!.markdown).toContain('Improve documentation');
  });

  it('handles /manual with a manual control card', async () => {
    const { daemon, calls } = await createHarness();
    await (daemon as any).onLarkMessage(message('/manual'));
    const manual = calls.find((call) => call.type === 'manual');
    expect(manual).toBeDefined();
    expect(manual!.view.session.id).toBe('admin');
  });

  it('returns a visible fallback when /manual card send fails', async () => {
    const { daemon, calls } = await createHarness({ failManual: true });
    await (daemon as any).onLarkMessage(message('/manual'));
    expect(calls.some((call) => call.type === 'text' && call.text.includes('手动遥控卡发送失败'))).toBe(true);
  });

  it('handles /sessions with the current session list', async () => {
    const { daemon, calls } = await createHarness();
    await (daemon as any).onLarkMessage(message('/sessions'));
    const sessions = calls.find((call) => call.type === 'sessions');
    expect(sessions).toBeDefined();
    expect(sessions!.sessions).toHaveLength(1);
    expect(sessions!.activeSessionId).toBe('admin');
  });

  it('splits a 600ms command burst and handles every command', async () => {
    const { daemon, calls } = await createHarness();
    await (daemon as any).onLarkMessage(message('/tail 30\n\n/manual\n\n/status'));
    expect(calls.filter((call) => call.type === 'markdown')).toHaveLength(1);
    expect(calls.filter((call) => call.type === 'manual')).toHaveLength(1);
    expect(calls.filter((call) => call.type === 'status')).toHaveLength(1);
  });

  it('keeps a normal multi-line prompt that contains a path intact', async () => {
    const { daemon, daemonAny } = await createHarness();
    const content = '/usr/bin/env\n\nsome text';
    await (daemon as any).onLarkMessage(message(content));
    expect(daemonAny.pendingMessages).toEqual([content]);
  });

  it('splits a command followed by normal prompt text', async () => {
    const { daemon, calls, tmuxCalls } = await createHarness();
    await (daemon as any).onLarkMessage(message('/status\n\ncontinue with the fix'));
    expect(calls.some((call) => call.type === 'status')).toBe(true);
    const queued = calls.some((call) => call.type === 'text' && call.text.includes('消息已排队'));
    const sent = tmuxCalls.some((call) => call.type === 'sendText' && call.text === 'continue with the fix');
    expect(queued || sent).toBe(true);
  });

  it('returns a visible fallback when /tail markdown send fails', async () => {
    const { daemon, calls } = await createHarness({ failMarkdown: true });
    await (daemon as any).onLarkMessage(message('/tail 30'));
    expect(calls.some((call) => call.type === 'text' && call.text.includes('Tail 输出发送失败'))).toBe(true);
  });

  it('returns a visible fallback when /status card send fails', async () => {
    const { daemon, calls } = await createHarness({ failStatus: true });
    await (daemon as any).onLarkMessage(message('/status'));
    expect(calls.some((call) => call.type === 'text' && call.text.includes('状态卡片发送失败'))).toBe(true);
  });

  it('returns a visible fallback when /sessions card send fails', async () => {
    const { daemon, calls } = await createHarness({ failSessions: true });
    await (daemon as any).onLarkMessage(message('/sessions'));
    expect(calls.some((call) => call.type === 'text' && call.text.includes('Session 选择卡片发送失败'))).toBe(true);
  });

  it('sends the final answer when the screen is unknown after Stop', async () => {
    const { daemon, daemonAny, calls } = await createHarness();
    daemonAny.screen = detectTraeScreen(MODEL_PICKER_SCREEN);
    daemonAny.pendingCompletion = {
      sessionId: 'admin', eventId: 'turn-1', agentSessionId: 'native-1',
      cwd: '/work/admin', lastAssistantMessage: 'final answer text',
    };
    daemonAny.pendingCompletionAt = Date.now() - 10_000;
    await daemonAny.maybeNotifyCompletion();
    const markdown = calls.find((call) => call.type === 'markdown');
    expect(markdown).toBeDefined();
    expect(markdown!.markdown).toContain('final answer text');
    expect(markdown!.markdown).toContain('当前终端画面未识别');
    expect(daemonAny.pendingCompletion).toBeUndefined();
  });

  it('does not auto-send a manual card for the known Select Model overlay', async () => {
    const { daemonAny, calls } = await createHarness();
    const screen = detectTraeScreen(MODEL_PICKER_SCREEN);
    expect(screen.autoManual).toBe(false);
    daemonAny.screen = screen;
    daemonAny.previousScreen = screen;
    daemonAny.unresolvedCandidate = { key: 'admin:%1:test', since: Date.now() - 10_000 };
    await daemonAny.maybeNotifyUnresolved();
    expect(calls.some((call) => call.type === 'manual')).toBe(false);
  });
});
