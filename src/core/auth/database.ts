import type { SessionStore, StateStore } from "@atproto/oauth-client-browser";

/**
 * The place of the sign-ins and sessions of one vault.
 */
export interface AuthDatabase {
  /**
   * The sign-ins that wait for the return of the user.
   */
  readonly states: StateStore;

  /**
   * The sessions, by account.
   */
  readonly sessions: SessionStore;

  /**
   * Get what became of a sign-in.
   *
   * @param state The value that names the sign-in.
   * @returns Whether it waits, came too late, or did not start here.
   *
   * @throws {StoreError} When the database cannot be read.
   */
  statusOf(state: string): Promise<"pending" | "expired" | "unknown">;

  /**
   * List the accounts that have a session.
   *
   * @returns The identifiers of the accounts.
   *
   * @throws {StoreError} When the database cannot be read.
   */
  accounts(): Promise<string[]>;

  /**
   * Refuse every new value from now on, before the deletion.
   */
  end(): void;

  /**
   * Delete everything that the database holds. It stays empty afterwards.
   *
   * @throws {StoreError} When the database cannot be deleted.
   */
  destroy(): Promise<void>;
}
