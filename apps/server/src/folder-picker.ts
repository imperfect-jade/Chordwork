import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ChatError } from '@chordwork/core';

const exec = promisify(execFile);
const script = `
$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive) { exit 2 }
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$owner = New-Object Windows.Forms.Form
$dialog = New-Object Windows.Forms.FolderBrowserDialog
try {
  $owner.ShowInTaskbar = $false
  $owner.TopMost = $true
  $owner.Opacity = 0
  $dialog.Description = 'Chordwork · 选择工作文件夹'
  if ($dialog.PSObject.Properties['UseDescriptionForTitle']) {
    $dialog.UseDescriptionForTitle = $true
  }
  $owner.Show()
  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
    [Console]::Write($dialog.SelectedPath)
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`;

export interface FolderPicker {
  available: boolean;
  pick(signal: AbortSignal): Promise<string | null>;
}

// Use an installed Windows host, never a PowerShell executable resolved from the project or PATH.
const windowsPowerShell = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const powerShell7 = join(
  process.env.ProgramFiles ?? 'C:\\Program Files',
  'PowerShell',
  '7',
  'pwsh.exe',
);
const powerShell =
  process.platform === 'win32'
    ? [powerShell7, windowsPowerShell].find((path) => existsSync(path))
    : undefined;

export const folderPicker: FolderPicker = {
  available: Boolean(powerShell),
  async pick(signal) {
    if (!powerShell) throw new ChatError(501, '执行主机不支持系统文件夹选择，请输入路径');
    try {
      const { stdout } = await exec(
        powerShell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        { encoding: 'utf8', windowsHide: true, signal, timeout: 300_000, maxBuffer: 32 * 1024 },
      );
      return stdout || null;
    } catch (error) {
      if (signal.aborted) return null;
      if ((error as { code?: unknown }).code === 2)
        throw new ChatError(503, '执行主机没有可用的桌面会话，请输入路径');
      throw new ChatError(503, '系统文件夹选择器未完成，请重新选择或输入路径');
    }
  },
};
