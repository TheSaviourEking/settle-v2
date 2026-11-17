import { MarkSvg } from "./Mark.js";

export interface CoinProps {
  seed: string;
  size?: number;
  /** Turn once on mount (Stage moments). Honours prefers-reduced-motion in CSS. */
  flip?: boolean;
}

/** The drawn coin: a hairline circle holding a Mark. Stage moments only. */
export function Coin({ seed, size = 160, flip = true }: CoinProps) {
  return (
    <span
      className={flip ? "stl-coin stl-coin-flip" : "stl-coin"}
      style={{ width: size, height: size }}
    >
      <MarkSvg seed={seed} size={Math.round(size * 0.84)} dropBezel />
    </span>
  );
}
