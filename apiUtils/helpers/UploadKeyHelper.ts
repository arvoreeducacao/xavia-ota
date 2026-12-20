import { NextApiRequest } from 'next';

import { safeEqual } from './AdminAuthHelper';

export const PUBLISHED_EXAMPLE_UPLOAD_KEYS = ['abc123def456', 'your-upload-key'];
export const MAX_FAILED_UPLOAD_ATTEMPTS = 10;
export const MAX_FAILED_UPLOAD_ATTEMPTS_ALL_CLIENTS = 100;
export const FAILED_UPLOAD_WINDOW_MS = 15 * 60 * 1000;

type AttemptWindow = { count: number; resetAt: number };

const attemptsByClient = new Map<string, AttemptWindow>();
let attemptsAllClients: AttemptWindow | undefined;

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

function pruneExpired(now: number): void {
  if (attemptsAllClients && attemptsAllClients.resetAt <= now) {
    attemptsAllClients = undefined;
  }
  attemptsByClient.forEach((attempts, clientId) => {
    if (attempts.resetAt <= now) {
      attemptsByClient.delete(clientId);
    }
  });
}

export function reserveUploadAttempt(clientId: string, now = Date.now()): boolean {
  pruneExpired(now);
  const clientAttempts = attemptsByClient.get(clientId);
  if (
    (clientAttempts && clientAttempts.count >= MAX_FAILED_UPLOAD_ATTEMPTS) ||
    (attemptsAllClients && attemptsAllClients.count >= MAX_FAILED_UPLOAD_ATTEMPTS_ALL_CLIENTS)
  ) {
    return false;
  }
  const resetAt = now + FAILED_UPLOAD_WINDOW_MS;
  if (clientAttempts) {
    clientAttempts.count += 1;
  } else {
    attemptsByClient.set(clientId, { count: 1, resetAt });
  }
  if (attemptsAllClients) {
    attemptsAllClients.count += 1;
  } else {
    attemptsAllClients = { count: 1, resetAt };
  }
  return true;
}

export function releaseUploadAttempt(clientId: string): void {
  const clientAttempts = attemptsByClient.get(clientId);
  if (clientAttempts) {
    clientAttempts.count -= 1;
    if (clientAttempts.count <= 0) {
      attemptsByClient.delete(clientId);
    }
  }
  if (attemptsAllClients && attemptsAllClients.count > 0) {
    attemptsAllClients.count -= 1;
  }
}

export function trackedUploadClientsForTests(): number {
  return attemptsByClient.size;
}

export function resetUploadAttemptsForTests(): void {
  attemptsByClient.clear();
  attemptsAllClients = undefined;
}
