import {
  type AccountProvider,
  type ApprovalChange,
  type ChatEvent,
  type CommandControl,
  type CommandDecision,
  type CreateProject,
  chatSchema,
  commandSnapshotSchema,
  type DebugAction,
  type DebugQuery,
  type Discussion,
  debugPageSchema,
  debugSettingsSchema,
  discoveredSchema,
  editorUriSchema,
  effectiveLimits,
  eventSchema,
  type FileRequest,
  fileEntrySchema,
  fileRecoverySchema,
  folderSelectionSchema,
  type GitIndexEdit,
  type GitQuery,
  type GitResult,
  type GitReviewed,
  gitPreviewSchema,
  gitReceiptSchema,
  gitResultSchema,
  historySchema,
  hostSchema,
  indexSchema,
  listingSchema,
  loginResult,
  loginTicket,
  type MemoryAction,
  mcpPreviewSchema,
  memoryState,
  type PermissionChange,
  pairingSchema,
  projectSchema,
  projectsSchema,
  type RebindTarget,
  type RecoveryTarget,
  rebindPreviewSchema,
  recentSchema,
  recoveryPreviewSchema,
  reportSchema,
  resourceListSchema,
  type SaveService,
  type SendInput,
  type ServiceAction,
  type ServiceCheck,
  type ShellChange,
  searchResultSchema,
  servicesSchema,
  type TaskQuery,
  taskListSchema,
  textFileSchema,
  tokenSchema,
  turnSchema,
  webCheckSchema,
} from '@chordwork/contracts';

export type {
  ApprovalChange,
  ApprovalMode,
  Chat,
  ChatEvent,
  ChatIndex,
  CheckReport,
  CommandDecision,
  CommandRecord,
  CreateProject,
  DebugAction,
  DebugQuery,
  DebugTurn,
  Discussion,
  FileChange,
  FileEntry,
  FileRecovery,
  GitEdit,
  GitIndexEdit,
  GitPlan,
  GitPreview,
  GitQuery,
  GitReceipt,
  GitResult,
  GitReviewed,
  History,
  HostInfo,
  Listing,
  ModelInfo,
  Permission,
  PermissionChange,
  Project,
  RebindPreview,
  RebindTarget,
  RecoveryPreview,
  RecoveryTarget,
  RequestTrace,
  ResourceEntry,
  SaveService,
  SearchResult,
  SendInput,
  ServiceAction,
  ServiceCheck,
  ServiceView,
  ShellChange,
  TaskQuery,
  TaskSummaryRecord,
  TextFile,
  ToolTrace,
  Turn,
} from '@chordwork/contracts';

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class ChatClient {
  constructor(
    private origin: string,
    private token = '',
  ) {}
  private async request(path: string, data?: unknown, signal?: AbortSignal) {
    const response = await fetch(new URL(`/v1/${path}`, this.origin), {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        ...(data ? { 'Content-Type': 'application/json' } : {}),
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
      signal: signal ?? AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      const reason = await response.json().catch(() => null);
      throw new ServiceError(
        response.status,
        typeof reason?.error === 'string' ? reason.error : '服务请求失败',
      );
    }
    return response;
  }

  async memory(action?: MemoryAction) {
    return memoryState.parse(await (await this.request('memory', action)).json());
  }
  async setWebAccess(action: { enabled: boolean } | { revoke: string }) {
    await this.request('resources/mcp/web-access/settings', action);
  }
  async decideWeb(decision: CommandDecision) {
    await this.request('resources/mcp/web-access/decision', decision);
  }
  async checkWebAccess(signal?: AbortSignal) {
    return webCheckSchema.parse(
      await (await this.request('resources/mcp/web-access/check', {}, signal)).json(),
    );
  }
  async mcpPreview(project?: { id: string; bindingVersion: number }, signal?: AbortSignal) {
    return mcpPreviewSchema.parse(
      await (
        await this.request(
          'resources/mcp',
          project ? { projectId: project.id, bindingVersion: project.bindingVersion } : {},
          signal,
        )
      ).json(),
    );
  }
  async resources(project?: { id: string; bindingVersion: number }, signal?: AbortSignal) {
    return resourceListSchema.parse(
      await (
        await this.request(
          'resources',
          project ? { projectId: project.id, bindingVersion: project.bindingVersion } : {},
          signal,
        )
      ).json(),
    );
  }
  async debugSettings(action?: DebugAction) {
    return debugSettingsSchema.parse(await (await this.request('debug/settings', action)).json());
  }
  async debugPage(query: DebugQuery, signal?: AbortSignal) {
    return debugPageSchema.parse(await (await this.request('debug', query, signal)).json());
  }
  async pair(code: string) {
    return tokenSchema.parse(await (await this.request('pair', { code })).json()).token;
  }
  async pairingCode() {
    return pairingSchema.parse(await (await this.request('pairing-code', {})).json()).code;
  }
  async modelLimits(data: Pick<SaveService, 'baseUrl' | 'protocol' | 'models'>) {
    return effectiveLimits.parse(await (await this.request('services/limits', data)).json());
  }
  async catalog(data: {
    protocol?: import('@chordwork/contracts').SaveService['protocol'];
    baseUrl: string;
    apiKey?: string;
  }) {
    return discoveredSchema.parse(await (await this.request('services/catalog', data)).json());
  }
  async discover(data: Pick<ServiceAction, 'id' | 'revision'>) {
    return discoveredSchema.parse(await (await this.request('services/discover', data)).json());
  }

  async host(refresh = false) {
    return hostSchema.parse(
      await (
        await this.request(refresh ? 'host/inspect' : 'host', refresh ? {} : undefined)
      ).json(),
    );
  }

  async login(provider: AccountProvider) {
    return loginTicket.parse(await (await this.request('services/login', { provider })).json());
  }
  async loginStatus(id: string, cancel = false) {
    return loginResult.parse(
      await (await this.request('services/login/status', { id, cancel })).json(),
    );
  }
  async services() {
    return servicesSchema.parse(await (await this.request('services')).json());
  }
  async saveService(data: SaveService) {
    return servicesSchema.parse(await (await this.request('services', data)).json());
  }
  async serviceAction(data: ServiceAction) {
    return servicesSchema.parse(await (await this.request('services/actions', data)).json());
  }
  async testService(data: ServiceCheck) {
    return reportSchema.parse(
      await (await this.request('services/check', data, AbortSignal.timeout(40000))).json(),
    );
  }

  async index() {
    return indexSchema.parse(await (await this.request('conversations')).json());
  }
  async setApproval(change: ApprovalChange) {
    await this.request('approvals', change);
  }
  async setReviewer(key: string | null) {
    await this.request('reviewer', { key });
  }
  async setShell(change: ShellChange) {
    await this.request('shell', change);
  }

  async setPermission(change: PermissionChange) {
    await this.request('permissions', change);
  }
  async projects() {
    return projectsSchema.parse(await (await this.request('projects')).json());
  }
  async previewRebind(target: RebindTarget) {
    return rebindPreviewSchema.parse(
      await (await this.request('projects/rebind/preview', target)).json(),
    );
  }
  async rebindProject(target: RebindTarget, confirmation: string) {
    return projectSchema.parse(
      await (await this.request('projects/rebind/apply', { ...target, confirmation })).json(),
    );
  }
  async pickProjectFolder(signal?: AbortSignal) {
    return folderSelectionSchema.parse(
      await (
        await this.request('projects/pick-folder', {}, signal ?? AbortSignal.timeout(310_000))
      ).json(),
    ).root;
  }
  async editGitIndex(projectId: string, bindingVersion: number, edit: GitIndexEdit) {
    await this.request(
      'git/index',
      { projectId, bindingVersion, edit },
      AbortSignal.timeout(35000),
    );
  }
  async previewGit(
    projectId: string,
    bindingVersion: number,
    edit: GitReviewed,
    signal?: AbortSignal,
  ) {
    return gitPreviewSchema.parse(
      await (
        await this.request(
          'git/preview',
          { projectId, bindingVersion, edit },
          signal ?? AbortSignal.timeout(35000),
        )
      ).json(),
    );
  }
  async applyGit(projectId: string, bindingVersion: number, confirmation: string) {
    return gitReceiptSchema.parse(
      await (
        await this.request(
          'git/apply',
          { projectId, bindingVersion, confirmation },
          AbortSignal.timeout(150000),
        )
      ).json(),
    );
  }
  private readonly gitRequests = new Map<string, Promise<GitResult>>();
  async git(projectId: string, bindingVersion: number, query: GitQuery, signal?: AbortSignal) {
    const input = { projectId, bindingVersion, query };
    const fetchGit = async () =>
      gitResultSchema.parse(
        await (await this.request('git', input, signal ?? AbortSignal.timeout(35000))).json(),
      );
    // Share only within a client and never couple independently cancellable requests.
    if (signal) return fetchGit();
    const key = JSON.stringify(input);
    const pending = this.gitRequests.get(key);
    if (pending) return pending;
    const task = fetchGit().finally(() => this.gitRequests.delete(key));
    this.gitRequests.set(key, task);
    return task;
  }
  private async files(request: FileRequest, signal?: AbortSignal) {
    return (await this.request('files', request, signal)).json();
  }
  async editorUri(projectId: string, bindingVersion: number, path = '') {
    return editorUriSchema.parse(
      await this.files({ action: 'editor', projectId, bindingVersion, path }),
    );
  }
  async listFiles(projectId: string, path = '', bindingVersion?: number) {
    return listingSchema.parse(
      await this.files({ action: 'list', projectId, path, bindingVersion }),
    );
  }
  async readFile(projectId: string, path: string, bindingVersion?: number) {
    return textFileSchema.parse(
      await this.files({ action: 'read', projectId, path, bindingVersion }),
    );
  }
  async diffFile(turnId: string, path: string): Promise<string> {
    return (await this.request('files/diff', { turnId, path })).json();
  }
  async undoFile(turnId: string, path: string, version: string | null, bindingVersion?: number) {
    await this.request('files/undo', { turnId, path, version, bindingVersion });
  }
  async previewRecovery(target: RecoveryTarget, signal?: AbortSignal) {
    return recoveryPreviewSchema.parse(
      await (await this.request('files/recovery/preview', target, signal)).json(),
    );
  }
  async applyRecovery(target: RecoveryTarget, confirmation: string) {
    return fileRecoverySchema.parse(
      await (
        await this.request(
          'files/recovery/apply',
          { ...target, confirmation },
          AbortSignal.timeout(120000),
        )
      ).json(),
    );
  }
  async searchFiles(
    projectId: string,
    query: string,
    kind: 'path' | 'text',
    signal?: AbortSignal,
    bindingVersion?: number,
  ) {
    return searchResultSchema.parse(
      await this.files({ action: 'search', projectId, query, kind, bindingVersion }, signal),
    );
  }
  async saveFile(
    projectId: string,
    path: string,
    text: string,
    version: string | null,
    bindingVersion?: number,
  ) {
    return textFileSchema.parse(
      await this.files({ action: 'save', projectId, path, text, version, bindingVersion }),
    );
  }
  async createDirectory(projectId: string, path: string, bindingVersion?: number) {
    return fileEntrySchema.parse(
      await this.files({ action: 'mkdir', projectId, path, bindingVersion }),
    );
  }
  async createProject(input: CreateProject) {
    return projectSchema.parse(await (await this.request('projects', input)).json());
  }
  async transfer(chatId: string, projectId: string) {
    return chatSchema.parse(
      await (await this.request('projects/transfer', { chatId, projectId })).json(),
    );
  }
  async discuss(input: Discussion) {
    return chatSchema.parse(await (await this.request('workflows', input)).json());
  }
  async history(id: string) {
    return historySchema.parse(
      await (await this.request(`conversations/${encodeURIComponent(id)}`)).json(),
    );
  }
  async send(input: SendInput) {
    return turnSchema.parse(await (await this.request('messages', input)).json());
  }
  async cancel(chatId: string, id: string) {
    // The server confirms cancellation only after temporary processes exit.
    return turnSchema.parse(
      await (await this.request('cancel', { chatId, id }, AbortSignal.timeout(35000))).json(),
    );
  }
  async recent(chatId: string, id: string, details = false) {
    return recentSchema.parse(await (await this.request('recent', { chatId, id, details })).json());
  }
  async intervene(chatId: string, id: string) {
    await this.request('intervene', { chatId, id });
  }
  async guide(data: import('@chordwork/contracts').LoopGuidance) {
    return turnSchema.parse(await (await this.request('loops/guide', data)).json());
  }
  async decideLoop(data: import('@chordwork/contracts').LoopDecision) {
    await this.request('loops/decision', data);
  }
  async decideQuota(data: import('@chordwork/contracts').QuotaDecision) {
    return turnSchema.parse(await (await this.request('quota/decision', data)).json());
  }
  async setLimit(action: import('@chordwork/contracts').LimitAction) {
    await this.request('limits', action);
  }
  async replyQuestion(reply: import('@chordwork/contracts').QuestionReply) {
    await this.request('questions/reply', reply);
  }
  async decideFile(decision: CommandDecision) {
    await this.request('files/decision', decision);
  }

  async takeOverReview(data: Omit<CommandDecision, 'allow'>) {
    await this.request('commands/takeover', data);
  }
  async listTasks(query: TaskQuery, signal?: AbortSignal) {
    return taskListSchema.parse(await (await this.request('commands/list', query, signal)).json());
  }
  async controlCommand(input: CommandControl) {
    return commandSnapshotSchema.parse(
      await (await this.request('commands/control', input)).json(),
    );
  }
  async decideCommand(decision: CommandDecision) {
    await this.request('commands/decision', decision);
  }
  async *events(signal: AbortSignal): AsyncGenerator<ChatEvent> {
    const response = await this.request('events', undefined, signal);
    if (!response.body) throw new Error('未收到事件流');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) if (line) yield eventSchema.parse(JSON.parse(line));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (!signal.aborted) throw new Error('服务连接中断');
  }
}
