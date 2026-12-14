// Start the API (with reload) and the Vite dev server together, on any OS.
import { spawn } from 'node:child_process';

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const env = { ...process.env, NODE_NO_WARNINGS: '1' };
const procs = [
  spawn(npx, ['tsx', 'watch', 'src/server/main.ts'], { stdio: 'inherit', env, shell: process.platform === 'win32' }),
  spawn(npx, ['vite'], { stdio: 'inherit', env, shell: process.platform === 'win32' }),
];
const stop = () => { for (const p of procs) p.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const p of procs) p.on('exit', code => { if (code) { console.error(`A dev process stopped with code ${code}`); stop(); } });
