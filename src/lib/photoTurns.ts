/**
 * Photos are opened one at a time, a family's, staff's or the derivatives worker's (O-HEIC;
 * designs/o-heic.md §10, Revisions 2c point 1 and 2d); the rest wait, first come, first served.
 *
 * An open photo can hold hundreds of megabytes: in the production image, one upload open beside one
 * of the worker's took the process to 1.6 GB. And sharp works on Node's four shared background
 * threads, the ones that also check a sign-in's token and look up a host's address: with four
 * photos open, a family tapping *Pay* waits for one to finish.
 *
 * Never wait for a turn inside another, which would never come, nor with a transaction open: the wait
 * can be long.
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

/** This process's one queue for opening photos. */
export const photoTurns = new TurnQueue(1);
