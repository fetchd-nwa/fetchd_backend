/**
 * Uploaded photos are opened one at a time (O-HEIC; designs/o-heic.md §10, Revision 2c point 1);
 * the rest wait, first come, first served.
 *
 * An open photo can hold hundreds of megabytes: in the production image, two at once took the
 * process to 1.3 GB. And sharp works on Node's four shared background threads, the ones that also
 * check a sign-in's token and look up a host's address: with four photos open, a family tapping
 * *Pay* waits for one to finish. The derivatives worker takes no turn: it opens one photo at a
 * time, and one here plus its one leave two threads free.
 */
export class TurnQueue {
  readonly #line: Array<() => void> = [];
  #free: number;

  constructor(width: number) {
    this.#free = width;
  }

  /** How many are waiting now. */
  get waiting(): number {
    return this.#line.length;
  }

  /** Run `work` when its turn comes. However `work` ends, its turn passes to the next in line. */
  async take<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((myTurn) => this.#line.push(myTurn));
    try {
      return await work();
    } finally {
      const next = this.#line.shift();
      if (next === undefined) this.#free += 1;
      else next();
    }
  }
}

/** This process's one queue for opening uploaded photos. */
export const photoTurns = new TurnQueue(1);
