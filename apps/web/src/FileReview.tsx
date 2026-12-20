import type { ChatClient, FileChange } from '@chordwork/client';
import { useEffect, useState } from 'react';
import { explain } from './useChat.js';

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
}: {
  client: ChatClient;
  change: FileChange;
  bindingVersion: number;
  historical: boolean;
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
  const undone = justUndone || change.applied.undone;
  const unavailable =
    !!change.applied.capture && change.applied.capture !== 'temporary' && !change.applied.movedTo;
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
      {change.applied.source && (
        <p>
          {change.applied.operation === 'move' ? '移动自' : '复制自'} · {change.applied.source}
        </p>
      )}
      {change.applied.movedTo && <p>移至 · {change.applied.movedTo}</p>}
      {change.applied.command && <p>包含命令执行期间的变化，可能有外部编辑。撤销前请核对差异。</p>}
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
          {change.applied.version === null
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
