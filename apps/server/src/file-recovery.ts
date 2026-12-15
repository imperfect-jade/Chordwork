import { createHash, randomUUID } from 'node:crypto';
import type { ChatStore, ProjectFiles } from '@chordwork/adapters';
import type {
  FileChange,
  FileRecovery,
  RecoveryPreview,
  RecoveryTarget,
} from '@chordwork/contracts';
import { ChatError, requireProjectBinding } from '@chordwork/core';

type AppliedChange = Extract<FileChange, { applied: object }>;
export const captureStatus = {
  temporary: '原件为临时副本，仅在本次服务运行期间可恢复。',
  expired: '临时副本已失效，无法恢复。',
  oversized: '超过 2 MiB，未备份，无法恢复。',
  sensitive: '疑似包含凭据，未备份，无法恢复。',
};
interface RestoreFile {
  path: string;
  afterTurn: number;
  version: string | null;
  identity: string;
  before: string | Uint8Array | null;
  turns: string[];
  action: 'restore' | 'delete' | 'unchanged';
}

function versionOf(text: RestoreFile['before']) {
  return text === null ? null : createHash('sha256').update(text).digest('hex');
}

export class FileRecoveryService {
  constructor(
    private readonly store: ChatStore,
    private readonly projectFiles: (projectId: string) => ProjectFiles,
  ) {}

  preview(target: RecoveryTarget): RecoveryPreview {
    return this.plan(target).preview;
  }

  undo(
    chatId: string,
    turnId: string,
    path: string,
    version: string | null | undefined,
    bindingVersion?: number,
  ) {
    const { files, steps, preview } = this.plan({
      chatId,
      turnId,
      mode: 'turn',
      paths: [path],
      bindingVersion,
    });
    const step = steps[0];
    if (!step || !preview.confirmation)
      throw new ChatError(409, preview.entries[0]?.reason ?? '这次修改已经撤销');
    if (version !== step.version) throw new ChatError(409, '修改记录已更新，请重新查看差异');
    files.undo(step.path, step.version, step.before, step.identity);
    this.store.saveRecovery(turnId, undefined, step);
  }

  apply(target: RecoveryTarget, confirmation: string): FileRecovery {
    const { files, steps, preview } = this.plan(target);
    if (confirmation !== preview.confirmation)
      throw new ChatError(409, '恢复范围或磁盘版本已变化，请重新预览');
    let result: FileRecovery = {
      id: randomUUID(),
      mode: target.mode,
      state: 'running',
      completed: [],
      pending: steps.map((step) => step.path),
    };
    this.store.saveRecovery(target.turnId, result);
    for (const [index, step] of steps.entries()) {
      try {
        if (step.action !== 'unchanged')
          files.undo(step.path, step.version, step.before, step.identity);
      } catch (error) {
        result.state = 'partial';
        result.error = error instanceof ChatError ? error.message : '磁盘恢复失败，请核对文件';
        break;
      }
      result = {
        ...result,
        completed: [...result.completed, step.path],
        pending: steps.slice(index + 1).map((pending) => pending.path),
        state: index === steps.length - 1 ? 'completed' : 'running',
      };
      this.store.saveRecovery(target.turnId, result, step);
    }
    if (result.state === 'partial') this.store.saveRecovery(target.turnId, result);
    return result;
  }

  private plan(target: RecoveryTarget) {
    const history = this.store.history(target.chatId);
    const index = history?.turns.findIndex((turn) => turn.id === target.turnId) ?? -1;
    const projectId = history?.chat.projectId;
    if (!history || !projectId || history.chat.workflow || index < 0)
      throw new ChatError(404, '找不到可恢复的项目回合');
    const project = this.store.findProject(projectId);
    if (!project) throw new ChatError(404, '找不到项目');
    requireProjectBinding(project, target.bindingVersion);
    if ((history.turns[index]?.bindingVersion ?? 0) < (project.fileHistoryFrom ?? 0))
      throw new ChatError(409, '这次修改属于此前的工作文件夹，可查看原差异');
    if (history.chat.running) throw new ChatError(409, '请先等待对话结束');
    const files = this.projectFiles(projectId);
    const selected =
      target.mode === 'turn' ? history.turns.slice(index, index + 1) : history.turns.slice(index);
    const commands = selected
      .flatMap((turn) => turn.commands ?? [])
      .filter((command) => command.outputDirectory && command.state !== 'denied');
    const warning = commands.length
      ? '仅恢复已记录的文件。命令执行期间可能有外部修改，请先核对差异。' +
        (commands.some((command) => command.tracking?.state !== 'tracked')
          ? '部分输出未纳入撤销范围。'
          : '')
      : undefined;
    const groups = new Map<string, AppliedChange[]>();
    for (const turn of selected.reverse()) {
      for (const change of turn.changes ?? []) {
        if (!change.applied || change.applied.undone) continue;
        const group = groups.get(change.path);
        if (group) group.push(change);
        else groups.set(change.path, [change]);
      }
    }
    const paths = [...new Set(target.paths ?? groups.keys())].sort();
    const steps: RestoreFile[] = [];
    const entries: RecoveryPreview['entries'] = [];
    for (const path of paths) {
      try {
        const group = groups.get(path);
        if (!group) throw new ChatError(409, '这次修改已经撤销或没有可恢复记录');
        const step = this.planFile(
          files,
          projectId,
          target.chatId,
          path,
          group,
          history.chat.version,
        );
        steps.push(step);
        entries.push({ path, action: step.action });
      } catch (error) {
        if (!(error instanceof ChatError)) throw error;
        entries.push({ path, action: 'conflict', reason: error.message });
      }
    }
    const confirmation =
      steps.length && steps.length === entries.length
        ? createHash('sha256')
            .update(
              JSON.stringify([
                projectId,
                project.bindingVersion ?? 0,
                target.chatId,
                target.turnId,
                target.mode,
                steps.map(({ path, version, identity, before, turns }) => [
                  path,
                  version,
                  identity,
                  versionOf(before),
                  turns,
                ]),
              ]),
            )
            .digest('hex')
        : null;
    return { files, steps, preview: { entries, confirmation, warning } };
  }

  private planFile(
    files: ProjectFiles,
    projectId: string,
    chatId: string,
    path: string,
    edits: AppliedChange[],
    afterTurn: number,
  ) {
    const [latest, ...earlier] = edits;
    const oldest = earlier.at(-1) ?? latest;
    if (!latest || !oldest) throw new ChatError(409, '没有可恢复的文件记录');
    const turns = edits.map((edit) => edit.applied.turnId);
    const lineage = this.store.activeEdits(projectId, path, oldest.applied.turnId);
    if (lineage.length !== turns.length || lineage.some((turn, index) => turn !== turns[index]))
      throw new ChatError(409, '该文件有范围外的后续修改或缺少历史记录');
    let expected: string | null = latest.applied.version;
    for (const edit of edits) {
      if (edit.applied.version !== expected)
        throw new ChatError(409, '两次记录之间有其他文件修改，无法安全恢复');
      expected = edit.version;
    }
    const capture = oldest.applied.capture;
    if (capture && capture !== 'temporary') throw new ChatError(409, captureStatus[capture]);
    const before =
      capture && oldest.version
        ? this.store.captured(chatId, oldest.version)
        : this.store.edit(oldest.applied.turnId, path)?.before;
    if (before === undefined || versionOf(before) !== oldest.version)
      throw new ChatError(409, '缺少有效的原始文件版本');
    const version = latest.applied.version;
    const identity = files.verifyUndo(path, version);
    const action =
      oldest.version === version ? 'unchanged' : before === null ? 'delete' : 'restore';
    return {
      path,
      afterTurn,
      version,
      identity,
      before,
      turns,
      action,
    } satisfies RestoreFile;
  }
}
