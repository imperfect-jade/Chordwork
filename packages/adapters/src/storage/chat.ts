import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Chat,
  ConversationStore,
  FileEdit,
  FileRecovery,
  History,
  ProjectRecord,
  ProjectStore,
  SavedContext,
  Turn,
} from '@chordwork/core';
import {
  applyCommandEvent,
  ChatError,
  type CommandEvent,
  type CommandRef,
  type LimitAction,
  type LimitBook,
  limitKey,
  Personalization,
} from '@chordwork/core';
import { recordedLines } from '../patch.js';
import { containsSecret } from '../sensitive.js';
import { knowledge, knowledgeTables } from './knowledge.js';
import { TraceStore } from './trace.js';

const storageVersion = 1;
type CommandState = NonNullable<Turn['commands']>[number]['state'];
const activeCommandStates: readonly CommandState[] = ['waiting', 'running', 'reviewing'];

// Each row holds one application record. Context summaries are private to the runtime.
export class ChatStore implements ConversationStore, ProjectStore {
  private db: DatabaseSync;
  readonly memory: Personalization;
  readonly traces?: TraceStore;

  constructor(path: string) {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new sqlite.DatabaseSync(path);
    try {
      this.db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 0 && !this.db.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get()) {
        this.db.exec(`
        PRAGMA user_version=${storageVersion};
        CREATE TABLE installation(id INTEGER PRIMARY KEY CHECK(id=1),device TEXT NOT NULL);
        CREATE TABLE personal_settings(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL);
        ${knowledgeTables}
        CREATE TABLE chats(id TEXT PRIMARY KEY,updated INTEGER NOT NULL,data TEXT NOT NULL);
        CREATE TABLE projects(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE transfers(chat TEXT PRIMARY KEY REFERENCES chats(id),project TEXT NOT NULL REFERENCES projects(id),created INTEGER NOT NULL);
        CREATE TABLE web_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL);
        CREATE TABLE web_grants(chat TEXT PRIMARY KEY REFERENCES chats(id),project TEXT NOT NULL,binding INTEGER NOT NULL);
        CREATE TRIGGER revoke_web AFTER UPDATE OF enabled ON web_settings WHEN NEW.enabled=0 BEGIN DELETE FROM web_grants; END;
        INSERT INTO web_settings VALUES(1,0);
        CREATE TABLE reviewer(id INTEGER PRIMARY KEY CHECK(id=1),key TEXT);
        CREATE TABLE model_services(id TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE request_limits(scope TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE turns(id TEXT PRIMARY KEY,chat TEXT NOT NULL REFERENCES chats(id),seq INTEGER NOT NULL,data TEXT NOT NULL, UNIQUE(chat,seq));
        CREATE TABLE context_checkpoints(chat TEXT PRIMARY KEY REFERENCES chats(id),data TEXT NOT NULL);
        CREATE TABLE file_edits(turn TEXT NOT NULL REFERENCES turns(id),path TEXT NOT NULL,original TEXT,edited TEXT NOT NULL,PRIMARY KEY(turn,path));
        CREATE INDEX file_edits_path ON file_edits(path);
        `);
      } else if (version !== storageVersion) {
        throw new Error(
          `数据库格式不兼容（检测到 ${version}，需要 ${storageVersion}）。已停止启动，原库保留。请将 CHORDWORK_HOME 指向新的空测试目录再启动。新目录无法查看原设置、额度、历史和撤销记录，请重新核对配置。`,
        );
      }
      this.db.exec(`
        CREATE TEMP TABLE file_captures(chat TEXT,version TEXT,content BLOB NOT NULL,PRIMARY KEY(chat,version)) WITHOUT ROWID;
        UPDATE turns SET data=json_set(data,'$.compaction.state','failed') WHERE json_extract(data,'$.compaction.state')='started';
        UPDATE turns SET data=json_remove(json_set(data,'$.status','interrupted'),'$.fileApproval','$.webApproval') WHERE json_extract(data,'$.status')='running';
        UPDATE chats SET data=json_remove(json_set(data,'$.running',json('false')),'$.awaitingReply') WHERE json_extract(data,'$.running')=1;`);
      const interrupted = this.db
        .prepare(
          `SELECT data FROM turns WHERE EXISTS (
            SELECT 1 FROM json_each(turns.data,'$.recoveries')
            WHERE json_extract(value,'$.state')='running'
          ) OR EXISTS (
            SELECT 1 FROM json_each(turns.data,'$.commands')
            WHERE json_extract(value,'$.state') IN (${activeCommandStates.map(() => '?').join(',')})
               OR json_extract(value,'$.review.decision')='pending'
          ) OR EXISTS (
            SELECT 1 FROM json_each(turns.data,'$.changes')
            WHERE json_extract(value,'$.applied.capture')='temporary'
          )`,
        )
        .all(...activeCommandStates);
      for (const row of interrupted) {
        const turn: Turn = JSON.parse(String(row.data));
        for (const change of turn.changes ?? []) {
          if (change.applied.capture === 'temporary') change.applied.capture = 'expired';
        }
        for (const recovery of turn.recoveries ?? []) {
          if (recovery.state === 'running') {
            recovery.state = 'interrupted';
            recovery.error = '服务在恢复过程中中断，请核对剩余文件的实际状态';
          }
        }
        for (const command of turn.commands ?? []) {
          if (command.review?.decision === 'pending') {
            command.review.decision = 'ask';
            command.review.reason = '服务中断，代审已失效';
          }
          if (activeCommandStates.includes(command.state)) command.state = 'interrupted';
        }
        this.updateTurn(turn);
      }
      this.db.exec('COMMIT');
      this.memory = new Personalization({
        load: () => {
          const row = this.db.prepare('SELECT data FROM personal_settings WHERE id=1').get();
          return row ? JSON.parse(String(row.data)) : undefined;
        },
        save: (state) => {
          this.db
            .prepare('INSERT OR REPLACE INTO personal_settings VALUES(1,?)')
            .run(JSON.stringify(state));
        },
        exists: (id, chat) => !!(chat ? this.findChat(id) : this.findProject(id)),
        sensitive: containsSecret,
      });
      try {
        this.traces = new TraceStore(this.db);
      } catch {
        process.emitWarning('Debug storage unavailable');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  capture(chatId: string, version: string, bytes: Uint8Array) {
    this.db
      .prepare('INSERT OR IGNORE INTO file_captures VALUES(?,?,?)')
      .run(chatId, version, bytes);
  }

  captured(chatId: string, version: string) {
    const row = this.db
      .prepare('SELECT content FROM file_captures WHERE chat=? AND version=?')
      .get(chatId, version);
    return row?.content instanceof Uint8Array ? row.content : undefined;
  }

  list(): Chat[] {
    return this.db
      .prepare('SELECT data FROM chats ORDER BY updated DESC,rowid DESC')
      .all()
      .map((r) => JSON.parse(String(r.data)));
  }

  projects(): ProjectRecord[] {
    return this.db
      .prepare('SELECT data FROM projects ORDER BY rowid DESC')
      .all()
      .map((r) => JSON.parse(String(r.data)));
  }
  findProject(id: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT data FROM projects WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  updateProject(project: ProjectRecord) {
    this.db
      .prepare('UPDATE projects SET data=? WHERE id=?')
      .run(JSON.stringify(project), project.id);
  }
  rebindProject(project: ProjectRecord, reset: boolean) {
    this.transaction(() => {
      this.updateProject(project);
      if (!reset) return;
      this.db.prepare('DELETE FROM project_knowledge WHERE project=?').run(project.id);
      for (const chat of this.list()) {
        if (chat.projectId === project.id) {
          this.updateChat({
            ...chat,
            permission: undefined,
            approval: undefined,
            taskRevision: undefined,
            contextStart: chat.version,
          });
          this.db.prepare('DELETE FROM context_checkpoints WHERE chat=?').run(chat.id);
        }
      }
    });
  }
  updateChat(chat: Chat) {
    this.db.prepare('UPDATE chats SET data=? WHERE id=?').run(JSON.stringify(chat), chat.id);
  }
  register(project: ProjectRecord | undefined, chat: Chat | undefined) {
    this.transaction(() => {
      if (project)
        this.db
          .prepare('INSERT INTO projects VALUES(?,?)')
          .run(project.id, JSON.stringify(project));
      if (chat?.projectId) {
        this.db
          .prepare('INSERT INTO transfers VALUES(?,?,?)')
          .run(chat.id, chat.projectId, Date.now());
        this.updateChat(chat);
      }
    });
  }
  addDiscussion(chat: Chat) {
    this.db
      .prepare('INSERT INTO chats VALUES(?,?,?)')
      .run(chat.id, chat.updated, JSON.stringify(chat));
  }
  findChat(id: string): Chat | undefined {
    const row = this.db.prepare('SELECT data FROM chats WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  *taskCandidates(chatId: string) {
    const rows = this.db
      .prepare(`SELECT t.id, json_extract(t.data,'$.status') status,
    json_extract(t.data,'$.bindingVersion') binding,
    length(json_extract(c.value,'$.output'))+json_extract(c.value,'$.outputStart') outputSize,
    json_remove(c.value,'$.output','$.baseline','$.inputs','$.review','$.toolchain','$.observation') AS summary
    FROM turns t JOIN json_each(t.data,'$.commands') c
    WHERE t.chat=? AND json_extract(c.value,'$.managed')=1 AND json_extract(c.value,'$.startedAt') IS NOT NULL`)
      .iterate(chatId);
    for (const row of rows)
      yield {
        turn: { id: String(row.id), chatId, status: row.status as Turn['status'] },
        binding: row.binding === null ? undefined : Number(row.binding),
        outputSize: Number(row.outputSize),
        command: JSON.parse(String(row.summary)) as Omit<
          NonNullable<Turn['commands']>[number],
          'output'
        >,
      };
  }
  history(id: string): History | undefined {
    const chat = this.findChat(id);
    if (!chat) return;
    const turns = this.db
      .prepare('SELECT data FROM turns WHERE chat=? ORDER BY seq')
      .all(id)
      .map((r): Turn => JSON.parse(String(r.data)));
    return { chat, turns };
  }

  // The turns(chat,seq) index bounds discovery to one conversation. Read only
  // the matching command, without loading other turns' transcripts into JS.
  findCommand(chatId: string, id: string) {
    const row = this.db
      .prepare(`SELECT turns.id AS turnId,json_extract(turns.data,'$.bindingVersion') AS binding, item.value AS command
      FROM turns JOIN json_each(turns.data,'$.commands') AS item
      WHERE turns.chat=? AND json_extract(item.value,'$.id')=?`)
      .get(chatId, id);
    if (!row) return;
    return {
      turnId: String(row.turnId),
      bindingVersion: row.binding === null ? undefined : Number(row.binding),
      command: JSON.parse(String(row.command)) as NonNullable<Turn['commands']>[number],
    };
  }

  // Live turns have one in-memory writer. After handoff update only the original
  // attempt, inside the same SQLite transaction as its delivery marker.
  recordCommandEvent(ref: CommandRef, event: CommandEvent) {
    let changed = false;
    this.transaction(() => {
      const turn = this.findTurn(ref.turnId);
      if (!turn || turn.chatId !== ref.chatId || turn.status === 'running') return;
      const command = turn.commands?.find((c) => c.id === ref.id);
      if (!command || command.backgroundAt === undefined || !applyCommandEvent(command, event))
        return;
      this.updateTurn(turn);
      changed = true;
    });
    return changed;
  }

  findTurn(id: string): Turn | undefined {
    const row = this.db.prepare('SELECT data FROM turns WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  context(id: string): SavedContext | undefined {
    const row = this.db.prepare('SELECT data FROM context_checkpoints WHERE chat=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  private transaction(write: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private updateTurn(turn: Turn) {
    this.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(turn), turn.id);
  }

  edit(turnId: string, path: string) {
    const row = this.db
      .prepare('SELECT original,edited FROM file_edits WHERE turn=? AND path=?')
      .get(turnId, path);
    if (!row) return;
    return {
      before: row.original === null ? null : String(row.original),
      after: String(row.edited),
    };
  }

  // A write moves the row to the end, even when its turn already edited this path.
  // Read only the active lineage since the oldest edit selected for recovery.
  activeEdits(projectId: string, path: string, since: string) {
    return this.db
      .prepare(
        `SELECT edits.turn FROM file_edits AS edits
         JOIN turns ON turns.id=edits.turn
         JOIN chats ON chats.id=turns.chat
         WHERE edits.path=? AND json_extract(chats.data,'$.projectId')=?
           AND edits.rowid >= (SELECT rowid FROM file_edits WHERE turn=? AND path=?)
           AND EXISTS (
             SELECT 1 FROM json_each(turns.data,'$.changes')
             WHERE json_extract(value,'$.path')=edits.path
               AND json_type(value,'$.applied')='object'
               AND coalesce(json_extract(value,'$.applied.undone'),0)=0
           )
         ORDER BY edits.rowid DESC`,
      )
      .all(path, projectId, since, path)
      .map((row) => String(row.turn));
  }

  saveRecovery(
    anchor: string,
    recovery: FileRecovery | undefined,
    restored?: {
      path: string;
      turns: string[];
      afterTurn: number;
      action: 'restore' | 'delete' | 'unchanged';
    },
  ) {
    this.transaction(() => {
      for (const id of new Set([anchor, ...(restored?.turns ?? [])])) {
        const turn = this.findTurn(id);
        if (!turn) throw new Error('Missing file recovery turn');
        if (restored?.turns.includes(id)) {
          const change = turn.changes?.find((entry) => entry.path === restored.path);
          if (!change) throw new Error('Missing file recovery edit');
          change.applied.undone = true;
          change.applied.recovery = {
            mode: recovery?.mode ?? 'file',
            action: restored.action,
            afterTurn: restored.afterTurn,
          };
        }
        if (id === anchor && recovery)
          turn.recoveries = [
            ...(turn.recoveries ?? []).filter((entry) => entry.id !== recovery.id),
            recovery,
          ];
        this.updateTurn(turn);
      }
    });
  }

  private countLines(turn: Turn, edits: FileEdit[]) {
    const pending = new Map(edits.map((edit) => [edit.path, edit]));
    for (const { path, applied } of turn.changes ?? []) {
      if (applied.directory || applied.capture || applied.opaque) continue;
      const edit = pending.get(path);
      if (!edit) continue;
      const saved = this.edit(turn.id, path);
      // The first original may itself be null (a file created earlier this turn).
      applied.lines = recordedLines(saved ? saved.before : edit.before, edit.after);
    }
  }

  limits(): LimitBook {
    return Object.fromEntries(
      this.db
        .prepare('SELECT scope,data FROM request_limits')
        .all()
        .map((row) => [String(row.scope), JSON.parse(String(row.data))]),
    );
  }

  setLimit(action: LimitAction) {
    const { scope, id, requests, revision } = action;
    if (id && (scope === 'project' ? !this.findProject(id) : !this.findChat(id)))
      throw new ChatError(404, '找不到额度设置对象');
    const key = limitKey(scope, id);
    const current = this.limits()[key];
    if ((current?.revision ?? 0) !== revision)
      throw new ChatError(409, '额度设置已变更，请刷新后确认');
    this.db.prepare('INSERT OR REPLACE INTO request_limits VALUES(?,?)').run(
      key,
      JSON.stringify({
        ...current,
        ...(action.replyMinutes !== undefined && { replyMinutes: action.replyMinutes }),
        revision: revision + 1,
        ...(requests !== undefined && { requests: requests === 'inherit' ? undefined : requests }),
        ...(action.commandSeconds !== undefined && {
          commandSeconds: action.commandSeconds === 'inherit' ? undefined : action.commandSeconds,
        }),
        ...(action.seconds !== undefined && {
          seconds: action.seconds === 'inherit' ? undefined : action.seconds,
        }),
        ...(action.amount !== undefined && {
          amount: action.amount === 'inherit' ? undefined : action.amount,
        }),
      }),
    );
  }

  // Once a turn ends, its detached commands belong to the event writer.
  // Quota decisions can arrive with an earlier snapshot of that same turn.
  private retainCommandEvents(turn: Turn) {
    if (!turn.commands?.some((c) => c.backgroundAt !== undefined)) return;
    const stored = this.findTurn(turn.id);
    if (stored && stored.status !== 'running') turn.commands = stored.commands;
  }

  save(chat: Chat, turn: Turn, edits?: FileEdit[], context?: SavedContext, prior?: Turn) {
    this.transaction(() => {
      if (prior) {
        this.retainCommandEvents(prior);
        this.updateTurn(prior);
      }
      this.retainCommandEvents(turn);
      if (edits?.length) this.countLines(turn, edits);
      this.db
        .prepare(
          'INSERT INTO chats VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data',
        )
        .run(chat.id, chat.updated, JSON.stringify(chat));
      this.db
        .prepare(
          'INSERT INTO turns VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
        )
        .run(turn.id, chat.id, chat.version, JSON.stringify(turn));
      if (context)
        this.db
          .prepare(
            'INSERT INTO context_checkpoints VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET data=excluded.data',
          )
          .run(chat.id, JSON.stringify(context));
      if (!edits?.length) return;
      const active = new Set(turn.changes?.map((change) => change.path));
      const remove = this.db.prepare('DELETE FROM file_edits WHERE turn=? AND path=?');
      const write = this.db.prepare(
        `INSERT INTO file_edits VALUES(?,?,?,?) ON CONFLICT(turn,path) DO UPDATE SET
         edited=excluded.edited,rowid=(SELECT max(rowid)+1 FROM file_edits)`,
      );
      for (const edit of edits) {
        if (!active.has(edit.path)) remove.run(turn.id, edit.path);
        else write.run(turn.id, edit.path, edit.before, edit.after);
      }
    });
  }

  deviceId() {
    const row = this.db.prepare('SELECT device FROM installation WHERE id=1').get();
    if (row) return String(row.device);
    const device = randomUUID();
    this.db.prepare('INSERT INTO installation VALUES(1,?)').run(device);
    return device;
  }

  knowledge(...args: Parameters<NonNullable<ConversationStore['knowledge']>>) {
    return knowledge(this.db, ...args);
  }
  loadServices(): unknown[] {
    return this.db
      .prepare('SELECT data FROM model_services ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.data)));
  }

  webEnabled() {
    return !!this.db.prepare('SELECT enabled FROM web_settings WHERE id=1').get()?.enabled;
  }
  setWebEnabled(enabled: boolean) {
    this.db.prepare('UPDATE web_settings SET enabled=? WHERE id=1').run(Number(enabled));
  }
  webSessions() {
    return this.db
      .prepare(
        `SELECT g.chat FROM web_grants g JOIN chats c ON c.id=g.chat JOIN projects p ON p.id=g.project WHERE json_extract(c.data,'$.projectId')=p.id AND coalesce(json_extract(p.data,'$.bindingVersion'),0)=g.binding`,
      )
      .all()
      .map((r) => String(r.chat));
  }
  hasWebGrant(chat: string, project: string, binding: number) {
    return !!this.db
      .prepare('SELECT 1 FROM web_grants WHERE chat=? AND project=? AND binding=?')
      .get(chat, project, binding);
  }
  grantWeb(chat: string, project: string, binding: number) {
    this.db.prepare('INSERT OR REPLACE INTO web_grants VALUES(?,?,?)').run(chat, project, binding);
  }
  revokeWeb(chat: string) {
    this.db.prepare('DELETE FROM web_grants WHERE chat=?').run(chat);
  }
  reviewer() {
    return this.db.prepare('SELECT key FROM reviewer WHERE id=1').get()?.key as string | undefined;
  }
  setReviewer(key: string | null) {
    if (key === null) this.db.exec('DELETE FROM reviewer');
    else this.db.prepare('INSERT OR REPLACE INTO reviewer VALUES(1,?)').run(key);
  }

  storeService(id: string, record: object) {
    this.db
      .prepare(
        'INSERT INTO model_services(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(id, JSON.stringify(record));
  }

  removeService(id: string) {
    this.db.prepare('DELETE FROM model_services WHERE id=?').run(id);
  }

  close() {
    this.traces?.close();
    this.db.close();
  }
}
