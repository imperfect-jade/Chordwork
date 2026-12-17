import type { Chat, Project } from '@chordwork/client';
import {
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  MessageSquare,
  Plus,
  Settings2,
  Workflow,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { useConversationDrag } from './conversation-drag.js';

export const folderState = {
  ready: '可访问',
  missing: '工作文件夹不可访问',
  changed: '工作文件夹已变化',
};

interface Props {
  projects: Project[];
  chats: Chat[];
  current: string;
  projectId: string | undefined;
  query: string;
  choose: (chatId: string, projectId?: string) => void;
  settings: (projectId: string) => void;
  discuss: (project: Project) => void;
  drag: ReturnType<typeof useConversationDrag>;
  openMove: (chat: Chat) => void;
}

function Entry({
  chat,
  current,
  choose,
  drag,
}: {
  chat: Chat;
  current: string;
  choose: Props['choose'];
  drag?: Props['drag'];
}) {
  return (
    <button
      title={chat.title}
      type="button"
      className={current === chat.id ? 'selected entry' : 'entry'}
      draggable={drag?.enabled}
      data-conversation-dragging={drag?.dragged === chat.id || undefined}
      onDragStart={drag ? (event) => drag.start(event, chat.id) : undefined}
      onDragEnd={drag?.end}
      onClick={() => choose(chat.id)}
    >
      {chat.workflow ? <Workflow /> : <MessageSquare />}
      <span>{chat.title}</span>
      {chat.workflow && <small>讨论</small>}
      {chat.awaitingReply ? <small>待回答</small> : chat.running && <i className="busy" />}
    </button>
  );
}

export function ProjectTree({
  projects,
  chats,
  current,
  projectId,
  query,
  choose,
  settings,
  discuss,
  drag,
  openMove,
}: Props) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (projectId) setCollapsed((old) => (old[projectId] ? { ...old, [projectId]: false } : old));
  }, [projectId]);
  const term = query.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(term);
  const grouped = new Map<string, Chat[]>();
  for (const c of chats) {
    const scope = c.projectId ?? '';
    const group = grouped.get(scope) ?? [];
    group.push(c);
    grouped.set(scope, group);
  }
  const independent = grouped.get('')?.filter((c) => matches(c.title)) ?? [];
  return (
    <div className="recent">
      {projects.length > 0 && <h3>项目</h3>}
      {projects.map((p) => {
        const open = !!term || !collapsed[p.id];
        const all = grouped.get(p.id) ?? [];
        const items = matches(p.name) ? all : all.filter((c) => matches(c.title));
        if (!drag.dragged && !matches(p.name) && !items.length) return null;
        return (
          <div
            className="projectGroup"
            key={p.id}
            {...drag.target(p.id, () => setCollapsed((old) => ({ ...old, [p.id]: false })))}
          >
            <div className="projectRow">
              <button
                type="button"
                className={p.id === projectId ? 'folder activeFolder' : 'folder'}
                aria-expanded={open}
                title={p.root}
                disabled={!!term}
                onClick={() => setCollapsed((old) => ({ ...old, [p.id]: open }))}
              >
                <ChevronRight className={open ? 'expanded' : ''} />
                {open ? <FolderOpen /> : <Folder />}
                <span>{p.name}</span>
                {p.status !== 'ready' ? (
                  <i className="offline" title={folderState[p.status]} />
                ) : (
                  !open && all.some((c) => c.running) && <i className="busy" />
                )}
              </button>
              <div className="projectButtons">
                <button
                  type="button"
                  title="项目设置"
                  aria-label={`${p.name} 项目设置`}
                  onClick={() => settings(p.id)}
                >
                  <Settings2 />
                </button>
                <button
                  type="button"
                  title="新建对话"
                  aria-label={`在${p.name}中新建对话`}
                  onClick={() => choose('', p.id)}
                >
                  <Plus />
                </button>
                <button
                  type="button"
                  title="新建工作流"
                  aria-label={`在${p.name}中新建工作流`}
                  onClick={() => discuss(p)}
                >
                  <Workflow />
                </button>
              </div>
            </div>
            {open && items.length > 0 && (
              <div className="projectItems">
                {items.map((c) => (
                  <Entry key={c.id} chat={c} current={current} choose={choose} />
                ))}
              </div>
            )}
          </div>
        );
      })}
      <h3>独立对话</h3>
      {independent.map((c) => (
        <div className="independentEntry" key={c.id}>
          <Entry chat={c} current={current} choose={choose} drag={drag} />
          <button
            className="moveConversation"
            type="button"
            title="移动到项目"
            aria-label={`将「${c.title}」移动到项目`}
            disabled={!drag.enabled}
            onClick={() => openMove(c)}
          >
            <FolderInput />
          </button>
        </div>
      ))}
      {!independent.length && <p>{term ? '没有匹配的独立对话' : '独立对话会保存在这里'}</p>}
    </div>
  );
}
