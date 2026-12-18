export const MANUAL_KEYS = {
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  enter: 'Enter', esc: 'Escape', tab: 'Tab', space: 'Space', backspace: 'BSpace', 'ctrl-c': 'C-c',
  'shift-left': 'S-Left', 'shift-right': 'S-Right', 'alt-up': 'M-Up', 'page-up': 'PPage', 'page-down': 'NPage',
} as const;

export type ManualKey = keyof typeof MANUAL_KEYS;

export function manualTmuxKey(value: string): string {
  if (!Object.hasOwn(MANUAL_KEYS, value)) throw new Error(`不支持的手动按键：${value}`);
  return MANUAL_KEYS[value as ManualKey];
}
