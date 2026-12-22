import { test, expect, describe, beforeAll, beforeEach, afterAll } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SnipeEngine } from "../src/core/features/snipe.js";
import { isInRegistryDns } from "../src/core/features/registry-dns.js";
import { parseWhoisResponse } from "../src/core/whois.js";

const path = process.env.PATH;
const bin = mkdtempSync(join(tmpdir(), "domain-sniper-intervals-"));
/** What the registry's DNS server says about every domain. */
const dnsSays = (status: "NOERROR" | "NXDOMAIN" | "SERVFAIL") => {
  writeFileSync(join(bin, "dig"), `#!/bin/sh\necho "$*" >> "${join(bin, "calls")}"\ncase "$*" in\n*+short*) echo ns.registry.test.;;\n*) echo ';; ->>HEADER<<- opcode: QUERY, status: ${status}, id: 1';;\nesac\n`);
  chmodSync(join(bin, "dig"), 0o755);
};
beforeAll(() => { process.env.PATH = `${bin}:${path}`; });
beforeEach(() => { writeFileSync(join(bin, "calls"), ""); dnsSays("NOERROR"); });
afterAll(() => { process.env.PATH = path; });

describe("when a domain is checked", () => {
  const isDue = (domain: string, phase: string, secondsAgo: number, engine = new SnipeEngine({ registrarConfig: null }), expiry_date: string | null = null): Promise<boolean> =>
    (engine as any).isDue({ domain, phase, expiry_date, last_checked: new Date(Date.now() - secondsAgo * 1000).toISOString().slice(0, 19).replace("T", " ") });

  test("domains with an expiry date keep the normal intervals, and do not skip every second round", async () => {
    dnsSays("NXDOMAIN");
    expect(await isDue("a.com", "hourly", 1200, undefined, "2099-01-01")).toBe(false);
    expect(await isDue("a.com", "hourly", 3600, undefined, "2099-01-01")).toBe(true);
    expect(await isDue("a.com", "frequent", 120)).toBe(false);
    expect(await isDue("a.com", "frequent", 299)).toBe(true);
    expect(await isDue("a.com", "aggressive", 28)).toBe(true);
    expect(await Bun.file(join(bin, "calls")).text()).toBe("");
  });

  test("without an expiry date: DNS every minute, and a lookup every 5 minutes once it is missing there", async () => {
    const calls = async () => (await Bun.file(join(bin, "calls")).text()).split("\n").filter((l) => l.includes("a.at.")).length;
    const engine = new SnipeEngine({ registrarConfig: null });
    expect(await isDue("a.at", "hourly", 400, engine)).toBe(false);
    expect(await isDue("a.at", "hourly", 430, engine)).toBe(false);
    expect(await calls()).toBe(1); // the second round came too early for DNS
    dnsSays("NXDOMAIN");
    expect(await isDue("a.at", "hourly", 120)).toBe(false);
    expect(await isDue("a.at", "hourly", 299)).toBe(true);
    dnsSays("SERVFAIL");
    expect(await isDue("a.at", "hourly", 299)).toBe(true);
  });

  test(".de and .md: whois every minute, but only if the domain is gone from the registry's DNS", async () => {
    for (const domain of ["a.de", "a.md"]) {
      expect(await isDue(domain, "hourly", 58)).toBe(false);
      dnsSays("NXDOMAIN");
      expect(await isDue(domain, "hourly", 58)).toBe(true);
      expect(await isDue(domain, "hourly", 28)).toBe(false);
      dnsSays("SERVFAIL"); // no answer: ask whois rather than miss it
      expect(await isDue(domain, "hourly", 58)).toBe(true);
      dnsSays("NOERROR");
      expect(await isDue(domain, "hourly", 3600)).toBe(true);
      expect(await isDue(domain, "frequent", 58)).toBe(true); // expired: every minute in any case
    }
  });

  test("goes back to the normal intervals when whois says that we ask too often", async () => {
    const engine = new SnipeEngine({ registrarConfig: null });
    (engine as any).refusedUntil.set("de", Date.now() + 1000);
    dnsSays("NXDOMAIN");
    expect(await isDue("a.de", "hourly", 58, engine)).toBe(false);
    expect(await isDue("a.de", "frequent", 299, engine)).toBe(true);
    expect(await isDue("a.md", "hourly", 58, engine)).toBe(true);
  });
});

test("asks the registry's own DNS server, with full names", async () => {
  expect(await isInRegistryDns("example.md")).toBe(true);
  expect((await Bun.file(join(bin, "calls")).text())).toContain("@ns.registry.test. +norecurse +time=3 +tries=1 example.md. NS");
});

test("reads the .md and .de formats", () => {
  const md = "Domain  name:   point.md\nDomain state:   OK Delegated\nRegistrar:      HOST.MD\n\nRegistered on:  2006-02-20\nExpires on:     2099-02-20\n\nNameServer:     ns1.example.com\n";
  expect(parseWhoisResponse("point.md", md)).toMatchObject({
    available: false, expired: false, expiryDate: "2099-02-20", createdDate: "2006-02-20", registrar: "HOST.MD", nameServers: ["ns1.example.com"],
  });
  expect(parseWhoisResponse("point.md", md.replace("2099", "2020")).expired).toBe(true);
  expect(parseWhoisResponse("a.it", "Domain: a.it\nStatus: ok\nExpire Date:       2099-04-21\n").expiryDate).toBe("2099-04-21");
  expect(parseWhoisResponse("a.de", "Domain: a.de\nStatus: redemptionPeriod\n")).toMatchObject({ available: false, expired: true });
});
