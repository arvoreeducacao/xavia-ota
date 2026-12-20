import { NextApiRequest } from 'next';

import { safeEqual } from './AdminAuthHelper';

export const PUBLISHED_EXAMPLE_UPLOAD_KEYS = ['abc123def456', 'your-upload-key'];
export const MAX_FAILED_UPLOAD_ATTEMPTS = 10;
export const FAILED_UPLOAD_WINDOW_MS = 15 * 60 * 1000;

type FailedAttempts = { count: number; resetAt: number };

const failedAttemptsByClient = new Map<string, FailedAttempts>();

export function isUploadKeyConfigured(uploadKey: string | undefined): uploadKey is string {
  return !!uploadKey && !PUBLISHED_EXAMPLE_UPLOAD_KEYS.includes(uploadKey);
}

export function isValidUploadKey(received: unknown, expected: string | undefined): boolean {
  return isUploadKeyConfigured(expected) && safeEqual(received, expected);
}

export function uploadClientId(req: NextApiRequest): string {
  const cloudflareIp = req.headers['cf-connecting-ip'];
  if (typeof cloudflareIp === 'string' && cloudflareIp) {
    return cloudflareIp;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function currentAttempts(clientId: string, now: number): FailedAttempts | undefined {
  const attempts = failedAttemptsByClient.get(clientId);
  if (attempts && attempts.resetAt <= now) {
    failedAttemptsByClient.delete(clientId);
    return undefined;
  }
  return attempts;
}

export function isUploadClientBlocked(clientId: string, now = Date.now()): boolean {
  const attempts = currentAttempts(clientId, now);
  return !!attempts && attempts.count >= MAX_FAILED_UPLOAD_ATTEMPTS;
}

export function registerFailedUploadAttempt(clientId: string, now = Date.now()): void {
  const attempts = currentAttempts(clientId, now);
  if (attempts) {
    attempts.count += 1;
    return;
  }
  failedAttemptsByClient.set(clientId, { count: 1, resetAt: now + FAILED_UPLOAD_WINDOW_MS });
}

export function clearFailedUploadAttempts(clientId: string): void {
  failedAttemptsByClient.delete(clientId);
}

export function resetUploadAttemptsForTests(): void {
  failedAttemptsByClient.clear();
}
