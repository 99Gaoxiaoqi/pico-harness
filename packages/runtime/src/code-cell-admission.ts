export interface CodeCellPermit {
  release(): void;
}

/** One active cell and one cancellable waiter; capacity includes physical host drain. */
export class CodeCellAdmission {
  private active = false;
  private waiter:
    | {
        grant(): void;
      }
    | undefined;

  /** Undefined means the bounded queue is full. Cancellation rejects instead. */
  acquire(signal?: AbortSignal): Promise<CodeCellPermit | undefined> {
    signal?.throwIfAborted();
    if (!this.active) {
      this.active = true;
      return Promise.resolve(this.createPermit());
    }
    if (this.waiter) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.waiter !== waiter) return;
        this.waiter = undefined;
        signal?.removeEventListener("abort", onAbort);
        reject(signal?.reason);
      };
      const waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.createPermit());
        },
      };
      this.waiter = waiter;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private createPermit(): CodeCellPermit {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const waiter = this.waiter;
        this.waiter = undefined;
        if (waiter) waiter.grant();
        else this.active = false;
      },
    };
  }
}

/** @process-local-lock 存活 runtime 所有者的准入记录；跨 Registry 重建保持，进程重启后重建。 */
const ownerAdmissions = new WeakMap<object, CodeCellAdmission>();

/** Stable live-runtime ownership survives Registry rebuilds without blocking other Sessions. */
export function codeCellAdmissionFor(owner: object): CodeCellAdmission {
  let admission = ownerAdmissions.get(owner);
  if (!admission) {
    admission = new CodeCellAdmission();
    ownerAdmissions.set(owner, admission);
  }
  return admission;
}

/** Conservative fallback for standalone adapters without an explicit runtime owner. */
export const sharedCodeCellAdmission = new CodeCellAdmission();
