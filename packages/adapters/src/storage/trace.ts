import type { DatabaseSync } from 'node:sqlite';
import type { DebugQuery, TraceSink, Turn } from '@chordwork/core';

const retention = 7 * 24 * 60 * 60 * 1000;

export class TraceStore {
  private enabled: boolean;
  private epoch = 0;
  private timer: NodeJS.Timeout;
  constructor(private db: DatabaseSync) {
    db.exec(`
 CREATE TABLE IF NOT EXISTS trace_settings(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);
 INSERT OR IGNORE INTO trace_settings VALUES(1,1);
 CREATE TABLE IF NOT EXISTS traces(turn TEXT PRIMARY KEY REFERENCES turns(id), ended INTEGER, incomplete INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS trace_expiry ON traces(ended);
 CREATE TABLE IF NOT EXISTS trace_rows(turn TEXT REFERENCES traces(turn) ON DELETE CASCADE,kind TEXT,id INTEGER,data TEXT NOT NULL,PRIMARY KEY(turn,kind,id)) WITHOUT ROWID;
 `);
    this.enabled = !!db.prepare('SELECT enabled FROM trace_settings').get()?.enabled;
    db.prepare('UPDATE traces SET ended=?, incomplete=1 WHERE ended IS NULL').run(Date.now());
    this.prune();
    this.timer = setInterval(() => {
      try {
        this.prune();
      } catch {
        process.emitWarning('Debug trace expiry failed');
      }
    }, 60_000).unref();
  }
  close() {
    clearInterval(this.timer);
  }
  settings() {
    const recent = this.db
      .prepare(
        'SELECT t.chat FROM traces x JOIN turns t ON x.turn=t.id JOIN chats c ON c.id=t.chat ORDER BY c.updated DESC LIMIT 1',
      )
      .get()?.chat;
    return { enabled: this.enabled, recent };
  }
  page({ chatId, turnId, offset = 0 }: DebugQuery) {
    const limit = 100;
    if (turnId) {
      if (!this.db.prepare('SELECT 1 FROM turns WHERE id=? AND chat=?').get(turnId, chatId)) return;
      const rows = this.db
        .prepare(`SELECT data FROM trace_rows WHERE turn=?
 ORDER BY CASE WHEN kind='request' THEN id ELSE json_extract(data,'$.request') END, kind,id LIMIT ? OFFSET ?`)
        .all(turnId, limit + 1, offset);
      return {
        turns: [],
        rows: rows.slice(0, limit).map((row) => JSON.parse(String(row.data))),
        more: rows.length > limit,
      };
    }
    if (!this.db.prepare('SELECT 1 FROM chats WHERE id=?').get(chatId)) return;
    const page = this.db
      .prepare(`SELECT t.data,t.seq,x.turn,x.ended,x.incomplete FROM turns t LEFT JOIN traces x ON x.turn=t.id
 WHERE t.chat=? ORDER BY t.seq LIMIT ? OFFSET ?`)
      .all(chatId, limit + 1, offset);
    const stats = this.db.prepare(`SELECT
 count(*) FILTER(WHERE kind='request' AND json_extract(data,'$.state')!='blocked') requests,
 count(*) FILTER(WHERE kind='tool') calls,
 count(*) FILTER(WHERE json_type(data,'$.usage')='object') reported,
 count(*) FILTER(WHERE json_extract(data,'$.cacheReported')=1) cached FROM trace_rows WHERE turn=?`);
    const turns = page.slice(0, limit).map((row) => {
      const t: Turn = JSON.parse(String(row.data));
      const detail = !row.turn
        ? 'none'
        : row.ended === null && t.status === 'running'
          ? 'active'
          : row.incomplete
            ? 'partial'
            : 'complete';
      const counts = row.turn ? stats.get(t.id) : undefined;
      return {
        id: t.id,
        seq: row.seq,
        created: t.created,
        status: t.status,
        usage: t.usage,
        cacheUsage: t.cacheUsage,
        contextUsage: t.contextUsage,
        compaction: t.compaction,
        detail,
        ...counts,
        requests: t.requests ?? counts?.requests,
        waiting: !!t.fileApproval || !!t.commands?.some((c) => c.state === 'waiting'),
      };
    });
    return { turns, rows: [], more: page.length > limit };
  }
  setEnabled(enabled: boolean) {
    this.db.prepare('UPDATE trace_settings SET enabled=?').run(Number(enabled));
    if (this.enabled !== enabled) this.epoch++;
    this.enabled = enabled;
  }
  clear() {
    this.db.exec('DELETE FROM traces WHERE ended IS NOT NULL');
  }
  prune(now = Date.now()) {
    this.db.prepare('DELETE FROM traces WHERE ended<=?').run(now - retention);
  }
  begin(turn: string) {
    if (!this.enabled) return;
    const epoch = this.epoch;
    let incomplete = false;
    let closed = false;
    try {
      const save = this.db.prepare('INSERT OR REPLACE INTO trace_rows VALUES(?,?,?,?)');
      this.db.prepare('INSERT INTO traces VALUES(?,NULL,1)').run(turn);
      const write: TraceSink = (row) => {
        if (closed || incomplete || epoch !== this.epoch) return;
        try {
          save.run(turn, row.kind, row.id, JSON.stringify(row));
        } catch {
          incomplete = true;
        }
      };
      return {
        write,
        finish: (ended: number) => {
          closed = true;
          try {
            this.db
              .prepare('UPDATE traces SET ended=?, incomplete=? WHERE turn=?')
              .run(ended, Number(incomplete || epoch !== this.epoch), turn);
          } catch {
            process.emitWarning('Debug trace finalization failed');
          }
        },
      };
    } catch {
      process.emitWarning('Debug trace unavailable');
    }
  }
}
