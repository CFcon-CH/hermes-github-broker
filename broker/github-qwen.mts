import { entry, start } from './cli.mts';
export const run = entry('qwen');
await start('qwen',import.meta.url);
