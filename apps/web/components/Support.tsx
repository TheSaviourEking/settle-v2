import { linkSupport, SUPPORT_EMAIL } from "../lib/copy";

/** The support address as a mailto link that also shows the address as text. */
export function SupportLink({ children }: { children?: string }) {
  return (
    <a className="linkish" href={`mailto:${SUPPORT_EMAIL}`}>
      {children ?? SUPPORT_EMAIL}
    </a>
  );
}

/** Words as they came, with each support address in them made a mailto link. */
export function WithSupport({ text }: { text: string }) {
  return (
    <>
      {linkSupport(text).map((p, i) => (typeof p === "string" ? p : <SupportLink key={i} />))}
    </>
  );
}
