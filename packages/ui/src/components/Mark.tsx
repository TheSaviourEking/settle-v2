import { markPaths } from "../mark.js";

export interface MarkProps {
  seed: string;
  size: number;
  /** Sits in a hairline circle (people). Bare for payments and the logo. */
  framed?: boolean;
  className?: string;
}

export function MarkSvg({ seed, size, className }: Omit<MarkProps, "framed">) {
  return (
    <svg
      className={className ? `stl-mark ${className}` : "stl-mark"}
      viewBox="-100 -100 200 200"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      {markPaths(seed, size).map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}

export function Mark({ seed, size, framed, className }: MarkProps) {
  if (!framed) return <MarkSvg seed={seed} size={size} {...(className ? { className } : {})} />;
  return (
    <span
      className={className ? `stl-mark-frame ${className}` : "stl-mark-frame"}
      style={{ width: size, height: size }}
    >
      <MarkSvg seed={seed} size={Math.round(size * 0.84)} />
    </span>
  );
}
