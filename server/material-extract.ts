import { Worker } from 'node:worker_threads';
import { HttpError } from './http.js';
import type { StudyFileKind } from '../shared/uploads';

export const studyTextLimit = 240_000;
const extractionTimeout = 24_000;
const parallelLimit = 2;
let extracting = 0;
const extractingAccounts = new Set<string>();
const extractingGuestAddresses = new Set<string>();

export interface ExtractionOwner {
  readonly accountId: string;
  readonly guestAddress: string | null;
}

export function extractMaterial(owner: ExtractionOwner, kind: Exclude<StudyFileKind, 'text'>, data: Buffer, mimeType: string): Promise<string> {
  const { accountId, guestAddress } = owner;
  if (extractingAccounts.has(accountId)
    || (guestAddress && extractingGuestAddresses.has(guestAddress))) {
    throw new HttpError(429, 'Wait for your other file to finish processing before uploading another.');
  }
  if (extracting >= parallelLimit) {
    throw new HttpError(503, 'Other files are being processed. Wait a moment and upload this file again.');
  }

  const worker = new Worker(new URL('./material-extract-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { kind, data, mimeType, textLimit: studyTextLimit },
    resourceLimits: { maxOldGenerationSizeMb: 192 },
  });
  extracting += 1;
  extractingAccounts.add(accountId);
  if (guestAddress) extractingGuestAddresses.add(guestAddress);

  return new Promise<string>((resolve, reject) => {
    let outcome: { text: string } | { error: string; status: number } | undefined;
    const timer = setTimeout(() => {
      outcome = { status: 422, error: 'File processing took too long. Split it into smaller files and try again.' };
      void worker.terminate();
    }, extractionTimeout);
    worker.once('message', (result: { text: string } | { error: string; status: number }) => {
      clearTimeout(timer);
      outcome ??= result;
      void worker.terminate();
    });
    worker.once('error', () => {
      outcome ??= { status: 422, error: 'This file could not be processed. Check that it opens and try again.' };
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      extracting -= 1;
      extractingAccounts.delete(accountId);
      if (guestAddress) extractingGuestAddresses.delete(guestAddress);
      if (outcome && 'text' in outcome) resolve(outcome.text);
      else reject(new HttpError(outcome?.status ?? 422, outcome?.error ?? 'File processing ended before the text could be extracted.'));
    });
  });
}
