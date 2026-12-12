import { getHealth, localAddress } from '@chordwork/client';

const args = process.argv.slice(2);
const usage = '用法  chordwork status [--json]';
if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0] ?? ''))) {
  console.log(usage);
} else if (args[0] !== 'status' || args.length > 2 || (args.length === 2 && args[1] !== '--json')) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    const origin = localAddress(process.env.CHORDWORK_PORT);
    const health = await getHealth(origin);
    console.log(
      args[1] === '--json'
        ? JSON.stringify(health)
        : `Chordwork 在线  ·  API v${health.apiVersion}  ·  ${origin}`,
    );
  } catch (error) {
    console.error(
      error instanceof TypeError
        ? '无法连接本地服务，请检查服务状态和 CHORDWORK_PORT'
        : String(error),
    );
    process.exitCode = 1;
  }
}
