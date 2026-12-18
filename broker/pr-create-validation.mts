import type { PrCreateDetail } from './contract.mts';

type ValidationError = {code?:unknown; message?:unknown} | null;
const MAX_VALIDATION_BYTES = 8192;

/** Inspect only a bounded 422 body. Expose the first recognized error as a fixed code. */
export async function prCreateValidation(body:Response['body']):Promise<PrCreateDetail|'http-422'> {
  if (!body) return 'http-422';
  try {
    let bytes = 0;
    const chunks:Uint8Array[] = [];
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_VALIDATION_BYTES) return 'http-422';
      chunks.push(chunk);
    }
    const answer = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {errors?:unknown}|null;
    if (Array.isArray(answer?.errors)) {
      for (const error of answer.errors as ValidationError[]) {
        switch (error?.code) {
          case 'missing': return 'http-422-missing';
          case 'missing_field': return 'http-422-missing-field';
          case 'invalid': return 'http-422-invalid';
          case 'already_exists': return 'http-422-already-exists';
          case 'unprocessable': return 'http-422-unprocessable';
          case 'custom': return error.message === 'not all refs are readable' ? 'http-422-refs-unreadable' : 'http-422-custom';
        }
      }
    }
  } catch {
    // A body read or parse failure cannot erase the HTTP status we already know.
    return 'http-422';
  }
  return 'http-422';
}
