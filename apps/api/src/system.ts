import type { Clock, RandomSource } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";

export const systemClock: Clock = { now: () => new Date() };

export const systemRandom: RandomSource = {
  bytes: (n) => new Uint8Array(randomBytes(n)),
  digits: (n) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};
