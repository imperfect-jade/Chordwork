import type { ChatClient, FileChange, TextFile } from '@chordwork/client';
import { ArrowLeft, RefreshCw, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { explain } from './useChat.js';

interface Props {
  client: ChatClient;
  projectId: string;
  bindingVersion: number;
  historical: boolean;
  change: FileChange;
  back: () => void;
  close: () => void;
}

function ReviewHeading({
  title,
  back,
  close,
  children,
}: Pick<Props, 'back' | 'close'> & { title: string; children?: ReactNode }) {
  return (
    <div className="row fileTop">
      <button type="button" className="icon" aria-label="返回文件变更" onClick={back}>
        <ArrowLeft />
      </button>
      <h2>{title}</h2>
      {children}
      <button type="button" className="icon" aria-label="关闭审查" onClick={close}>
        <X />
      </button>
    </div>
  );
}

function firstDifference(a: string, b: string) {
  let line = 1;
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) if (a[i] === '\n') line++;
  return line;
}

export function LegacyFileReview(
  props: Omit<Props, 'change'> & { change: Extract<FileChange, { text: string }> },
) {
  const { change } = props;
  if (props.historical)
    return (
      <aside className="details fileReview" aria-label="历史文件建议">
        <ReviewHeading title="历史文件建议" back={props.back} close={props.close} />
        <div className="comparePath">
          <strong>{change.path}</strong>
          <small>此前的工作文件夹</small>
        </div>
        <pre className="filePatch">{change.text}</pre>
      </aside>
    );
  return <LegacyReview {...props} change={change} />;
}

export function PatchLines({
  visible,
  full = false,
}: {
  visible: string | undefined;
  full?: boolean;
}) {
  return (
    <pre className="filePatch">
      {visible
        ?.replace(/\n$/, '')
        .split('\n')
        .map((line, i) => (
          <span
            key={String(i) + line.slice(0, 8)}
            className={
              full
                ? ''
                : line.startsWith('+')
                  ? 'added'
                  : line.startsWith('-')
                    ? 'removed'
                    : line.startsWith('@@')
                      ? 'hunk'
                      : ''
            }
          >
            {line}
            {'\n'}
          </span>
        ))}
    </pre>
  );
}

export function Diff({
  client,
  change,
  turnId,
  bindingVersion,
  historical,
  canUndo,
}: Pick<Props, 'client' | 'change' | 'bindingVersion' | 'historical'> & {
  turnId: string;
  canUndo: boolean;
}) {
  const [patch, setPatch] = useState<string>();
  const [full, showFull] = useState(false);
  const hunk = patch?.indexOf('\n@@ ') ?? -1;
  const visible = !full && hunk >= 0 ? patch?.slice(hunk + 1) : patch;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [justUndone, setUndone] = useState(false);
  const undone = justUndone || change.applied?.undone;
  const unavailable =
    !!change.applied?.capture && change.applied.capture !== 'temporary' && !change.applied.movedTo;
  useEffect(() => {
    let active = true;
    void client
      .diffFile(turnId, change.path)
      .then((value) => {
        if (active) setPatch(value);
      })
      .catch((e) => {
        if (active) setError(explain(e));
      });
    return () => {
      active = false;
    };
  }, [client, turnId, change.path]);
  async function undo() {
    if (!change.applied) return;
    if (change.version === null && !window.confirm(`撤销新建将删除 ${change.path}，是否继续？`))
      return;
    setBusy(true);
    try {
      await client.undoFile(turnId, change.path, change.applied.version, bindingVersion);
      setUndone(true);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="recordedDiff">
      {change.applied?.source && (
        <p>
          {change.applied.operation === 'move' ? '移动自' : '复制自'} · {change.applied.source}
        </p>
      )}
      {change.applied?.movedTo && <p>移至 · {change.applied.movedTo}</p>}
      {change.applied?.command && <p>包含命令执行期间的变化，可能有外部编辑。撤销前请核对差异。</p>}
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      {patch === undefined && !error && <p role="status">正在加载差异…</p>}
      <PatchLines visible={visible} full={full} />
      <div className="fileBottom">
        <span role="status">
          {undone
            ? '已撤销'
            : unavailable
              ? '原件不可恢复'
              : historical
                ? '此前的工作文件夹'
                : '只恢复磁盘，Git 暂存和提交保留'}
        </span>
        {hunk >= 0 && (
          <button
            type="button"
            className="linkButton"
            aria-pressed={full}
            onClick={() => showFull(!full)}
          >
            {full ? '仅看差异' : '完整补丁'}
          </button>
        )}
        <button
          type="button"
          className="outline"
          disabled={!canUndo || patch === undefined || busy || undone || historical || unavailable}
          onClick={undo}
        >
          {change.applied?.version === null
            ? change.applied.directory
              ? '重建目录'
              : '恢复已删除文件'
            : change.version === null
              ? '撤销新建'
              : '撤销本次修改'}
        </button>
      </div>
    </div>
  );
}

function LegacyReview({
  client,
  projectId,
  bindingVersion,
  change,
  back,
  close,
}: Omit<Props, 'change'> & { change: Extract<FileChange, { text: string }> }) {
  const [file, setFile] = useState<TextFile | null>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [refresh, reload] = useState(0);
  const same = file?.text === change.text;
  const stale = (file === null ? null : file?.version) !== change.version;
  const creating = change.version === null;
  function reviewStatus() {
    if (busy) return '处理中…';
    if (file === undefined) return '无法读取磁盘文件';
    if (file === null) return '采用后将在项目中创建新文件。';
    if (same) return '磁盘内容与建议一致';
    if (creating) return '同名文件已存在，无法采用新建建议。';
    if (stale) return '原文件已变化，无法采用这份建议。请重新选择文件。';
    return '采用后将替换当前磁盘文件。';
  }
  const line = !file || same ? 1 : firstDifference(file.text, change.text);
  const current = useRef<HTMLTextAreaElement>(null);
  const proposed = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh re-reads the disk version on user request
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    setFile(undefined);
    void client
      .reviewFile(projectId, change, bindingVersion)
      .then((next) => {
        if (active) setFile(next);
      })
      .catch((e) => {
        if (active) setError(explain(e));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [client, projectId, change, bindingVersion, refresh]);
  async function apply() {
    setBusy(true);
    try {
      setFile(
        await client.saveFile(projectId, change.path, change.text, change.version, bindingVersion),
      );
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    for (const ref of [current, proposed]) {
      const area = ref.current;
      if (area)
        area.scrollTop = Math.max(0, line - 4) * parseFloat(getComputedStyle(area).lineHeight);
    }
  }, [line]);
  return (
    <aside className="details fileReview" aria-label={creating ? '审查新建建议' : '审查修改建议'}>
      <ReviewHeading title={creating ? '审查新建建议' : '审查修改建议'} back={back} close={close}>
        <button
          type="button"
          className="icon"
          disabled={busy}
          aria-label="刷新磁盘文件"
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw />
        </button>
      </ReviewHeading>
      <div className="comparePath">
        <strong>{change.path}</strong>
        {file && !same && <small>首处差异在第 {line} 行</small>}
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      <div className={file === null ? 'fileCompare newFile' : 'fileCompare'}>
        <div>
          <h3>{file === null ? '磁盘上尚无此文件' : '磁盘文件'}</h3>
          {file !== null && (
            <textarea
              ref={current}
              value={file?.text ?? ''}
              readOnly
              wrap="off"
              aria-label="磁盘文件"
            />
          )}
        </div>
        <div>
          <h3>Pi 建议</h3>
          <textarea ref={proposed} value={change.text} readOnly wrap="off" aria-label="Pi 建议" />
        </div>
      </div>
      <div className="fileBottom">
        <span role="status">{reviewStatus()}</span>
        <button
          type="button"
          className="solid"
          disabled={busy || same || stale || !!error}
          onClick={apply}
        >
          {creating ? '确认新建' : '采用此修改'}
        </button>
      </div>
    </aside>
  );
}
