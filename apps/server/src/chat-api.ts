import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ChatStore,
  checkWebAccess,
  discoverPiResources,
  editGitIndex,
  inspectHost,
  localFolders,
  ProjectFiles,
  prepareGitOperation,
  previewMcp,
  projectAccess,
  queryGit,
  recordedPatch,
  resolvePiSkill,
  reviewCommand,
  type systemCredentials,
} from '@chordwork/adapters';
import {
  approvalChangeSchema,
  type ChatEvent,
  type ConnectionInput,
  cancelSchema,
  catalogSchema,
  checkServiceSchema,
  commandControlSchema,
  commandDecisionSchema,
  connectionSchema,
  createProjectSchema,
  debugActionSchema,
  debugPageSchema,
  debugQuerySchema,
  discussionSchema,
  editRefSchema,
  fileRequestSchema,
  folderSelectionSchema,
  type GitReceipt,
  gitApplyRequest,
  gitIndexRequest,
  gitPreviewRequest,
  gitRequestSchema,
  gitResultSchema,
  limitAction,
  limitQuery,
  loginQuery,
  loginSchema,
  loopDecision,
  loopGuidance,
  memoryAction,
  pairingSchema,
  permissionChangeSchema,
  profileRef,
  questionReplySchema,
  quotaDecision,
  rebindApplySchema,
  rebindPreviewRequestSchema,
  recentQuery,
  recoveryApplyRequestSchema,
  recoveryPreviewRequestSchema,
  resourceQuerySchema,
  reviewerSchema,
  reviewTakeoverSchema,
  saveServiceSchema,
  sendSchema,
  serviceActionSchema,
  shellChangeSchema,
  taskQuerySchema,
  transferSchema,
  webSettingSchema,
} from '@chordwork/contracts';
import {
  ChatError,
  Conversations,
  Projects,
  recentWork,
  requireProjectBinding,
} from '@chordwork/core';
import { openDirectSession } from './direct.js';
import { captureStatus, FileRecoveryService } from './file-recovery.js';
import { type FolderPicker, folderPicker } from './folder-picker.js';
import { Services } from './services.js';

function reply(res: ServerResponse, data: unknown, status = 200) {
  res
    .writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    .end(JSON.stringify(data));
}

async function body(req: IncomingMessage, limit = 65536): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json')
    throw new ChatError(415, '需要 JSON 请求');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ChatError(413, '请求过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new ChatError(400, 'JSON 无效');
  }
}

function parse<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ChatError(400, '请检查输入内容和长度');
  return result.data;
}

export class ChatApi {
  private host = inspectHost(false);
  private checking = false;
  readonly cliToken = randomBytes(32).toString('hex');
  private gitPlans = new Map<
    string,
    {
      projectId: string;
      bindingVersion: number;
      expires: number;
      apply: (signal: AbortSignal) => Promise<GitReceipt>;
    }
  >();
  private tokens = new Set<string>();
  private code = '';
  private expires = 0;
  private streams = new Set<ServerResponse>();
  private services: Services;
  private store: ChatStore;
  private engine: Conversations;
  private projects: Projects;
  private recovery: FileRecoveryService;
  private folderSelection: AbortController | undefined;

  constructor(
    private readonly path: string,
    initial?: ConnectionInput,
    demo = false,
    vault?: typeof systemCredentials,
    private readonly picker: FolderPicker = folderPicker,
    access = projectAccess,
  ) {
    this.store = new ChatStore(path);
    this.recovery = new FileRecoveryService(this.store, (projectId) => this.files(projectId));
    try {
      this.services = new Services(this.store, vault);
      if (initial)
        this.services.attach(parse(connectionSchema, initial), demo ? 'demo' : 'environment');
    } catch (error) {
      this.store.close();
      throw error;
    }
    this.engine = new Conversations(
      this.store,
      async (key, history, discussion, task, continuity) => {
        const selected = this.services.resolve(key);
        if (!selected) throw new ChatError(409, '模型不可用');
        if (continuity.billing !== selected.info.billing)
          throw new ChatError(409, '计费来源已变化，请重新核对');
        return openDirectSession({
          connection: selected.config,
          maxRequests: continuity.budget,
          ...(task ? { workspace: task.workspace } : {}),
          history,
          discussion,
          continuity,
        });
      },
      (e) => this.broadcast(e),
      (project) => access(this.files(project.id, project)),
      (model) => {
        const key = this.store.reviewer() ?? model.key;
        const chosen = this.services.resolve(key);
        if (
          !chosen ||
          chosen.info.service !== model.service ||
          chosen.info.endpoint !== model.endpoint
        )
          return;
        return {
          model: chosen.info,
          run: async (action, budget, signal, emit) => {
            const result = await reviewCommand(chosen.config, action, budget, signal, emit);
            if ((this.store.reviewer() ?? model.key) !== key || !this.services.resolve(key))
              throw new ChatError(409, '审查连接已切换');
            return result;
          },
        };
      },
    );
    this.projects = new Projects(this.store, localFolders, (chat) => {
      if (chat?.projectId) this.engine.assigned(chat.id, chat.projectId);
      this.broadcast({ type: 'projects' });
    });
  }

  private files(projectId: string, requestedBinding?: { bindingVersion?: number | undefined }) {
    const current = () => {
      const project = this.store.findProject(projectId);
      if (!project) throw new ChatError(404, '找不到项目');
      return project;
    };
    const project = current();
    if (requestedBinding) requireProjectBinding(project, requestedBinding.bindingVersion);
    return new ProjectFiles(project, this.path, () =>
      requireProjectBinding(current(), project.bindingVersion),
    );
  }
  issueCode() {
    this.code = randomBytes(6).toString('hex');
    this.expires = Date.now() + 300000;
    return this.code;
  }

  private broadcast(event: ChatEvent) {
    const line = `${JSON.stringify(event)}\n`;
    for (const stream of this.streams) {
      if (stream.destroyed || stream.writableEnded) continue;
      if (stream.writableLength > 1024 * 1024) stream.destroy();
      else stream.write(line);
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, path: string) {
    const post = req.method === 'POST';
    if (post && path === '/v1/pair') {
      const { code } = parse(pairingSchema, await body(req));
      if (code !== this.code || Date.now() >= this.expires)
        throw new ChatError(403, '配对码无效或已过期');
      this.code = '';
      const token = randomBytes(32).toString('hex');
      this.tokens.add(token);
      return reply(res, { token });
    }
    const auth = req.headers.authorization ?? '';
    const cli = auth === `Bearer ${this.cliToken}`;
    if (!cli && (!auth.startsWith('Bearer ') || !this.tokens.has(auth.slice(7))))
      throw new ChatError(401, '请重新配对本地服务');
    if (path === '/v1/memory')
      return reply(
        res,
        post
          ? await this.store.memory.change(parse(memoryAction, await body(req)))
          : this.store.memory.state(),
      );
    if (path === '/v1/debug/settings' || (post && path === '/v1/debug')) {
      const traces = this.store.traces;
      if (!traces) throw new ChatError(503, '调试存储不可用');
      if (path === '/v1/debug') {
        const query = parse(debugQuerySchema, await body(req));
        const page = traces.page(query);
        if (!page) throw new ChatError(404, '没有找到对应的对话或回合');
        return reply(res, debugPageSchema.parse(page));
      }
      if (post) {
        const action = parse(debugActionSchema, await body(req));
        if ('enabled' in action) traces.setEnabled(action.enabled);
        else traces.clear();
      }
      return reply(res, traces.settings());
    }
    if (post) {
      if (path === '/v1/resources/mcp/web-access/settings') {
        this.engine.changeWeb(parse(webSettingSchema, await body(req)));
        return reply(res, { ok: true });
      }
      if (path === '/v1/resources/mcp/web-access/decision') {
        this.engine.decideWeb(parse(commandDecisionSchema, await body(req)));
        return reply(res, { ok: true });
      }
      if (path === '/v1/resources/mcp/web-access/check') {
        parse(resourceQuerySchema, await body(req));
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        return reply(res, await checkWebAccess(controller.signal));
      }
      if (path === '/v1/resources' || path === '/v1/resources/mcp') {
        const input = parse(resourceQuerySchema, await body(req));
        if (path === '/v1/resources/mcp')
          return reply(
            res,
            previewMcp('projectId' in input ? this.files(input.projectId, input) : undefined),
          );
        return reply(
          res,
          await discoverPiResources(
            'projectId' in input
              ? { id: input.projectId, files: this.files(input.projectId, input) }
              : undefined,
          ),
        );
      }
      if (path === '/v1/git/index') {
        const input = parse(gitIndexRequest, await body(req));
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        await editGitIndex(this.files(input.projectId, input), input.edit, controller.signal);
        return reply(res, { ok: true });
      }
      if (path === '/v1/git/preview' || path === '/v1/git/apply') {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const data = await body(req);
        for (const [key, item] of this.gitPlans)
          if (item.expires < Date.now()) this.gitPlans.delete(key);
        if (path === '/v1/git/preview') {
          const input = parse(gitPreviewRequest, data);
          const { projectId, bindingVersion } = input;
          const prepared = await prepareGitOperation(
            this.files(projectId, input),
            input.edit,
            controller.signal,
          );
          const confirmation = randomUUID();
          if (this.gitPlans.size >= 64) throw new ChatError(429, '待确认操作过多，请稍后重新预览');
          this.gitPlans.set(confirmation, {
            projectId,
            bindingVersion,
            expires: Date.now() + 300000,
            apply: prepared.apply,
          });
          return reply(res, { ...prepared.plan, confirmation });
        }
        const input = parse(gitApplyRequest, data);
        const item = this.gitPlans.get(input.confirmation);
        if (
          !item ||
          item.projectId !== input.projectId ||
          item.bindingVersion !== input.bindingVersion
        )
          throw new ChatError(409, 'Git 预览已失效或项目不匹配');
        this.gitPlans.delete(input.confirmation);
        return reply(res, await item.apply(controller.signal));
      }
      if (path === '/v1/git') {
        const input = parse(gitRequestSchema, await body(req));
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const result = await queryGit(
          this.files(input.projectId, input),
          input.query,
          controller.signal,
        );
        return reply(res, gitResultSchema.parse(result));
      }
      if (path === '/v1/files') {
        const input = parse(fileRequestSchema, await body(req, 7 * 1024 * 1024));
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const result = await this.files(input.projectId, input).execute(input, controller.signal);
        return reply(res, result);
      }
      const data = await body(req);
      if (path === '/v1/limits') {
        this.store.setLimit(parse(limitAction, data));
        this.broadcast({ type: 'projects' });
        return reply(res, { ok: true });
      }
      if (path === '/v1/approvals') {
        this.projects.setApproval(parse(approvalChangeSchema, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/reviewer') {
        const { key } = parse(reviewerSchema, data);
        if (key && !this.services.resolve(key)) throw new ChatError(409, '审查模型不可用');
        const changed = (this.store.reviewer() ?? null) !== key;
        this.store.setReviewer(key);
        if (changed) this.engine.reviewerChanged();
        this.broadcast({ type: 'models' });
        return reply(res, { ok: true });
      }
      if (path === '/v1/shell') {
        this.projects.setShell(parse(shellChangeSchema, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/permissions') {
        this.projects.setPermission(parse(permissionChangeSchema, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/files/recovery/preview') {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        return reply(
          res,
          await this.recovery.previewWithGit(
            parse(recoveryPreviewRequestSchema, data),
            controller.signal,
          ),
        );
      }
      if (path === '/v1/files/recovery/apply') {
        const { confirmation, ...target } = parse(recoveryApplyRequestSchema, data);
        const result = this.recovery.apply(target, confirmation);
        this.broadcast({ type: 'files-recovered', chatId: target.chatId });
        return reply(res, result);
      }
      if (path === '/v1/files/diff' || path === '/v1/files/undo') {
        const ref = parse(editRefSchema, data);
        const turn = this.store.findTurn(ref.turnId);
        const change = turn?.changes?.find((c) => c.path === ref.path);
        const edit = this.store.edit(ref.turnId, ref.path);
        if (!turn || !change || !edit) throw new ChatError(404, '没有找到这次文件修改');
        if (path === '/v1/files/diff' && change.applied.directory)
          return reply(
            res,
            `${change.version === null ? '新建' : change.applied.version === null ? '删除' : '替换'}目录 · ${ref.path}/`,
          );
        if (
          path === '/v1/files/diff' &&
          change.applied.capture &&
          change.applied.movedTo &&
          change.applied.capture !== 'temporary'
        )
          return reply(res, '没有原件副本。若移动目标仍保留原版本，可从目标恢复。');
        if (path === '/v1/files/diff' && change.applied.capture)
          return reply(res, `无文本差异预览。\n${captureStatus[change.applied.capture]}`);
        if (path === '/v1/files/diff' && change.applied.opaque)
          return reply(res, '已记录文件操作。目标内容不提供文本预览。');
        if (path === '/v1/files/diff')
          return reply(
            res,
            recordedPatch(
              ref.path,
              edit.before,
              change.applied.version === null ? null : edit.after,
            ),
          );
        this.recovery.undo(turn.chatId, turn.id, ref.path, ref.version, ref.bindingVersion);
        this.broadcast({
          type: 'edit-undone',
          chatId: turn.chatId,
          turnId: turn.id,
          path: ref.path,
        });
        return reply(res, { ok: true });
      }
      if (path === '/v1/projects')
        return reply(res, this.projects.create(parse(createProjectSchema, data)));
      if (path === '/v1/projects/rebind/preview' || path === '/v1/projects/rebind/apply') {
        const apply = path === '/v1/projects/rebind/apply';
        const request = apply
          ? parse(rebindApplySchema, data)
          : parse(rebindPreviewRequestSchema, data);
        const candidate = this.projects.inspectRebind(request);
        const { project, folder, sameDirectory } = candidate;
        new ProjectFiles({ ...project, ...folder }, this.path).checkAvailable();
        const confirmation = createHash('sha256')
          .update(JSON.stringify([project.id, request.bindingVersion, folder]))
          .digest('hex');
        if ('confirmation' in request) {
          if (request.confirmation !== confirmation)
            throw new ChatError(409, '目标目录已变化，请重新预览');
          return reply(res, this.projects.rebind(candidate));
        }
        return reply(res, {
          previousRoot: project.root,
          root: folder.root,
          host: folder.host,
          sameDirectory,
          confirmation,
        });
      }
      if (path === '/v1/projects/pick-folder') {
        if (typeof data !== 'object' || !data || Array.isArray(data) || Object.keys(data).length)
          throw new ChatError(400, '选择文件夹无需提交参数');
        if (res.destroyed) return;
        if (this.folderSelection) throw new ChatError(409, '请先关闭已打开的文件夹选择窗口');
        const controller = new AbortController();
        const cancel = () => controller.abort();
        this.folderSelection = controller;
        res.once('close', cancel);
        try {
          const selected = await this.picker.pick(controller.signal);
          if (!res.destroyed) {
            const root = selected ? localFolders.bind(selected, false, []).root : null;
            return reply(res, parse(folderSelectionSchema, { root }));
          }
          return;
        } finally {
          res.off('close', cancel);
          this.folderSelection = undefined;
        }
      }
      if (path === '/v1/projects/transfer') {
        const { chatId, projectId } = parse(transferSchema, data);
        return reply(res, this.projects.transfer(chatId, projectId));
      }
      if (path === '/v1/workflows') {
        const input = parse(discussionSchema, data);
        return reply(
          res,
          this.projects.discuss(input, this.services.resolve(input.modelKey)?.info),
        );
      }
      if (path === '/v1/host/inspect') {
        if (!this.checking) {
          this.checking = true;
          this.host = inspectHost(true).finally(() => {
            this.checking = false;
          });
        }
        return reply(res, { ...(await this.host), folderPicker: this.picker.available });
      }
      if (path === '/v1/pairing-code' && cli) return reply(res, { code: this.issueCode() });
      if (path === '/v1/services/login')
        return reply(res, await this.services.login(parse(loginSchema, data).provider));
      if (path === '/v1/services/login/status') {
        const result = this.services.poll(parse(loginQuery, data));
        if (result === 'connected') this.broadcast({ type: 'models' });
        return reply(res, result);
      }
      if (path === '/v1/services/limits')
        return reply(res, this.services.preview(parse(limitQuery, data)));
      if (path === '/v1/services/catalog')
        return reply(res, await this.services.catalog(parse(catalogSchema, data)));
      if (path === '/v1/services/discover')
        return reply(res, await this.services.discover(parse(profileRef, data)));
      if (
        path === '/v1/services' ||
        path === '/v1/services/actions' ||
        path === '/v1/services/check'
      ) {
        const result =
          path === '/v1/services'
            ? this.services.save(parse(saveServiceSchema, data))
            : path === '/v1/services/actions'
              ? this.services.action(parse(serviceActionSchema, data))
              : await this.services.check(parse(checkServiceSchema, data));
        this.broadcast({ type: 'models' });
        return reply(res, result);
      }
      if (path === '/v1/recent') {
        const { chatId, id, details } = parse(recentQuery, data);
        const history = this.store.history(chatId);
        if (!history || history.turns.at(-1)?.id !== id)
          throw new ChatError(409, '回合已更新，请查看最新对话');
        const project = history.chat.projectId
          ? this.projects.get(history.chat.projectId)
          : undefined;
        return reply(
          res,
          recentWork(
            history,
            project,
            details
              ? (turnId, file, deleted) => {
                  const edit = this.store.edit(turnId, file);
                  return edit
                    ? recordedPatch(file, edit.before, deleted ? null : edit.after)
                    : undefined;
                }
              : undefined,
          ),
        );
      }
      if (path === '/v1/intervene') {
        const { chatId, id } = parse(cancelSchema, data);
        this.engine.intervene(chatId, id);
        return reply(res, {});
      }
      if (path === '/v1/loops/decision') {
        this.engine.decideLoop(parse(loopDecision, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/quota/decision' || path === '/v1/loops/guide') {
        const decision =
          path === '/v1/loops/guide' ? parse(loopGuidance, data) : parse(quotaDecision, data);
        const history = this.store.history(decision.chatId);
        const last = history?.turns.at(-1);
        if (
          !history ||
          !last ||
          last.id !== decision.turnId ||
          ('offer' in decision
            ? last.quota?.offer !== decision.offer
            : !last.loop || last.status !== 'paused')
        )
          throw new ChatError(409, '接续请求已失效');
        const projectId = history.chat.projectId;
        const skill =
          (!('change' in decision) || decision.change !== 'end') && last.skill
            ? await resolvePiSkill(
                last.skill.id,
                projectId && last.permission && last.permission !== 'none'
                  ? { id: projectId, files: this.files(projectId, last) }
                  : undefined,
              )
            : undefined;
        if ('input' in decision)
          return reply(
            res,
            this.engine.guide(decision, this.services.resolve(history.chat.model.key)?.info, skill),
          );
        return reply(
          res,
          this.engine.decideQuota(
            decision,
            decision.change === 'end'
              ? undefined
              : this.services.resolve(history.chat.model.key)?.info,
            skill,
          ),
        );
      }
      if (path === '/v1/messages') {
        const input = parse(sendSchema, data);
        const skill = input.skillId
          ? await resolvePiSkill(
              input.skillId,
              input.projectId && input.permission && input.permission !== 'none'
                ? { id: input.projectId, files: this.files(input.projectId, input) }
                : undefined,
            )
          : undefined;
        return reply(
          res,
          this.engine.send(input, this.services.resolve(input.modelKey)?.info, skill),
        );
      }
      if (path === '/v1/questions/reply') {
        await this.engine.replyQuestion(parse(questionReplySchema, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/cancel') {
        const { chatId, id } = parse(cancelSchema, data);
        return reply(res, await this.engine.cancel(chatId, id));
      }
      if (path === '/v1/files/decision') {
        this.engine.decideFile(parse(commandDecisionSchema, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/commands/takeover') {
        this.engine.takeOverReview(parse(reviewTakeoverSchema, data));
        return reply(res, { ok: true });
      }
      if (path === '/v1/commands/list')
        return reply(res, this.engine.listTasks(parse(taskQuerySchema, data)));
      if (path === '/v1/commands/control')
        return reply(res, this.engine.controlCommand(parse(commandControlSchema, data)));
      if (path === '/v1/commands/decision') {
        this.engine.decideCommand(parse(commandDecisionSchema, data));
        return reply(res, { ok: true });
      }
    } else if (req.method === 'GET') {
      if (path === '/v1/projects') return reply(res, this.projects.list());
      if (path === '/v1/host')
        return reply(res, { ...(await this.host), folderPicker: this.picker.available });
      if (path === '/v1/services') return reply(res, this.services.list());
      if (path === '/v1/conversations')
        return reply(res, {
          limits: this.store.limits(),
          chats: this.store.list(),
          webEnabled: this.store.webEnabled(),
          webSessions: this.store.webSessions(),
          reviewer: this.store.reviewer(),
          models: this.services.available(),
        });
      if (path.startsWith('/v1/conversations/')) {
        const history = this.store.history(path.slice('/v1/conversations/'.length));
        if (history) return reply(res, history);
      }
      if (path === '/v1/events') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        this.streams.add(res);
        res.write('{"type":"ready"}\n');
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write('\n');
        }, 15000);
        res.once('close', () => {
          clearInterval(heartbeat);
          this.streams.delete(res);
        });
        return;
      }
    }
    throw new ChatError(404, '未找到请求的资源');
  }

  handle(req: IncomingMessage, res: ServerResponse, path: string) {
    this.route(req, res, path).catch((err) => {
      if (res.headersSent) return res.destroy();
      if (err instanceof ChatError) reply(res, { error: err.message }, err.status);
      else reply(res, { error: '服务未能完成操作' }, 500);
    });
  }

  async close() {
    this.folderSelection?.abort();
    this.services.close();
    await this.engine.close();
    for (const stream of this.streams) stream.end();
    this.store.close();
  }
}
