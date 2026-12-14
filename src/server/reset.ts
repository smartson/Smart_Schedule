/** Delete the local demo database so the next start re-seeds it. */
import './env.ts';
import { rmSync } from 'node:fs';
const file = process.env.DB_FILE || 'data/smart-schedule.db';
for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
console.log(`Removed ${file}. The next start seeds fresh synthetic data.`);
