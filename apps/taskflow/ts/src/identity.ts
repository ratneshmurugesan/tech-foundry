import { AsyncLocalStorage } from "async_hooks";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

export const DOORLESS = "__doorless__";

/**
 * Per-request holder for the stamped RLS connection.
 *
 * The door `enterWith`s an EMPTY holder SYNCHRONOUSLY (before any `await`) so the
 * store lands in Fastify's hook-runner async context and propagates to the
 * subsequent hooks (the authorizer) and the route handler. It then fills `db`
 * once the dedicated connection is reserved and stamped.
 *
 * Why a mutable holder rather than a single `enterWith(makeRequestDb(conn))`:
 * `AsyncLocalStorage.enterWith()` only affects the *current* async resource.
 * Called after an `await` (as the pre-fix code did), it mutates a child
 * continuation the hook runner never resumes, so `getDb()` saw `undefined` and
 * silently fell back to the UNSTAMPED shared pool — RLS then read
 * `app.current_user_id = NULL`, hid every row, and every gated read 403'd while
 * the list rendered empty. Entering the holder up front and filling it later is
 * what makes the stamped connection actually reach the queries. (The PY kitchen
 * needs no such dance: a `ContextVar.set()` propagates through `await` for free.)
 */
export interface RequestDbHolder {
    db?: PostgresJsDatabase<any>;
}

export const requestDb = new AsyncLocalStorage<RequestDbHolder>();