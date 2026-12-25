import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { firstRowCount, ProgressiveRows } from "./ProgressiveRows";

// The server renderer stops at the first pass, which is the one a click waits for.
const firstPass = (count: number) => renderToStaticMarkup(
  <ProgressiveRows items={Array.from({ length: count }, (_, index) => index)}>{(item) => <i key={item}>{item},</i>}</ProgressiveRows>
).replace(/<\/?i>/g, "").split(",").filter(Boolean).map(Number);

describe("ProgressiveRows", () => {
  it("renders a short list whole in the first pass", () => {
    expect(firstPass(3)).toEqual([0, 1, 2]);
  });

  it("starts a long list with its first rows, in order", () => {
    expect(firstPass(300)).toEqual(Array.from({ length: firstRowCount }, (_, index) => index));
  });
});
