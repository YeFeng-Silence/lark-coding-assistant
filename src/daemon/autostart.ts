import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { AppPaths } from '../core/paths.js';

const label = 'com.lark-coding-assistant.daemon';
const enabled = '已配置 macOS 登录后自动启动 LCA daemon。可用 lca daemon autostart disable 关闭。';
const failure = '登录自动启动配置失败，请运行 lca daemon autostart enable 重试。';

function globalInstall(root: string): boolean {
  return root.endsWith('/lib/node_modules/lark-coding-assistant');
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// launchd does not source shell profiles. Never persist npm's temporary
// node_modules/.bin directories or relative paths in a login job.
function plist(root: string, paths: AppPaths, home: string): string {
  const bin = join(root, '../../../bin');
  const node = existsSync(join(bin, 'node')) ? join(bin, 'node') : process.execPath;
  const extra = (process.env.PATH ?? '').split(':').filter(dir => isAbsolute(dir)
    && !dir.includes('/node_modules/') && !/^\/(?:private\/)?(?:tmp|var\/folders)\//.test(dir)
    && ['tmux', 'codex', 'traex', 'trae-cli', 'claude'].some(name => existsSync(join(dir, name))));
  const path = [...new Set([dirname(node), bin, join(home, '.local/bin'), '/opt/homebrew/bin',
    '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', ...extra])].join(':');
  // Without a UTF-8 locale tmux replaces pane format delimiters with underscores.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(node)}</string>
    <string>${xml(join(root, 'dist/daemon-entry.js'))}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>LANG</key><string>en_US.UTF-8</string>
    <key>PATH</key><string>${xml(path)}</string>
    <key>LARK_CODING_ASSISTANT_HOME</key><string>${xml(paths.root)}</string>
  </dict>
  <key>StandardOutPath</key><string>${xml(paths.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(paths.logFile)}</string>
</dict></plist>
`;
}

export class LoginAgent {
  private readonly file: string;
  private readonly disabled: string;
  private readonly notice: string;

  constructor(private paths: AppPaths, private root: string, private home = homedir()) {
    this.file = join(home, 'Library/LaunchAgents', label + '.plist');
    this.disabled = join(paths.root, 'autostart.disabled');
    this.notice = join(paths.root, 'autostart.notice');
  }

  async configure(action: 'enable' | 'disable' | 'status' | 'auto'): Promise<string> {
    if (action === 'status') return existsSync(this.file) ? '已配置登录自动启动。' : '未配置登录自动启动。';
    if (action === 'auto' && existsSync(this.disabled)) return '';
    await mkdir(this.paths.root, { recursive: true, mode: 0o700 });
    if (action === 'disable') {
      await writeFile(this.disabled, '', { mode: 0o600 });
      await rm(this.file, { force: true });
      await rm(this.notice, { force: true });
      return '已关闭登录自动启动，当前 daemon 不受影响。';
    }
    await mkdir(this.paths.logsDir, { recursive: true, mode: 0o700 });
    const content = plist(this.root, this.paths, this.home);
    const current = await readFile(this.file, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (current !== content) {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = this.file + '.' + process.pid;
      await writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
      await rename(tmp, this.file);
    }
    if (action === 'enable') await rm(this.disabled, { force: true });
    return current === content ? '' : enabled;
  }

  async install(): Promise<void> {
    const message = await this.configure('auto').catch(() => failure);
    if (message) await writeFile(this.notice, message, { mode: 0o600 });
  }

  async takeNotice(): Promise<string> {
    try {
      const message = await readFile(this.notice, 'utf8');
      await rm(this.notice);
      return message;
    } catch { return ''; }
  }

  async updateNotice(): Promise<string> {
    const pending = await this.takeNotice();
    return await this.configure('auto').catch(() => failure) || pending;
  }
}

export function loginAgent(paths: AppPaths, root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))): LoginAgent | undefined {
  if (process.platform !== 'darwin' || process.getuid?.() === 0 || !globalInstall(root)
    || paths.root !== join(homedir(), '.lark-coding-assistant')) return undefined;
  return new LoginAgent(paths, root);
}
