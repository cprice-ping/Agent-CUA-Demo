import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const majorVersion = Number(process.versions.node.split('.')[0]);
if (majorVersion < 24) {
  console.error('Install Node.js 24 LTS or newer from https://nodejs.org/ and run this installer again.');
  process.exit(1);
}

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const commands = [['ci'], ['run', 'build']];
for (const argumentsList of commands) {
  console.log(`\nRunning npm ${argumentsList.join(' ')}...`);
  const result = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `npm ${argumentsList.join(' ')}`], { stdio: 'inherit' })
    : spawnSync('npm', argumentsList, { stdio: 'inherit' });
  if (result.error || result.status !== 0) {
    console.error(result.error?.message ?? 'Installation failed. Review the error above and run node install.mjs again.');
    process.exit(result.status ?? 1);
  }
}

console.log('\nInstallation complete.');
console.log('Start the demo from this folder: npm run web');
console.log('Then open: http://127.0.0.1:3001/device.html');
console.log('Keep the terminal open while using the demo. Press Ctrl+C to stop it.');