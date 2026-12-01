/**
 * Session admission lanes shared by the Desktop queue and Run lifecycles.
 *
 * A lane serializes work for one Session without blocking other Sessions. The
 * Desktop workspace drain uses the reserved `\0workspace-admission` lane, so it
 * observes the same ordering as per-Session requests.
 */
export class SessionAdmissionScheduler {
  private readonly tails = new Map<string, Promise<void>>();

  withSessionAdmission<Result>(
    workspacePath: string,
    sessionId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const key = `${workspacePath}\0${sessionId}`;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const admitted = previous.then(operation, operation);
    const tail = admitted.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    return admitted.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
  }

  withWorkspaceAdmission<Result>(
    workspacePath: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    return this.withSessionAdmission(workspacePath, "\0workspace-admission", operation);
  }

  /** In-flight lane tails, used by shutdown to drain admitted work. */
  pendingTails(): readonly Promise<void>[] {
    return [...this.tails.values()];
  }
}
