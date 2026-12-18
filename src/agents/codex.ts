import { detectCodexScreen } from '../screen/detector.js';
import { resumeArgs } from './resume.js';
import { codexStyleStopHookArgs } from './stop-hook.js';
import type { AgentAdapter } from './types.js';

export const codexAdapter: AgentAdapter = {
  id: 'codex',
  displayName: 'codex',
  groupOrder: 10,
  binary: (config) => config.agentBinaries.codex,
  versionArgs: ['--version'],
  questionShortcuts: [
    { action: 'shift-left', label: '展开问题 Shift+←', expandedLabel: '下一题 Shift+←', reveal: true },
    { action: 'alt-up', label: '备用 Alt+↑', reveal: true },
    { action: 'shift-right', label: '返回 Shift+→' },
  ],
  buildLaunchArgs: ({ resume, stopHookCommand }) => [
    ...codexStyleStopHookArgs(stopHookCommand),
    ...resumeArgs(resume),
  ],
  detectScreen: detectCodexScreen,
};
