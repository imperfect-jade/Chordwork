import type { ChatClient, Listing, Project } from '@chordwork/client';
import {
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { entryLabel, FileCounts, PathLabel, type ReviewEntry } from './Changes.js';
import { explain } from './useChat.js';

export function PathIcon({ path, directory }: { path: string; directory?: boolean | undefined }) {
  if (directory) return <Folder />;
  if (/\.[cm]?[jt]sx?$/i.test(path))
    return <FileCode2 className={/\.[cm]?tsx?$/i.test(path) ? 'tsFile' : 'jsFile'} />;
  return <FileText />;
}

interface Branch {
  folders: Map<string, Branch>;
  items: ReviewEntry[];
}

function group(changes: ReviewEntry[]) {
  const root: Branch = { folders: new Map(), items: [] };
  for (const change of changes) {
    let parent = root;
    for (const part of change.path.split('/').slice(0, -1)) {
      let folder = parent.folders.get(part);
      if (!folder) {
        folder = { folders: new Map(), items: [] };
        parent.folders.set(part, folder);
      }
      parent = folder;
    }
    parent.items.push(change);
  }
  return root;
}

type Selection = { active: string | undefined; reveal: (path: string) => void };

function ChangedBranch({ branch, active, reveal }: Selection & { branch: Branch }) {
  return (
    <>
      {Array.from(branch.folders, ([name, folder]) => (
        <details open key={`dir:${name}`}>
          <summary>
            <ChevronRight />
            {name}
          </summary>
          <ChangedBranch branch={folder} active={active} reveal={reveal} />
        </details>
      ))}
      {branch.items.map((change) => (
        <button
          type="button"
          key={change.path}
          aria-current={active === change.path}
          title={`${entryLabel(change)} · ${change.path}`}
          onClick={() => reveal(change.path)}
        >
          <PathIcon
            path={change.path}
            directory={'applied' in change ? change.applied?.directory : undefined}
          />
          <span className="treeName">{change.path.split('/').at(-1)}</span>
          <FileCounts change={change} />
          {'applied' in change &&
            change.applied &&
            !change.applied.directory &&
            !change.applied.undone && (
              <span className="treeStatus" data-kind={entryLabel(change)}>
                {entryLabel(change)}
              </span>
            )}
        </button>
      ))}
    </>
  );
}

export function OpenInCode({ path, openFile }: { path: string; openFile: (path: string) => void }) {
  const label = `在 VS Code 中打开当前文件 ${path}`;
  return (
    <button
      type="button"
      className="openInCode"
      aria-label={label}
      title={label}
      onClick={() => openFile(path)}
    >
      <ExternalLink />
    </button>
  );
}

type BrowserProps = { client: ChatClient; project: Project; openFile: (path: string) => void };

function CurrentFolder({ path, client, project, openFile }: BrowserProps & { path: string }) {
  const [listing, setListing] = useState<Listing>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    void client
      .listFiles(project.id, path, project.bindingVersion)
      .then((value) => {
        if (current) setListing(value);
      })
      .catch((e) => {
        if (current) setError(explain(e));
      });
    return () => {
      current = false;
    };
  }, [client, project.id, project.bindingVersion, path]);
  if (!listing) return <p>{error || '正在读取…'}</p>;
  return (
    <>
      {listing.entries.map((entry) =>
        entry.directory ? (
          <Directory
            key={entry.path}
            path={entry.path}
            client={client}
            project={project}
            openFile={openFile}
          />
        ) : (
          <button
            type="button"
            key={entry.path}
            title={`用 VS Code 打开 ${entry.path}`}
            onClick={() => openFile(entry.path)}
          >
            <PathIcon path={entry.path} />
            <span className="treeName">{entry.path.split('/').at(-1)}</span>
          </button>
        ),
      )}
      {listing.skipped > 0 && <p>已跳过 {listing.skipped} 项</p>}
      {!listing.entries.length && !listing.skipped && <p>空目录</p>}
    </>
  );
}

function Directory(props: BrowserProps & { path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary title={props.path}>
        <ChevronRight />
        {props.path.split('/').at(-1)}
      </summary>
      {open && <CurrentFolder {...props} />}
    </details>
  );
}

function MatchingFiles({ client, project, query, openFile }: BrowserProps & { query: string }) {
  const [paths, setPaths] = useState<string[]>([]);
  const [note, setNote] = useState('正在搜索…');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const result = await client.searchFiles(
          project.id,
          query,
          'path',
          signal,
          project.bindingVersion,
        );
        if (signal.aborted) return;
        setPaths(result.hits.map((hit) => hit.path));
        setNote(
          result.incomplete ? '部分结果已过滤或截断' : result.hits.length ? '' : '无匹配文件',
        );
      } catch (e) {
        if (!signal.aborted) setNote(explain(e));
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, project.id, project.bindingVersion, query]);
  return (
    <>
      {paths.map((path) => (
        <button
          type="button"
          key={path}
          title={`用 VS Code 打开 ${path}`}
          onClick={() => openFile(path)}
        >
          <PathIcon path={path} />
          <PathLabel path={path} />
        </button>
      ))}
      {note && <p>{note}</p>}
    </>
  );
}

export function ReviewTree({
  changes,
  fileFilter,
  active,
  reveal,
  ...browser
}: BrowserProps &
  Selection & {
    changes?: ReviewEntry[] | undefined;
    fileFilter?: { value: string; set: (value: string) => void } | undefined;
  }) {
  const [localFilter, setLocalFilter] = useState('');
  const filter = fileFilter?.value ?? localFilter;
  const setFilter = fileFilter?.set ?? setLocalFilter;
  const [revision, refresh] = useState(0);
  const [browse, setBrowse] = useState(true);
  const query = filter.trim();
  const matches = fileFilter
    ? changes
    : changes?.filter((c) => c.path.toLowerCase().includes(query.toLowerCase()));
  return (
    <nav className="reviewTree" aria-label="文件树">
      <div className="treeSearch">
        <label>
          <Search />
          <input
            type="search"
            aria-label="筛选文件"
            maxLength={256}
            placeholder="筛选文件…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        <button
          type="button"
          aria-label="刷新项目文件"
          title="刷新项目文件"
          onClick={() => refresh((r) => r + 1)}
        >
          <RefreshCw />
        </button>
      </div>
      {matches && (
        <details className="treeSection" open>
          <summary>
            <ChevronRight />
            已更改的文件
          </summary>
          {matches.length ? (
            <ChangedBranch key={query} branch={group(matches)} active={active} reveal={reveal} />
          ) : (
            <p>{query ? '无匹配变更' : '暂无变更'}</p>
          )}
        </details>
      )}
      <details className="treeSection" open onToggle={(e) => setBrowse(e.currentTarget.open)}>
        <summary>
          <ChevronRight />
          所有文件
        </summary>
        {browse &&
          (browser.project.status !== 'ready' ? (
            <p>工作文件夹不可用</p>
          ) : query ? (
            <MatchingFiles {...browser} key={`${query}:${revision}`} query={query} />
          ) : (
            <CurrentFolder key={revision} {...browser} path="" />
          ))}
      </details>
    </nav>
  );
}
