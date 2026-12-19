import {
  type ApprovalMode,
  type ChatClient,
  type ChatIndex,
  fullWarning,
  type History,
  type LimitAction,
  limitKey,
  MAX_REQUEST_LIMIT,
  type Permission,
  type Project,
  pendingQuestion,
  type QuestionReply,
  type ResourceEntry,
  ServiceError,
  type ShellChange,
  type Turn,
} from '@chordwork/client';
import { useCallback, useEffect, useState } from 'react';

export function explain(error: unknown) {
  return error instanceof ServiceError ? error.message : '未能连接本地服务，请检查服务是否正在运行';
}

export function useChat(client: ChatClient, onExpired: () => void) {
  const [id, select] = useState(sessionStorage.getItem('conversation') ?? '');
  const [projects, setProjects] = useState<Project[]>([]);
  const [draftProject, setDraftProject] = useState(sessionStorage.getItem('draftProject') ?? '');
  const [index, setIndex] = useState<ChatIndex>({ chats: [], models: [] });
  const [history, setHistory] = useState<History>();
  const [online, setOnline] = useState(false);
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [modelKey, setModel] = useState('');
  const [initialShell, setInitialShell] = useState<ShellChange['mode']>('auto');
  async function changeShell(mode: ShellChange['mode']) {
    if (!id) return setInitialShell(mode);
    setSetting(true);
    setNotice('');
    try {
      await client.setShell({ chatId: id, mode });
      setRefresh((n) => n + 1);
    } catch (e) {
      setNotice(explain(e));
    } finally {
      setSetting(false);
    }
  }
  const [initialApproval, setInitialApproval] = useState<{ mode: ApprovalMode; version: number }>();
  const [initialPermission, setInitialPermission] = useState<{
    mode: Permission;
    fileHistoryFrom: number;
  }>();
  const [setting, setSetting] = useState(false);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftKey = id || `new:${draftProject}`;
  const draft = drafts[draftKey] ?? '';
  const setDraft = (text: string) => setDrafts((old) => ({ ...old, [draftKey]: text }));
  const data = history?.chat.id === id ? history : undefined;
  const chat = data?.chat ?? index.chats.find((c) => c.id === id);
  const projectId = id ? chat?.projectId : draftProject || undefined;
  const legacyKey = projectId ? `requestLimit:${projectId}` : '';
  const legacy = legacyKey ? localStorage.getItem(legacyKey) : null;
  const stored = index.limits?.[limitKey('project', projectId)];
  async function setLimit(
    scope: LimitAction['scope'],
    target: string | undefined,
    requests: LimitAction['requests'],
    extra: Partial<Pick<LimitAction, 'amount' | 'seconds' | 'replyMinutes'>> = {},
  ) {
    setSetting(true);
    setNotice('');
    try {
      await client.setLimit({
        scope,
        id: target,
        requests,
        ...extra,
        revision: index.limits?.[limitKey(scope, target)]?.revision ?? 0,
      });
      if (
        requests !== undefined &&
        scope === 'project' &&
        target === projectId &&
        legacy !== null &&
        localStorage.getItem(legacyKey) === legacy
      )
        localStorage.removeItem(legacyKey);
      setIndex(await client.index());
    } catch (error) {
      setNotice(explain(error));
      setRefresh((n) => n + 1);
    } finally {
      setSetting(false);
    }
  }
  const oldLimit = legacy === '0' ? null : Number(legacy);
  const validLegacy =
    oldLimit === null ||
    (Number.isInteger(oldLimit) && oldLimit > 0 && oldLimit <= MAX_REQUEST_LIMIT);
  useEffect(() => {
    if (!online || legacy === null || !projectId || !validLegacy || !index.limits) return;
    if (stored && stored.requests !== oldLimit) return;
    let active = true;
    const migrate = async () => {
      try {
        if (!stored)
          await client.setLimit({
            scope: 'project',
            id: projectId,
            requests: oldLimit,
            revision: 0,
          });
        if (active && localStorage.getItem(legacyKey) === legacy) {
          localStorage.removeItem(legacyKey);
          setRefresh((n) => n + 1);
        }
      } catch (error) {
        if (active) {
          setNotice(explain(error));
          if (error instanceof ServiceError && error.status === 409) setRefresh((n) => n + 1);
        }
      }
    };
    void migrate();
    return () => {
      active = false;
    };
  }, [online, legacy, legacyKey, projectId, validLegacy, stored, oldLimit, client, index.limits]);
  function keepServer() {
    if (localStorage.getItem(legacyKey) === legacy) localStorage.removeItem(legacyKey);
    setRefresh((n) => n + 1);
  }
  const project = projects.find((p) => p.id === projectId);
  const override = id
    ? chat?.permission
    : initialPermission && initialPermission.fileHistoryFrom === project?.fileHistoryFrom
      ? initialPermission.mode
      : undefined;
  const permission =
    project?.status === 'ready' && !chat?.workflow
      ? (override ?? project.defaultPermission)
      : undefined;
  const scope = JSON.stringify([draftKey, projectId, project?.bindingVersion, permission]);
  const [choice, chooseSkill] = useState<{ scope: string; entry: ResourceEntry }>();
  const skill = choice?.scope === scope ? choice.entry : undefined;
  const setSkill = (entry?: ResourceEntry) => chooseSkill(entry ? { scope, entry } : undefined);
  const [report, setReport] = useState<{ scope: string; path: string }>();
  const frameReport = report?.scope === scope ? report.path : '';
  const setFrameReport = (path: string) => setReport({ scope, path });
  const approvalOverride = id
    ? chat?.approval
    : initialApproval?.version === project?.bindingVersion
      ? initialApproval?.mode
      : undefined;
  const selectedApproval = approvalOverride ?? project?.defaultApproval ?? 'ask';
  const approval =
    selectedApproval === 'full' && permission !== 'workspace-write' ? 'ask' : selectedApproval;
  async function setPolicy(
    scope: 'project' | 'chat' | 'reviewer',
    value: string,
    target = project,
  ) {
    if (!target || setting || sending || (scope === 'chat' && running)) return;
    setNotice('');
    setSetting(true);
    try {
      if (scope === 'reviewer') await client.setReviewer(value || null);
      else {
        const mode = value as ApprovalMode | 'inherit';
        const full = mode === 'full' || (mode === 'inherit' && target.defaultApproval === 'full');
        if (
          full &&
          !window.confirm(
            (scope === 'project' ? '将对跟随项目设置的可写会话生效。' : '') + fullWarning,
          )
        )
          return;
        const flags = {
          bindingVersion: target.bindingVersion,
          confirmFull: full ? (true as const) : undefined,
        };
        if (scope === 'chat' && !id) {
          setInitialApproval(
            mode === 'inherit' ? undefined : { mode, version: target.bindingVersion },
          );
          return;
        }
        if (scope === 'chat') await client.setApproval({ chatId: id, mode, ...flags });
        else if (mode !== 'inherit')
          await client.setApproval({ projectId: target.id, mode, ...flags });
      }
      setRefresh((n) => n + 1);
    } catch (error) {
      setNotice(explain(error));
    } finally {
      setSetting(false);
    }
  }
  const model = id
    ? (index.models.find((m) => m.key === chat?.model.key) ?? chat?.model)
    : index.models.find((m) => m.key === modelKey);
  const connected = !!model && index.models.some((m) => m.key === model.key);
  const latest = data?.turns.at(-1);
  const running = latest?.status === 'running' ? latest : undefined;

  // biome-ignore lint/correctness/useExhaustiveDependencies: restart the subscription after a write conflict to read a fresh snapshot
  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    let retry: ReturnType<typeof setTimeout>;
    sessionStorage.setItem('conversation', id);
    sessionStorage.setItem('draftProject', id ? '' : draftProject);
    async function listen() {
      try {
        for await (const event of client.events(signal)) {
          if (signal.aborted) return;
          if (event.type === 'edit-undone' || event.type === 'files-recovered') {
            if (event.chatId === id) {
              const snapshot = await client.history(id);
              if (!signal.aborted) setHistory(snapshot);
            }
            continue;
          }
          if (event.type !== 'turn') {
            const [list, folders] = await Promise.all([
              client.index(),
              event.type === 'models' ? undefined : client.projects(),
            ]);
            const selected = list.chats.find((c) => c.id === id);
            const snapshot =
              event.type === 'ready' && selected ? await client.history(id) : undefined;
            if (signal.aborted) return;
            if (folders) {
              setProjects(folders);
              if (draftProject && !folders.some((p) => p.id === draftProject)) setDraftProject('');
            }
            setIndex(list);
            if (list.models.length === 1)
              setModel((previous) => previous || list.models[0]?.key || '');
            if (event.type === 'ready') {
              setHistory(snapshot);
              if (id && !selected) select('');
              setOnline(true);
            } else if (event.type === 'projects' && selected?.projectId) {
              // Refresh ownership and permissions without resetting the timeline.
              setHistory((old) =>
                old?.chat.id === selected.id && old.chat.version === selected.version
                  ? { ...old, chat: selected }
                  : old,
              );
            }
            continue;
          }
          const { turn, chat } = event;
          setIndex((old) => {
            const before = old.chats.find((c) => c.id === chat.id);
            if (
              before &&
              (before.version > chat.version ||
                (before.version === chat.version && !before.running))
            )
              return old;
            const chats = [chat, ...old.chats.filter((c) => c.id !== chat.id)].sort(
              (a, b) => b.updated - a.updated,
            );
            return { ...old, chats };
          });
          if (chat.id === id)
            setHistory((old) => {
              if (!old || old.chat.id !== id || old.chat.version > chat.version) return old;
              const turns = [...old.turns];
              const last = turns.at(-1);
              if (last?.id === turn.id) {
                if (
                  (last.status !== 'running' && !(last.quota?.offer && turn.status === 'failed')) ||
                  (turn.status === 'running' && last.answer.length > turn.answer.length)
                )
                  return old;
                turns.pop();
              }
              return { chat, turns: [...turns, turn] };
            });
        }
      } catch (error) {
        if (signal.aborted) return;
        setOnline(false);
        if (error instanceof ServiceError && error.status === 401) {
          onExpired();
          return;
        }
        retry = setTimeout(listen, 1800);
      }
    }
    void listen();
    return () => {
      abort.abort();
      clearTimeout(retry);
    };
  }, [client, id, draftProject, onExpired, refresh]);

  function choose(next: string, scope = '') {
    if (sending || setting) return;
    setInitialPermission(undefined);
    setInitialShell('auto');
    setInitialApproval(undefined);
    setNotice('');
    if (next !== id) setHistory(undefined);
    setDraftProject(next ? '' : scope);
    select(next);
  }

  async function changePermission(
    scope: 'project' | 'chat',
    mode: Permission | 'inherit',
    target = project,
  ) {
    if (!target || setting || sending || (scope === 'chat' && running)) return;
    if (scope === 'chat' && !id) {
      setInitialPermission(
        mode === 'inherit' ? undefined : { mode, fileHistoryFrom: target.fileHistoryFrom },
      );
      return;
    }
    setSetting(true);
    setNotice('');
    try {
      if (scope === 'chat')
        await client.setPermission({ chatId: id, mode, bindingVersion: target.bindingVersion });
      else if (mode !== 'inherit')
        await client.setPermission({
          projectId: target.id,
          mode,
          bindingVersion: target.bindingVersion,
        });
      setRefresh((n) => n + 1);
    } catch (e) {
      setNotice(explain(e));
    } finally {
      setSetting(false);
    }
  }

  const question = pendingQuestion(running);
  async function reply(response: QuestionReply['response']) {
    if (!running || !question || sending) return;
    setSending(true);
    setNotice('');
    try {
      await client.replyQuestion({
        chatId: running.chatId,
        turnId: running.id,
        id: question.id,
        response,
      });
      if ('message' in response) setDraft('');
    } catch (error) {
      setNotice(explain(error));
      setRefresh((n) => n + 1);
    } finally {
      setSending(false);
    }
  }

  async function send() {
    if (question && draft.trim()) return reply({ message: draft });
    if (legacyKey && localStorage.getItem(legacyKey) !== null) {
      setNotice('请先核对项目旧额度');
      return;
    }
    if (
      !online ||
      !model ||
      !connected ||
      !draft.trim() ||
      setting ||
      sending ||
      running ||
      (id && !data) ||
      (projectId && !project)
    )
      return;
    setSending(true);
    setNotice('');
    const target = id || crypto.randomUUID();
    try {
      await client.send({
        id: crypto.randomUUID(),
        chatId: target,
        projectId,
        bindingVersion: project?.bindingVersion,
        input: draft,
        skillId: skill?.id,
        frameReport: frameReport.trim() || undefined,
        permission,
        approvalMode: permission && permission !== 'none' ? approval : undefined,
        initialApproval:
          !id && permission && permission !== 'none' && approvalOverride === approval
            ? approvalOverride
            : undefined,
        confirmFull: !id && approvalOverride === 'full' && approval === 'full' ? true : undefined,
        initialShell: !id && project ? initialShell : undefined,
        initialPermission: !id && permission ? override : undefined,

        modelKey: model.key,
        version: chat?.version ?? 0,
      });
      setDraft('');
      setReport(undefined);
      setSkill();
      setInitialPermission(undefined);
      setInitialShell('auto');
      setInitialApproval(undefined);
      setDraftProject('');
      select(target);
    } catch (error) {
      setNotice(explain(error));
      setRefresh((n) => n + 1);
    } finally {
      setSending(false);
    }
  }

  async function cancel(turn: Turn) {
    try {
      await client.cancel(turn.chatId, turn.id);
    } catch (error) {
      setNotice(explain(error));
    }
  }
  async function intervene(turn: Turn) {
    try {
      await client.intervene(turn.chatId, turn.id);
    } catch (error) {
      setNotice(explain(error));
    }
  }
  async function guide(turn: Turn) {
    if (!draft.trim() || sending || running || legacy !== null) return;
    setSending(true);
    try {
      await client.guide({ chatId: turn.chatId, turnId: turn.id, input: draft });
      setDraft('');
    } catch (error) {
      setNotice(explain(error));
    } finally {
      setSending(false);
    }
  }
  async function decideLoop(turn: Turn, choice: 'normal' | 'intervene') {
    if (!turn.loop) return;
    try {
      await client.decideLoop({ chatId: turn.chatId, turnId: turn.id, id: turn.loop.id, choice });
    } catch (error) {
      setNotice(explain(error));
    }
  }
  async function takeOverReview(turn: Turn, id: string) {
    try {
      await client.takeOverReview({ chatId: turn.chatId, turnId: turn.id, id });
    } catch (error) {
      setNotice(explain(error));
    }
  }
  const decide = useCallback(
    async (chatId: string, turnId: string, id: string, allow: boolean) => {
      try {
        if (running?.webApproval?.id === id) await client.decideWeb({ chatId, turnId, id, allow });
        else if (running?.fileApproval?.id === id)
          await client.decideFile({ chatId, turnId, id, allow });
        else await client.decideCommand({ chatId, turnId, id, allow });
      } catch (error) {
        setNotice(explain(error));
      }
    },
    [client, running?.fileApproval?.id, running?.webApproval?.id],
  );
  return {
    id,
    choose,
    projects,
    project,
    projectId,
    reload: () => setRefresh((n) => n + 1),
    index,
    chat,
    model,
    connected,
    setModel,
    permission,
    override,
    changePermission,
    changeShell,
    approvalOverride,
    approval,
    setPolicy,
    shell: id ? (chat?.shellPreference ?? 'auto') : initialShell,
    setting,
    legacy,
    stored,
    oldLimit,
    validLegacy,
    keepServer,
    setLimit,
    turns: data?.turns ?? [],
    draft,
    setDraft,
    frameReport,
    skill,
    setSkill,
    scope,
    setFrameReport,
    notice,
    online,
    running,
    question,
    reply,
    sending,
    send,
    cancel,
    intervene,
    guide,
    decideLoop,
    takeOverReview,
    decide,
    loading: (!!id && !data) || (!!projectId && !project),
  };
}
