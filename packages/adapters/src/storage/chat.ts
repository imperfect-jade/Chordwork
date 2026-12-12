import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Chat,
  ConversationStore,
  FileEdit,
  History,
  ProjectRecord,
  ProjectStore,
  Turn,
} from '@chordwork/core';

// Each row holds one versioned application record. No Pi state, credentials or raw provider errors.
export class ChatStore implements ConversationStore, ProjectStore {
  private db: DatabaseSync;

  constructor(path: string) {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new sqlite.DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,updated INTEGER NOT NULL,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS transfers(chat TEXT PRIMARY KEY REFERENCES chats(id),project TEXT NOT NULL REFERENCES projects(id),created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS model_services(id TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY,chat TEXT NOT NULL REFERENCES chats(id),seq INTEGER NOT NULL,data TEXT NOT NULL, UNIQUE(chat,seq));
        CREATE TABLE IF NOT EXISTS file_edits(turn TEXT NOT NULL REFERENCES turns(id),path TEXT NOT NULL,original TEXT,edited TEXT NOT NULL,PRIMARY KEY(turn,path));
        UPDATE projects SET data=json_set(data,'$.defaultPermission','none') WHERE json_type(data,'$.defaultPermission') IS NULL;
        UPDATE turns SET data=json_set(data,'$.status','interrupted') WHERE json_extract(data,'$.status')='running';
        UPDATE chats SET data=json_set(data,'$.running',json('false')) WHERE json_extract(data,'$.running')=1;
        COMMIT;`);
    } catch (error) {
      this.db.close();
      throw error;
    }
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
  history(id: string): History | undefined {
    const chat = this.findChat(id);
    if (!chat) return;
    const turns = this.db
      .prepare('SELECT data FROM turns WHERE chat=? ORDER BY seq')
      .all(id)
      .map((r) => JSON.parse(String(r.data)));
    return { chat, turns };
  }

  findTurn(id: string): Turn | undefined {
    const row = this.db.prepare('SELECT data FROM turns WHERE id=?').get(id);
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
  updateTurn(turn: Turn) {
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

  save(chat: Chat, turn: Turn, edit?: FileEdit) {
    this.transaction(() => {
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
      if (edit && !turn.changes?.some((change) => change.path === edit.path))
        this.db.prepare('DELETE FROM file_edits WHERE turn=? AND path=?').run(turn.id, edit.path);
      else if (edit)
        this.db
          .prepare(
            'INSERT INTO file_edits VALUES(?,?,?,?) ON CONFLICT(turn,path) DO UPDATE SET edited=excluded.edited',
          )
          .run(turn.id, edit.path, edit.before, edit.after);
    });
  }

  loadServices(): unknown[] {
    return this.db
      .prepare('SELECT data FROM model_services ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.data)));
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
    this.db.close();
  }
}
