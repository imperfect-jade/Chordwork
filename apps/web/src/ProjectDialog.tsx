import type {
  Chat,
  ChatClient,
  ModelInfo,
  Permission,
  Project,
  RebindPreview,
} from '@chordwork/client';
import { ArrowLeft, ChevronRight, Folder, FolderOpen, FolderPlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import PermissionSelect from './PermissionSelect.js';
import { folderState } from './ProjectTree.js';
import { explain } from './useChat.js';

export type ProjectAction =
  | { kind: 'new' }
  | { kind: 'move'; chat: Chat; create?: boolean }
  | { kind: 'discuss'; project: Project }
  | { kind: 'rebind'; project: Project };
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
  const [form, setForm] = useState(action.kind !== 'move' || action.create === true);
  const [host, setHost] = useState('');
  const [canPickFolder, setCanPickFolder] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [preview, setPreview] = useState<RebindPreview>();
  const [defaultPermission, setDefaultPermission] = useState<Permission>('workspace-write');
  const [sandboxRequired, setSandboxRequired] = useState(false);
  const [createFolder, setCreateFolder] = useState(false);
  const [model, setModel] = useState(
    models.some((m) => m.key === current?.key) ? (current?.key ?? '') : '',
  );
  const move = action.kind === 'move' ? action.chat : undefined;
  const discussion = action.kind === 'discuss' ? action.project : undefined;
  const rebind = action.kind === 'rebind' ? action.project : undefined;
  const title = rebind
    ? '重新绑定工作文件夹'
    : discussion
      ? '新建工作流'
      : !form
        ? '转入项目'
        : move
          ? '新建项目并转入'
          : '创建项目';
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
        setPreview(undefined);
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
      } else if (rebind) {
        const target = { projectId: rebind.id, root, bindingVersion: rebind.bindingVersion };
        if (preview) {
          const project = await client.rebindProject(target, preview.confirmation);
          complete('', project.id);
        } else {
          setPreview(await client.previewRebind(target));
        }
      } else {
        const project = await client.createProject({
          id,
          name,
          root,
          createFolder,
          sandboxRequired: sandboxRequired || undefined,
          defaultPermission,
          chatId: move?.id,
        });
        complete(move?.id ?? '', project.id);
      }
    } catch (e) {
      setError(explain(e));
      if (rebind) setPreview(undefined);
    } finally {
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
        {form && action.kind === 'move' && !action.create && (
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
          {discussion && <p>在「{discussion.name}」中创建主会话，先讨论需求。</p>}
          {rebind ? (
            <p>
              「{rebind.name}」的原工作文件夹 · {rebind.root}
            </p>
          ) : (
            <label className={discussion ? undefined : 'projectName'}>
              {discussion && '工作流名称'}
              <input
                name="name"
                aria-label={discussion ? '工作流名称' : '项目名称'}
                placeholder={discussion ? '如 游戏开发' : '项目名称'}
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>
          )}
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
              <fieldset className="projectSource">
                <legend>{rebind ? '目标文件夹' : '源文件夹'}</legend>
                <div className="projectSourceCard">
                  <FolderOpen className="projectSourceIcon" aria-hidden="true" />
                  <div className="projectSourceInfo">
                    <strong>{root || '添加工作文件夹'}</strong>
                    <small>{host ? `执行主机 · ${host}` : '正在连接执行主机…'}</small>
                  </div>
                  {canPickFolder && (
                    <button
                      type="button"
                      className="outline"
                      disabled={busy || picking}
                      onClick={() => void pickFolder()}
                    >
                      <FolderPlus />
                      {picking ? '正在选择…' : root ? '更换' : '添加文件夹'}
                    </button>
                  )}
                </div>
                <details
                  className="projectOptions"
                  open={host && !canPickFolder ? true : undefined}
                >
                  <summary>
                    {rebind
                      ? '手动输入路径'
                      : canPickFolder
                        ? '手动输入路径与权限'
                        : '输入路径与权限'}
                  </summary>
                  <label htmlFor="projectRoot">
                    工作文件夹
                    <input
                      id="projectRoot"
                      name="root"
                      placeholder="输入执行主机上的绝对路径"
                      maxLength={4096}
                      disabled={busy || picking}
                      value={root}
                      onChange={(e) => {
                        setRoot(e.target.value.replace(/^"(.+)"$/, '$1'));
                        setPreview(undefined);
                      }}
                    />
                  </label>
                  {!rebind && (
                    <>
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
                      {createFolder && <small>请确保上级目录已存在，只创建最后一级。</small>}
                      <label className="createDirectory">
                        <input
                          type="checkbox"
                          checked={sandboxRequired}
                          disabled={busy || picking}
                          onChange={(e) => setSandboxRequired(e.target.checked)}
                        />
                        前台命令强制使用离线沙箱，禁止完全访问
                      </label>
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
                      </label>
                    </>
                  )}
                </details>
              </fieldset>
              {!rebind && defaultPermission !== 'none' && (
                <small>
                  开启文件访问后，发送消息会向模型提供项目绝对路径和根目录及所访问文件沿途的
                  AGENTS.md（如有）。
                </small>
              )}
              {picking && <small role="status">请在执行主机弹出的系统窗口中选择文件夹。</small>}
              {preview && (
                <section aria-label="绑定预览">
                  <p>
                    目标 · {preview.host} · {preview.root}
                  </p>
                  <p>
                    {preview.sameDirectory
                      ? '已识别为原目录。会话、文件权限和撤销记录继续可用。'
                      : '将关闭项目文件访问，清除会话权限覆盖，并从新目录开始模型上下文。原对话和文件差异仍可查看。'}
                  </p>
                </section>
              )}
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
                busy ||
                picking ||
                (!rebind && !name.trim()) ||
                (discussion ? !model : !root.trim() || !host)
              }
            >
              {busy
                ? '处理中…'
                : rebind
                  ? preview
                    ? '确认绑定'
                    : '预览绑定'
                  : discussion
                    ? '开始讨论'
                    : move
                      ? '创建并转入'
                      : '创建项目'}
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
