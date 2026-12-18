import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel';
import type { LarkActionResult, LarkGatewayHandler } from '../../src/lark/gateway.js';
import type { SignedAction } from '../../src/lark/action-signing.js';
import { manualTarget, type ManualControlView } from '../../src/lark/cards.js';
import { detectClaudeScreen, detectCodexScreen } from '../../src/screen/detector.js';
import type { SessionCreateView } from '../../src/workspace/session-create.js';
import type { TmuxController } from '../../src/tmux/controller.js';

const createView = (cwd = '/work'): SessionCreateView => ({
  mode: 'manual', page: 0, pageCount: 1, candidates: [], partial: false, warnings: [],
  draft: { agent: 'codex', resumeMode: 'new', cwd, manualCwd: cwd },
});

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown) => unknown>();
  return {
    listeners,
    send: vi.fn(async () => ({ messageId: 'om_form' })),
    updateCard: vi.fn(async () => undefined),
    addReaction: vi.fn(async () => 'reaction_1'),
    removeReaction: vi.fn(async () => undefined),
    removeReactionByEmoji: vi.fn(async () => true),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
  };
});

vi.mock('@larksuite/channel', () => ({
  createLarkChannel: () => ({
    on: (name: string, listener: (event: unknown) => unknown) => mocks.listeners.set(name, listener),
    send: mocks.send,
    updateCard: mocks.updateCard,
    addReaction: mocks.addReaction,
    removeReaction: mocks.removeReaction,
    removeReactionByEmoji: mocks.removeReactionByEmoji,
    connect: mocks.connect,
    disconnect: mocks.disconnect,
  }),
}));

describe('LarkGateway form callbacks', () => {
  beforeEach(() => {
    mocks.send.mockClear();
    mocks.updateCard.mockClear();
    mocks.updateCard.mockResolvedValue(undefined);
    mocks.addReaction.mockClear();
    mocks.addReaction.mockResolvedValue('reaction_1');
    mocks.removeReaction.mockClear();
    mocks.removeReaction.mockResolvedValue(undefined);
    mocks.removeReactionByEmoji.mockClear();
    mocks.removeReactionByEmoji.mockResolvedValue(true);
  });

  it('adds Typing for an ordinary message and removes it before the next outbound message', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
    );

    await gateway.startProcessing({ messageId: 'om_user', chatId: 'oc_1' } as NormalizedMessage);
    expect(mocks.addReaction).toHaveBeenCalledWith('om_user', 'Typing');

    await gateway.sendText('oc_1', 'done');
    expect(mocks.removeReaction).toHaveBeenCalledWith('om_user', 'reaction_1');
    expect(mocks.removeReaction.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder.at(-1) as number);
  });

  it('moves Typing to the latest ordinary message in the same chat', async () => {
    mocks.addReaction.mockResolvedValueOnce('reaction_old').mockResolvedValueOnce('reaction_new');
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
    );

    await gateway.startProcessing({ messageId: 'om_old', chatId: 'oc_1' } as NormalizedMessage);
    await gateway.startProcessing({ messageId: 'om_new', chatId: 'oc_1' } as NormalizedMessage);

    expect(mocks.removeReaction).toHaveBeenCalledWith('om_old', 'reaction_old');
    expect(mocks.addReaction).toHaveBeenLastCalledWith('om_new', 'Typing');
  });

  it('keeps Typing while only an existing card is updated', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
    );
    await gateway.startProcessing({ messageId: 'om_user', chatId: 'oc_1' } as NormalizedMessage);
    await gateway.completeChoiceInput('om_card', {
      v: 1, kind: 'choice', interactionKind: 'question', agent: 'claude', action: '1', paneId: '%1',
      fingerprint: 'fp', chatId: 'oc_1', nonce: 'nonce', expiresAt: Date.now() + 60_000, sig: 'sig',
    }, 'done');

    expect(mocks.removeReaction).not.toHaveBeenCalled();
  });

  it('removes Typing after ten minutes without an outbound message', async () => {
    vi.useFakeTimers();
    try {
      const { LarkGateway } = await import('../../src/lark/gateway.js');
      const gateway = new LarkGateway(
        {
          tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
        },
        { appSecret: 'secret', callbackSecret: 'callback' },
        { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
      );

      await gateway.startProcessing({ messageId: 'om_user', chatId: 'oc_1' } as NormalizedMessage);
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(mocks.removeReaction).toHaveBeenCalledWith('om_user', 'reaction_1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fail message processing when adding Typing fails', async () => {
    mocks.addReaction.mockRejectedValueOnce(new Error('reaction unavailable'));
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
    );

    await expect(gateway.startProcessing({ messageId: 'om_user', chatId: 'oc_1' } as NormalizedMessage)).resolves.toBeUndefined();
  });

  it('falls back to removing Typing by emoji when exact removal fails', async () => {
    mocks.removeReaction.mockRejectedValueOnce(new Error('reaction id expired'));
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
    );

    await gateway.startProcessing({ messageId: 'om_user', chatId: 'oc_1' } as NormalizedMessage);
    await gateway.sendText('oc_1', 'done');

    expect(mocks.removeReactionByEmoji).toHaveBeenCalledWith('om_user', 'Typing');
    expect(mocks.send).toHaveBeenCalledWith('oc_1', { text: 'done' });
  });

  it('removes pending Typing before disconnecting', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      { onMessage: async () => undefined, onAction: async () => ({ type: 'success', content: 'ok' }) },
    );

    await gateway.startProcessing({ messageId: 'om_user', chatId: 'oc_1' } as NormalizedMessage);
    await gateway.disconnect();

    expect(mocks.removeReaction).toHaveBeenCalledWith('om_user', 'reaction_1');
    expect(mocks.removeReaction.mock.invocationCallOrder[0]).toBeLessThan(mocks.disconnect.mock.invocationCallOrder.at(-1) as number);
  });

  it('replaces an expired card with a persistent recovery hint', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async () => ({ type: 'success' as const, content: 'unexpected' })),
    };
    new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    const listener = mocks.listeners.get('cardAction');
    const response = await listener?.({
      messageId: 'om_expired', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: { invalid: true }, tag: 'button' },
    });
    expect(response).toEqual({ toast: { type: 'error', content: '卡片或按钮已失效，请获取最新卡片。' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    const card = (mocks.updateCard.mock.calls as unknown as Array<[string, unknown]>)[0]?.[1];
    expect(JSON.stringify(card)).toContain('卡片已失效');
    expect(handler.onAction).not.toHaveBeenCalled();
  });

  it('sends a text hint when an expired card can no longer be updated', async () => {
    mocks.updateCard.mockRejectedValue(new Error('message cannot update'));
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async () => ({ type: 'success' as const, content: 'unexpected' })),
    };
    new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    const listener = mocks.listeners.get('cardAction');
    await listener?.({
      messageId: 'om_expired', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: undefined, tag: 'button' },
    });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith('oc_1', expect.objectContaining({
      text: expect.stringContaining('卡片或按钮已失效'),
    })));
  });

  it('opens, submits, and replaces the new-session form with a durable result', async () => {
    mocks.send.mockClear();
    mocks.updateCard.mockClear();
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const session = {
      id: 'remote', agent: 'traex' as const, sessionName: 'lark-coding-assistant-remote', paneId: '%8',
      cwd: '/work/app', agentVersion: 'test', updatedAt: 1,
    };
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async (_event, action) => action.action === 'open'
        ? { type: 'session-create-form' as const, content: '请填写启动信息。', view: createView(), sessions: [session], activeSessionId: undefined }
        : { type: 'session-created' as const, content: '已启动并连接 traex session「remote」。', session }),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    await gateway.sendSessionPicker('oc_1', [], undefined);
    const sendCalls = mocks.send.mock.calls as unknown as Array<[string, { card: unknown }]>;
    const sentCard = sendCalls.at(-1)?.[1].card;
    const openAction = findCallbackValue(sentCard, '＋ 新建 Session');
    const listener = mocks.listeners.get('cardAction');
    const openResponse = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: openAction, tag: 'button' },
    });
    expect(openResponse).toEqual({ toast: { type: 'success', content: '正在打开新建表单…' } });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    const formCard = (mocks.send.mock.calls as unknown as Array<[string, { card: unknown }]>).at(-1)?.[1].card;
    expect(formCard).toEqual(expect.objectContaining({
      header: expect.objectContaining({ title: expect.objectContaining({ content: '新建 Coding Session' }) }),
    }));
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    const retiredCard = (mocks.updateCard.mock.calls as unknown as Array<[string, unknown]>)[0]?.[1];
    expect(JSON.stringify(retiredCard)).toContain('选择 Coding Session');
    expect(JSON.stringify(retiredCard)).toContain('remote');
    expect(JSON.stringify(retiredCard)).toContain('连接 remote');
    expect(JSON.stringify(retiredCard)).not.toContain('＋ 新建 Session');
    await new Promise((resolve) => setTimeout(resolve, 0));
    mocks.updateCard.mockClear();

    const submitResponse = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: {
        value: undefined, tag: 'button', name: 'session_create_submit',
        formValue: { session_name: 'remote', session_agent: 'traex', session_cwd: '/work/app', session_resume: 'new' },
      },
    });
    expect(submitResponse).toEqual({ toast: { type: 'success', content: '正在启动 Session…' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledWith('om_form', expect.objectContaining({
      header: expect.objectContaining({ template: 'green' }),
    })));
  });

  it('updates the sessions card in place for close confirmation and completion', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const session = {
      id: 'assistant', agent: 'codex' as const, sessionName: 'lark-coding-assistant-assistant', paneId: '%7',
      cwd: '/work/app', agentVersion: 'test', updatedAt: 1,
    };
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async (_event, action) => action.action === 'request'
        ? {
            type: 'session-picker' as const, content: '请确认是否关闭 assistant。',
            sessions: [session], activeSessionId: 'assistant', confirmingStopSessionId: 'assistant',
          }
        : {
            type: 'session-picker' as const, content: '已关闭 assistant。',
            sessions: [], activeSessionId: undefined,
          }),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    await gateway.sendSessionPicker('oc_1', [session], 'assistant');
    const sendCalls = mocks.send.mock.calls as unknown as Array<[string, { card: unknown }]>;
    const stopAction = findCallbackValue(sendCalls.at(-1)?.[1].card, '关闭');
    const listener = mocks.listeners.get('cardAction');
    const requestResponse = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: stopAction, tag: 'button' },
    });
    expect(requestResponse).toEqual({ toast: { type: 'success', content: '正在处理 Session…' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    const updateCalls = mocks.updateCard.mock.calls as unknown as Array<[string, unknown]>;
    const confirmationCard = updateCalls.at(-1)?.[1];
    expect(JSON.stringify(confirmationCard)).toContain('确认关闭');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const confirmAction = findCallbackValue(confirmationCard, '确认关闭');
    const confirmResponse = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: confirmAction, tag: 'button' },
    });
    expect(confirmResponse).toEqual({ toast: { type: 'success', content: '正在处理 Session…' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(updateCalls.at(-1)?.[1])).toContain('暂无可连接的 Coding Session');
  });

  it('renders raw startup errors with fresh recovery actions', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async (_event, action) => action.kind === 'session-start-error'
        || (action.kind === 'session-create' && action.action === 'open')
        ? {
            type: 'session-create-form' as const, content: '请填写启动信息。',
            view: createView(),
            ...(action.kind === 'session-create' ? { sessions: [], activeSessionId: undefined } : {}),
          }
        : {
            type: 'session-start-failed' as const,
            content: 'codex 启动失败。',
            failure: {
              sessionId: 'test5', agent: 'codex' as const, exitStatus: 1,
              terminalExcerpt: 'Error: thread already has an active writer',
            },
          }),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    await gateway.sendSessionPicker('oc_1', [], undefined);
    const originalSessionsCard = (mocks.send.mock.calls as unknown as Array<[string, { card?: unknown }]>)[0]?.[1].card;
    const originalCreateAction = findCallbackValue(originalSessionsCard, '＋ 新建 Session');
    const listener = mocks.listeners.get('cardAction');
    const openResponse = await listener?.({
      messageId: 'om_sessions', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: originalCreateAction, tag: 'button' },
    });
    expect(openResponse).toEqual({ toast: { type: 'success', content: '正在打开新建表单…' } });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    const sourceCard = JSON.stringify((mocks.updateCard.mock.calls as unknown as Array<[string, unknown]>)[0]?.[1]);
    expect(sourceCard).toContain('选择 Coding Session');
    expect(sourceCard).toContain('新建 Session 表单已发送');
    expect(sourceCard).not.toContain('＋ 新建 Session');

    const submitResponse = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: {
        value: undefined, tag: 'button', name: 'session_create_submit',
        formValue: { session_name: 'test5', session_agent: 'codex', session_cwd: '/work', session_resume: 'new' },
      },
    });
    expect(submitResponse).toEqual({ toast: { type: 'success', content: '正在启动 Session…' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(3));
    const updates = mocks.updateCard.mock.calls as unknown as Array<[string, unknown]>;
    const failureCard = updates.at(-1)?.[1];
    expect(JSON.stringify(failureCard)).toContain('Error: thread already has an active writer');
    const reopenAction = findCallbackValue(failureCard, '新建 Session');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reopenResponse = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: reopenAction, tag: 'button' },
    });
    expect(reopenResponse).toEqual({ toast: { type: 'success', content: '正在打开新建表单…' } });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(4));
    const sends = mocks.send.mock.calls as unknown as Array<[string, { card?: unknown }]>;
    expect(JSON.stringify(sends.at(-1)?.[1].card)).toContain('新建 Coding Session');
  });

  it('renders the same recovery actions for validation failures', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async () => ({ type: 'error' as const, content: '工作目录不可用。' })),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    await gateway.sendSessionCreate('oc_1', createView('relative'));
    const listener = mocks.listeners.get('cardAction');
    await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: {
        value: undefined, tag: 'button', name: 'session_create_submit',
        formValue: { session_name: 'bad', session_agent: 'codex', session_cwd: 'relative', session_resume: 'new' },
      },
    });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(2));
    const updates = mocks.updateCard.mock.calls as unknown as Array<[string, unknown]>;
    const serialized = JSON.stringify(updates.at(-1)?.[1]);
    expect(serialized).toContain('工作目录不可用');
    expect(serialized).toContain('新建 Session');
    expect(serialized).toContain('查看 Sessions');
  });

  it.each(['picker', 'manual'] as const)('offers recovery when the initial %s card cannot be delivered', async (mode) => {
    mocks.updateCard.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('invalid card payload'));
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const session = {
      id: 'restore', agent: 'codex' as const, sessionName: 'lca-restore', paneId: '%9',
      cwd: '/work', agentVersion: 'test', updatedAt: 1,
      startupRecovery: { phase: 'manual' as const, resume: { mode: 'picker' as const } },
    };
    const rollback = vi.fn(async () => undefined);
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async (): Promise<LarkActionResult> => mode === 'manual' ? {
        type: 'manual', content: '等待手动恢复', view: {
          session, screen: detectClaudeScreen('Update required', true), output: 'Update required', capturedAt: new Date(),
        },
      } : ({
        type: 'resume-picker' as const, content: '请选择', session,
        picker: {
          agent: 'codex' as const, fingerprint: 'picker', selectedIndex: 0,
          options: [{ id: 'one', label: '历史会话', selected: true, visibleIndex: 0 }],
          canPrevious: false, canNext: false,
        },
      })),
      onResumePickerDeliveryFailure: rollback,
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' }, handler,
    );
    await gateway.sendSessionCreate('oc_1', createView());
    const listener = mocks.listeners.get('cardAction');
    await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: {
        value: undefined, tag: 'button', name: 'session_create_submit',
        formValue: { session_name: 'restore', session_agent: 'codex', session_cwd: '/work', session_resume: 'picker' },
      },
    });
    await vi.waitFor(() => expect(rollback).toHaveBeenCalledWith(session));
    expect(mocks.send).toHaveBeenLastCalledWith('oc_1', expect.objectContaining({
      text: expect.stringContaining('终端已保留'),
    }));
  });

  it('acknowledges immediately and updates the original card after terminal synchronization', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    let finishAction: ((result: LarkActionResult) => void) | undefined;
    const handler: LarkGatewayHandler = {
      onMessage: async (_message: NormalizedMessage) => undefined,
      onAction: vi.fn(async (_event: CardActionEvent, _action: SignedAction) => new Promise<LarkActionResult>((resolve) => {
        finishAction = resolve;
      })),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      handler,
    );
    const screen = detectClaudeScreen(`────────────────────────────────────────
←  ☐ 回归  ✔ Submit  →
请选择能力
❯ 1. [ ] Read
  Read files only.
  2. [ ] Edit
  Modify files.
  3. [ ] Type something
     Submit
Enter to select · ↑/↓ to navigate · Esc to cancel`);
    await gateway.sendChoice('oc_1', '%1', screen, 'claude');
    const listener = mocks.listeners.get('cardAction');
    expect(listener).toBeDefined();

    const response = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: {
        value: undefined, tag: 'button', name: 'choice_form_submit',
        formValue: { choice_selected_0: true, choice_selected_1: false, choice_selected_2: true, custom_input_2: 'new value' },
      },
    });

    expect(response).toEqual({ toast: { type: 'success', content: '正在提交到本地终端…' } });
    expect(mocks.updateCard).not.toHaveBeenCalled();
    const duplicate = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: {
        value: undefined, tag: 'button', name: 'choice_form_submit',
        formValue: { choice_selected_0: true, choice_selected_1: false, choice_selected_2: true },
      },
    });
    expect(duplicate).toEqual({ toast: { type: 'warning', content: '操作正在处理中，请稍候。' } });
    expect(mocks.updateCard).not.toHaveBeenCalled();
    finishAction?.({ type: 'refresh', content: '已选择', screen, paneId: '%1', agent: 'claude' });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledWith('om_form', expect.any(Object)));
  });

  it('acknowledges manual text submission and refreshes the same remote-control card', async () => {
    mocks.updateCard.mockClear();
    mocks.updateCard.mockRejectedValueOnce(new Error('card action is lock')).mockResolvedValueOnce(undefined);
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    let finishAction: ((result: LarkActionResult) => void) | undefined;
    const handler: LarkGatewayHandler = {
      onMessage: async (_message: NormalizedMessage) => undefined,
      onAction: vi.fn(async () => new Promise<LarkActionResult>((resolve) => { finishAction = resolve; })),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      handler,
    );
    const session = {
      id: 'assistant', agent: 'codex' as const, sessionName: 'lca-assistant', paneId: '%7',
      cwd: '/tmp', agentVersion: 'test', updatedAt: 1,
    };
    const screen = {
      state: 'unknown' as const, confidence: 0.4, normalized: 'unknown prompt', fingerprint: 'manual-fp',
      evidence: [], actions: [], hasDraftInput: false,
    };
    const view = { session, screen, output: 'unknown prompt', capturedAt: new Date() };
    await gateway.sendManual('oc_1', view);
    const listener = mocks.listeners.get('cardAction');
    const response = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: undefined, tag: 'button', name: 'submit', formValue: { manual_text: 'answer' } },
    });
    expect(response).toEqual({ toast: { type: 'success', content: '正在操作本地终端…' } });
    finishAction?.({ type: 'manual', content: '输入文本并提交已执行。', view: { ...view, lastOperation: '输入文本并提交' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(2), { timeout: 1_000 });
    expect(mocks.updateCard).toHaveBeenLastCalledWith('om_form', expect.any(Object));
  });

  it('refreshes the signed manual form action after each in-place card update', async () => {
    mocks.send.mockClear();
    mocks.updateCard.mockClear();
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const actions: SignedAction[] = [];
    const session = {
      id: 'assistant', agent: 'codex' as const, sessionName: 'lca-assistant', paneId: '%7',
      cwd: '/tmp', agentVersion: 'test', updatedAt: 1,
    };
    const screen = {
      state: 'unknown' as const, confidence: 0.4, normalized: 'unknown prompt', fingerprint: 'manual-fp-1',
      evidence: [], actions: [], hasDraftInput: false,
    };
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async (_event, action) => {
        actions.push(action);
        return {
          type: 'manual' as const,
          content: '已执行',
          view: { session, screen: { ...screen, fingerprint: 'manual-fp-2' }, output: 'updated', capturedAt: new Date() },
        };
      }),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      handler,
    );
    await gateway.sendManual('oc_1', { session, screen, output: 'initial', capturedAt: new Date() });
    const listener = mocks.listeners.get('cardAction');
    await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: undefined, tag: 'button', name: 'submit', formValue: { manual_text: 'first' } },
    });
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: undefined, tag: 'button', name: 'submit', formValue: { manual_text: 'second' } },
    });
    await vi.waitFor(() => expect(actions).toHaveLength(2));
    expect(actions.map(({ fingerprint }) => fingerprint)).toEqual(['manual-fp-1', 'manual-fp-2']);
  });

  async function manualBridge(raw = 'Which branch?\n\nType your answer\n\nenter submit   ⌃] skip   ⇧→ main prompt') {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const view: ManualControlView = {
      session: { id: 'live', agent: 'codex', sessionName: 'lca-live', paneId: '%7', cwd: '/tmp', agentVersion: 'test', updatedAt: 1 },
      screen: detectCodexScreen(raw), output: raw, capturedAt: new Date(), mode: 'explicit',
    };
    const onAction = vi.fn<LarkGatewayHandler['onAction']>(async () => ({ type: 'manual', content: 'ok', view }));
    const gateway = new LarkGateway({
      tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
      agentBinaries: { codex: 'codex', traex: 'traex', claude: 'claude' },
    }, { appSecret: 'secret', callbackSecret: 'callback' }, { onMessage: async () => undefined, onAction });
    if (view.screen.interaction?.kind === 'question') {
      view.screen.questionId = 'original';
      gateway.syncManualQuestion('oc_1', view.session.id, view.screen.questionId);
    }
    const listener = mocks.listeners.get('cardAction')!;
    const send = async (messageId: string, current = view, chatId = 'oc_1') => {
      if (current.screen.questionId) gateway.syncManualQuestion(chatId, current.session.id, current.screen.questionId);
      mocks.send.mockResolvedValueOnce({ messageId });
      await gateway.sendManual(chatId, current);
      return (mocks.send.mock.calls.at(-1) as unknown as [string, { card: object }])[1].card;
    };
    const click = (messageId: string, card: unknown, label: string, chatId = 'oc_1') => {
      const value = findCallbackValue(card, label);
      expect(value).toBeDefined();
      return listener({ messageId, chatId, operator: { openId: 'ou_1' }, action: { value, tag: 'button' } });
    };
    return { gateway, view, listener, onAction, send, click };
  }

  describe('card update lock', () => {
    function patchError(reason = 'card action is lock') {
      return Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: {
          code: 230099, msg: `Failed to create card content, ext=ErrCode: 11310; ErrMsg: ${reason}; `,
        } },
      });
    }

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it.each(['down', 'type'])('retries only the card update after %s, preserving the new controls', async (action) => {
      const raw = 'Which one?\n\n› 1. First\n  2. Second\n  3. Other\n\nenter submit   ⌃] skip   ⇧→ main prompt';
      const h = await manualBridge(raw);
      const card = await h.send('om_lock');
      const unfocused = raw.replace('› 1.', '  1.');
      const output = action === 'down'
        ? unfocused.replace('  2. Second', '› 2. Second')
        : unfocused.replace('  3. Other', '› 3. sample');
      const screen = { ...detectCodexScreen(output), questionId: h.view.screen.questionId };
      h.onAction.mockResolvedValueOnce({ type: 'manual', content: 'ok', view: { ...h.view, screen, output } });
      mocks.updateCard.mockRejectedValueOnce(patchError());
      const name = JSON.stringify(card).match(/"name":"(type_[a-f0-9]+)"/)?.[1];
      const click = () => action === 'down' ? h.click('om_lock', card, '↓') : h.listener({
        messageId: 'om_lock', chatId: 'oc_1', operator: { openId: 'ou_1' },
        action: { tag: 'button', name, formValue: { manual_text: 'sample' } },
      });
      expect(await click()).toMatchObject({ toast: { type: 'success' } });
      await vi.advanceTimersByTimeAsync(299);
      expect(mocks.updateCard).toHaveBeenCalledTimes(1);
      expect(await click()).toMatchObject({ toast: { type: 'warning' } });
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.updateCard).toHaveBeenCalledTimes(2);
      expect(mocks.updateCard.mock.calls[1]).toEqual(mocks.updateCard.mock.calls[0]);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(await click()).toMatchObject({ toast: { type: 'warning' } });
      expect(h.onAction).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ action }));
      const refreshed = (mocks.updateCard.mock.calls[1] as unknown as [string, object])[1];
      expect(await h.click('om_lock', refreshed, 'Enter')).toMatchObject({ toast: { type: 'success' } });
    });

    it('limits a persistent wrapped lock to four updates and one recovery message', async () => {
      const h = await manualBridge();
      const card = await h.send('om_lock');
      mocks.updateCard.mockRejectedValue(new Error('Update failed', { cause: patchError() }));
      await h.click('om_lock', card, '↓');
      for (const [index, delay] of [300, 800, 1_600].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(mocks.updateCard).toHaveBeenCalledTimes(index + 1);
        expect(mocks.send).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.runAllTimersAsync();
      expect(mocks.updateCard).toHaveBeenCalledTimes(4);
      expect(h.onAction).toHaveBeenCalledTimes(1);
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(mocks.send).toHaveBeenLastCalledWith('oc_1', { text: expect.stringContaining('/manual') });
    });

    it('does not retry a different 230099 / 11310 error', async () => {
      const h = await manualBridge();
      const card = await h.send('om_bad');
      const error = patchError('element exceeds the limit');
      mocks.updateCard.mockRejectedValueOnce(Object.assign(error, { cause: error }));
      await h.click('om_bad', card, '↓');
      await vi.runAllTimersAsync();
      expect(mocks.updateCard).toHaveBeenCalledTimes(1);
      expect(mocks.send).toHaveBeenLastCalledWith('oc_1', { text: expect.stringContaining('/manual') });
    });

    it('also retries a session close confirmation without re-running the request', async () => {
      const h = await manualBridge();
      const { session } = h.view;
      await h.gateway.sendSessionPicker('oc_1', [session], session.id);
      const card = (mocks.send.mock.calls[0] as unknown as [string, { card: object }])[1].card;
      h.onAction.mockResolvedValueOnce({
        type: 'session-picker', content: 'confirm', sessions: [session], confirmingStopSessionId: session.id,
      });
      mocks.updateCard.mockRejectedValueOnce(patchError());
      await h.click('om_sessions', card, '关闭');
      await vi.runAllTimersAsync();
      expect(mocks.updateCard).toHaveBeenCalledTimes(2);
      expect(mocks.updateCard.mock.calls[1]).toEqual(mocks.updateCard.mock.calls[0]);
      expect(h.onAction).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ kind: 'session-stop' }));
      expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it.each(['withdrawn', 'replaced'])('stops retrying if the remote is %s during backoff', async (reason) => {
      const h = await manualBridge();
      const old = await h.send('om_old');
      mocks.updateCard.mockRejectedValueOnce(new Error('card action is lock'));
      await h.click('om_old', old, '↓');
      await vi.advanceTimersByTimeAsync(100);
      if (reason === 'withdrawn') h.gateway.syncManualQuestion('oc_1', h.view.session.id, undefined);
      else await h.send('om_new');
      await vi.runAllTimersAsync();
      // One locked edit, then only the edit removing the controls from the old card.
      expect(mocks.updateCard).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(mocks.updateCard.mock.calls[1])).not.toContain('输入并提交');
      expect(await h.click('om_old', old, 'Enter')).toMatchObject({ toast: { type: 'warning' } });
      expect(h.onAction).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mocks.send.mock.calls)).not.toContain('遥控卡更新失败');
    });

    it('ignores an in-flight edit that fails after its remote was replaced', async () => {
      const h = await manualBridge();
      const card = await h.send('om_old');
      let fail!: (error: Error) => void;
      mocks.updateCard.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { fail = reject; }));
      await h.click('om_old', card, '↓');
      await vi.advanceTimersByTimeAsync(0);
      const current = await h.send('om_current');
      fail(new Error('message cannot update'));
      await vi.runAllTimersAsync();
      expect(mocks.updateCard).toHaveBeenCalledTimes(2);
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(await h.click('om_current', current, 'Enter')).toMatchObject({ toast: { type: 'success' } });
    });
  });

  it.each([false, true])('retires signed question cards and reports a cancelled submit when withdrawn=%s', async (withdrawn) => {
    const { AssistantDaemon } = await import('../../src/daemon/server.js');
    const { AppStore } = await import('../../src/core/store.js');
    const { resolveAppPaths } = await import('../../src/core/paths.js');
    const h = await manualBridge('› ');
    const session = h.view.session;
    let raw = '? 2 questions\n    ⇧← to answer';
    const completed = '• Working (20s • esc to interrupt)\n› ';
    const submitted: string[] = [];
    const tmux = {
      inspect: async () => ({ dead: false }), capture: async () => raw,
      sendKey: vi.fn(async (_pane: string, key: string) => {
        if (key === 'S-Left') raw = '1 of 2\nProceed?\n\n› 1. Yes\n  2. No\n  3. Other\n\nenter submit   ⌃] skip   ⇧→ main prompt';
        if (key === 'Enter') raw = 'Which branch?\n\nType your answer\n\nenter submit   ⌃] skip   ⇧→ main prompt';
      }),
      sendText: vi.fn<TmuxController['sendText']>(async (_pane, text, _submit, guard) => {
        await guard?.('paste');
        raw = withdrawn ? completed : raw.replace('Type your answer', text);
        await guard?.('enter');
        submitted.push(text);
        raw = completed;
      }),
    };
    const paths = resolveAppPaths('/tmp');
    const daemon = new AssistantDaemon(new AppStore(paths), paths);
    Object.assign(daemon, {
      state: { ownerOpenId: 'ou_1', boundChatId: 'oc_1', activeSessionId: session.id, sessions: { [session.id]: session } },
      tmux, gateway: h.gateway, log: async () => {}, reconcileSessions: async () => {},
      refreshStartupRecovery: async () => {}, refreshNativeAgentSessionClaims: async () => {},
    });
    const internal = daemon as unknown as { poll(): Promise<void>; onLarkAction: LarkGatewayHandler['onAction'] };
    h.onAction.mockImplementation((event, action) => internal.onLarkAction(event, action));
    const sent = mocks.send.mock.calls as unknown as Array<[string, { card: object }]>;
    mocks.send.mockResolvedValueOnce({ messageId: 'om_first' }).mockResolvedValueOnce({ messageId: 'om_second' });
    await internal.poll();
    const first = sent[0]![1].card;
    expect(findCallbackValue(first, 'Enter')).toMatchObject({ kind: 'manual', questionId: expect.any(String) });
    await h.click('om_first', first, 'Enter');
    await h.onAction.mock.results[0]!.value;
    expect(JSON.stringify(mocks.updateCard.mock.calls.at(-1))).toContain('原问题已结束');
    expect(await h.click('om_first', first, '↖ 刷新')).toMatchObject({ toast: { type: 'warning' } });
    await internal.poll();
    await internal.poll();
    const second = sent[1]![1].card;
    const name = JSON.stringify(second).match(/"name":"(submit_[a-f0-9]+)"/)?.[1];
    expect(name).toBeDefined();
    await h.listener({ messageId: 'om_second', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { tag: 'button', name, formValue: { manual_text: 'main' } } });
    await h.onAction.mock.results[1]!.value;
    expect(await h.click('om_second', second, 'Enter')).toMatchObject({ toast: { type: 'warning' } });
    expect(tmux.sendKey.mock.calls).toEqual([['%7', 'S-Left'], ['%7', 'Enter']]);
    expect(tmux.sendText).toHaveBeenCalledExactlyOnceWith('%7', 'main', true, expect.any(Function));
    expect(submitted).toEqual(withdrawn ? [] : ['main']);
    expect(h.onAction).toHaveBeenCalledTimes(2);
    expect(mocks.send).toHaveBeenCalledTimes(withdrawn ? 3 : 2);
    if (withdrawn) expect(sent[2]![1]).toMatchObject({ text: expect.stringContaining('未发送 Enter') });
    expect(mocks.updateCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mocks.updateCard.mock.calls)).not.toMatch(/"button"|"form"/);
  });

  it.each(['ordinary prompt', 'Which branch?\n\nType your answer\n\nenter submit   ⌃] skip   ⇧→ main prompt'])(
    'disables every previous remote on identical screens, including refresh and text: %s', async (raw) => {
      const h = await manualBridge(raw);
      const first = await h.send('om_a', { ...h.view, mode: 'fallback' });
      const second = await h.send('om_b');
      const newest = await h.send('om_c');
      for (const [id, card] of [['om_a', first], ['om_b', second]] as const) {
        for (const label of ['Enter', '↖ 刷新', '↓', '结束遥控']) {
          expect(await h.click(id, card, label)).toMatchObject({ toast: { content: expect.stringContaining('已失效') } });
        }
        const name = JSON.stringify(card).match(/"name":"(submit(?:_[a-f0-9]+)?)"/)?.[1];
        expect(name).toBeDefined();
        await h.listener({ messageId: id, chatId: 'oc_1', operator: { openId: 'ou_1' },
          action: { tag: 'button', name, formValue: { manual_text: 'old answer' } } });
      }
      await h.click('om_c', first, '↑');
      expect(h.onAction).not.toHaveBeenCalled();
      expect(mocks.updateCard).toHaveBeenCalledWith('om_a', expect.any(Object));
      expect(mocks.updateCard).toHaveBeenCalledWith('om_b', expect.any(Object));
      expect(mocks.updateCard).not.toHaveBeenCalledWith('om_c', expect.any(Object));
      expect(await h.click('om_c', newest, 'Enter')).toMatchObject({ toast: { type: 'success' } });
      expect(h.onAction).toHaveBeenCalledTimes(1);
    },
  );

  it('does not revoke the current manual card until its replacement is successfully sent', async () => {
    const h = await manualBridge();
    const card = await h.send('om_live');
    mocks.send.mockRejectedValueOnce(new Error('offline'));
    await expect(h.gateway.sendManual('oc_1', h.view)).rejects.toThrow('offline');
    expect(mocks.updateCard).not.toHaveBeenCalled();
    expect(await h.click('om_live', card, 'Enter')).toMatchObject({ toast: { type: 'success' } });
    expect(h.onAction).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'replacement'])('retires a question before any click when the next id is %s', async (id) => {
    const h = await manualBridge();
    const card = await h.send('om_original');
    const name = JSON.stringify(card).match(/"name":"(submit_[a-f0-9]+)"/)?.[1];
    expect(name).toBeDefined();
    h.gateway.syncManualQuestion('oc_1', 'other', id);
    h.gateway.syncManualQuestion('other', 'live', id);
    h.gateway.syncManualQuestion('oc_1', 'live', 'original');
    expect(mocks.updateCard).not.toHaveBeenCalled();
    h.gateway.syncManualQuestion('oc_1', 'live', id);
    h.gateway.syncManualQuestion('oc_1', 'live', id);
    expect(mocks.updateCard).toHaveBeenCalledTimes(1);
    const disabled = JSON.stringify(mocks.updateCard.mock.calls[0]);
    expect(disabled).toContain('原问题已结束');
    expect(disabled).not.toMatch(/"button"|"form"|Which branch/);
    for (const label of ['Enter', '↖ 刷新', '↑']) {
      expect(await h.click('om_original', card, label)).toMatchObject({ toast: { type: 'warning' } });
    }
    expect(await h.listener({
      messageId: 'om_original', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { tag: 'button', name, formValue: { manual_text: 'stale' } },
    })).toMatchObject({ toast: { type: 'warning' } });
    expect(h.onAction).not.toHaveBeenCalled();
  });

  it('rejects a collapsed question after withdrawal even if the card cannot be edited', async () => {
    const h = await manualBridge('? 1 question\n    ⇧← to answer');
    const card = await h.send('om_folded');
    mocks.updateCard.mockRejectedValueOnce(new Error('edit unavailable'));
    h.gateway.syncManualQuestion('oc_1', 'live', undefined);
    await h.click('om_folded', card, '展开问题 Shift+←');
    await h.click('om_folded', card, '↖ 刷新');
    expect(h.onAction).not.toHaveBeenCalled();
  });

  it('keeps the refreshed folded remote usable after a duplicate callback without a form', async () => {
    const h = await manualBridge('? 1 question\n    ⇧← to answer');
    const card = await h.send('om_folded');
    await h.click('om_folded', card, '↖ 刷新');
    await new Promise((resolve) => setImmediate(resolve));
    expect(await h.click('om_folded', card, '↖ 刷新')).toMatchObject({ toast: { type: 'warning' } });
    expect(mocks.updateCard).toHaveBeenCalledTimes(1);
    const refreshed = (mocks.updateCard.mock.calls[0] as unknown as [string, object])[1];
    await h.click('om_folded', refreshed, '展开问题 Shift+←');
    expect(h.onAction).toHaveBeenCalledTimes(2);
  });

  it('does not activate a question that was answered while its card was being sent', async () => {
    const h = await manualBridge();
    const old = await h.send('om_old', { ...h.view, screen: detectCodexScreen('› '), output: '› ' });
    mocks.send.mockClear();
    let finish!: (result: { messageId: string }) => void;
    mocks.send.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = h.gateway.sendManual('oc_1', h.view);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    const card = (mocks.send.mock.calls[0] as unknown as [string, { card: object }])[1].card;
    h.gateway.syncManualQuestion('oc_1', 'live', undefined);
    finish({ messageId: 'om_late' });
    await pending;
    expect(JSON.stringify(mocks.updateCard.mock.calls.at(-1))).toContain('原问题已结束');
    await h.click('om_late', card, 'Enter');
    await h.click('om_old', old, 'Enter');
    expect(h.onAction).not.toHaveBeenCalled();
  });

  it('disables a completed question again after a stale Feishu refresh overwrites its message', async () => {
    const h = await manualBridge();
    const card = await h.send('om_original');
    let finish!: () => void;
    mocks.updateCard.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    await h.click('om_original', card, '↖ 刷新');
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    h.gateway.syncManualQuestion('oc_1', 'live', 'replacement');
    await h.click('om_original', card, 'Enter');
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.updateCard).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(mocks.updateCard.mock.calls.at(-1))).toContain('原问题已结束');
    await h.click('om_original', card, '↓');
    expect(h.onAction).toHaveBeenCalledTimes(1);
  });

  it('leaves ordinary remotes on their original ten minute expiry', async () => {
    vi.useFakeTimers();
    try {
      const h = await manualBridge('› ');
      const card = await h.send('om_shell');
      h.gateway.syncManualQuestion('oc_1', 'live', 'a');
      h.gateway.syncManualQuestion('oc_1', 'live', undefined);
      expect(mocks.updateCard).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
      await h.click('om_shell', card, '↖ 刷新');
      expect(h.onAction).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('rejects manual callbacks after a daemon restart, even with the same secret and terminal', async () => {
    const old = await manualBridge();
    const card = await old.send('om_old');
    const restarted = await manualBridge();
    await restarted.click('om_old', card, 'Enter');
    await restarted.click('om_old', card, '↖ 刷新');
    expect(restarted.onAction).not.toHaveBeenCalled();
    const current = await restarted.send('om_current');
    await restarted.click('om_current', current, 'Enter');
    expect(restarted.onAction).toHaveBeenCalledTimes(1);
  });

  it('blocks replaced collapsed controls even if Feishu cannot update the original message', async () => {
    const h = await manualBridge('? 1 question\n    ⇧← to answer');
    const first = await h.send('om_a');
    mocks.updateCard.mockRejectedValueOnce(new Error('update no longer allowed'));
    const second = await h.send('om_b');
    await h.click('om_a', first, '展开问题 Shift+←');
    expect(h.onAction).not.toHaveBeenCalled();
    await h.click('om_b', second, '展开问题 Shift+←');
    expect(h.onAction).toHaveBeenCalledTimes(1);
  });

  it('does not reactivate a superseded card when an older refresh finishes late', async () => {
    const h = await manualBridge();
    let finish!: (result: LarkActionResult) => void;
    h.onAction.mockImplementationOnce(async () => new Promise((resolve) => { finish = resolve; }));
    const first = await h.send('om_a');
    await h.click('om_a', first, '↖ 刷新');
    const second = await h.send('om_b');
    finish({ type: 'manual', content: 'updated', view: h.view });
    await new Promise((resolve) => setImmediate(resolve));
    await h.click('om_a', first, 'Enter');
    expect(h.onAction).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.updateCard.mock.calls)).not.toContain('输入并提交');
    await h.click('om_b', second, 'Enter');
    expect(h.onAction).toHaveBeenCalledTimes(2);
  });

  it('keeps the newest successful issue when the previous send completes out of order', async () => {
    const h = await manualBridge();
    let finish!: (result: { messageId: string }) => void;
    mocks.send.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const older = h.gateway.sendManual('oc_1', h.view);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    const first = (mocks.send.mock.calls[0] as unknown as [string, { card: object }])[1].card;
    const latest = await h.send('om_latest');
    finish({ messageId: 'om_late' });
    await older;
    expect(mocks.updateCard).toHaveBeenCalledWith('om_late', expect.any(Object));
    await h.click('om_late', first, 'Enter');
    expect(h.onAction).not.toHaveBeenCalled();
    await h.click('om_latest', latest, 'Enter');
    expect(h.onAction).toHaveBeenCalledTimes(1);
  });

  it('keeps the active remote independent for each chat and managed session', async () => {
    const h = await manualBridge();
    const otherChat = await h.send('om_other_chat', h.view, 'oc_2');
    const otherSession = await h.send('om_other_session', {
      ...h.view, session: { ...h.view.session, id: 'elsewhere', paneId: '%8' },
    });
    await h.send('om_first');
    await h.send('om_last');
    expect(mocks.updateCard).toHaveBeenCalledTimes(1);
    const disabled = (mocks.updateCard.mock.calls[0] as unknown as [string, object]);
    expect(disabled[0]).toBe('om_first');
    expect(JSON.stringify(disabled[1])).toContain('手动遥控卡已失效');
    expect(JSON.stringify(disabled[1])).not.toContain('"button"');
    await h.click('om_other_chat', otherChat, 'Enter', 'oc_2');
    await h.click('om_other_session', otherSession, 'Enter');
    expect(h.onAction).toHaveBeenCalledTimes(2);
  });

  it('retains the new card if an in-flight UI update from the old one finishes last', async () => {
    const h = await manualBridge();
    const first = await h.send('om_first');
    let finish!: () => void;
    mocks.updateCard.mockImplementationOnce(async () => new Promise<undefined>((resolve) => {
      finish = () => resolve(undefined);
    }));
    await h.click('om_first', first, '↖ 刷新');
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledTimes(1));
    const next = await h.send('om_next');
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.stringify(mocks.updateCard.mock.calls.at(-1))).toContain('手动遥控卡已失效');
    const oldName = JSON.stringify(first).match(/"name":"(submit_[a-f0-9]+)"/)?.[1];
    await h.listener({ messageId: 'om_first', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { name: oldName, formValue: { manual_text: 'obsolete' }, tag: 'button' } });
    expect(h.onAction).toHaveBeenCalledTimes(1);
    await h.click('om_next', next, 'Enter');
    expect(h.onAction).toHaveBeenCalledTimes(2);
  });

  it('keeps question buttons and free-text submissions working overnight while the original editor is open', async () => {
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    vi.useFakeTimers();
    try {
      const session = {
        id: 'assistant', agent: 'codex' as const, sessionName: 'lca-assistant', paneId: '%7',
        cwd: '/tmp', agentVersion: 'test', updatedAt: 1,
      };
      const view = (raw: string) => ({
        session, screen: { ...detectCodexScreen(raw), questionId: 'original' }, output: raw, capturedAt: new Date(),
      });
      const first = view('? 1 question · 5s\n    ⇧← to answer');
      const second = view('Which branch?\n\nType your answer\n\nenter submit   ⌃] skip   ⇧→ main prompt');
      const third = view('Which branch?\n\nmain\n\nenter submit   ⌃] skip   ⇧→ main prompt');
      const actions: SignedAction[] = [];
      const gateway = new LarkGateway({
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', traex: 'traex', claude: 'claude' },
      }, { appSecret: 'secret', callbackSecret: 'callback' }, {
        onMessage: async () => undefined,
        onAction: async (_event, action) => {
          actions.push(action);
          return { type: 'manual', content: 'updated', view: actions.length === 1 ? second : third };
        },
      });
      gateway.syncManualQuestion('oc_1', session.id, 'original');
      await gateway.sendManual('oc_1', first);
      const sentCard = (mocks.send.mock.calls as unknown as Array<[string, { card: object }]>)[0]![1].card;
      expect(JSON.stringify(sentCard)).not.toContain('输入并提交');
      const open = findCallbackValue(sentCard, '展开问题 Shift+←');
      const listener = mocks.listeners.get('cardAction')!;
      const event = { messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' } };
      vi.setSystemTime(Date.now() + 86_400_000);
      await listener({ ...event, action: { value: open, tag: 'button' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions[0]).toMatchObject({ action: 'shift-left', ...manualTarget(session, first.screen), questionId: 'original' });
      const updates = mocks.updateCard.mock.calls as unknown as Array<[string, object]>;
      const updated = updates[0]![1];
      expect(findCallbackValue(updated, 'Enter')).toMatchObject(manualTarget(session, second.screen));
      const name = JSON.stringify(updated).match(/"name":"(submit_[a-f0-9]+)"/)?.[1];
      expect(name).toBeDefined();
      vi.setSystemTime(Date.now() + 86_400_000);
      const submit = { ...event, action: { tag: 'button', name, formValue: { manual_text: 'main' } } };
      await listener(submit);
      await vi.advanceTimersByTimeAsync(0);
      expect(actions[1]).toMatchObject({ action: 'submit', ...manualTarget(session, second.screen), questionId: 'original' });
      expect(JSON.stringify(updates[1]![1])).not.toContain(name);
      expect(await listener(submit)).toMatchObject({ toast: { content: expect.stringContaining('/manual') } });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions).toHaveLength(2);
      expect(updates).toHaveLength(2);
      const nextName = JSON.stringify(updates[1]![1]).match(/"name":"(submit_[a-f0-9]+)"/)?.[1];
      await listener({ ...submit, action: { ...submit.action, name: nextName } });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions[2]).toMatchObject({ action: 'submit', ...manualTarget(session, third.screen) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('acknowledges a manual close immediately and explicitly updates the original card', async () => {
    mocks.send.mockClear();
    mocks.updateCard.mockClear();
    const { LarkGateway } = await import('../../src/lark/gateway.js');
    const session = {
      id: 'assistant', agent: 'codex' as const, sessionName: 'lca-assistant', paneId: '%7',
      cwd: '/tmp', agentVersion: 'test', updatedAt: 1,
    };
    const screen = {
      state: 'unknown' as const, confidence: 0.4, normalized: 'unknown prompt', fingerprint: 'manual-fp',
      evidence: [], actions: [], hasDraftInput: false,
    };
    const view = { session, screen, output: 'unknown prompt', capturedAt: new Date(), mode: 'explicit' as const };
    const handler: LarkGatewayHandler = {
      onMessage: async () => undefined,
      onAction: vi.fn(async () => ({
        type: 'manual' as const, content: '已结束手动遥控。', view: { ...view, state: 'exited' as const },
      })),
    };
    const gateway = new LarkGateway(
      {
        tenant: 'feishu', appId: 'app', tmuxBinary: 'tmux', pollIntervalMs: 100, workspaceRoots: [],
        agentBinaries: { codex: 'codex', 'traex': 'traex', 'claude': 'claude' },
      },
      { appSecret: 'secret', callbackSecret: 'callback' },
      handler,
    );
    await gateway.sendManual('oc_1', view);
    const sendCalls = mocks.send.mock.calls as unknown as Array<[string, { card: unknown }]>;
    const sentCard = sendCalls.at(-1)?.[1].card;
    const closeAction = findCallbackValue(sentCard, '结束遥控');
    const listener = mocks.listeners.get('cardAction');
    const response = await listener?.({
      messageId: 'om_form', chatId: 'oc_1', operator: { openId: 'ou_1' },
      action: { value: closeAction, tag: 'button' },
    });
    expect(response).toEqual({ toast: { type: 'success', content: '正在操作本地终端…' } });
    await vi.waitFor(() => expect(mocks.updateCard).toHaveBeenCalledWith('om_form', expect.any(Object)));
  });
});

function findCallbackValue(value: unknown, label: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const text = record.text as Record<string, unknown> | undefined;
  if (text?.content === label) {
    const behaviors = record.behaviors as Array<Record<string, unknown>> | undefined;
    return behaviors?.[0]?.value;
  }
  for (const child of Object.values(record)) {
    if (Array.isArray(child)) {
      for (const item of child) {
        const found = findCallbackValue(item, label);
        if (found) return found;
      }
    } else {
      const found = findCallbackValue(child, label);
      if (found) return found;
    }
  }
  return undefined;
}
