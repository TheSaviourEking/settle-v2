import type { Logger } from "@settle/ports";
import type { AppDeps } from "./types.js";

/** Discards everything: the use cases' logger when the app was built without one. */
export const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };

/** The logger a use case writes to: the app's, or `quiet`. */
export const logOf = (deps: Pick<AppDeps, "logger">): Logger => deps.logger ?? quiet;
