import type { CommandRecord } from '@chordwork/contracts';

export type CommandRef = { chatId: string; turnId: string; id: string };
export type CommandEvent =
  | { kind: 'ready'; url: string; at: number }
  | { kind: 'output'; offset: number; text: string }
  | { kind: 'stop'; at: number; reason: NonNullable<CommandRecord['stopReason']> }
  | { kind: 'end'; at: number; state: 'cancelled' | 'timed-out' | 'failed'; exitCode?: number }
  | { kind: 'exit'; at: number; exitCode: number }
  | { kind: 'claim' | 'ack' };

// One command ID is one attempt. The executor supplies filtered output in UTF-16 offsets.
// A claim survives a crash: only a receipt can resolve uncertain delivery.
export function applyCommandEvent(command: CommandRecord, event: CommandEvent): boolean {
  if (event.kind === 'claim' || event.kind === 'ack') {
    if (command.delivery !== (event.kind === 'claim' ? 'pending' : 'sending')) return false;
    command.delivery = event.kind === 'claim' ? 'sending' : 'delivered';
    return true;
  }
  if (command.dispatchedAt === undefined || command.exitCode !== undefined) return false;
  if (event.kind === 'ready') {
    if (
      command.state !== 'running' ||
      command.purpose !== 'preview' ||
      command.execution !== 'escalated' ||
      command.approval !== 'user' ||
      !command.retained ||
      command.stopReason ||
      command.preview ||
      command.backgroundAt === undefined
    )
      return false;
    command.preview = { url: event.url, at: event.at };
    return true;
  }
  if (event.kind === 'stop') {
    if (command.state !== 'running' || command.stopRequestedAt !== undefined) return false;
    command.stopReason = event.reason;
    command.stopRequestedAt = event.at;
    return true;
  }
  if (event.kind === 'output') {
    if (
      command.state !== 'running' ||
      !Number.isSafeInteger(event.offset) ||
      event.offset < 0 ||
      !event.text
    )
      return false;
    const end = command.outputStart + command.output.length;
    const next = event.offset + event.text.length;
    if (!Number.isSafeInteger(next) || next <= end) return false;
    const text =
      event.offset > end ? event.text : command.output + event.text.slice(end - event.offset);
    command.output = text.slice(-16000);
    command.outputStart = next - command.output.length;
    return true;
  }
  if (event.kind !== 'exit' && event.kind !== 'end') return false;
  if (!Number.isSafeInteger(event.at) || event.at < 0) return false;
  if (event.kind === 'end' && command.state !== 'running') return false;
  if (!['running', 'interrupted', 'cancelled', 'timed-out'].includes(command.state)) return false;
  if (event.kind === 'exit' || event.exitCode !== undefined) {
    if (!Number.isSafeInteger(event.exitCode)) return false;
    command.exitCode = event.exitCode;
    command.exitedAt = event.at;
  }
  if (event.kind === 'end') command.state = event.state;
  else if (command.state === 'running') {
    command.state = event.exitCode === 0 ? 'completed' : 'failed';
  }
  if (
    command.backgroundAt !== undefined &&
    command.state !== 'cancelled' &&
    command.state !== 'interrupted' &&
    !command.stopReason &&
    !command.delivery
  )
    command.delivery = 'pending';
  return true;
}
