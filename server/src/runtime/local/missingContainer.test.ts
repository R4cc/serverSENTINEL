import { expect, it } from "vitest";
import { isMissingContainerError } from "../managedContainer.js";

it("only treats Docker's own answer as a missing container, not a name or id containing 404", () => {
  expect(isMissingContainerError(new Error("No such container: serversentinel-survival"))).toBe(true);
  expect(isMissingContainerError(new Error("Docker API returned 404"))).toBe(true);
  expect(isMissingContainerError(new Error("container 9c404a2e5e03 is marked for removal"))).toBe(false);
});
