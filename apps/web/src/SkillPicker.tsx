import type { ChatClient, Project, ResourceEntry } from '@chordwork/client';
import { useEffect, useState } from 'react';
import { explain } from './useChat.js';

export function SkillPicker({
  client,
  project,
  select,
  filter,
}: {
  filter: string;
  client: ChatClient;
  project: Project | undefined;
  select: (skill: ResourceEntry) => void;
}) {
  const [entries, setEntries] = useState<ResourceEntry[]>();
  const [typed, search] = useState<string>();
  const query = typed ?? filter;
  const [error, setError] = useState('');
  const id = project?.id,
    bindingVersion = project?.bindingVersion;
  useEffect(() => {
    const controller = new AbortController();
    client
      .resources(
        id && bindingVersion !== undefined ? { id, bindingVersion } : undefined,
        controller.signal,
      )
      .then((items) => {
        if (!controller.signal.aborted) setEntries(items);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(explain(e));
      });
    return () => controller.abort();
  }, [client, id, bindingVersion]);
  const matches = entries?.filter(
    (r) =>
      r.kind === 'skills' &&
      [r.name, r.source].some((s) => s.toLowerCase().includes(query.toLowerCase())),
  );
  return (
    <div className="skillPicker">
      <label>
        本轮 Skill
        <input
          type="search"
          placeholder="搜索名称或来源"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      </label>
      <small>仅选中的说明会随本轮请求发送给模型。</small>
      {error ? (
        <p role="alert">{error}</p>
      ) : !matches ? (
        <p role="status">正在发现资源…</p>
      ) : !matches.length ? (
        <p>未找到匹配的 Skill</p>
      ) : (
        matches.map((entry) => (
          <button key={entry.id} type="button" onClick={() => select(entry)}>
            {entry.name}
            <small>
              {entry.scope === 'project' ? '项目' : '个人'} · {entry.source}
            </small>
          </button>
        ))
      )}
      {entries && (
        <details>
          <summary>其他资源 · 仅发现</summary>
          {(['extensions', 'prompts', 'themes'] as const).map((kind) => (
            <p key={kind}>
              {{ extensions: '扩展', prompts: '模板', themes: '主题' }[kind]} ·{' '}
              {entries
                .filter((e) => e.kind === kind)
                .map((e) => e.name)
                .join('、') || '无'}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}
