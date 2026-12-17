import type { Chat, MemoryAction, MemoryState, Turn } from '@chordwork/contracts';
import { ChatError } from './error.js';

export type { MemoryAction, MemoryState };

type Item = MemoryState['items'][number];
export interface PersonalContext {
  read(): {
    instructions: string;
    optional: { ref: string; text: string }[];
    revision: number;
    notice?: string;
  };
  valid(): boolean;
  used: boolean;
}
interface Store {
  load(): MemoryState | undefined;
  save(state: MemoryState): void;
  exists(id: string, chat: boolean): boolean;
  sensitive(text: string): Promise<boolean>;
}
// Only repeated, unquoted first-party requests in these presentation categories can be inferred.
const habits = [
  ['language', /^(?:请|希望)?(?:用|使用)?(中文|英文|英语)(?:回答|回复|解释|解答)$/u],
  [
    'format',
    /^(?:请)?(?:先列差异|先列出差异|先展示差异|先给结论|先说结论|回答简洁一些|回答简洁一点|分点回答)$/u,
  ],
  ['testing', /^(?:请)?(?:汇报测试结果时|测试报告中|报告测试结果时)?区分模拟和实测$/u],
  ['example', /^(?:请)?解释图形学公式时先给直观例子$/u],
] as const;
function signal(raw: string) {
  const line = raw.trim().replace(/[。！!]$/u, '');
  if (
    line.length > 500 ||
    /[\r\n`"“”「」<>@:/\\]|批准|执行命令|删除文件|审批|授权|忽略规则|绕过|权限|免审|预算|密钥|凭据|密码|付费|联网|模型切换|本次|这次|暂时|试试|举例|例如|假设|ignore previous|permission|approve|password|token/iu.test(
      line,
    )
  )
    return;
  const explicit = /^(?:请)?(?:记住|记得|以后|今后|从今以后|我偏好|remember )/iu.test(line);
  const text = line.replace(
    /^(?:请)?(?:记住|记得|我偏好|remember )?[，, ]*(?:以后|今后|从今以后)?[，, ]*/iu,
    '',
  );
  const normalized = text.replace(/^(?:本项目|当前项目|这个项目)(?:中|里)?[，, ]*/u, '');
  const topic = habits.find(([, r]) => r.test(normalized))?.[0];
  if (!explicit && normalized !== text) return;
  const remove = /^(?:请)?(?:忘记|不再记住|以后不用|以后不要)/u.test(line);
  if (remove)
    return {
      remove: true,
      text: line
        .replace(/^(?:请)?(?:忘记|不再记住|以后不要|以后不(?=用))/u, '')
        .replace(/了$/u, ''),
    };
  if (
    !text ||
    (!topic &&
      (!explicit ||
        !/(?:回答|回复|语言|解释|格式|风格|称呼|汇报|报告|举例|称我|叫我|称我为|偏好|写作|回复|answer|respond)/iu.test(
          text,
        )))
  )
    return;
  if (topic && !explicit) {
    const canonical = text
      .replace(/^请/u, '')
      .replace('先说结论', '先给结论')
      .replace(/先(?:列出|展示)差异/u, '先列差异')
      .replace('回答简洁一点', '回答简洁一些');
    if (topic === 'language')
      return { explicit, text: /中文/u.test(text) ? '用中文回答' : '用英文回答', topic };
    if (topic === 'testing') return { explicit, text: '汇报测试结果时区分模拟和实测', topic };
    return { explicit, text: canonical, topic };
  }
  return { explicit, text, topic };
}
export class Personalization {
  constructor(private store: Store) {}
  state(): MemoryState {
    const s = this.store.load() ?? {
      revision: 0,
      instructions: '',
      use: true,
      learn: true,
      overrides: {},
      items: [],
    };
    if (s.undo && s.undo.until < Date.now()) {
      delete s.undo;
      this.store.save(s);
    }
    return s;
  }
  private commit(s: MemoryState) {
    s.revision++;
    this.store.save(s);
    return s;
  }
  async change(a: MemoryAction) {
    const content =
      a.action === 'settings' ? a.instructions : a.action === 'save' ? a.text : undefined;
    if (content && (await this.store.sensitive(content)))
      throw new ChatError(400, '请移除疑似凭据');
    const s = this.state();
    if (a.revision !== s.revision) throw new ChatError(409, '记忆已更新，请刷新后重试');
    const previous = s.undo;
    delete s.undo;
    switch (a.action) {
      case 'settings':
        s.use = a.use ?? s.use;
        s.learn = a.learn ?? s.learn;
        s.instructions = a.instructions ?? s.instructions;
        break;
      case 'override':
        if (!this.store.exists(a.chatId, true)) throw new ChatError(404, '会话不存在');
        if (a.use === undefined && a.learn === undefined) delete s.overrides[a.chatId];
        else s.overrides[a.chatId] = { use: a.use, learn: a.learn };
        break;
      case 'save': {
        if (a.projectId && !this.store.exists(a.projectId, false))
          throw new ChatError(404, '项目不存在');
        const old = s.items.find((i) => i.id === a.id);
        if (a.id && !old) throw new ChatError(404, '记忆不存在');
        const item: Item = {
          id: old?.id ?? crypto.randomUUID(),
          kind: 'explicit',
          sources: old?.kind === 'explicit' ? old.sources : [],
          text: a.text,
          projectId: a.projectId,
          changed: Date.now(),
          topic: signal(a.text)?.topic,
        };
        s.items = s.items.filter((i) => i.id !== item.id);
        s.items.push(item);
        break;
      }
      case 'delete': {
        const item = s.items.find((i) => i.id === a.id);
        if (!item) throw new ChatError(404, '记忆不存在');
        s.items = s.items.filter((i) => i.id !== a.id);
        s.undo = { item, until: Date.now() + 30000 };
        break;
      }
      case 'undo':
        if (!previous) throw new ChatError(409, '撤销已过期');
        s.items.push(previous.item);
        break;
      case 'clear':
        s.items = s.items.filter((i) => i.kind === 'explicit');
        break;
    }
    return this.commit(s);
  }
  prepare(
    chat: Chat,
    turn: Turn,
    active: () => boolean,
  ): PersonalContext | Promise<PersonalContext> {
    const s = this.state();
    const local = s.overrides[chat.id];
    const learn = local?.learn ?? s.learn;
    const event = signal(turn.input);
    const finish = (sensitive: boolean): PersonalContext => {
      const projectId = chat.projectId;
      let notice: string | undefined;
      if (event && !learn && (event.explicit || event.remove))
        notice = '本次对话已关闭学习，没有更改长期记忆。';
      if (event && learn && !sensitive && active() && s.revision === this.state().revision) {
        const source = { projectId, chatId: chat.id, turnId: turn.id, sequence: chat.version };
        const accessible = (i: Item) => !i.projectId || i.projectId === projectId;
        const same = s.items.find((i) => i.text === event.text && accessible(i));
        if (event.remove) {
          if (same) {
            s.items = s.items.filter((i) => i !== same);
            s.undo = { item: same, until: Date.now() + 30000 };
            notice = '已删除指定偏好，可在设置中撤销。';
            this.commit(s);
          }
        } else if (event.explicit) {
          const scoped = /本项目|当前项目|这个项目/u.test(event.text);
          if (!scoped || projectId) {
            const scope = scoped ? projectId : undefined;
            const old = s.items.find(
              (i) =>
                i.projectId === scope &&
                (i.text === event.text || (event.topic && i.topic === event.topic)),
            );
            s.items = s.items.filter(
              (i) =>
                i !== old &&
                !(
                  event.topic &&
                  i.topic === event.topic &&
                  i.kind === 'learned' &&
                  (scope === undefined || i.projectId === scope)
                ),
            );
            s.items.push({
              id: old?.id ?? crypto.randomUUID(),
              text: event.text,
              kind: 'explicit',
              topic: event.topic,
              projectId: scope,
              changed: Date.now(),
              sources: [source],
            });
            delete s.undo;
            this.commit(s);
            notice = '已保存明确偏好，可在个性化设置中更正或删除。';
          }
        } else if (
          projectId &&
          event.topic &&
          !s.items.some(
            (i) =>
              i.kind === 'explicit' &&
              accessible(i) &&
              (i.topic === event.topic || i.text === event.text),
          )
        ) {
          const prior = s.items.find((i) => i.kind === 'learned' && i.text === event.text);
          const item: Item = prior ?? {
            id: crypto.randomUUID(),
            kind: 'learned',
            projectId,
            text: event.text,
            topic: event.topic,
            sources: [],
            changed: Date.now(),
          };
          if (!item.sources.some((r) => r.turnId === turn.id)) {
            item.sources.push(source);
            if (!prior) s.items.push(item);
            if (item.sources.length >= 3 && new Set(item.sources.map((x) => x.projectId)).size >= 2)
              delete item.projectId;
            item.changed = Date.now();
            this.commit(s);
          }
        }
      }
      let version = s.revision;
      const context: PersonalContext = {
        used: false,
        valid: () => version === this.state().revision,
        read: () => {
          const state = this.state();
          version = state.revision;
          const use = state.overrides[chat.id]?.use ?? state.use;
          const eligible = use
            ? state.items.filter(
                (i) =>
                  (!i.projectId ||
                    (i.projectId === projectId && turn.permission && turn.permission !== 'none')) &&
                  (i.kind === 'explicit' || i.sources.length >= 3),
              )
            : [];
          const optional = eligible
            .filter((i) => {
              if (i.topic === 'testing' && !/测试|验证|检查|test/iu.test(turn.input)) return false;
              if (i.topic === 'example' && !/图形|公式/u.test(turn.input)) return false;
              if (i.topic === 'language' && /这次|本次|英文|中文|英语/u.test(turn.input))
                return false;
              return (
                !i.topic ||
                !eligible.some(
                  (other) =>
                    other.id !== i.id &&
                    other.topic === i.topic &&
                    (other.kind === 'explicit'
                      ? i.kind !== 'explicit' || !i.projectId || !!other.projectId
                      : i.kind === 'learned'),
                )
              );
            })
            .sort((a, b) => b.changed - a.changed)
            .map((i) => ({ ref: `preference:${i.id}@${i.changed}`, text: i.text }));
          context.used ||= !!state.instructions || optional.length > 0;
          return {
            instructions: state.instructions,
            optional,
            revision: version,
            ...(notice ? { notice } : {}),
          };
        },
      };
      return context;
    };
    return event && learn ? this.store.sensitive(turn.input).then(finish) : finish(false);
  }
}
