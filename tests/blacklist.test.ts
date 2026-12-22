import { test, expect, describe, beforeAll, beforeEach, afterAll } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkBlacklists, describeBlacklists } from "../src/core/features/blacklist-check.js";

describe("checkBlacklists", () => {
  const path = process.env.PATH;
  const bin = mkdtempSync(join(tmpdir(), "domain-sniper-dig-"));

  /** Answers by zone: addresses, "" (does not exist), or "FAIL". "direct" is the list's own nameserver. */
  const answers = (byZone: Record<string, { shared?: string; direct?: string }>) => {
    const reply = (answer = "") => answer === "FAIL" ? "echo ';; ->>HEADER<<- opcode: QUERY, status: SERVFAIL, id: 1'"
      : `echo ';; ->>HEADER<<- opcode: QUERY, status: ${answer ? "NOERROR" : "NXDOMAIN"}, id: 1'${answer ? `; printf 'name.\\t60\\tIN\\tA\\t${answer}\\n'` : ""}`;
    const cases = Object.entries(byZone).map(([zone, a]) => `*"@ns."*"${zone}"*) ${reply(a.direct)};;\n*"${zone} NS"*) echo ns.${zone}.;;\n*"${zone} A"*) ${reply(a.shared)};;`);
    writeFileSync(join(bin, "dig"), `#!/bin/sh\ncase "$*" in\n${cases.join("\n")}\n*) ${reply()};;\nesac\n`);
    chmodSync(join(bin, "dig"), 0o755);
  };

  beforeAll(() => { process.env.PATH = `${bin}:${path}`; });
  beforeEach(() => answers({}));
  afterAll(() => { process.env.PATH = path; });

  test("clean when no list knows the domain", async () => {
    const result = await checkBlacklists("example.com");
    expect(result).toMatchObject({ listed: false, cleanCount: 3, listedCount: 0 });
    expect(describeBlacklists(result)).toBe("clean (3/3)");
  });

  test("a refusal is not a listing: asks the list directly", async () => {
    answers({
      "dbl.spamhaus.org": { shared: "127.255.255.254", direct: "" },
      "multi.uribl.com": { shared: "127.0.0.1", direct: "127.0.0.2" },
    });
    const result = await checkBlacklists("example.com");
    expect(result).toMatchObject({ listed: true, cleanCount: 2, listedCount: 1 });
    expect(describeBlacklists(result)).toBe("BLACKLISTED: URIBL");
  });

  test("lists that do not answer are neither clean nor listed", async () => {
    answers({
      "dbl.spamhaus.org": { shared: "127.255.255.254", direct: "127.255.255.255" },
      "multi.surbl.org": { shared: "FAIL" },
    });
    const some = await checkBlacklists("example.com");
    expect(some).toMatchObject({ listed: false, cleanCount: 1 });
    expect(describeBlacklists(some)).toBe("clean (1/3), could not check Spamhaus DBL, SURBL");

    answers({ "dbl.spamhaus.org": { shared: "FAIL" }, "multi.surbl.org": { shared: "FAIL" }, "multi.uribl.com": { shared: "FAIL" } });
    expect(describeBlacklists(await checkBlacklists("example.com"))).toBe("could not check Spamhaus DBL, SURBL, URIBL");
  });

  test("tells listings from other answers", async () => {
    answers({ "dbl.spamhaus.org": { shared: "127.0.1.2" }, "multi.surbl.org": { shared: "127.0.0.64" }, "multi.uribl.com": { shared: "127.0.0.4" } });
    expect((await checkBlacklists("example.com")).lists.map((l) => l.listed)).toEqual([true, true, false]); // URIBL 4: bulk mail
  });
});
