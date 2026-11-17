import { markGeometry } from "../mark.js";

export interface MarkSvgProps {
  seed: string;
  size: number;
  className?: string;
  /** Omit the outer bezel ring when a surrounding circle already is the bezel (the coin). */
  dropBezel?: boolean;
}

export interface MarkProps {
  seed: string;
  size: number;
  /** Sits in a hairline circle (people). Bare for payments and the logo. */
  framed?: boolean;
  className?: string;
}

export function MarkSvg({ seed, size, className, dropBezel }: MarkSvgProps) {
  const { paths, bezel } = markGeometry(seed, size);
  const drawn = dropBezel && bezel ? paths.slice(0, -1) : paths;
  return (
    <svg
      className={className ? `stl-mark ${className}` : "stl-mark"}
      viewBox="-100 -100 200 200"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      {drawn.map((d, i) => (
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
