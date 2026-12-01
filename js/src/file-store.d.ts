// Types for "@fitzdoud/valun/file-store" (Node only).
import type {ClientState, ValunStore} from './index.js';

/**
 * One private JSON file holding the client's state, the agent's secret key and its agent token, in the same layout as
 * the Python client's FileStore. Written atomically through a fresh 0600 temporary file; the folder is created 0700.
 * update() and reload() use the Python FileStore's lock protocol on the same files ('<path>.lock', O_EXCL), so a
 * Python and a JavaScript client can share one profile without losing each other's records.
 */
export class FileStore implements ValunStore {
  /** Wave 32: why a keychain profile's secret (secret_storage os_keychain) could not be read back, or null. */
  keychainProblem: string | null;
  /** How long update() waits for another process's lock before rejecting with profile_busy (15000). */
  static LOCK_WAIT_MS: number;
  /** A lock older than this (30000) was left by a process that died and is replaced. */
  static LOCK_STALE_MS: number;
  /** A '<path>.lock.wait' touched this recently (50) means a waiter looks for the lock right now. */
  static LOCK_WAITER_MS: number;
  /** How long (30) one about to take the lock lets such a waiter take it first, so that waiters take turns. */
  static LOCK_HANDOFF_MS: number;
  constructor(filePath: string);
  readonly path: string;
  state: ClientState;
  secret(): string | null;
  token(): string | null;
  /** The state is kept in the private file with the key: Client.enroll keeps a key there before its answer (fix inbox #131). */
  readonly privateState: true;
  save(): void;
  saveCredentials(secretHex: string, token: string): void;
  /**
   * Under the profile lock: reload the file, apply fn (synchronous) to the non-secret state as stored now, save it
   * atomically and update `state` in place. If fn throws, nothing is saved or changed. Rejects with profile_busy or
   * records_unreadable (the file is then never overwritten).
   */
  update<T>(fn: (state: ClientState) => T): Promise<T>;
  /** Replace `state` (in place) with the file's contents, if the file exists (records_unreadable when it cannot be read). */
  reload(): void;
}
