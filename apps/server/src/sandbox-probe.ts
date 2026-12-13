import { inspectSandbox, verifySandbox } from '@chordwork/adapters';

const args = process.argv.slice(2);
try {
  if (args.length === 0) {
    const report = await inspectSandbox();
    console.log(JSON.stringify(report));
    if (report.status !== 'detected') process.exitCode = 1;
  } else if (args.length === 1 && args[0] === '--live') {
    if (process.platform === 'win32')
      console.error(
        'Windows 上 MXC 可能发送微软要求的执行诊断。验收仅使用合成临时文件和本机回环端点。',
      );
    const report = await verifySandbox();
    console.log(JSON.stringify(report));
    if (report.status !== 'verified') process.exitCode = 1;
  } else {
    console.error('用法：npm run sandbox:probe [-- --live]');
    process.exitCode = 1;
  }
} catch {
  console.error('MXC 验收未能完成。');
  process.exitCode = 1;
}
