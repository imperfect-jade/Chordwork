import type { DatabaseSync } from 'node:sqlite';
import type { TraceSink } from '@chordwork/core';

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
