"use client";

import { useTwoPane } from "../../../lib/useLaptop";
import Limits from "./limits/page";

/** The list itself is in the layout. With room for two panes, the first page is open beside it. */
export default function Settings() {
  return useTwoPane() ? <Limits /> : null;
}
