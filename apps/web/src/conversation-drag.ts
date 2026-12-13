import { type DragEvent, useRef, useState } from 'react';

const conversationType = 'application/x-chordwork-conversation';

export function useConversationDrag(
  enabled: boolean,
  move: (chatId: string, projectId: string | undefined) => Promise<boolean>,
) {
  const source = useRef<string>(undefined);
  const [dragged, setDragged] = useState<string>();
  const [over, setOver] = useState<string>();

  function end() {
    source.current = undefined;
    setDragged(undefined);
    setOver(undefined);
  }

  function start(event: DragEvent, chatId: string) {
    if (!enabled) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.setData(conversationType, chatId);
    event.dataTransfer.effectAllowed = 'move';
    source.current = chatId;
    setDragged(chatId);
  }

  function accepts(event: DragEvent) {
    return enabled && !!source.current && event.dataTransfer.types.includes(conversationType);
  }

  function target(projectId?: string, onMoved?: () => void) {
    const key = projectId ?? 'new';
    return {
      'data-conversation-target': dragged ? (over === key ? 'over' : 'ready') : undefined,
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!accepts(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setOver(key);
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;
        setOver((current) => (current === key ? undefined : current));
      },
      onDrop(event: DragEvent<HTMLElement>) {
        const chatId = source.current;
        if (!chatId || !accepts(event) || event.dataTransfer.getData(conversationType) !== chatId)
          return;
        event.preventDefault();
        event.stopPropagation();
        end();
        void move(chatId, projectId).then((moved) => {
          if (moved) onMoved?.();
        });
      },
    };
  }

  return { enabled, dragged, start, end, target };
}
