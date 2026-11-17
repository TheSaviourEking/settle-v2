import type { Clock, IdGen } from "@settle/ports";

export class FixedClock implements Clock {
  constructor(private at: Date) {}
  now(): Date {
    return new Date(this.at);
  }
  advance(ms: number): void {
    this.at = new Date(this.at.getTime() + ms);
  }
}

export class SeqIds implements IdGen {
  private n = 0;
  constructor(private readonly prefix = "id") {}
  id(): string {
    return `${this.prefix}-${++this.n}`;
  }
}
