import { redirect } from "next/navigation";

/** A new link is a new request now: the old address leads there. */
export default function NewLink(): never {
  redirect("/requests/new");
}
