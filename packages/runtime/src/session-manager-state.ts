/**
 * @process-local-lock 进程级 Session 排空栅栏；durable 身份由 storageRoot+sessionId 构造，
 * 重启后按需重新注册。
 */
export const sessionDrains = new Map<string, Promise<void>>();
/** @process-local-lock 同一 durable key 只允许一个 manager 实例持有可变 Session。 */
const sessionManagerOwners = new Map<string, symbol>();

/** Build the durable identity used for process-local Session ownership. */
export function canonicalSessionEntryKey(storageRoot: string, sessionId: string): string {
  if (!storageRoot.trim()) throw new Error("Session storageRoot must not be empty");
  return `${storageRoot}\0${sessionId}`;
}

/** Prevent two manager instances from owning mutable Session objects for one durable key. */
export function claimSessionManagerKey(key: string, owner: symbol): boolean {
  const current = sessionManagerOwners.get(key);
  if (current !== undefined) return current === owner;
  sessionManagerOwners.set(key, owner);
  return true;
}

export function releaseSessionManagerKey(key: string, owner: symbol): void {
  if (sessionManagerOwners.get(key) === owner) sessionManagerOwners.delete(key);
}

/** Join a newly closing Session to an existing per-key drain fence. */
export function registerSessionDrain(key: string, drain: Promise<void>): Promise<void> {
  const previous = sessionDrains.get(key);
  const tracked = previous ? Promise.all([previous, drain]).then(() => undefined) : drain;
  sessionDrains.set(key, tracked);
  void tracked.then(
    () => {
      if (sessionDrains.get(key) === tracked) sessionDrains.delete(key);
    },
    () => {
      if (sessionDrains.get(key) === tracked) sessionDrains.delete(key);
    },
  );
  return tracked;
}
