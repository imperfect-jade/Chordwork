import {
  type ChatClient,
  type GitEdit,
  type GitPreview,
  gitLabel,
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
  done: () => void;
}) {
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
      if (edit.action === 'init') {
        const result = await client.previewGit(
          project.id,
          project.bindingVersion,
          edit,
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
      await client.applyGit(project.id, project.bindingVersion, plan.confirmation);
      if (!controller.current?.signal.aborted) done();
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
          <p>{plan.warning}</p>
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
          <button type="button" className="outline" disabled={busy} onClick={() => void run()}>
            {busy ? '处理中…' : edit.action === 'init' ? `预览${label}` : label}
          </button>
        </div>
      )}
    </div>
  );
}
