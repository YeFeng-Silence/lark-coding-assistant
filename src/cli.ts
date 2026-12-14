import { loginAgent } from './daemon/autostart.js';
import { waitForMaintenance } from './update/wait.js';
import { launchMaintenance, readUpdateStatus } from './update/manager.js';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Command } from 'commander';
import * as p from '@clack/prompts';
import { registerApp } from '@larksuite/channel';
import qrcode from 'qrcode-terminal';
import { resolveAppPaths } from './core/paths.js';
import { AppStore } from './core/store.js';
import type { AppConfig, SessionExitEvent, Tenant } from './core/model.js';
import { runFile } from './platform/process.js';
import { requestDaemon } from './daemon/client.js';
import { resolveResumeOption } from './agents/resume.js';
import { getAgentAdapter, normalizeAgentId } from './agents/registry.js';
import type { AgentId, ResumeOptions } from './agents/types.js';
import { daemonHealth, daemonInfo, startDaemonProcess, stopDaemonProcess } from './daemon/lifecycle.js';
import { registrationDomains } from './lark/registration.js';
import { AppError, systemErrorCode } from './core/errors.js';
import { cliDebugEnabled, formatCliError, withCliOperation } from './cli-errors.js';
import type { DaemonRequestInput, DaemonResult } from './daemon/protocol.js';
import type { RuntimeStatus } from './daemon/protocol.js';
import { validateStartSessionRequest } from './session/start-request.js';
import { fallbackRuntimeSessions, formatCliStatus } from './cli-status.js';
import { addWorkspaceRoot, listWorkspaceRoots, removeWorkspaceRoot } from './workspace/config.js';
import { normalizeWorkspaceRoots } from './workspace/path.js';

const program = new Command();
const paths = resolveAppPaths();
const store = new AppStore(paths);
const login = loginAgent(paths);
const packageInfo = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

program.name('lark-coding-assistant').version(packageInfo.version);

program.command('update').description('Install the latest stable version and restart the daemon')
  .option('--background', 'Run in the background and return immediately')
  .action(async (options: { background?: boolean }) => {
    await ensureInitialized();
    const pid = await launchMaintenance(paths, 'update');
    if (options.background) {
      console.log('升级任务已启动，完成后自动重启 daemon。使用 lca status 查看结果。');
      return;
    }
    const result = await waitForMaintenance(paths, pid, (status) => console.log(status.message));
    if (result.phase === 'failed') process.exitCode = 1;
  });
program.command('init').description('Configure Feishu/Lark PersonalAgent').action(runInit);
program.command('start')
  .option('-n, --name <name>', 'Session name', 'default')
  .option('--agent <agent>', 'Coding agent (codex, traex, or claude)', parseAgentId, 'codex')
  .option('--cwd <path>', 'Coding agent working directory')
  .option('--resume [session-id]', 'Resume agent session; omit the ID to open the picker')
  .option('--resume-last', 'Resume the most recent agent session in this working directory')
  .option('--resume-all', 'Show all agent sessions in the resume picker')
  .action(runStart);
program.command('attach').argument('[name]', 'Session name', 'default').description('Attach local terminal to coding-agent tmux session').action(runAttach);
program.command('bind-code').description('Generate a new one-time Lark binding code').action(runBindCode);
program.command('status').argument('[name]', 'Session name').description('Show daemon and session status').action(runStatus);
program.command('stop').argument('[name]', 'Session name').description('Stop managed coding-agent/tmux session').action(runStop);
program.command('logs').option('-n, --lines <count>', 'Number of lines', '100').action(runLogs);
program.command('reset-owner').description('Clear persistent Lark owner').action(runResetOwner);
const daemonCommand = program.command('daemon').description('Start or manage the Lark bridge daemon').action(runDaemonStart);
daemonCommand.command('start').description('Start the bridge daemon').action(runDaemonStart);
daemonCommand.command('stop').description('Stop the bridge daemon without stopping coding-agent sessions').action(runDaemonStop);
daemonCommand.command('restart').description('Restart the bridge daemon without stopping coding-agent sessions').action(runDaemonRestart);
daemonCommand.command('status').description('Show bridge daemon status and version').action(runDaemonStatus);
const autostart = daemonCommand.command('autostart').description('Manage macOS login startup');
for (const action of ['enable', 'disable', 'status'] as const) {
  autostart.command(action).action(async () => {
    if (!login) {
      console.error('登录自动启动仅支持 macOS 普通用户的 npm 全局安装和默认数据目录。');
      process.exitCode = 1;
      return;
    }
    console.log(await login.configure(action) || '已配置登录自动启动。');
  });
}
const workspaceCommand = program.command('workspace').description('Manage project workspace roots');
workspaceCommand.command('add').argument('<path>', 'Workspace root path').description('Add a workspace root').action(runWorkspaceAdd);
workspaceCommand.command('list').description('List workspace roots').action(runWorkspaceList);
workspaceCommand.command('remove').argument('<path>', 'Workspace root path').description('Remove a workspace root').action(runWorkspaceRemove);

try {
  const notice = process.argv[2] === 'init' ? await login?.updateNotice() : await login?.takeNotice();
  if (notice) console.error(notice);
  await program.parseAsync();
} catch (error) {
  const cliError = withCliOperation(error, commandOperation(process.argv));
  process.stderr.write(`${formatCliError(cliError, cliDebugEnabled())}\n`);
  process.exitCode = 1;
}

async function runInit(): Promise<void> {
  await store.ensure();
  const previousConfig = await store.loadConfig();
  const tenantAnswer = await p.select({
    message: '选择平台',
    options: [
      { value: 'feishu', label: '飞书' },
      { value: 'lark', label: 'Lark' },
    ],
  });
  if (p.isCancel(tenantAnswer)) return p.cancel('已取消');
  const tenant = tenantAnswer as Tenant;

  const workspaceAnswer = await p.text({
    message: '常用 workspace 目录（可选，多个目录用逗号分隔）',
    placeholder: '~/workspace, ~/code',
    initialValue: previousConfig?.workspaceRoots.join(', ') ?? '',
  });
  if (p.isCancel(workspaceAnswer)) return p.cancel('已取消');
  const workspaceRoots = normalizeWorkspaceRoots(
    String(workspaceAnswer).split(',').map((value) => value.trim()).filter(Boolean),
  );

  p.log.info('请使用飞书/Lark 扫描下面的二维码，创建或选择 PersonalAgent。');
  const registration = await registerApp({
    ...registrationDomains,
    source: 'lark-coding-assistant',
    appPreset: {
      name: 'Coding Assistant',
      desc: 'Bridge local coding-agent tmux sessions to private chat',
    },
    addons: {
      scopes: { tenant: ['im:message', 'im:message:send_as_bot'] },
      events: { items: { tenant: ['im.message.receive_v1'] } },
      callbacks: { items: ['card.action.trigger'] },
    },
    onQRCodeReady: ({ url, expireIn }) => {
      qrcode.generate(url, { small: true }, (output) => console.log(output));
      console.log(`二维码 ${Math.ceil(expireIn / 60)} 分钟内有效。若终端无法扫码，请打开：\n${url}\n`);
    },
    onStatusChange: ({ status }) => {
      if (status === 'domain_switched') p.log.info('已识别账号域，等待完成应用确认…');
    },
  });
  const registeredTenant = registration.user_info?.tenant_brand ?? tenant;
  const config: AppConfig = {
    tenant: registeredTenant,
    appId: registration.client_id,
    tmuxBinary: 'tmux',
    agentBinaries: { codex: 'codex', traex: 'trae-cli', claude: 'claude' },
    pollIntervalMs: 650,
    workspaceRoots,
  };
  const previousState = await store.loadState();
  const registeredOwnerOpenId = registration.user_info?.open_id;
  const ownerChanged = Boolean(
    registeredOwnerOpenId
    && previousState.ownerOpenId
    && registeredOwnerOpenId !== previousState.ownerOpenId,
  );
  await Promise.all([
    store.saveConfig(config),
    store.saveSecrets({
      appSecret: registration.client_secret,
      callbackSecret: randomBytes(32).toString('base64url'),
    }),
    store.saveState({
      ...previousState,
      ownerOpenId: registeredOwnerOpenId ?? previousState.ownerOpenId,
      boundChatId: ownerChanged ? undefined : previousState.boundChatId,
      autoBindDisabled: false,
      updatedAt: Date.now(),
    }),
  ]);
  p.outro('PersonalAgent 配置已保存。');
}

interface StartOptions extends ResumeOptions {
  agent: AgentId;
  cwd?: string;
  name: string;
}

async function runStart(options: StartOptions): Promise<void> {
  const requestedCwd = options.cwd ?? process.cwd();
  const cwd = requestedCwd.startsWith('~') ? requestedCwd : resolve(requestedCwd);
  const resume = resolveResumeOption(options);
  const request = await validateStartSessionRequest({
    sessionId: options.name, agent: options.agent, cwd, resume,
  });
  await ensureInitialized();
  await preflight(options.agent);
  await ensureDaemon();
  console.log(`正在启动 ${options.agent} session「${options.name}」…`);
  const value = await daemonValue<StartSessionValue>({
    method: 'start', ...request,
  }, 35_000);
  if (value.binding.mode === 'reused') {
    console.log('\n已自动沿用原有飞书/Lark 私聊绑定。\n');
  } else if (value.binding.mode === 'awaiting-owner-message') {
    console.log('\n打开飞书/Lark 私聊并直接发送消息即可自动连接，无需绑定码。\n');
  } else {
    console.log(`\n飞书/Lark 私聊绑定命令（${value.binding.expiresInSeconds / 60} 分钟有效）：`);
    console.log(`  /attach ${value.binding.bindCode}\n`);
  }
  if (!value.active) {
    console.log(`飞书当前仍连接其它 session；发送 /use ${options.name} 后切换到本 session。\n`);
  }
  await attachLocal(options.name);
}

async function runWorkspaceAdd(path: string): Promise<void> {
  await ensureInitialized();
  const config = (await store.loadConfig())!;
  const result = await addWorkspaceRoot(config, path);
  if (result.added) await store.saveConfig(result.config);
  console.log(result.added ? `Workspace 已添加：${result.path}` : `Workspace 已存在：${result.path}`);
}

async function runWorkspaceList(): Promise<void> {
  await ensureInitialized();
  const roots = listWorkspaceRoots((await store.loadConfig())!);
  console.log(roots.length > 0 ? roots.join('\n') : '尚未配置 workspace。可运行：lca workspace add ~/workspace');
}

async function runWorkspaceRemove(path: string): Promise<void> {
  await ensureInitialized();
  const config = (await store.loadConfig())!;
  const result = removeWorkspaceRoot(config, path);
  if (result.removed) await store.saveConfig(result.config);
  console.log(result.removed ? `Workspace 已移除：${result.path}` : `Workspace 未配置：${result.path}`);
}

interface StartSessionValue {
  active: boolean;
  binding:
    | { mode: 'reused' }
    | { mode: 'awaiting-owner-message' }
    | { mode: 'code'; bindCode: string; expiresInSeconds: number };
}

async function runAttach(name: string): Promise<void> {
  await attachLocal(name);
}

async function runBindCode(): Promise<void> {
  await ensureInitialized();
  await ensureDaemon();
  const value = await daemonValue<{ bindCode: string; expiresInSeconds: number }>({ method: 'bindCode' });
  console.log(`飞书/Lark 私聊绑定命令（${value.expiresInSeconds / 60} 分钟有效）：`);
  console.log(`/attach ${value.bindCode}`);
}

async function attachLocal(name: string): Promise<void> {
  const state = await store.loadState();
  const config = await store.loadConfig();
  const session = state.sessions?.[name];
  if (!session) {
    const exitEvent = state.recentSessionExits?.[name];
    if (exitEvent) throw sessionExitError(exitEvent);
    throw new AppError('SESSION_NOT_FOUND', `no managed session: ${name}`, { sessionId: name });
  }
  if (!config) throw new AppError('NOT_INITIALIZED', 'not initialized');
  try {
    await runFile(config.tmuxBinary, ['has-session', '-t', `=${session.sessionName}`]);
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') {
      throw new AppError('BINARY_NOT_FOUND', `command not found: ${config.tmuxBinary}`, {
        binary: config.tmuxBinary,
      }, { cause: error });
    }
    const exitEvent = (await store.loadState()).recentSessionExits?.[name];
    if (exitEvent) throw sessionExitError(exitEvent);
    throw new AppError('SESSION_NOT_FOUND', `managed session is no longer running: ${name}`, {
      sessionId: name,
    }, { cause: error });
  }
  const attachedAt = Date.now();
  const child = spawn(config.tmuxBinary, ['attach-session', '-t', `=${session.sessionName}`], { stdio: 'inherit' });
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once('error', (error) => {
      if (systemErrorCode(error) === 'ENOENT') {
        reject(new AppError('BINARY_NOT_FOUND', `command not found: ${config.tmuxBinary}`, {
          binary: config.tmuxBinary,
        }, { cause: error }));
        return;
      }
      reject(error);
    });
    child.once('exit', resolveExit);
  });
  // A native resume picker is driven inside tmux after `start` has returned.
  // Reconcile synchronously when its pane closes so the user sees the captured
  // agent failure instead of a bare tmux detach.
  await requestDaemon(paths.socket, { method: 'reconcile' }, 2_500).catch(() => undefined);
  const exitEvent = (await store.loadState()).recentSessionExits?.[name];
  if (exitEvent && exitEvent.occurredAt >= attachedAt) {
    throw sessionExitError(exitEvent);
  }
  if (code && code !== 0) process.exitCode = code;
}

function sessionExitError(event: SessionExitEvent): AppError {
  if (event.reason === 'agent-exited') {
    return new AppError(
      'AGENT_EXITED',
      `agent exited: ${event.sessionId}`,
      {
        sessionId: event.sessionId,
        agent: event.agent,
        exitStatus: event.exitStatus,
        terminalExcerpt: event.terminalExcerpt,
      },
    );
  }
  return new AppError(
    'AGENT_SESSION_IN_USE',
    `agent session is already managed by ${event.ownerSessionId ?? 'another session'}`,
    {
      sessionId: event.sessionId,
      agent: event.agent,
      agentSessionId: event.agentSessionId,
      ownerSessionId: event.ownerSessionId,
    },
  );
}

async function runStatus(name?: string): Promise<void> {
  try {
    const [response, health] = await Promise.all([
      requestDaemon(paths.socket, { method: 'status', sessionId: name }),
      daemonHealth(paths),
    ]);
    if (!response.ok) throw new Error(response.error);
    const runtime = response.value as RuntimeStatus;
    if (runtime.update) console.log(`更新：${runtime.update.phase} · ${runtime.update.message}`);
    console.log(formatCliStatus({
      daemon: health.status === 'running'
        ? { status: 'running', pid: health.info.pid, version: health.info.version }
        : health,
      cliVersion: packageInfo.version,
      state: runtime.state,
      sessions: runtime.sessions ?? fallbackRuntimeSessions(runtime.state, name),
      requestedSessionId: name,
      columns: process.stdout.columns,
    }));
  } catch {
    const [state, health] = await Promise.all([store.loadState(), daemonHealth(paths)]);
    const update = await readUpdateStatus(paths);
    if (update) console.log(`更新：${update.phase} · ${update.message}`);
    console.log(formatCliStatus({
      daemon: health.status === 'running'
        ? { status: 'running', pid: health.info.pid, version: health.info.version }
        : health,
      cliVersion: packageInfo.version,
      state,
      sessions: fallbackRuntimeSessions(state, name),
      requestedSessionId: name,
      columns: process.stdout.columns,
    }));
  }
}

async function runStop(name?: string): Promise<void> {
  await daemonValue({ method: 'stop', sessionId: name });
  console.log(`Coding-agent tmux session stopped${name ? `: ${name}` : '.'}`);
}

async function runResetOwner(): Promise<void> {
  await daemonValue({ method: 'resetOwner' });
  console.log('Owner cleared.');
}

async function runLogs(options: { lines: string }): Promise<void> {
  const count = Math.max(1, Math.min(1000, Number.parseInt(options.lines, 10) || 100));
  const content = await readFile(paths.logFile, 'utf8').catch(() => '');
  console.log(content.split('\n').slice(-count).join('\n'));
}

async function runDaemonStart(): Promise<void> {
  await ensureInitialized();
  const before = await daemonInfo(paths);
  if (before?.version === packageInfo.version) {
    console.log(`Bridge daemon is already running (PID ${before.pid}, version ${before.version}).`);
    return;
  }
  if (before) await stopDaemonProcess(paths);
  const info = await startDaemonProcess(paths, daemonEntryPath());
  console.log(`Bridge daemon started (PID ${info.pid}, version ${info.version}).`);
}

async function runDaemonStop(): Promise<void> {
  const stopped = await stopDaemonProcess(paths);
  console.log(stopped ? 'Bridge daemon stopped. Coding-agent/tmux sessions were preserved.' : 'Bridge daemon is not running.');
}

async function runDaemonRestart(): Promise<void> {
  await ensureInitialized();
  await stopDaemonProcess(paths);
  const info = await startDaemonProcess(paths, daemonEntryPath());
  console.log(`Bridge daemon restarted (PID ${info.pid}, version ${info.version}). Coding-agent/tmux sessions were preserved.`);
}

async function runDaemonStatus(): Promise<void> {
  const health = await daemonHealth(paths);
  if (health.status === 'stopped') {
    console.log(`Bridge daemon: stopped\nCLI version: ${packageInfo.version}`);
    return;
  }
  if (health.status === 'unresponsive') {
    console.log([
      'Bridge daemon: unresponsive',
      `PID: ${health.pid}`,
      `CLI version: ${packageInfo.version}`,
      '建议运行：lark-coding-assistant daemon restart',
    ].join('\n'));
    return;
  }
  const info = health.info;
  console.log([
    'Bridge daemon: running',
    `PID: ${info.pid}`,
    `Daemon version: ${info.version}`,
    `CLI version: ${packageInfo.version}`,
    `Up to date: ${info.version === packageInfo.version ? 'yes' : 'no'}`,
  ].join('\n'));
}

async function ensureInitialized(): Promise<void> {
  if (!await store.loadConfig() || !await store.loadSecrets()) {
    throw new AppError('NOT_INITIALIZED', 'not initialized; run lark-coding-assistant init first');
  }
}

async function preflight(agentId: AgentId): Promise<void> {
  const config = (await store.loadConfig())!;
  const adapter = getAgentAdapter(agentId);
  await Promise.all([
    preflightBinary(config.tmuxBinary, ['-V']),
    preflightBinary(adapter.binary(config), [...adapter.versionArgs]),
  ]);
}

function parseAgentId(value: string): AgentId {
  const agent = normalizeAgentId(value);
  if (!agent) {
    throw new AppError('INVALID_OPTIONS', `unsupported coding agent: ${value}`, {
      reason: `不支持 coding agent「${value}」`,
    });
  }
  return agent;
}

async function ensureDaemon(): Promise<void> {
  const info = await daemonInfo(paths);
  if (info?.version === packageInfo.version) return;
  if (info) {
    console.log(`检测到 bridge daemon 版本 ${info.version}，正在更新到 ${packageInfo.version}…`);
    await stopDaemonProcess(paths);
  }
  await startDaemonProcess(paths, daemonEntryPath());
}

function daemonEntryPath(): string {
  return fileURLToPath(new URL('./daemon-entry.js', import.meta.url));
}

async function daemonValue<T = unknown>(request: DaemonRequestInput, timeoutMs?: number): Promise<T> {
  const response = await requestDaemon(paths.socket, request, timeoutMs);
  if (!response.ok) throw daemonResultError(response);
  return response.value as T;
}

function daemonResultError(response: Extract<DaemonResult, { ok: false }>): AppError {
  return new AppError(
    response.errorCode ?? 'UNKNOWN',
    response.error,
    response.errorContext ?? {},
  );
}

async function preflightBinary(binary: string, args: string[]): Promise<void> {
  try {
    await runFile(binary, args);
  } catch (error) {
    if (systemErrorCode(error) === 'ENOENT') {
      throw new AppError('BINARY_NOT_FOUND', `command not found: ${binary}`, { binary }, { cause: error });
    }
    throw error;
  }
}

function commandOperation(argv: string[]): string | undefined {
  return argv.slice(2).find((argument) => !argument.startsWith('-'));
}
