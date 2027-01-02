import { join } from 'node:path';
import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { realpath } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { CliWorkerKind, CustomAgentRuleTarget, DeliverableMediaKind, DeskAction, DialogueTarget, DialogueProbe, SendResult } from '../../shared/collaboration';
import type { WorkspaceWindowManager } from '../browser/windowManager';
import { IPC_CHANNELS } from '../../shared/ipc';
import {
  inspectAgentEnvSync,
  normalizeCustomRuleTargets,
  removeCustomRuleTargetBlock,
  syncAgentEnvironment,
  unsyncAgentEnvironment,
} from '../collaboration/agentEnvSync';
import { message } from '../collaboration/files';
import type { PoolHost } from '../collaboration/pool';
import { ProjectDesk } from '../collaboration/projects';

export function registerProjectDesk(
  db: DatabaseSync,
  getWindow: () => BrowserWindow | null,
  windows: WorkspaceWindowManager,
  accountName: (id: string) => string | undefined,
  production: Omit<PoolHost, 'name'>,
  onDeskChanged?: () => void,
  onCliWorkerPaused?: (worker: CliWorkerKind, reason: string, resetAt?: number) => void,
) {
  const desk = new ProjectDesk(db, undefined, { name: accountName, ...production }, {
    onWorkerPaused: onCliWorkerPaused,
  });
  let pickedRoot: string | undefined;
  let last = '';
  let tail = Promise.resolve();
  let running = false;
  let disposed = false;
  const sender = (event: IpcMainInvokeEvent) => {
    const win = getWindow();
    if (!win || win.webContents !== event.sender || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('请在主窗口管理项目');
    }
    return win;
  };

  ipcMain.handle(IPC_CHANNELS.PROJECT_PICK, async event => {
    const picked = await dialog.showOpenDialog(sender(event), {
      title: '选择项目文件夹', properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled) return null;
    const root = await realpath(picked.filePaths[0]);
    const choice = await desk.inspect(root);
    pickedRoot = root;
    return choice;
  });
  ipcMain.handle(IPC_CHANNELS.RESULT_PICK, async event => {
    const picked = await dialog.showOpenDialog(sender(event), {
      title: '选择本项目当前分组内的成品', properties: ['openFile'],
    });
    return picked.canceled ? null : realpath(picked.filePaths[0]);
  });

  const findTab = ({ accountId, tabId, url }: DialogueTarget) =>
    windows.getMonitorableMuseTabs(false).find(t =>
      t.accountId === accountId && t.tabId === tabId && t.url === url);
  const canSend = (target: DialogueTarget) => target.url.startsWith('https://muse.ai/') &&
    accountName(target.accountId) === target.accountName;
  const sendPrompt = async (target: DialogueTarget, prompt: string, preview: DialogueProbe, files: string[]): Promise<SendResult> => {
    const view = findTab(target)?.view;
    if (!canSend(target) || !view?.sendPrompt) return 'missing';
    return view.sendPrompt(target.url, prompt, preview, files);
  };
  const collect = async (target: DialogueTarget, prompt: string, sample: DialogueProbe, kind: DeliverableMediaKind) => {
    const view = findTab(target)?.view;
    if (!canSend(target) || !view?.collectResult) return null;
    return view.collectResult(target.url, prompt, sample, kind);
  };
  const readDialogue = async (target: DialogueTarget, prompt?: string) => {
    const tab = findTab(target);
    if (!tab?.view.readDialogue) throw new Error('标签已关闭或页面已变化，请重新关联');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        tab.view.readDialogue(target.url, prompt),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('读取超时')), 2200);
        }),
      ]);
    } catch {
      throw new Error('读取中断，请检查 Muse 标签后重新关联');
    } finally {
      clearTimeout(timer);
    }
  };
  ipcMain.handle(IPC_CHANNELS.DIALOGUE_PREVIEW, (event, target: DialogueTarget) => {
    sender(event);
    return readDialogue(target);
  });

  const CUSTOM_RULE_TARGETS_KEY = 'muse-custom-agent-rule-targets';
  const loadCustomRuleTargets = (): CustomAgentRuleTarget[] => {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key=?').get(CUSTOM_RULE_TARGETS_KEY) as { value?: string } | undefined;
      if (!row?.value) return [];
      const parsed = JSON.parse(row.value);
      return normalizeCustomRuleTargets(Array.isArray(parsed) ? parsed : []);
    } catch {
      return [];
    }
  };
  const saveCustomRuleTargets = (targets: CustomAgentRuleTarget[]): CustomAgentRuleTarget[] => {
    const normalized = normalizeCustomRuleTargets(targets);
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      CUSTOM_RULE_TARGETS_KEY,
      JSON.stringify(normalized),
    );
    return normalized;
  };

  // 收件与用户操作排同一队列，避免定时扫描覆盖正在交回的状态。
  const resolveCliPath = () =>
    app.isPackaged ? join(process.resourcesPath, 'bin/muse.mjs') : join(app.getAppPath(), 'scripts/muse.mjs');

  function schedule(action: DeskAction) {
    const request = tail.then(async () => {
      if (disposed) return { projects: [], background: false };
      running = true;
      try {
        const cliPath = resolveCliPath();
        switch (action.type) {
          case 'connect':
            if (action.root !== pickedRoot && !desk.has(action.root)) throw new Error('请重新选择项目文件夹');
            await desk.connect(action.root, action.config);
            pickedRoot = undefined;
            break;
          case 'pause': desk.pause(action.root, action.paused); break;
          case 'unlink': desk.unlink(action.root); break;
          case 'background': desk.setBackground(action.enabled); break;
          case 'route': {
            if (!canSend(action.target) || !findTab(action.target)?.view.sendPrompt) throw new Error('请在账号中打开 Muse 官网对话');
            const sample = await readDialogue(action.target);
            if (JSON.stringify(sample) !== JSON.stringify(action.preview)) throw new Error('对话已变化，请刷新预览');
            await desk.route(action.root, action.target, sample, action.portable === true);
            break;
          }
          case 'unroute': desk.unroute(action.root, action.tabId); break;
          case 'reveal': desk.reveal(action.root, action.key); break;
          case 'decide_approval':
            await desk.decideApproval(action.root, action.key, action.decision, action.approvalId);
            break;
          case 'reply_option':
            await desk.replyOption(action.root, action.key, action.option);
            break;
          case 'pool': await desk.setPool(action.root, action.settings); break;
          case 'cli_workers': await desk.setCliWorkers(action.root, action.workers); break;
          case 'cli_resume': desk.resumeCliWorker(action.worker); break;
          case 'cli_pause': await desk.pauseCliWorker(action.worker, action.reason); break;
          case 'sync_env': {
            const roots = action.root ? [action.root, ...desk.projectRoots()] : desk.projectRoots();
            await syncAgentEnvironment({
              cliPath,
              projectRoots: [...new Set(roots)],
              customTargets: loadCustomRuleTargets(),
            });
            break;
          }
          case 'unsync_env':
            await unsyncAgentEnvironment({
              cliPath,
              projectRoots: desk.projectRoots(),
              customTargets: loadCustomRuleTargets(),
            });
            break;
          case 'save_custom_rule_targets': {
            const prev = loadCustomRuleTargets();
            const next = saveCustomRuleTargets(action.targets);
            const nextPaths = new Set(next.map((t) => t.path));
            for (const old of prev) {
              if (!nextPaths.has(old.path)) {
                await removeCustomRuleTargetBlock(old.path).catch(() => undefined);
              }
            }
            const roots = action.root ? [action.root, ...desk.projectRoots()] : desk.projectRoots();
            await syncAgentEnvironment({
              cliPath,
              projectRoots: [...new Set(roots)],
              customTargets: next,
            });
            break;
          }
          case 'agents': desk.setAgents(action.root, action.agents); break;
          case 'review': await desk.review(action); break;
          case 'update': await desk.update(action.root, action.key, action.update); break;
          case 'sync': await desk.sync(action.root, action.key, action.target); break;
          case 'record': await desk.record(action); break;
        }
        if (disposed) return { projects: [], background: false };
        const state = await desk.scan(
          action.type === 'refresh' || action.type === 'sync' ? readDialogue : undefined,
          action.type === 'refresh' ? sendPrompt : undefined,
          action.type === 'refresh' ? collect : undefined,
          action.type === 'refresh' || action.type === 'cli_resume' || action.type === 'cli_workers',
        );
        if (disposed) return state;
        state.cliPath = cliPath;
        state.envSync = await inspectAgentEnvSync({
          cliPath,
          projectRoots: desk.projectRoots(),
          customTargets: loadCustomRuleTargets(),
        }).catch(() => undefined);
        const signature = JSON.stringify(state);
        const win = getWindow();
        if (signature !== last && win && !win.isDestroyed()) {
          last = signature;
          win.webContents.send(IPC_CHANNELS.EVENT_PROJECTS, state);
          onDeskChanged?.();
        }
        return state;
      } catch (e) {
        if (disposed) return { projects: [], background: false };
        throw new Error(message(e));
      } finally {
        running = false;
      }
    });
    tail = request.then(() => {}, () => {});
    return request;
  }

  ipcMain.handle(IPC_CHANNELS.PROJECT_ACTION, (event, action: DeskAction) => {
    sender(event);
    return schedule(action);
  });
  const timer = setInterval(() => {
    if (!disposed && desk.active && !running) void schedule({ type: 'refresh' }).catch(console.warn);
  }, 4000);
  return {
    desk,
    removeAccount: (accountId: string) => {
      desk.removeAccount(accountId);
      if (!disposed) void schedule({ type: 'refresh' }).catch(() => {});
    },
    dispose: () => {
      disposed = true;
      clearInterval(timer);
      desk.dispose();
    },
  };
}
