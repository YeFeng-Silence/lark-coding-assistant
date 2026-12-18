import type { ScreenDetection } from './detector.js';

/** Compare the destination of Enter, ignoring draft text, cursor and live output. */
export function sameInputTarget(before: ScreenDetection, after: ScreenDetection): boolean {
  if (before.questionId !== after.questionId
    || before.asyncQuestion?.mode !== after.asyncQuestion?.mode
    || before.asyncQuestion?.mode === 'collapsed') return false;
  if (before.asyncQuestion?.mode === 'expanded' && after.asyncQuestion?.mode === 'expanded'
    && before.asyncQuestion.position !== after.asyncQuestion.position) return false;
  if (before.interaction || after.interaction) {
    if (!before.interaction?.interactionId || before.interaction.interactionId !== after.interaction?.interactionId
      || before.state !== after.state || before.interaction.kind !== after.interaction.kind) return false;
    // A different approval row can authorize a different operation.
    if (before.interaction.kind === 'approval') {
      const focused = before.actions.find((row) => row.focused)?.id;
      return Boolean(focused && focused === after.actions.find((row) => row.focused)?.id);
    }
    return true;
  }
  return Boolean(before.composerMarker && before.composerMarker === after.composerMarker);
}
