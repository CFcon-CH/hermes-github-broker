import { credentialEntry, startCredential } from './credential.mts';
export const run = credentialEntry('qwen');
await startCredential('qwen',import.meta.url);
