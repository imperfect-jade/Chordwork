import type {
  ChatClient,
  FileAccess,
  Listing,
  Project,
  SearchResult,
  TextFile,
} from '@chordwork/client';
import {
  ArrowUp,
  Check,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
  FolderSearch,
  FolderTree,
  RefreshCw,
  Save,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { explain } from './useChat.js';

interface Props {
  client: ChatClient;
  project: Project;
  access: FileAccess | undefined;
  select: ((files: FileAccess) => void) | undefined;
  close: () => void;
}

export default function Files({ client, project, access, select, close }: Props) {
  const id = project.id;
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [folder, setFolder] = useState('');
  const [listing, setListing] = useState<Listing>();
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'path' | 'text'>('path');
  const [results, setResults] = useState<SearchResult>();
  const [creating, create] = useState<'文件夹' | '文件'>();
  const [name, setName] = useState('');
  const [file, setFile] = useState<TextFile>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [saved, setSaved] = useState(false);
  const dirty = file && file.text !== draft;
  const mixed = file?.eol === 'mixed';
  const selected = access?.entries.find((e) => e.path === file?.path);
  const confirmLeave = () => !dirty || window.confirm('放弃尚未保存的编辑？');
  function dismiss() {
    if (!busy && confirmLeave()) close();
  }

  useEffect(() => {
    dialog.current?.showModal();
    void client
      .listFiles(id)
      .then(setListing)
      .catch((e) => setError(explain(e)))
      .finally(() => setBusy(false));
  }, [client, id]);

  useEffect(() => {
    if (!dirty) return;
    const prevent = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', prevent);
    return () => window.removeEventListener('beforeunload', prevent);
  }, [dirty]);

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  async function showFolder(path: string) {
    setListing(await client.listFiles(id, path));
    setFolder(path);
    setResults(undefined);
    setQuery('');
    create(undefined);
  }
  function display(next: TextFile, line?: number) {
    setFile(next);
    setDraft(next.text);
    setSaved(false);
    requestAnimationFrame(() => {
      const area = editor.current;
      if (!area) return;
      const lines = line ? next.text.split('\n', line) : [];
      const end = lines.join('\n').length;
      area.focus();
      area.setSelectionRange(end - (lines.at(-1)?.length ?? 0), end);
      area.scrollTop = ((line ?? 1) - 1) * parseFloat(getComputedStyle(area).lineHeight);
      area.scrollLeft = 0;
    });
  }
  function open(path: string, line?: number) {
    if (confirmLeave()) void run(async () => display(await client.readFile(id, path), line));
  }
  function add() {
    if (!creating || !name.trim() || (creating === '文件' && !confirmLeave())) return;
    if (name.includes('/')) {
      setError('请在当前目录输入单个名称');
      return;
    }
    const path = folder ? `${folder}/${name}` : name;
    void run(async () => {
      if (creating === '文件夹') await client.createDirectory(id, path);
      else display(await client.saveFile(id, path, '', null));
      create(undefined);
      await showFolder(folder);
    });
  }
  function save() {
    if (!file || !dirty || mixed) return;
    void run(async () => {
      const next = await client.saveFile(id, file.path, draft, file.version);
      setFile(next);
      setDraft(next.text);
      setSaved(true);
    });
  }
  function attach(editable: boolean) {
    if (!file || !select || dirty) return;
    if (access?.directory && !window.confirm('改为只授权当前文件，移除本轮目录授权？')) return;
    const entries = access?.entries.filter((e) => e.path !== file.path) ?? [];
    if (entries.length >= 8) {
      setError('每轮最多选择 8 个文件，请先在输入框移除部分文件');
      return;
    }
    if (new TextEncoder().encode(file.text).length > 65536) {
      setError('所选文件超过本轮 64 KiB 限制');
      return;
    }
    entries.push({ path: file.path, version: file.version, editable });
    setError('');
    select({ entries, maxRequests: access?.maxRequests ?? 6 });
  }
  function explore(editable: boolean) {
    if (!select || !listing || dirty || busy) return;
    if (access?.entries.length && !window.confirm('改为授权当前目录，移除本轮逐文件选择？')) return;
    select({
      entries: [],
      directory: { path: folder, editable },
      maxRequests: access?.maxRequests ?? 10,
    });
    close();
  }
  return (
    <dialog
      ref={dialog}
      className="sheet fileDialog"
      aria-label="项目文件"
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
    >
      <div className="row fileTop">
        <FolderTree />
        <h2>
          项目文件 <span> / {project.name}</span>
        </h2>
        {busy && <small role="status">处理中…</small>}
        {access && (
          <button type="button" className="linkButton" onClick={dismiss}>
            返回对话 · {access.directory ? '已选目录' : `已选 ${access.entries.length}`}
          </button>
        )}
        <button
          type="button"
          aria-label="关闭文件"
          className="icon"
          disabled={busy}
          onClick={dismiss}
        >
          <X />
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="fileBody">
        <div className="directories">
          <form
            className="fileSearch"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                if (!query.trim()) return showFolder(folder);
                setResults(await client.searchFiles(id, query, kind));
                create(undefined);
              });
            }}
          >
            <select
              aria-label="搜索范围"
              value={kind}
              disabled={busy}
              onChange={(e) => setKind(e.target.value === 'text' ? 'text' : 'path')}
            >
              <option value="path">路径</option>
              <option value="text">内容</option>
            </select>
            <input
              type="search"
              aria-label="搜索项目文件"
              maxLength={256}
              placeholder="搜索整个项目"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              disabled={busy}
            />
            <button type="submit" className="icon" aria-label="搜索文件" disabled={busy}>
              <Search />
            </button>
          </form>
          {results ? (
            <div className="fileBar">
              <strong>
                {results.hits.length} 个结果 {results.incomplete && '· 已截断'}
              </strong>
              <button
                type="button"
                onClick={() => {
                  setResults(undefined);
                  setQuery('');
                  setError('');
                }}
                disabled={busy}
              >
                返回目录
              </button>
            </div>
          ) : (
            <div className="fileBar">
              <button
                type="button"
                title="上一级"
                aria-label="上一级"
                disabled={busy || !folder}
                onClick={() => void run(() => showFolder(folder.split('/').slice(0, -1).join('/')))}
              >
                <ArrowUp />
              </button>
              <strong title={folder}>{folder.split('/').at(-1) || '根目录'}</strong>
              {(['文件', '文件夹'] as const).map((type) => (
                <button
                  key={type}
                  type="button"
                  title={`新建${type}`}
                  aria-label={`新建${type}`}
                  disabled={busy}
                  onClick={() => {
                    create(type);
                    setName('');
                    setError('');
                  }}
                >
                  {type === '文件' ? <FilePlus2 /> : <FolderPlus />}
                </button>
              ))}
              <button
                type="button"
                title="刷新目录"
                aria-label="刷新目录"
                disabled={busy}
                onClick={() => void run(() => showFolder(folder))}
              >
                <RefreshCw />
              </button>
            </div>
          )}
          {creating && (
            <form
              className="createFile"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <input
                aria-label={`${creating}名`}
                placeholder={`新${creating}名`}
                value={name}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
              <button type="submit" className="linkButton" disabled={busy || !name.trim()}>
                {creating === '文件' ? '创建空文件' : '创建目录'}
              </button>
              <button
                type="button"
                aria-label="取消创建"
                disabled={busy}
                onClick={() => create(undefined)}
              >
                <X />
              </button>
            </form>
          )}
          <div className="fileList">
            {results
              ? results.hits.map((h) => (
                  <button
                    type="button"
                    key={JSON.stringify([h.path, h.line])}
                    onClick={() => open(h.path, h.line)}
                    disabled={busy}
                  >
                    <FileText />
                    <span>
                      {h.path}
                      {h.line && ` · ${h.line} 行`}
                      {h.excerpt && <small>{h.excerpt}</small>}
                    </span>
                  </button>
                ))
              : listing?.entries.map((entry) => (
                  <button
                    type="button"
                    key={entry.path}
                    aria-pressed={entry.path === file?.path}
                    title={entry.path}
                    disabled={busy}
                    onClick={() =>
                      entry.directory ? void run(() => showFolder(entry.path)) : open(entry.path)
                    }
                  >
                    {entry.directory ? <Folder /> : <FileText />}
                    <span>{entry.path.split('/').at(-1)}</span>
                    {access?.entries.some((e) => e.path === entry.path) && <Check />}
                  </button>
                ))}
            {!busy && (results?.hits ?? listing?.entries)?.length === 0 && (
              <p>{results ? '没有匹配的文件' : '当前目录为空'}</p>
            )}
          </div>
          <small className="fileCount">
            {results ? '整个项目' : folder || '根目录'} · 已跳过{' '}
            {results?.skipped ?? listing?.skipped ?? 0} 项
          </small>
        </div>
        {file ? (
          <div className="fileEditor">
            <div className="fileBar">
              <strong title={file.path}>{file.path}</strong>
              <small>
                {dirty ? '未保存' : saved ? '已保存' : mixed ? '混合换行 · 只读' : file.eol}
              </small>
              <button
                type="button"
                aria-label="重新读取文件"
                title="重新读取文件"
                disabled={busy}
                onClick={() => open(file.path)}
              >
                <RefreshCw />
              </button>
              <button
                type="button"
                className="solid"
                disabled={busy || !dirty || mixed}
                onClick={save}
              >
                <Save />
                保存
              </button>
            </div>
            <textarea
              aria-label="文件内容"
              ref={editor}
              value={draft}
              wrap="off"
              spellCheck={false}
              readOnly={busy || mixed}
              onChange={(e) => {
                setDraft(e.target.value);
                setSaved(false);
              }}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                  e.preventDefault();
                  save();
                }
              }}
            />
            <div className="fileBottom">
              <small>
                UTF-8{file.bom ? ' BOM' : ''} · {file.bytes.toLocaleString()} B
                {selected &&
                  (selected.version === file.version
                    ? selected.editable
                      ? ' · 已选改副本'
                      : ' · 已选只读'
                    : ' · 版本已变，请重新选择')}
              </small>
              {select && (
                <>
                  <button
                    className="outline"
                    type="button"
                    disabled={busy || dirty}
                    onClick={() => attach(false)}
                  >
                    本轮只读
                  </button>
                  <button
                    className="outline"
                    type="button"
                    disabled={busy || dirty || mixed}
                    onClick={() => attach(true)}
                  >
                    本轮可改副本
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="fileEmpty">
            <FileText />
            <h2>选择文件开始阅读或编辑</h2>
            <p>
              在本机打开 UTF-8 文本，单个文件最多 1 MiB。
              {select && (
                <>
                  <br />
                  可逐个选择文件，也可在下方授权 Pi 自己查找。
                </>
              )}
            </p>
          </div>
        )}
      </div>
      {select && !results && (
        <div className="directoryGrant">
          <div>
            <strong>
              <FolderSearch />
              本轮探索范围 <span title={folder || project.name}>{folder || '项目根目录'}</span>
            </strong>
            <small>
              {dirty
                ? '请先保存或放弃当前编辑。'
                : '模型可读取此目录和子目录，跳过隐藏项和忽略项。可改副本时允许提议新建或修改文件，采用后才写入。'}
            </small>
          </div>
          <button
            className="outline"
            type="button"
            disabled={busy || dirty || !listing}
            onClick={() => explore(false)}
          >
            只读探索
          </button>
          <button
            className="solid"
            type="button"
            disabled={busy || dirty || !listing}
            onClick={() => explore(true)}
          >
            探索并改副本
          </button>
        </div>
      )}
    </dialog>
  );
}
