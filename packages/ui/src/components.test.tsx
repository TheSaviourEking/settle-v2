import { usd } from "@settle/contracts";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Amount } from "./components/Amount.js";
import { Button } from "./components/Button.js";
import { Coin } from "./components/Coin.js";
import { Mark } from "./components/Mark.js";
import { markGeometry, markPaths } from "./mark.js";
import { amountParts } from "./format.js";

describe("<Mark>", () => {
  it("renders the seed's hairline paths in currentColor", () => {
    const html = renderToString(<Mark seed="ada" size={64} />);
    const paths = markPaths("ada", 64);
    expect(html).toContain('viewBox="-100 -100 200 200"');
    expect(html.match(/<path /g)?.length).toBe(paths.length);
    expect(html).toContain(`d="${paths[0]}"`);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("stl-mark-frame");
  });

  it("draws a hairline circle when framed", () => {
    expect(renderToString(<Mark seed="ada" size={64} framed />)).toContain("stl-mark-frame");
  });
});

describe("<Amount>", () => {
  it("renders the formatted value as an accessible label", () => {
    const html = renderToString(<Amount value={usd(1_648_500_000n)} size="hero" />);
    expect(html).toContain('aria-label="$1,648.50"');
    expect(html).toContain("stl-amount-hero");
  });

  it("renders one rolling column per digit", () => {
    const html = renderToString(<Amount value={usd(1_648_500_000n)} size="row" />);
    expect(html.match(/class="stl-od"/g)?.length).toBe(6);
  });

  it("keeps the minus sign for negative values", () => {
    expect(renderToString(<Amount value={usd(-5_000_000n)} size="row" />)).toContain('aria-label="-$5.00"');
  });
});

describe("amountParts", () => {
  it("splits sign, integer and cents", () => {
    expect(amountParts(usd(-1_234_560_000n))).toEqual({ sign: "-", int: "1,234", dec: "56" });
  });
  it("truncates a balance to whole cents, never rounding it up", () => {
    expect(amountParts(usd(1_999_999n))).toEqual({ sign: "", int: "1", dec: "99" });
    expect(amountParts(usd(5_000n))).toEqual({ sign: "", int: "0", dec: "00" });
  });
});

describe("<Button> and <Coin>", () => {
  it("renders variants", () => {
    expect(renderToString(<Button variant="primary">Send</Button>)).toContain("stl-btn-primary");
    expect(renderToString(<Button variant="quiet">Cancel</Button>)).toContain("stl-btn-quiet");
  });
  it("drops the Mark's bezel ring inside the coin, since the coin circle is the bezel", () => {
    const count = (html: string) => html.match(/<path /g)?.length ?? 0;
    expect(markGeometry("settle", 134).bezel).toBe(true);
    expect(count(renderToString(<Coin seed="settle" />))).toBe(
      count(renderToString(<Mark seed="settle" size={160} framed />)) - 1,
    );
    expect(markGeometry("ada", 134).bezel).toBe(false);
    expect(count(renderToString(<Coin seed="ada" />))).toBe(
      count(renderToString(<Mark seed="ada" size={160} framed />)),
    );
  });
  it("renders a Mark inside a hairline coin", () => {
    const html = renderToString(<Coin seed="settle" />);
    expect(html).toContain("stl-coin");
    expect(html).toContain("<svg");
  });
});
