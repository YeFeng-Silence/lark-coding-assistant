import { createHash } from 'node:crypto';
import type { ScreenDetection } from './detector.js';
import type { AsyncQuestion } from './interaction-types.js';

type QuestionScreen = Omit<ScreenDetection, 'normalized' | 'hasDraftInput'>;

const countPattern = /^\s*\?\s+([1-9]\d* questions?)(?:\s*[·•]\s*\d+s)?$/i;
const answerHint = /^\s*((?:⇧|shift\s*\+?)\s*(?:←|left)|(?:⌥|alt\s*\+?)\s*(?:↑|up))\s+to answer\b/i;
// Folded activity can read "Ran 2 commands", "Explored ..." or "19 tool calls".
// The disclosure triangle stays the same as Codex updates the summary.
const progress = /^\s*(?:[▸▹▶]\s*\S|[•◦◆◇]?\s*(?:working|thinking|executing)(?:…|\s*\(|$))|esc to interrupt/i;
const prompt = /^\s*[›❯>](?:\s|$)/;
const option = /^\s*(?:[›❯>]\s*)?\d+[.)]\s+\S/;
const queueHeader = /^\s*[•◦]?\s*Queued follow-up inputs\s*$/i;
const footerPart = /\b(?:skip|main prompt|(?:next|previous) question|queued messages|option \d+\/\d+)\b/i;

// An expanded editor can coexist with the original transcript and a changing tool log.
// Only the editor (including its current focus and draft) authorizes manual input.
export function parseCodexAsyncQuestion(lines: string[]): QuestionScreen | undefined {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const line = lines[i]!;
    if (/^\s*enter (?:to )?submit\b/i.test(line)) {
      let end = i + 1;
      while (end < lines.length && footerPart.test(lines[end]!) && !prompt.test(lines[end]!)) end++;
      const footer = lines.slice(i, end).join(' ');
      if (/\bskip\b/i.test(footer) && end === lines.length) return expandedQuestion(lines, i);
    }
    const count = countPattern.exec(line)?.[1];
    const hint = answerHint.exec(lines[i + 1] ?? '')?.[1];
    if (count && hint && composerTail(lines.slice(i + 2))) {
      const key = /^(?:⌥|alt)/i.test(hint) ? 'M-Up' : 'S-Left';
      const preview = questionPreview(lines.slice(0, queueHeader.test(lines[i - 1] ?? '') ? i - 1 : i));
      const context = preview ?? [count];
      return questionScreen(
        { mode: 'collapsed', key, count: Number.parseInt(count, 10), hasPreview: Boolean(preview) },
        context, [...(preview ?? []), line, lines[i + 1]!],
      );
    }
  }
  const preview = questionPreview(lines);
  if (preview) return questionScreen({ mode: 'collapsed', key: 'S-Left', hasPreview: true }, preview, preview);
  return undefined;
}

// A live queue is followed only by the main composer and its status lines.
// Another answer, transcript entry or command below it belongs to a later turn.
function composerTail(rows: string[]): boolean {
  let seenPrompt = false;
  for (const row of rows) {
    if (!row || /^\s*[─━═]{6,}$/.test(row)) continue;
    if (prompt.test(row)) {
      if (seenPrompt || option.test(row)) return false;
      seenPrompt = true;
    } else if (!/^\s+\S/.test(row) || /^\s*[•●◦▸]/.test(row)) return false;
  }
  return true;
}

function expandedQuestion(lines: string[], footer: number): QuestionScreen {
  let start = footer;
  while (start > 0) {
    const row = lines[start - 1]!;
    if (progress.test(row) || /^\s*(?:[─━═]{6,}|\? |[•◦] )/.test(row) || (prompt.test(row) && !option.test(row))) break;
    start--;
    if (/^\s*\d+ of \d+$/i.test(row)) break;
  }
  while (start < footer && !lines[start]) start++;
  const evidence = lines.slice(start);
  // normalizeScreen strips indentation only at the top of the capture.
  // Keep the title identical when another row scrolls into view above it.
  evidence[0] = evidence[0]!.trimStart();
  const body = evidence.slice(0, footer - start);
  const position = /^(\d+) of \d+$/i.exec(body[0]?.trim() ?? '')?.[1];
  if (position) {
    body.shift();
    while (body[0] === '') body.shift();
  }
  const firstChoice = body.findIndex((row) => option.test(row));
  // A free-text editor follows a blank line. Editing the draft or moving the
  // selection changes the button fingerprint, but must not send a second alert.
  const end = firstChoice >= 0 ? firstChoice : body.indexOf('');
  const question = end > 0 ? body.slice(0, end) : body;
  const context = question.map((row) => row.trim()).filter(Boolean);
  const choices: string[] = [];
  if (firstChoice >= 0) {
    for (const row of body.slice(firstChoice)) {
      if (!row) break;
      if (option.test(row)) choices.push(row.replace(/^\s*[›❯>]?\s*\d+[.)]\s+/, ''));
      else choices[choices.length - 1] += ` ${row.trim()}`;
    }
    // The final numbered row in this editor is an extra free-text field.
    // Typing replaces "Other" entirely, with no distinguishing prefix left.
    // Keep it in evidence for stale-action checks, never in the question id.
    choices.pop();
  }
  return questionScreen(
    { mode: 'expanded', position: position ? Number(position) : undefined }, context, evidence,
    [context.join(' '), ...choices],
  );
}

function questionPreview(lines: string[]): string[] | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const title = /^\s*\?\s+(\S.*)$/.exec(lines[i]!)?.[1];
    if (!title || /^for shortcuts\b/i.test(title) || countPattern.test(lines[i]!)) continue;
    const context = [title];
    let running = false;
    for (let j = i + 1; j < lines.length; j++) {
      const row = lines[j]!;
      if (!row) continue;
      if (progress.test(row)) { running = true; continue; }
      // Once a new main composer is visible, only a live queue above it can
      // authorize reopening. The transcript may still show an answered preview.
      if (prompt.test(row)) return undefined;
      if (running && /^\s{2,}[^•●◦›❯>\s]/.test(row)) continue;
      if (running || answerHint.test(row)) return undefined;
      const bullet = /^\s*[•●]\s+(\S.*)$/.exec(row)?.[1];
      if (bullet) context.push(`• ${bullet}`);
      else if (/^\s+\S/.test(row)) context[context.length - 1] += ` ${row.trim()}`;
      else return undefined;
    }
    return context.length >= 3 ? context : undefined;
  }
  return undefined;
}

function questionScreen(
  asyncQuestion: AsyncQuestion, context: string[], evidence: string[], identity = context,
): QuestionScreen {
  const hash = (rows: string[]) => createHash('sha256').update(JSON.stringify(['codex-async', rows])).digest('hex');
  // Use the same content identity across the bullet preview and numbered editor.
  // Line wrapping can introduce spaces in different places in each rendering.
  const interactionId = hash(identity.map((row) => row.replace(/^• /, '').trim().replace(/\s+/g, ' ')
    .replace(/(?<=[\p{Script=Han}，。、：？！]) (?=[\p{Script=Han}，。、：？！])/gu, '')));
  const fingerprint = asyncQuestion.mode === 'expanded' ? hash(evidence) : interactionId;
  return {
    state: 'input', confidence: 0.9, asyncQuestion, fingerprint, evidence, actions: [],
    interaction: {
      kind: 'question', title: context[0] ?? 'Codex 待答问题', context, interactionId, revision: fingerprint,
      contentConfidence: 0.95, actionConfidence: 0,
    },
  };
}
