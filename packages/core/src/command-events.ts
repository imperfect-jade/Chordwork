import type { CommandRecord } from '@chordwork/contracts';

export type CommandRef = { chatId: string; turnId: string; id: string };
export type CommandEvent =
  | { kind: 'output'; offset: number; text: string }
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
  if (
    event.kind !== 'exit' ||
    !Number.isSafeInteger(event.exitCode) ||
    !Number.isSafeInteger(event.at) ||
    event.at < 0
  )
    return false;
  if (!['running', 'interrupted', 'cancelled', 'timed-out'].includes(command.state)) return false;
  command.exitCode = event.exitCode;
  command.exitedAt = event.at;
  if (command.state === 'running') {
    command.state = event.exitCode === 0 ? 'completed' : 'failed';
    if (command.backgroundAt !== undefined) command.delivery = 'pending';
  }
  return true;
}
