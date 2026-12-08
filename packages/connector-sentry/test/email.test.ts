import { expect, it } from "bun:test";
import { isEmail } from "../src/email";

it("accepts an address with one @ and a domain of non-empty labels, and nothing else", () => {
  for (const address of [
    "dave@example.com",
    "first.last+tag@example.com",
    "dáve@example.com",
    "a@b.c.d",
  ]) {
    expect(isEmail(address)).toBe(true);
  }
  for (const address of [
    "",
    "@example.com",
    "dave@",
    "dave@example",
    "dave@@example.com",
    "dave@exam ple.com",
    "da\tve@example.com",
    "dave@example.com\n",
    "dave@.example.com",
    "dave@example..com",
    "dave@example.com.",
  ]) {
    expect(isEmail(address)).toBe(false);
  }
});

it("stays fast on a long address that only fails at its end", () => {
  const started = performance.now();

  // A pattern with nested repetition needs about half a minute on this address.
  expect(isEmail(`a@${"a.".repeat(200_000)} `)).toBe(false);
  expect(performance.now() - started).toBeLessThan(2_000);
});
