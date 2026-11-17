export interface Clock {
  now(): Date;
}
export interface IdGen {
  id(): string;
}
export interface RandomSource {
  bytes(n: number): Uint8Array;
  digits(n: number): string;
}
