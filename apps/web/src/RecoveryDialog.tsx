import type { ChatClient, FileRecovery, RecoveryPreview, RecoveryTarget } from '@chordwork/client';
import { useEffect, useRef, useState } from 'react';
import { explain } from './useChat.js';

const actionLabels = {
  restore: '恢复原内容',
  delete: '删除新建文件',
  unchanged: '已处于目标版本',
  conflict: '有冲突',
};

export default function RecoveryDialog({
  client,
  target,
  close,
}: {
  client: ChatClient;
  target: RecoveryTarget;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<RecoveryPreview>();
  const [included, setIncluded] = useState<string[]>([]);
  const [reviewed, setReviewed] = useState<RecoveryTarget>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [result, setResult] = useState<FileRecovery>();
  const title = target.mode === 'turn' ? '撤销本轮' : '将文件恢复到本轮之前';
  const selectionChanged = included.length !== preview?.entries.length;

  useEffect(() => {
    const abort = new AbortController();
    const element = dialog.current;
    element?.showModal();
    void client
      .previewRecovery(target, abort.signal)
      .then((next) => {
        setPreview(next);
        setIncluded(next.entries.map((entry) => entry.path));
        setReviewed(target);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(explain(e));
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => {
      abort.abort();
      element?.close();
    };
  }, [client, target]);

  async function review(next: RecoveryTarget) {
    setBusy(true);
    setError('');
    try {
      const response = await client.previewRecovery(next);
      setPreview(response);
      setIncluded(response.entries.map((entry) => entry.path));
      setReviewed(next);
    } catch (e) {
      setError(explain(e));
      setReviewed(undefined);
    } finally {
      setBusy(false);
    }
  }

  async function restore() {
    if (!reviewed || !preview?.confirmation || selectionChanged || busy) return;
    setBusy(true);
    setError('');
    try {
      setResult(await client.applyRecovery(reviewed, preview.confirmation));
    } catch (e) {
      setError(explain(e));
      setReviewed(undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      className="sheet projectDialog recoveryDialog"
      ref={dialog}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <h2>{title}</h2>
      <p>只恢复列表中的文件和目录。对话、历史差异和 Git 暂存状态会保留。</p>
      {preview?.warning && <p role="status">{preview.warning}</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {result ? (
        <div role="status">
          <p>已处理 {result.completed.length} 项。</p>
          {result.error && <p>{result.error}</p>}
          {result.pending.length > 0 && <p>待核对 · {result.pending.join('、')}</p>}
        </div>
      ) : (
        <>
          {preview?.entries.length === 0 && <p>所选范围没有待恢复的文件。</p>}
          <ul>
            {preview?.entries.map((entry) => (
              <li key={entry.path}>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={included.includes(entry.path)}
                    onChange={(event) =>
                      setIncluded((paths) =>
                        event.target.checked
                          ? [...paths, entry.path]
                          : paths.filter((path) => path !== entry.path),
                      )
                    }
                  />
                  <span>
                    {entry.path}
                    <small>
                      {entry.directory && entry.action === 'restore'
                        ? '重建目录'
                        : entry.directory && entry.action === 'delete'
                          ? '移除新建目录'
                          : actionLabels[entry.action]}
                      {entry.reason && ` · ${entry.reason}`}
                    </small>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
      {busy && <p role="status">正在核对文件…</p>}
      <footer>
        <button type="button" className="secondary" onClick={close} disabled={busy}>
          {result ? '关闭' : '取消'}
        </button>
        {!result && (reviewed?.paths || !reviewed) && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void review(target)}
          >
            预览全部
          </button>
        )}
        {!result && selectionChanged && preview && (
          <button
            type="button"
            className="secondary"
            disabled={busy || !included.length}
            onClick={() => void review({ ...target, paths: included })}
          >
            预览所选文件
          </button>
        )}
        {!result && (
          <button
            type="button"
            className="primary"
            disabled={busy || !reviewed || !preview?.confirmation || selectionChanged}
            onClick={() => void restore()}
          >
            确认恢复
          </button>
        )}
      </footer>
    </dialog>
  );
}
