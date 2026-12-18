import { tmpdir } from 'node:os';
import { vi } from 'vitest';
import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel';
import type { ManagedSession, SessionState } from '../../src/core/model.js';
import { resolveAppPaths } from '../../src/core/paths.js';
import { AppStore } from '../../src/core/store.js';
import { AssistantDaemon } from '../../src/daemon/server.js';
import type { SignedAction } from '../../src/lark/action-signing.js';
import { manualTarget, type ManualControlView } from '../../src/lark/cards.js';
import type { LarkActionResult, RemoteGateway } from '../../src/lark/gateway.js';
import type { TmuxController } from '../../src/tmux/controller.js';

export function manualBridge(raw: string, providedPane?: { tmux: TmuxController; paneId: string }) {
  const session: ManagedSession = {
    id: 'test', agent: 'codex', paneId: providedPane?.paneId ?? '%42', sessionName: 'test',
    cwd: tmpdir(), agentVersion: 'test', updatedAt: 1,
  };
  const state: SessionState = {
    schemaVersion: 2, ownerOpenId: 'owner', boundChatId: 'chat', activeSessionId: session.id,
    sessions: { [session.id]: session }, updatedAt: 1,
  };
  const terminal = {
    raw, inspect: async () => ({ dead: false }), capture: async (): Promise<string> => terminal.raw,
    sendKey: vi.fn(async (_paneId: string, _key: string) => {}), sendText: vi.fn<TmuxController['sendText']>(async (_pane, _text, submit, guard) => {
      await guard?.('paste');
      if (submit) await guard?.('enter');
    }),
  };
  const gateway = {
    sendManual: vi.fn(async (_chatId: string, _view: ManualControlView) => {}),
    isCurrentManualCard: vi.fn(() => true),
    syncManualQuestion: vi.fn<NonNullable<RemoteGateway['syncManualQuestion']>>(),
    sendText: vi.fn(async () => {}), sendMarkdown: vi.fn(async () => {}), sendChoice: vi.fn(async () => {}),
    startProcessing: vi.fn(async () => {}),
  } satisfies Partial<RemoteGateway>;
  const paths = resolveAppPaths(tmpdir());
  // Exercise real polling, message routing and card validation, without starting a daemon or connecting to Lark.
  const daemon = new AssistantDaemon(new AppStore(paths), paths);
  Object.assign(daemon, {
    state, tmux: providedPane?.tmux ?? terminal, gateway, log: async () => {},
    reconcileSessions: async () => {}, refreshStartupRecovery: async () => {}, refreshNativeAgentSessionClaims: async () => {},
  });
  const internal = daemon as unknown as {
    poll(): Promise<void>;
    onLarkMessage(message: NormalizedMessage): Promise<void>;
    onLarkAction(event: CardActionEvent, action: SignedAction): Promise<LarkActionResult>;
  };
  const message = (content: string) => internal.onLarkMessage({
    content, chatType: 'p2p', senderId: 'owner', chatId: 'chat',
  } as NormalizedMessage);
  const act = (view: ManualControlView, key: string, text?: string) =>
    internal.onLarkAction({
      messageId: 'om_test', chatId: 'chat', operator: { openId: 'owner' },
      action: { value: undefined, tag: 'button', formValue: { manual_text: text } },
    } as CardActionEvent, {
      v: 1, kind: 'manual', agent: session.agent, manualMode: view.mode, action: key, sessionId: session.id,
      paneId: session.paneId, chatId: 'chat', ...manualTarget(session, view.screen),
      nonce: 'verified', sig: 'verified', expiresAt: Date.now(),
    });
  const press = async (view: ManualControlView, key: string, text?: string) => {
    const result = await act(view, key, text);
    if (result.type !== 'manual') throw new Error(result.content);
    return result.view;
  };
  return {
    poll: () => internal.poll(), act, press, message, state, terminal, gateway, session,
    lastView: () => gateway.sendManual.mock.calls.at(-1)![1],
  };
}
