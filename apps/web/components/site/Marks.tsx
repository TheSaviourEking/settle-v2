"use client";

/**
 * The Marks, drawn by the browser's copy of the page rather than sent as part of it. Rendered in a server component,
 * every path goes out twice: in the HTML and again in the data React hydrates from. On the landing page that was 80 KB
 * more, and arriving in pieces it made about one load in ten fail to hydrate (React error 418).
 */
export { Mark, MarkSvg } from "@settle/ui";
