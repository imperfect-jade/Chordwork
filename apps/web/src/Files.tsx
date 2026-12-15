import type { ChatClient, Listing, Project, SearchResult, TextFile } from '@chordwork/client';
import {
  ArrowUp,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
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
  initialPath?: string | undefined;
  close: () => void;
}

export default function Files({ client, project, initialPath, close }: Props) {
  const { id, bindingVersion } = project;
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const initialFolder = initialPath?.split('/').slice(0, -1).join('/') ?? '';
  const [folder, setFolder] = useState(initialFolder);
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
  const [search, setSearch] = useState<AbortController>();
  useEffect(() => () => search?.abort(), [search]);
  const [saved, setSaved] = useState(false);
  const dirty = file && file.text !== draft;
  const readOnly = file?.readOnly
    ? '工作区元数据 · 只读'
    : file?.eol === 'mixed'
      ? '混合换行 · 只读'
      : undefined;
  const confirmLeave = () => !dirty || window.confirm('放弃尚未保存的编辑？');
  function dismiss() {
    if (search) return search.abort();
    if (!busy && confirmLeave()) close();
  }

  useEffect(() => {
    dialog.current?.showModal();
    void client
      .listFiles(id, initialFolder, bindingVersion)
      .then(async (next) => {
        setListing(next);
        if (initialPath) {
          const current = await client.readFile(id, initialPath, bindingVersion);
          setFile(current);
          setDraft(current.text);
        }
      })
      .catch((e) => setError(explain(e)))
      .finally(() => setBusy(false));
  }, [client, id, bindingVersion, initialFolder, initialPath]);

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
    setListing(await client.listFiles(id, path, bindingVersion));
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
    if (confirmLeave())
      void run(async () => display(await client.readFile(id, path, bindingVersion), line));
  }
  function add() {
    if (!creating || !name.trim() || (creating === '文件' && !confirmLeave())) return;
    if (name.includes('/')) {
      setError('请在当前目录输入单个名称');
      return;
    }
    const path = folder ? `${folder}/${name}` : name;
    void run(async () => {
      if (creating === '文件夹') await client.createDirectory(id, path, bindingVersion);
      else display(await client.saveFile(id, path, '', null, bindingVersion));
      create(undefined);
      await showFolder(folder);
    });
  }
  function save() {
    if (!file || !dirty || readOnly) return;
    void run(async () => {
      const next = await client.saveFile(id, file.path, draft, file.version, bindingVersion);
      setFile(next);
      setDraft(next.text);
      setSaved(true);
    });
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
        {search ? (
          <button type="button" className="secondary" onClick={() => search.abort()}>
            取消搜索
          </button>
        ) : (
          busy && <small role="status">处理中…</small>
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
                const controller = new AbortController();
                setSearch(controller);
                setResults(undefined);
                try {
                  const found = await client.searchFiles(
                    id,
                    query,
                    kind,
                    controller.signal,
                    bindingVersion,
                  );
                  if (!controller.signal.aborted) {
                    setResults(found);
                    create(undefined);
                  }
                } catch (error) {
                  if (!controller.signal.aborted) throw error;
                } finally {
                  setSearch(undefined);
                }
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
                {results.hits.length} 个结果 · 遵循忽略规则 {results.skipped > 0 && '· 有过滤项'}{' '}
                {(results.truncated ?? results.incomplete) && '· 已截断'}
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
                  disabled={busy || listing?.readOnly}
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
              <small>{dirty ? '未保存' : saved ? '已保存' : (readOnly ?? file.eol)}</small>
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
                disabled={busy || !dirty || !!readOnly}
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
              readOnly={busy || !!readOnly}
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
              </small>
            </div>
          </div>
        ) : (
          <div className="fileEmpty">
            <FileText />
            <h2>选择文件开始阅读或编辑</h2>
            <p>在本机打开 UTF-8 文本，单个文件最多 1 MiB。</p>
          </div>
        )}
      </div>
    </dialog>
  );
}
