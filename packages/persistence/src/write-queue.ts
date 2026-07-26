/**
 * Promise 写队列：把同步 SQLite 写操作串行化到异步契约之后（docs/12.2）。
 * 前一个任务失败不阻塞后续任务（fault-injection 的"注入失败后写恢复"语义依赖这一点）。
 */
export class WriteQueue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => T): Promise<T> {
    const p = this.#tail.then(fn);
    this.#tail = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }
}
