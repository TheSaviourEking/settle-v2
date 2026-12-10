import Link from "next/link";

/**
 * D20: the quiet "verify to raise it" line beside a money-out refusal that carries a verify hint (`verifyPromptOf`).
 * Only Cash out, Send and the crypto withdraw flow render it; sign-up, Home and the receive and pay pages never do.
 */
export function VerifyPrompt({ prompt }: { prompt: { text: string; href: string } | null }) {
  if (!prompt) return null;
  return (
    <p className="small vp" data-testid="verify-prompt">
      {prompt.text}{" "}
      <Link href={prompt.href} className="linkish">
        Verify
      </Link>
    </p>
  );
}
