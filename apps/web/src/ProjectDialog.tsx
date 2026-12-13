import type { Chat, ChatClient, ModelInfo, Permission, Project } from '@chordwork/client';
import { ArrowLeft, ChevronRight, Folder, FolderPlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import PermissionSelect from './PermissionSelect.js';
import { folderState } from './ProjectTree.js';
import { explain } from './useChat.js';

export type ProjectAction =
  { kind: 'new' } | { kind: 'move'; chat: Chat } | { kind: 'discuss'; project: Project };
type Props = {
  client: ChatClient;
  projects: Project[];
  action: ProjectAction;
  current: ModelInfo | undefined;
  models: ModelInfo[];
  close: () => void;
  complete: (id: string, projectId: string) => void;
};

export default function ProjectDialog({
  client,
  projects,
  action,
  current,
  models,
  close,
  complete,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selection = useRef<AbortController>(null);
  const [id] = useState(() => crypto.randomUUID());
  const [form, setForm] = useState(action.kind !== 'move');
  const [host, setHost] = useState('');
  const [canPickFolder, setCanPickFolder] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [defaultPermission, setDefaultPermission] = useState<Permission>('workspace-write');
  const [createFolder, setCreateFolder] = useState(false);
  const [model, setModel] = useState(
    models.some((m) => m.key === current?.key) ? (current?.key ?? '') : '',
  );
  const move = action.kind === 'move' ? action.chat : undefined;
  const discussion = action.kind === 'discuss' ? action.project : undefined;
  const title = discussion
    ? '新建工作流'
    : !form
      ? '转入项目'
      : move
        ? '新建项目并转入'
        : '新建项目';
  useEffect(() => {
    dialog.current?.showModal();
    void client
      .host()
      .then((info) => {
        setHost(info.host);
        setCanPickFolder(info.folderPicker === true);
      })
      .catch((e) => setError(explain(e)));
    return () => selection.current?.abort();
  }, [client]);

  async function pickFolder() {
    if (selection.current || busy) return;
    const controller = new AbortController();
    selection.current = controller;
    setPicking(true);
    setError('');
    try {
      const selected = await client.pickProjectFolder(controller.signal);
      if (selected && !controller.signal.aborted) {
        setRoot(selected);
        setCreateFolder(false);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(explain(e));
    } finally {
      selection.current = null;
      if (!controller.signal.aborted) setPicking(false);
    }
  }

  async function submit(target?: Project) {
    if (busy || selection.current) return;
    setBusy(true);
    setError('');
    try {
      if (target && move) {
        await client.transfer(move.id, target.id);
        complete(move.id, target.id);
      } else if (discussion) {
        const chat = await client.discuss({ id, name, projectId: discussion.id, modelKey: model });
        complete(chat.id, discussion.id);
      } else {
        const project = await client.createProject({
          id,
          name,
          root,
          createFolder,
          defaultPermission,
          chatId: move?.id,
        });
        complete(move?.id ?? '', project.id);
      }
    } catch (e) {
      setError(explain(e));
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="sheet projectDialog"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else close();
      }}
      aria-label={title}
    >
      <div className="row">
        {form && move && (
          <button
            type="button"
            disabled={busy || picking}
            aria-label="返回"
            onClick={() => {
              setError('');
              setForm(false);
            }}
          >
            <ArrowLeft />
          </button>
        )}
        <h2>{title}</h2>
        <button type="button" aria-label="关闭" disabled={busy} onClick={close}>
          <X />
        </button>
      </div>
      {!form && move ? (
        <>
          <p>选择目标项目后，整段「{move.title}」会移入该项目。对话历史和当前草稿都会保留。</p>
          <div className="destinations">
            {projects.map((p) => (
              <button key={p.id} type="button" disabled={busy} onClick={() => void submit(p)}>
                <Folder />
                <span>
                  {p.name}
                  <small>
                    {p.host} · {p.root}
                  </small>
                  {p.status !== 'ready' && <small>{folderState[p.status]}</small>}
                </span>
                <ChevronRight />
              </button>
            ))}
          </div>
          <button
            className="secondary"
            type="button"
            disabled={busy}
            onClick={() => {
              setError('');
              setForm(true);
            }}
          >
            <FolderPlus />
            新建项目
          </button>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <p>
            {discussion
              ? `在「${discussion.name}」中创建主会话。先讨论需求，不会启动任务。`
              : `执行主机 · ${host || '正在获取…'}`}
          </p>
          <label>
            {discussion ? '工作流名称' : '项目名称'}
            <input
              name="name"
              placeholder={discussion ? '如 游戏开发' : '如 图形学大作业'}
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </label>
          {discussion ? (
            <label>
              主模型
              <select
                name="model"
                required
                value={model}
                onChange={(e) => setModel(e.target.value)}
              >
                <option disabled value="">
                  {models.length ? '选择主模型' : '请先在「模型服务」添加模型'}
                </option>
                {models.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.name} · {m.label ?? m.endpoint}
                  </option>
                ))}
              </select>
              <small>创建后使用所选模型和内置 Pi。发送消息时可能产生费用。</small>
            </label>
          ) : (
            <>
              <label htmlFor="projectRoot">工作文件夹</label>
              <div className="projectFolderPath">
                <input
                  id="projectRoot"
                  name="root"
                  placeholder={
                    canPickFolder ? '选择文件夹或粘贴绝对路径' : '输入执行主机上的绝对路径'
                  }
                  maxLength={4096}
                  disabled={busy || picking}
                  value={root}
                  onChange={(e) => setRoot(e.target.value.replace(/^"(.+)"$/, '$1'))}
                  required
                />
                {canPickFolder && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || picking}
                    onClick={() => void pickFolder()}
                  >
                    <Folder />
                    {picking ? '正在选择…' : '选择文件夹'}
                  </button>
                )}
              </div>
              {picking && <small role="status">请在执行主机弹出的系统窗口中选择文件夹。</small>}
              <label htmlFor="newProjectPermission">
                项目默认权限
                <PermissionSelect
                  id="newProjectPermission"
                  value={defaultPermission}
                  disabled={busy}
                  change={(mode) => {
                    if (mode !== 'inherit') setDefaultPermission(mode);
                  }}
                />
                <small>
                  普通对话可单独调整。授权读取后，模型可搜索 .env
                  等隐藏文件，也能按路径读取忽略项。可写时直接修改文件，工具调用可能多次计费。
                </small>
              </label>
              <label className="createDirectory">
                <input
                  type="checkbox"
                  name="createFolder"
                  checked={createFolder}
                  disabled={busy || picking}
                  onChange={(e) => setCreateFolder(e.target.checked)}
                />
                创建新文件夹
              </label>
              <small>
                {createFolder ? '请确保上级目录已存在，只创建最后一级。' : ''}
                创建项目时不会读取或上传文件内容。
              </small>
            </>
          )}
          <footer>
            <button type="button" disabled={busy} onClick={close}>
              取消
            </button>
            <button
              type="submit"
              className="solid"
              disabled={
                busy || picking || !name.trim() || (discussion ? !model : !root.trim() || !host)
              }
            >
              {busy ? '正在保存…' : discussion ? '开始讨论' : move ? '创建并转入' : '创建项目'}
            </button>
          </footer>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </dialog>
  );
}
