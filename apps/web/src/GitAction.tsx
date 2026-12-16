import {
  type ChatClient,
  type GitEdit,
  type GitPreview,
  type GitReceipt,
  gitLabel,
  gitRows,
  gitSummary,
  type Project,
} from '@chordwork/client';
import { useEffect, useRef, useState } from 'react';
import { explain } from './useChat.js';

export function GitAction({
  client,
  project,
  edit,
  hunks = [],
  done,
}: {
  client: ChatClient;
  project: Project;
  edit: GitEdit;
  hunks?: string[];
  done: (result?: GitReceipt) => void;
}) {
  const [text, change] = useState('');
  const field =
    edit.action === 'commit' ? '提交说明' : edit.action === 'create' ? '新分支名称' : undefined;
  const direct = 'path' in edit;
  const [hunk, choose] = useState(0);
  const [plan, show] = useState<GitPreview>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const controller = useRef<AbortController>(undefined);
  const label = gitLabel(edit.action);
  useEffect(() => () => controller.current?.abort(), []);
  async function run() {
    if (busy) return;
    const abort = new AbortController();
    controller.current = abort;
    fail('');
    wait(true);
    try {
      if (!direct) {
        const result = await client.previewGit(
          project.id,
          project.bindingVersion,
          edit.action === 'commit'
            ? { ...edit, message: text }
            : edit.action === 'create'
              ? { ...edit, branch: text }
              : edit,
          abort.signal,
        );
        if (!abort.signal.aborted) show(result);
      } else {
        await client.editGitIndex(
          project.id,
          project.bindingVersion,
          hunk ? { ...edit, hunk } : edit,
        );
        if (!abort.signal.aborted) done();
      }
    } catch (e) {
      if (!abort.signal.aborted) fail(explain(e));
    } finally {
      if (!abort.signal.aborted) wait(false);
    }
  }
  async function apply() {
    if (!plan || busy) return;
    wait(true);
    try {
      const receipt = await client.applyGit(project.id, project.bindingVersion, plan.confirmation);
      if (!controller.current?.signal.aborted) done(receipt);
    } catch (e) {
      show(undefined);
      fail(explain(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div className="gitAction">
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {plan ? (
        <section aria-label="Git 操作预览">
          <strong>
            {label} · {project.root}
          </strong>
          <small>仅本次操作 · 五分钟内有效</small>
          <p className="gitSummary">{gitSummary(plan)}</p>
          {!!plan.entries?.length && (
            <details open={plan.entries.length <= 8}>
              <summary>涉及 {plan.entries.length} 个文件</summary>
              <pre>{gitRows(plan)?.join('\n')}</pre>
            </details>
          )}
          <p className="gitWarning">{plan.warning}</p>
          <div className="gitActionBar">
            <button
              type="button"
              className="linkButton"
              disabled={busy}
              onClick={() => show(undefined)}
            >
              取消
            </button>
            <button type="button" className="solid" disabled={busy} onClick={() => void apply()}>
              {busy ? '处理中…' : `确认${label}`}
            </button>
          </div>
        </section>
      ) : (
        <div className="gitActionBar">
          {field &&
            (edit.action === 'commit' ? (
              <textarea
                aria-label={field}
                placeholder={field}
                disabled={busy}
                rows={2}
                value={text}
                onChange={(e) => change(e.target.value)}
              />
            ) : (
              <input
                aria-label={field}
                placeholder={field}
                disabled={busy}
                value={text}
                onChange={(e) => change(e.target.value)}
              />
            ))}
          {hunks.length > 0 && (
            <select
              disabled={busy}
              aria-label="选择暂存范围"
              value={hunk}
              onChange={(e) => choose(Number(e.target.value))}
            >
              <option value="0">整个文件</option>
              {hunks.map((range, i) => (
                <option key={range} value={i + 1}>
                  块 {i + 1} · {range}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="outline"
            disabled={busy || (!!field && !text.trim())}
            onClick={() => void run()}
          >
            {busy ? '处理中…' : direct ? label : `预览${label}`}
          </button>
        </div>
      )}
    </div>
  );
}
