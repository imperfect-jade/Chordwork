import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { Chat, ConversationStore, History, Turn } from '@chordwork/core';

// Each row holds one versioned application record. No Pi state, credentials or raw provider errors.
export class ChatStore implements ConversationStore {
  private db: DatabaseSync;

  constructor(path: string) {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new sqlite.DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,updated INTEGER NOT NULL,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS model_services(id TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY,chat TEXT NOT NULL REFERENCES chats(id),seq INTEGER NOT NULL,data TEXT NOT NULL, UNIQUE(chat,seq));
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

  history(id: string): History | undefined {
    const row = this.db.prepare('SELECT data FROM chats WHERE id=?').get(id);
    if (!row) return;
    const turns = this.db
      .prepare('SELECT data FROM turns WHERE chat=? ORDER BY seq')
      .all(id)
      .map((r) => JSON.parse(String(r.data)));
    return { chat: JSON.parse(String(row.data)), turns };
  }

  findTurn(id: string): Turn | undefined {
    const row = this.db.prepare('SELECT data FROM turns WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  save(chat: Chat, turn: Turn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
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
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
