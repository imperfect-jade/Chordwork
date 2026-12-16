import type { CommandRecord } from '@chordwork/contracts';

// Match whole, simple invocations only. This routes approval, never grants
// filesystem access. Syntax we don't recognize goes to review.
const routine =
  /^(?:pwd|ls(?: -[alh]+)?|dir|Get-Location|Get-ChildItem|(?:echo|Write-Output|cat|Get-Content|mkdir|touch) [\p{L}\p{N}_. /-]+|(?:git|node|npm(?:\.cmd)?) --version|git status(?: --short)?|git diff(?: --stat)?|npm(?:\.cmd)? (?:test|run (?:build|test|lint|typecheck)))$/iu;
const destructive =
  /(?:^|[^\w-])(?:rm|rmdir|del|erase|rd|Remove-Item|Clear-Content|Remove-ItemProperty|format-volume|git(?:\.exe)?\s+(?:clean|reset|restore|checkout|switch|commit|init|push|rebase|branch|merge|revert))(?:\.exe)?(?:\s|$|[;&|])/i;

export function commandApproval(entry: Pick<CommandRecord, 'execution' | 'command'>) {
  if (entry.execution === 'full') return 'full';
  if (entry.execution === 'read-only') return 'policy';
  const command = entry.command.trim();
  if (entry.execution === 'workspace-write' && routine.test(command)) return 'policy';
  return destructive.test(command) ? 'user' : 'review';
}
