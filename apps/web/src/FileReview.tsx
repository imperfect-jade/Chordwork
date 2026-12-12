import type { ChatClient, FileChange, TextFile } from '@chordwork/client';
import { RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { explain } from './useChat.js';

interface Props {
  client: ChatClient;
  projectId: string;
  change: FileChange;
  close: () => void;
}

function firstDifference(a: string, b: string) {
  let line = 1;
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) if (a[i] === '\n') line++;
  return line;
}

export default function FileReview({ client, projectId, change, close }: Props) {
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
      .reviewFile(projectId, change)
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
  }, [client, projectId, change, refresh]);
  async function apply() {
    setBusy(true);
    try {
      setFile(await client.saveFile(projectId, change.path, change.text, change.version));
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
      <div className="row fileTop">
        <h2>{creating ? '审查新建建议' : '审查修改建议'}</h2>
        <button
          type="button"
          className="icon"
          disabled={busy}
          aria-label="刷新磁盘文件"
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw />
        </button>
        <button type="button" className="icon" aria-label="关闭审查" onClick={close}>
          <X />
        </button>
      </div>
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
