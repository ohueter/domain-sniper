import { test, expect, describe, beforeAll, beforeEach, afterAll } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseWhoisResponse, registryAnswer, whoisLookup } from "../src/core/whois.js";

const IANA = "% IANA WHOIS server\n\nrefer:        whois.nic.test\n\ndomain:       TEST\nstatus:       ACTIVE\ncreated:      1995-01-01\n";

describe("parsing", () => {
  test("ignores what IANA says about the TLD itself", () => {
    expect(registryAnswer(IANA)).toBe("");
    expect(registryAnswer(`${IANA}\n# whois.nic.test\n\nStatus: free\n`)).toBe("Status: free");
    expect(registryAnswer("Domain Name: A.COM\n")).toBe("Domain Name: A.COM"); // whois on Linux
    const taken = parseWhoisResponse("a.test", `${IANA}\n# whois.nic.test\n\nCreation Date: 2020-02-02\nRegistrar: R\n`);
    expect(taken).toMatchObject({ available: false, createdDate: "2020-02-02", registrar: "R", status: [] });
  });

  test("recognizes free domains regardless of spacing, as .it answers", () => {
    expect(parseWhoisResponse("a.it", "Domain:             a.it\nStatus:             AVAILABLE\n").available).toBe(true);
    expect(parseWhoisResponse("a.nl", "a.nl is free\n").available).toBe(true);
  });
});

describe("fallback to RDAP", () => {
  const originalFetch = globalThis.fetch;
  const originalPath = process.env.PATH;
  const bin = mkdtempSync(join(tmpdir(), "domain-sniper-whois-"));
  let rdap: (domain: string) => Response;
  let whoisCalls: () => Promise<number>;

  /** What the whois command does for the following lookups. */
  const whoisDoes = (script: string) => {
    writeFileSync(join(bin, "calls"), "");
    writeFileSync(join(bin, "whois"), `#!/bin/sh\necho x >> "${join(bin, "calls")}"\n${script}\n`);
    chmodSync(join(bin, "whois"), 0o755);
  };

  beforeAll(() => {
    process.env.PATH = `${bin}:${originalPath}`;
    whoisCalls = async () => (await Bun.file(join(bin, "calls")).text()).split("\n").length - 1;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("data.iana.org")) {
        return Response.json({ services: [[["ta", "tb", "tc", "td", "te", "dev"], ["https://rdap.example/"]]] });
      }
      return rdap(decodeURIComponent(url.split("/domain/")[1]!));
    }) as typeof fetch;
  });
  beforeEach(() => { rdap = () => new Response("", { status: 404 }); });
  afterAll(() => { globalThis.fetch = originalFetch; process.env.PATH = originalPath; });

  test("a free domain is recognized when the registry has no whois", async () => {
    whoisDoes(`printf '${IANA.replaceAll("\n", "\\n")}'`.replaceAll("% IANA", "%% IANA"));
    expect(await whoisLookup("free.dev")).toMatchObject({ available: true, error: null });
  });

  test("a registered domain keeps its details, including a coming drop", async () => {
    whoisDoes("echo 'connect(): Operation timed out' >&2; exit 1");
    rdap = () => Response.json({
      status: ["pending delete"], events: [{ eventAction: "expiration", eventDate: "2099-01-01T00:00:00Z" }], nameservers: [{ ldhName: "ns.x" }],
    });
    expect(await whoisLookup("taken.ta")).toMatchObject({
      available: false, expired: true, status: ["pending delete"], expiryDate: "2099-01-01T00:00:00Z", nameServers: ["ns.x"], error: null,
    });
  });

  test("a broken whois server is not asked again every time", async () => {
    whoisDoes("exit 1");
    for (const name of ["a.tb", "b.tb", "c.tb"]) expect((await whoisLookup(name)).available).toBe(true);
    expect(await whoisCalls()).toBe(1);
  });

  test("reports an error, not \"taken\", when both fail or whois refuses", async () => {
    rdap = () => new Response("", { status: 503 });
    whoisDoes("echo 'connect(): Operation timed out' >&2; exit 1");
    expect((await whoisLookup("a.tc")).error).toBe("connect(): Operation timed out; RDAP: RDAP HTTP 503");
    whoisDoes("echo 'Requests of this client are not permitted.'");
    expect((await whoisLookup("a.td")).error).toStartWith("WHOIS server refused the request; RDAP:");
  });

  test("RDAP is not needed when whois answers, and an unknown format still counts as taken without it", async () => {
    rdap = () => { throw new Error("must not matter"); };
    whoisDoes("echo 'No match for domain'");
    expect((await whoisLookup("a.te")).available).toBe(true);
    whoisDoes("echo 'Holder: Somebody'");
    expect(await whoisLookup("b.te")).toMatchObject({ available: false, error: null });
  });
});
