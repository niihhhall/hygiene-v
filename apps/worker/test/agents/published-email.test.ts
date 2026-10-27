import { describe, expect, it } from "vitest";
import { nameScore } from "../../src/agents/founder-search.agent";
import {
  confirmCatchAll,
  decodeCloudflareEmails,
  findEmails,
  matchPublished,
  patternOf,
} from "../../src/agents/published-email.agent";

/** Encodes like Cloudflare's email protection: key byte, then each char XOR key, as hex. */
const cf = (email: string, key = 0x42) =>
  [key, ...Array.from(email, (c) => c.charCodeAt(0) ^ key)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

describe("findEmails", () => {
  it("finds plain, [at]/[dot] and Cloudflare-protected addresses on the domain only", () => {
    const html = `Mail jane@acme.example or bob [at] acme [dot] example.
      <a href="/cdn-cgi/l/email-protection#${cf("sam.lee@acme.example")}">x</a>
      other@else.example`;
    expect([...findEmails(html, "acme.example")].sort()).toEqual([
      "bob@acme.example",
      "jane@acme.example",
      "sam.lee@acme.example",
    ]);
    expect(decodeCloudflareEmails(`data-cfemail="${cf("a@b.example")}"`)).toEqual(["a@b.example"]);
  });
});

describe("patternOf and matchPublished", () => {
  it("names the pattern, accepting nickname forms of the first name", () => {
    expect(patternOf("jane.doe", "Jane", "Doe")).toBe("first.last");
    expect(patternOf("jdoe", "Jane", "Doe")).toBe("flast");
    expect(patternOf("bob", "Robert", "Rossi")).toBe("first");
    expect(patternOf("doej", "Jane", "Doe")).toBe(null);
    expect(patternOf("rossi", "Robert", "Rossi")).toBe("last");
  });

  it("skips role addresses and people with other names", () => {
    expect(matchPublished(["info@acme.example", "tom@acme.example"], "Jane", "Doe")).toBeNull();
    expect(matchPublished(["info@acme.example", "jane@acme.example"], "Jane", "Doe")).toBe(
      "jane@acme.example",
    );
  });
});

describe("confirmCatchAll", () => {
  it("promotes an address on the firm's own site", () => {
    expect(
      confirmCatchAll([
        { email: "jane@acme.example", source: "published", url: "https://acme.example/team" },
      ]),
    ).toEqual({
      email: "jane@acme.example",
      reason: "published on the firm's site (https://acme.example/team)",
    });
  });

  it("needs two independent sources on the same address otherwise", () => {
    const one = [{ email: "jane@acme.example", source: "hunter" as const, url: null }];
    expect(confirmCatchAll(one)).toBeNull();
    expect(
      confirmCatchAll([...one, { email: "jane@acme.example", source: "prospeo", url: null }]),
    ).toMatchObject({ email: "jane@acme.example" });
    expect(
      confirmCatchAll([...one, { email: "jdoe@acme.example", source: "prospeo", url: null }]),
    ).toBeNull();
  });
});

describe("nickname list", () => {
  it("matches forms beyond the short built-in list", () => {
    expect(nameScore("Abbe Lane", "Abbigail Lane")).toBe(1);
    // Nicknames apply to the first name only: "Rich" as a surname is not "Richard".
    expect(nameScore("Jane Rich", "Jane Richard")).toBeCloseTo(1 / 3);
    expect(nameScore("Jane Lane", "Margaret Lane")).toBeCloseTo(1 / 3);
  });
});
