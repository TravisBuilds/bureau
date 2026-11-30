/**
 * Clone wake webhook URL and sender key at rest: AES-256-GCM via
 * BUREAU_ACTIVITY_ENCRYPTION_KEY. AAD binds a ciphertext to its workspace, clone,
 * and field ('url' or 'key') so it cannot be copied onto another row and still decrypt.
 * Fails closed when the key is missing. Never log, return, or persist the plaintext.
 */
import { encryptScoped, decryptScoped } from '../activity-crypto';

export function encryptWakeField(
  field: 'url' | 'key',
  plaintext: string,
  workspaceId: string,
  cloneId: string,
): string {
  return encryptScoped('clone-wake', plaintext, [workspaceId, cloneId, field]);
}

export function decryptWakeField(
  field: 'url' | 'key',
  envelope: string,
  workspaceId: string,
  cloneId: string,
): string {
  return decryptScoped('clone-wake', envelope, [workspaceId, cloneId, field]);
}
