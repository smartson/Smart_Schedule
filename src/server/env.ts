/** Load .env if present. Import this first. */
import { existsSync } from 'node:fs';
if (existsSync('.env')) process.loadEnvFile('.env');
