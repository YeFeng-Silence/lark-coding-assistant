import { randomUUID } from 'node:crypto';
import type { ManagedSession } from '../core/model.js';
import type { ScreenDetection } from '../screen/detector.js';

/** One continuous occurrence. The same words after a gap get a fresh id. */
export interface PendingQuestion {
  id: string;
  chatId: string;
  sessionId: string;
  paneId: string;
  agent: ManagedSession['agent'];
  contentId?: string;
  position?: number;
  count?: number;
  revealAttempted?: boolean;
  notifying?: boolean;
  delivered?: boolean;
  retryAt?: number;
}

export function trackPendingQuestion(
  previous: PendingQuestion | undefined,
  chatId: string | undefined,
  session: ManagedSession | undefined,
  screen: ScreenDetection,
): PendingQuestion | undefined {
  const { interaction, asyncQuestion } = screen;
  if (!chatId || !session || session.startupRecovery || screen.state !== 'input'
    || interaction?.kind !== 'question' || !interaction.interactionId) return undefined;

  // A folded queue may lose its preview while work scrolls by. Retain the
  // last known identity and compare it again before allowing any answer.
  const collapsed = asyncQuestion?.mode === 'collapsed' ? asyncQuestion : undefined;
  const contentId = collapsed && !collapsed.hasPreview ? undefined : interaction.interactionId;
  const position = asyncQuestion?.mode === 'expanded' ? asyncQuestion.position : undefined;
  const count = collapsed?.count;
  if (!previous || previous.chatId !== chatId || previous.sessionId !== session.id
    || previous.paneId !== session.paneId || previous.agent !== session.agent
    || (contentId && previous.contentId && previous.contentId !== contentId)
    || (position && previous.position && previous.position !== position)
    || (count && previous.count && previous.count !== count && !contentId)) {
    previous = {
      id: randomUUID(), chatId, sessionId: session.id, paneId: session.paneId, agent: session.agent,
    };
  }
  if (contentId) previous.contentId = contentId;
  if (position) previous.position = position;
  if (count) previous.count = count;
  if (!collapsed) previous.revealAttempted = true;
  return previous;
}
