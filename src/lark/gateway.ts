import { randomUUID } from 'node:crypto';
import {
  createLarkChannel,
  type CardActionEvent,
  type LarkChannel,
  type NormalizedMessage,
} from '@larksuite/channel';
import type { AppConfig, AppSecrets, ManagedSession } from '../core/model.js';
import type { RuntimeStatus } from '../daemon/protocol.js';
import type { ScreenDetection } from '../screen/detector.js';
import type { AgentId } from '../agents/types.js';
import type { ResumePickerView } from '../screen/resume-picker.js';
import type { StartSessionRequest } from '../session/start-request.js';
import type { SessionStartupFailure } from '../session/startup-failure.js';
import type { SessionCreateView } from '../workspace/session-create.js';
import { ActionSigner, type SignedAction } from './action-signing.js';
import {
  CHOICE_FORM_SUBMIT_ACTION,
  choiceCard,
  choiceFormSubmitName,
  expiredActionCard,
  handledActionCard,
  interactionInputCard,
  manualControlCard,
  manualFormName,
  manualTarget,
  supersededManualCard,
  MANUAL_SUBMIT_ACTION,
  MANUAL_TYPE_ACTION,
  SESSION_CREATE_SUBMIT_ACTION,
  sessionCreateCard,
  sessionCreateFailureCard,
  sessionCreateOpenedCard,
  sessionCreateProgressCard,
  sessionCreateResultCard,
  sessionStartupFailureCard,
  type ManualControlView,
  sessionPickerCard,
  resumePickerCard,
  startupConflictCard,
  statusCard,
  stopCard,
} from './cards.js';

export interface LarkGatewayHandler {
  onMessage(message: NormalizedMessage): Promise<void>;
  onAction(event: CardActionEvent, action: SignedAction): Promise<LarkActionResult>;
  onResumePickerDeliveryFailure?(session: ManagedSession): Promise<void>;
}

export type LarkActionResult =
  | { type: 'error'; content: string; notifyIfRetired?: boolean }
  | { type: 'success'; content: string }
  | { type: 'awaiting-input'; content: string; agent: AgentId; label: string }
  | { type: 'refresh'; content: string; screen: ScreenDetection; paneId: string; agent: AgentId }
  | { type: 'manual'; content: string; view: ManualControlView }
  | { type: 'session-create-form'; content: string; view: SessionCreateView; sessions?: ManagedSession[]; activeSessionId?: string }
  | { type: 'session-created'; content: string; session: ManagedSession }
  | { type: 'session-start-failed'; content: string; failure: SessionStartupFailure }
  | { type: 'resume-picker'; content: string; session: ManagedSession; picker: ResumePickerView }
  | { type: 'startup-conflict'; content: string; request: StartSessionRequest; owner: ManagedSession }
  | {
      type: 'session-picker'; content: string; sessions: ManagedSession[]; activeSessionId?: string;
      confirmingStopSessionId?: string; page?: number;
    };

export interface RemoteGateway {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  startProcessing(message: NormalizedMessage): Promise<void>;
  sendText(chatId: string, text: string): Promise<unknown>;
  sendMarkdown(chatId: string, markdown: string): Promise<unknown>;
  sendChoice(chatId: string, paneId: string, screen: ScreenDetection, agent: AgentId): Promise<unknown>;
  updateChoice(messageId: string, chatId: string, paneId: string, screen: ScreenDetection, agent: AgentId): Promise<unknown>;
  completeChoiceInput(messageId: string, action: SignedAction, content: string): Promise<unknown>;
  sendManual(chatId: string, view: ManualControlView): Promise<unknown>;
  isCurrentManualCard?(event: CardActionEvent, action: SignedAction): boolean;
  syncManualQuestion?(chatId: string, sessionId: string, questionId?: string): void;
  sendStatus(chatId: string, status: RuntimeStatus): Promise<unknown>;
  sendSessionPicker(chatId: string, sessions: ManagedSession[], activeSessionId?: string): Promise<unknown>;
  sendResumePicker(chatId: string, session: ManagedSession, picker: ResumePickerView): Promise<unknown>;
  sendStartupConflict(chatId: string, request: StartSessionRequest, owner: ManagedSession): Promise<unknown>;
  sendSessionCreate(chatId: string, view: SessionCreateView): Promise<unknown>;
  sendSessionStartupFailure(chatId: string, failure: SessionStartupFailure): Promise<unknown>;
  sendStopConfirmation(chatId: string, paneId: string, fingerprint: string, agent: AgentId): Promise<unknown>;
}

export type GatewayFactory = (config: AppConfig, secrets: AppSecrets, handler: LarkGatewayHandler) => RemoteGateway;

interface ManualCardIssue {
  sequence: number;
  snapshotId: string;
}

function manualCardKey(chatId: string, sessionId: string): string {
  return JSON.stringify([chatId, sessionId]);
}

function isManualCallback(action: SignedAction): boolean {
  // Startup remotes can also contain session and resume-picker controls.
  return action.kind === 'manual' || Boolean(action.snapshotId?.startsWith('manual:'));
}

export class LarkGateway implements RemoteGateway {
  private readonly channel: LarkChannel;
  private readonly signer: ActionSigner;
  private readonly formActions = new Map<string, Map<string, SignedAction>>();
  private readonly formActionsInFlight = new Set<string>();
  private manualSequence = 0;
  private readonly manualCards = new Map<string, ManualCardIssue & {
    messageId: string; active: boolean; questionId?: string;
  }>();
  private readonly pendingQuestions = new Map<string, string>();
  private readonly processingReactions = new Map<string, {
    messageId: string;
    reactionId: string;
    timer: ReturnType<typeof setTimeout>;
    generation: number;
  }>();
  private readonly processingGenerations = new Map<string, number>();

  constructor(config: AppConfig, secrets: AppSecrets, private readonly handler: LarkGatewayHandler) {
    this.signer = new ActionSigner(secrets.callbackSecret);
    this.channel = createLarkChannel({
      appId: config.appId,
      appSecret: secrets.appSecret,
      domain: config.tenant === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
      source: 'lark-coding-assistant',
      policy: { dmMode: 'open', requireMention: false, respondToMentionAll: false },
      safety: { chatQueue: { enabled: true, mergeWhileBusy: false } },
      httpTimeoutMs: 30_000,
      respectProxyEnv: true,
    });
    this.channel.on('message', async (message) => this.handler.onMessage(message));
    this.channel.on('cardAction', async (event) => {
      console.error(`[lca] card action received: tag=${event.action.tag ?? 'unknown'} name=${event.action.name ?? '-'} message=${event.messageId}`);
      const mappedFormAction = event.action.formValue && event.action.name
        ? this.formActions.get(event.messageId)?.get(event.action.name)
        : undefined;
      const action = this.signer.verify(event.action.value, event.chatId)
        ?? (mappedFormAction ? this.signer.verify(mappedFormAction, event.chatId) : undefined);
      if (!action) {
        if (this.formActionsInFlight.has(event.messageId)) {
          return { toast: { type: 'warning', content: '操作正在处理中，请稍候。' } };
        }
        // A previous form or a duplicate button can arrive after the same card
        // has been updated in place. Leave the current question usable.
        const questionCard = [...this.manualCards.values()].some((card) => card.questionId && card.messageId === event.messageId);
        if (questionCard
          || /^(?:type|submit)_[a-f0-9]{24}$/.test(event.action.name ?? '')) {
          return { toast: { type: 'warning', content: '旧操作已失效，请核对当前问题或发送 /manual 获取最新卡片。' } };
        }
        console.error(`[lca] card action rejected: signature or mapping invalid for message=${event.messageId}`);
        void this.markExpiredCard(event);
        return { toast: { type: 'error', content: '卡片或按钮已失效，请获取最新卡片。' } };
      }
      if (isManualCallback(action) && !this.isCurrentManualCard(event, action)) {
        console.error(`[lca] rejected obsolete manual control: message=${event.messageId}`);
        return { toast: { type: 'warning', content: '遥控卡已失效，请使用最新卡片或发送 /manual。' } };
      }
      if (event.action.formValue || isManualCallback(action) || action.kind === 'session-create'
        || action.kind === 'startup-conflict' || action.kind === 'resume-picker'
        || action.kind === 'session-stop' || action.kind === 'session-start-error') {
        if (this.formActionsInFlight.has(event.messageId)) {
          return { toast: { type: 'warning', content: inFlightToast(action) } };
        }
        this.formActionsInFlight.add(event.messageId);
        void this.handleDeferredCardAction(event, action).finally(() => {
          this.formActionsInFlight.delete(event.messageId);
        });
        return { toast: { type: 'success', content: progressToast(action) } };
      }
      const result = await this.handler.onAction(event, action);
      if (result.type === 'error') return { toast: result };
      if (result.type === 'session-create-form') {
        this.rememberSessionCreateFormActions(event.messageId, event.chatId, result.view);
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: sessionCreateCard(result.view) },
        };
      }
      if (result.type === 'manual') {
        const issue = this.newManualIssue();
        const card = manualControlCard(event.chatId, result.view, this.signer, issue.snapshotId);
        this.activateManualCard(event.messageId, event.chatId, result.view, issue);
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: card },
        };
      }
      if (result.type === 'refresh') {
        this.rememberFormActions(event.messageId, event.chatId, result.paneId, result.screen, result.agent);
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: choiceCard(event.chatId, result.paneId, result.screen, this.signer, result.agent) },
        };
      }
      if (result.type === 'awaiting-input') {
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: interactionInputCard(result.agent, result.label) },
        };
      }
      if (result.type === 'session-created') {
        this.formActions.delete(event.messageId);
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: sessionCreateResultCard(true, result.content, result.session) },
        };
      }
      if (result.type === 'session-start-failed') {
        return {
          toast: { type: 'error', content: result.content },
          card: { type: 'raw', data: sessionStartupFailureCard(event.chatId, result.failure, this.signer) },
        };
      }
      if (result.type === 'resume-picker') {
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: resumePickerCard(event.chatId, result.session, result.picker, this.signer) },
        };
      }
      if (result.type === 'startup-conflict') {
        return {
          toast: { type: 'warning', content: result.content },
          card: { type: 'raw', data: startupConflictCard(event.chatId, requestSession(result.request), result.owner, this.signer) },
        };
      }
      if (result.type === 'session-picker') {
        return {
          toast: { type: 'success', content: result.content },
          card: { type: 'raw', data: sessionPickerCard(
            event.chatId, result.sessions, result.activeSessionId, this.signer, result.confirmingStopSessionId,
            true, result.page ?? 0,
          ) },
        };
      }
      return {
        toast: result,
        card: { type: 'raw', data: handledActionCard(action, result.content) },
      };
    });
  }

  private async handleDeferredCardAction(event: CardActionEvent, action: SignedAction): Promise<void> {
    let resumeDeliverySession: ManagedSession | undefined;
    try {
      if (action.kind === 'session-create' && action.action === 'submit') {
        await this.updateCardAfterAction(event.messageId, sessionCreateProgressCard());
      }
      const result = await this.handler.onAction(event, action);
      // A replacement can win while the terminal is repainting. Never let the
      // response to an old refresh make its message interactive again.
      const source = this.currentManualCard(event, action);
      if (isManualCallback(action) && !source) {
        // The old card can no longer show why a queued submission was stopped.
        if (result.type === 'error' && result.notifyIfRetired) await this.sendMessage(event.chatId, { text: result.content });
        return;
      }
      if (source && result.type !== 'manual' && result.type !== 'error') {
        source.active = false;
        this.formActions.delete(event.messageId);
      }
      if (result.type === 'error') {
        if (action.kind === 'session-create') {
          await this.updateCardAfterAction(
            event.messageId,
            sessionCreateFailureCard(event.chatId, result.content, this.signer),
          );
          this.formActions.delete(event.messageId);
          return;
        }
        await this.sendMessage(event.chatId, { text: `卡片操作未完成：${result.content}` });
        return;
      }
      if (result.type === 'session-created') {
        await this.updateCardAfterAction(event.messageId, sessionCreateResultCard(true, result.content, result.session));
        this.formActions.delete(event.messageId);
        return;
      }
      if (result.type === 'session-start-failed') {
        await this.updateCardAfterAction(
          event.messageId,
          sessionStartupFailureCard(event.chatId, result.failure, this.signer),
        );
        this.formActions.delete(event.messageId);
        return;
      }
      if (result.type === 'resume-picker') {
        if (result.session.startupRecovery || action.kind === 'session-create') resumeDeliverySession = result.session;
        await this.updateCardAfterAction(event.messageId, resumePickerCard(event.chatId, result.session, result.picker, this.signer));
        return;
      }
      if (result.type === 'startup-conflict') {
        await this.updateCardAfterAction(
          event.messageId,
          startupConflictCard(event.chatId, requestSession(result.request), result.owner, this.signer),
        );
        return;
      }
      if (result.type === 'session-picker') {
        if (action.kind === 'session-start-error') {
          await this.sendMessage(event.chatId, { card: sessionPickerCard(
            event.chatId, result.sessions, result.activeSessionId, this.signer, result.confirmingStopSessionId,
            true, result.page ?? 0,
          ) });
          return;
        }
        await this.updateCardAfterAction(event.messageId, sessionPickerCard(
          event.chatId, result.sessions, result.activeSessionId, this.signer, result.confirmingStopSessionId,
          true, result.page ?? 0,
        ));
        return;
      }
      if (result.type === 'session-create-form') {
        if (action.kind === 'session-create' && action.action !== 'open') {
          await this.updateCardAfterAction(event.messageId, sessionCreateCard(result.view));
          this.rememberSessionCreateFormActions(event.messageId, event.chatId, result.view);
          return;
        }
        const sent = await this.sendMessage(event.chatId, { card: sessionCreateCard(result.view) });
        this.rememberSessionCreateFormActions(sent.messageId, event.chatId, result.view);
        const sourceCard = action.kind === 'session-create' && result.sessions
          ? sessionPickerCard(event.chatId, result.sessions, result.activeSessionId, this.signer, undefined, false)
          : sessionCreateOpenedCard();
        await this.updateCardAfterAction(event.messageId, sourceCard).catch(async (error) => {
          const detail = cardErrorDetail(error);
          console.error(`[lca] failed to retire session-create source card: message=${event.messageId} detail=${detail}`);
          await this.sendMessage(event.chatId, {
            text: '新建表单已发送，但原卡片状态更新失败；请使用最新的“新建 Coding Session”卡片继续操作。',
          }).catch(() => undefined);
        });
        return;
      }
      if (result.type === 'refresh') {
        await this.updateCardAfterAction(
          event.messageId,
          choiceCard(event.chatId, result.paneId, result.screen, this.signer, result.agent),
        );
        this.rememberFormActions(event.messageId, event.chatId, result.paneId, result.screen, result.agent);
        return;
      }
      if (result.type === 'manual') {
        if (result.view.session.startupRecovery) resumeDeliverySession = result.view.session;
        if (source?.questionId && source.questionId !== result.view.screen.questionId) {
          source.active = false;
          this.retireManualCard(event.messageId, true);
          return;
        }
        const issue = source ?? this.newManualIssue();
        const updated = await this.updateCardAfterAction(
          event.messageId,
          manualControlCard(event.chatId, result.view, this.signer, issue.snapshotId),
          source ? () => this.currentManualCard(event, action) === source : undefined,
        );
        if (!updated) return;
        this.activateManualCard(event.messageId, event.chatId, result.view, issue);
        return;
      }
      if (result.type === 'awaiting-input') {
        await this.updateCardAfterAction(event.messageId, interactionInputCard(result.agent, result.label));
        return;
      }
      await this.updateCardAfterAction(event.messageId, handledActionCard(action, result.content));
    } catch (error) {
      const detail = cardErrorDetail(error);
      if (resumeDeliverySession) {
        await this.handler.onResumePickerDeliveryFailure?.(resumeDeliverySession).catch((cleanupError) => {
          console.error(`[lca] resume recovery delivery failed: session=${resumeDeliverySession?.id} detail=${cardErrorDetail(cleanupError)}`);
        });
      }
      if (action.kind === 'session-create') this.formActions.delete(event.messageId);
      console.error(`[lca] deferred card action failed: kind=${action.kind} action=${action.action} message=${event.messageId} detail=${detail}`);
      await this.sendMessage(event.chatId, {
        text: resumeDeliverySession
          ? `Session「${resumeDeliverySession.id}」终端已保留，卡片同步失败：${detail}。请通过 /sessions 连接，再发送 /manual。`
          : action.kind === 'session-create'
          ? `新建 Session 表单打开失败：${detail}。请重新发送 /sessions，或直接使用 /start 命令。`
          : action.kind === 'manual'
            ? '遥控卡更新失败，操作可能已执行。请发送 /manual 确认当前画面再继续。'
            : `卡片操作同步失败：${detail}`,
      }).catch(() => undefined);
    }
  }

  // Retry only the already-rendered card. The terminal action has run once.
  // A retired remote must not regain controls while an edit is backing off.
  private async updateCardAfterAction(
    messageId: string,
    card: object,
    stillCurrent?: () => boolean,
  ): Promise<boolean> {
    const retryDelays = [300, 800, 1_600];
    for (let attempt = 0; ; attempt++) {
      if (stillCurrent?.() === false) return false;
      try {
        await this.channel.updateCard(messageId, card);
      } catch (error) {
        if (stillCurrent?.() === false) return false;
        const delay = retryDelays[attempt];
        if (delay === undefined || !cardActionLocked(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (attempt > 0) console.info(`[lca] card update recovered after lock: message=${messageId} retries=${attempt}`);
      return true;
    }
  }

  private async markExpiredCard(event: CardActionEvent): Promise<void> {
    try {
      await this.updateCardAfterAction(event.messageId, expiredActionCard());
    } catch (error) {
      const detail = cardErrorDetail(error);
      console.error(`[lca] failed to mark expired card: message=${event.messageId} detail=${detail}`);
      await this.sendMessage(event.chatId, {
        text: '卡片或按钮已失效，请重新发送对应命令获取最新卡片。终端操作可发送 /manual，Session 相关操作可发送 /sessions。',
      }).catch(() => undefined);
    }
  }

  connect(): Promise<void> {
    return this.channel.connect();
  }

  async disconnect(): Promise<void> {
    const chats = new Set([...this.processingGenerations.keys(), ...this.processingReactions.keys()]);
    await Promise.all([...chats].map((chatId) => this.clearProcessing(chatId)));
    await this.channel.disconnect();
  }

  async startProcessing(message: NormalizedMessage): Promise<void> {
    await this.clearProcessing(message.chatId);
    const generation = this.processingGenerations.get(message.chatId) ?? 0;
    try {
      const reactionId = await this.channel.addReaction(message.messageId, 'Typing');
      if (this.processingGenerations.get(message.chatId) !== generation) {
        await this.removeProcessingReaction(message.messageId, reactionId);
        return;
      }
      const timer = setTimeout(() => {
        void this.clearProcessing(message.chatId, generation);
      }, 10 * 60_000);
      timer.unref?.();
      this.processingReactions.set(message.chatId, { messageId: message.messageId, reactionId, timer, generation });
    } catch (error) {
      console.error(`[lca] failed to add processing reaction: chat=${message.chatId} message=${message.messageId} detail=${cardErrorDetail(error)}`);
    }
  }

  sendText(chatId: string, text: string): Promise<unknown> {
    return this.sendMessage(chatId, { text });
  }

  sendMarkdown(chatId: string, markdown: string): Promise<unknown> {
    return this.sendMessage(chatId, { markdown });
  }

  async sendChoice(chatId: string, paneId: string, screen: ScreenDetection, agent: AgentId): Promise<unknown> {
    const result = await this.sendMessage(chatId, { card: choiceCard(chatId, paneId, screen, this.signer, agent) });
    this.rememberFormActions(result.messageId, chatId, paneId, screen, agent);
    return result;
  }

  async updateChoice(messageId: string, chatId: string, paneId: string, screen: ScreenDetection, agent: AgentId): Promise<void> {
    await this.channel.updateCard(messageId, choiceCard(chatId, paneId, screen, this.signer, agent));
    this.rememberFormActions(messageId, chatId, paneId, screen, agent);
  }

  async completeChoiceInput(messageId: string, action: SignedAction, content: string): Promise<void> {
    await this.channel.updateCard(messageId, handledActionCard(action, content));
    this.formActions.delete(messageId);
  }

  async sendManual(chatId: string, view: ManualControlView): Promise<unknown> {
    const issue = this.newManualIssue();
    const result = await this.sendMessage(chatId, { card: manualControlCard(chatId, view, this.signer, issue.snapshotId) });
    this.activateManualCard(result.messageId, chatId, view, issue);
    return result;
  }

  isCurrentManualCard(event: CardActionEvent, action: SignedAction): boolean {
    return Boolean(this.currentManualCard(event, action));
  }

  syncManualQuestion(chatId: string, sessionId: string, questionId?: string): void {
    const key = manualCardKey(chatId, sessionId);
    if (questionId) this.pendingQuestions.set(key, questionId);
    else this.pendingQuestions.delete(key);
    const current = this.manualCards.get(key);
    if (current?.active && current.questionId && current.questionId !== questionId) {
      // Revoke callbacks synchronously, even if the message edit is delayed or fails.
      current.active = false;
      this.retireManualCard(current.messageId, true);
    }
  }

  private currentManualCard(event: CardActionEvent, action: SignedAction) {
    if (event.chatId !== action.chatId || !action.sessionId || !action.snapshotId) return undefined;
    const current = this.manualCards.get(manualCardKey(event.chatId, action.sessionId));
    return current?.active && current.messageId === event.messageId && current.snapshotId === action.snapshotId
      && current.questionId === action.questionId
      ? current : undefined;
  }

  private newManualIssue(): ManualCardIssue {
    return { sequence: ++this.manualSequence, snapshotId: `manual:${randomUUID()}` };
  }

  private retireManualCard(messageId: string, questionEnded = false): void {
    this.formActions.delete(messageId);
    // Removing the buttons is best effort. The callback check is authoritative
    // even if the old message can no longer be edited by Feishu.
    void this.updateCardAfterAction(messageId, supersededManualCard(questionEnded)).catch((error) => {
      console.error(`[lca] could not disable old remote: message=${messageId} detail=${cardErrorDetail(error)}`);
    });
  }

  private activateManualCard(messageId: string, chatId: string, view: ManualControlView, issue: ManualCardIssue): void {
    const key = manualCardKey(chatId, view.session.id);
    const previous = this.manualCards.get(key);
    const target = manualTarget(view.session, view.screen);
    const questionEnded = Boolean(target.questionId && this.pendingQuestions.get(key) !== target.questionId);
    // Only a successful send can replace the current card. A slow earlier send
    // or in-place update must not reverse the order in which cards were issued.
    if (previous && (previous.sequence > issue.sequence || (previous.sequence === issue.sequence && !previous.active))) {
      this.retireManualCard(messageId, questionEnded);
      return;
    }
    // Even a question that ended during delivery supersedes older remotes.
    // Keep the new sequence inactive so a late update can't restore either one.
    const active = !questionEnded && view.state !== 'recovered' && view.state !== 'exited';
    this.manualCards.set(key, { ...issue, messageId, active, questionId: target.questionId });
    if (previous?.active && previous.messageId !== messageId) this.retireManualCard(previous.messageId);
    if (questionEnded) {
      this.retireManualCard(messageId, true);
      return;
    }
    if (!active || view.screen.asyncQuestion?.mode === 'collapsed') {
      this.formActions.delete(messageId);
      return;
    }
    const common = {
      kind: 'manual' as const,
      sessionId: view.session.id,
      snapshotId: issue.snapshotId,
      manualMode: view.mode ?? 'fallback',
      agent: view.session.agent,
      paneId: view.session.paneId,
      ...target,
      chatId,
    };
    this.formActions.set(messageId, new Map([MANUAL_TYPE_ACTION, MANUAL_SUBMIT_ACTION].map((action) => [
      manualFormName(action, target), this.signer.sign({ ...common, action }, 10 * 60_000),
    ])));
  }

  private rememberSessionCreateFormActions(messageId: string, chatId: string, view: SessionCreateView): void {
    const actions = new Map<string, SignedAction>();
    actions.set(SESSION_CREATE_SUBMIT_ACTION, this.signer.sign({
      kind: 'session-create', agent: view.draft.agent, action: 'submit', paneId: '', fingerprint: view.mode, chatId,
      snapshotId: view.snapshotId, page: view.page,
    }, 10 * 60_000));
    this.formActions.set(messageId, actions);
  }

  private rememberFormActions(
    messageId: string,
    chatId: string,
    paneId: string,
    screen: ScreenDetection,
    agent: AgentId,
  ): void {
    if (screen.interaction?.semantics?.activation !== 'toggle') {
      this.formActions.delete(messageId);
      return;
    }
    const actions = new Map<string, SignedAction>();
    actions.set(choiceFormSubmitName(), this.signer.sign({
      kind: 'choice',
      interactionKind: screen.interaction?.kind,
      agent,
      action: CHOICE_FORM_SUBMIT_ACTION,
      paneId,
      fingerprint: screen.interaction?.revision ?? screen.fingerprint,
      chatId,
    }));
    this.formActions.set(messageId, actions);
    while (this.formActions.size > 256) {
      const oldest = this.formActions.keys().next().value;
      if (!oldest) break;
      this.formActions.delete(oldest);
    }
  }

  sendStatus(chatId: string, status: RuntimeStatus): Promise<unknown> {
    return this.sendMessage(chatId, { card: statusCard(status) });
  }

  sendSessionPicker(chatId: string, sessions: ManagedSession[], activeSessionId?: string): Promise<unknown> {
    return this.sendMessage(chatId, { card: sessionPickerCard(chatId, sessions, activeSessionId, this.signer) });
  }

  sendResumePicker(chatId: string, session: ManagedSession, picker: ResumePickerView): Promise<unknown> {
    return this.sendMessage(chatId, { card: resumePickerCard(chatId, session, picker, this.signer) });
  }

  sendStartupConflict(chatId: string, request: StartSessionRequest, owner: ManagedSession): Promise<unknown> {
    return this.sendMessage(chatId, { card: startupConflictCard(chatId, requestSession(request), owner, this.signer) });
  }

  async sendSessionCreate(chatId: string, view: SessionCreateView): Promise<unknown> {
    const result = await this.sendMessage(chatId, { card: sessionCreateCard(view) });
    this.rememberSessionCreateFormActions(result.messageId, chatId, view);
    return result;
  }

  sendSessionStartupFailure(chatId: string, failure: SessionStartupFailure): Promise<unknown> {
    return this.sendMessage(chatId, { card: sessionStartupFailureCard(chatId, failure, this.signer) });
  }

  sendStopConfirmation(chatId: string, paneId: string, fingerprint: string, agent: AgentId): Promise<unknown> {
    return this.sendMessage(chatId, { card: stopCard(chatId, paneId, fingerprint, this.signer, agent) });
  }

  private async sendMessage(chatId: string, input: Parameters<LarkChannel['send']>[1]): Promise<Awaited<ReturnType<LarkChannel['send']>>> {
    void this.clearProcessing(chatId);
    return this.channel.send(chatId, input);
  }

  private async clearProcessing(chatId: string, expectedGeneration?: number): Promise<void> {
    const currentGeneration = this.processingGenerations.get(chatId) ?? 0;
    if (expectedGeneration !== undefined && currentGeneration !== expectedGeneration) return;
    this.processingGenerations.set(chatId, currentGeneration + 1);
    const pending = this.processingReactions.get(chatId);
    if (!pending) return;
    this.processingReactions.delete(chatId);
    clearTimeout(pending.timer);
    await this.removeProcessingReaction(pending.messageId, pending.reactionId);
  }

  private async removeProcessingReaction(messageId: string, reactionId: string): Promise<void> {
    try {
      await this.channel.removeReaction(messageId, reactionId);
    } catch (error) {
      console.error(`[lca] failed to remove processing reaction by id: message=${messageId} detail=${cardErrorDetail(error)}`);
      await this.channel.removeReactionByEmoji(messageId, 'Typing').catch((fallbackError) => {
        console.error(`[lca] failed to remove processing reaction by emoji: message=${messageId} detail=${cardErrorDetail(fallbackError)}`);
      });
    }
  }
}

function requestSession(request: StartSessionRequest): Pick<ManagedSession, 'id' | 'agent' | 'cwd'> {
  return { id: request.sessionId, agent: request.agent, cwd: request.cwd };
}

function cardResponseData(error: unknown): Record<string, unknown> | undefined {
  const response = error && typeof error === 'object' ? (error as Record<string, unknown>).response : undefined;
  const data = response && typeof response === 'object' ? (response as Record<string, unknown>).data : undefined;
  return data && typeof data === 'object' ? data as Record<string, unknown> : undefined;
}

function cardActionLocked(error: unknown, seen = new Set<object>()): boolean {
  if (typeof error === 'string') return /\bcard action is lock(?:ed)?\b/i.test(error);
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  // Feishu also uses 230099 / 11310 for invalid cards. Only the lock message
  // indicates a retryable error, and HTTP 400 may hide it in response.data.msg.
  const { message, msg, cause } = error as Record<string, unknown>;
  return [message, msg, cardResponseData(error)?.msg, cause].some((part) => cardActionLocked(part, seen));
}

function progressToast(action: SignedAction): string {
  if (action.kind === 'manual') return '正在操作本地终端…';
  if (action.kind === 'session-create') return action.action === 'open' ? '正在打开新建表单…' : '正在启动 Session…';
  if (action.kind === 'resume-picker') return action.action.startsWith('select:') ? '正在恢复 Session…' : '正在更新 Resume Picker…';
  if (action.kind === 'startup-conflict') return action.action === 'new' ? '正在启动新 Session…' : '正在处理 Session 冲突…';
  if (action.kind === 'session-stop') return '正在处理 Session…';
  if (action.kind === 'session-start-error') return action.action === 'create' ? '正在打开新建表单…' : '正在打开 Sessions…';
  return '正在提交到本地终端…';
}

function inFlightToast(action: SignedAction): string {
  if (action.kind === 'manual') return '终端操作正在执行，请稍候。';
  if (action.kind === 'session-create') return action.action === 'open' ? '正在打开新建表单，请稍候。' : 'Session 正在启动，请稍候。';
  if (action.kind === 'resume-picker') return 'Resume Picker 操作正在执行，请稍候。';
  if (action.kind === 'startup-conflict') return 'Session 冲突操作正在执行，请稍候。';
  if (action.kind === 'session-stop') return 'Session 操作正在执行，请稍候。';
  if (action.kind === 'session-start-error') return '正在处理启动失败操作，请稍候。';
  return '答案正在提交，请稍候。';
}

function cardErrorDetail(error: unknown): string {
  const record = cardResponseData(error);
  const code = typeof record?.code === 'number' || typeof record?.code === 'string' ? String(record.code) : undefined;
  const message = typeof record?.msg === 'string'
    ? record.msg
    : error instanceof Error ? error.message : String(error);
  const sanitized = message
    .replace(/(?:authorization\s*:\s*bearer|bearer)\s+[^\s,'"\]}]+/gi, 'Bearer [REDACTED]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 1200);
  return code ? `code=${code} ${sanitized}` : sanitized;
}
