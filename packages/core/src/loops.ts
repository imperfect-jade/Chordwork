// A batch represents one opportunity for the model to see tool results.
export interface FeedbackBatch {
  action: string;
  result: string;
  tools: string[];
  kind: 'observation' | 'failure' | 'progress' | 'other';
}
export type LoopSignal = {
  state: 'warn' | 'stop' | 'suspect' | 'paused' | 'resolved';
  period: number;
  tools: string[];
  checks: number;
};

export class LoopMonitor {
  private history: FeedbackBatch[] = [];
  private suspect?: LoopSignal;
  private acknowledged = new Set<string>();
  private evidence = '';

  acknowledge() {
    if (!this.suspect) return;
    this.acknowledged.add(this.evidence);
    delete this.suspect;
  }
  private pattern(period: number, cycles: number, exact: boolean) {
    const start = this.history.length - period * cycles;
    if (start < 0) return false;
    for (let i = start; i < this.history.length; i++) {
      const item = this.history[i];
      if (!item || (item.kind !== 'observation' && item.kind !== 'failure')) return false;
      if (i >= start + period) {
        const past = this.history[i - period];
        if (
          !past ||
          past.action !== item.action ||
          (exact && (past.result !== item.result || past.kind !== item.kind))
        )
          return false;
      }
    }
    return true;
  }
  observe(batch: FeedbackBatch): LoopSignal | undefined {
    const previousResult = this.history.findLast((p) => p.action === batch.action);
    const recovered =
      batch.kind === 'observation' &&
      previousResult &&
      (previousResult.kind === 'failure' ||
        (this.suspect && previousResult.result !== batch.result));
    if (batch.kind === 'progress' || recovered) {
      this.history = [];

      this.acknowledged.clear();
      const previous = this.suspect;
      delete this.suspect;
      if (previous) return { ...previous, state: 'resolved' };
      return;
    }
    this.history.push(batch);
    if (this.history.length > 25) this.history.shift();
    let uncertain: LoopSignal | undefined;
    for (let period = 1; period <= 5; period++) {
      if (!this.pattern(period, 3, false)) continue;
      const group = this.history.slice(-period);
      const tools = group.flatMap((item) => item.tools);
      const actions = group.map((v) => v.action);
      // Rotating A,B to B,A must not issue a second prompt.
      const key =
        actions
          .map((_, i) => JSON.stringify([...actions.slice(i), ...actions.slice(0, i)]))
          .sort()[0] ?? '';
      if (this.pattern(period, 3, true)) {
        const signal = { period, tools, checks: 0 };
        if (this.pattern(period, 5, true)) return { ...signal, state: 'stop' };
        const previous = this.history.at(-3 * period - 1);
        if (
          !this.suspect &&
          (previous?.action !== batch.action ||
            previous.result !== batch.result ||
            previous.kind !== batch.kind)
        )
          return { ...signal, state: 'warn' };
      } else if (
        !this.suspect &&
        group.some((item) => item.kind === 'failure') &&
        !this.acknowledged.has(key)
      ) {
        this.evidence = key;
        uncertain = { state: 'suspect', period, tools, checks: 0 };
      }
      break;
    }
    if (this.suspect) {
      const checks = this.suspect.checks + 1;
      this.suspect = { ...this.suspect, checks, state: checks >= 2 ? 'paused' : 'suspect' };
      return this.suspect;
    }
    if (uncertain) this.suspect = uncertain;
    return uncertain;
  }
}
