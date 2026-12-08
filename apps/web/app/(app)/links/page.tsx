import { redirect } from "next/navigation";

/** Links are requests now: the old address leads there. */
export default function Links(): never {
  redirect("/requests");
}
