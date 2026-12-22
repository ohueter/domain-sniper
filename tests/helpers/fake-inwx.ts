/** In-memory stand-in for the INWX JSON-RPC API. Replaces global fetch; no network access. */

export interface FakeCall {
  url: string;
  method: string;
  params: Record<string, any>;
  cookie: string | null;
}

export interface FakeInwx {
  calls: FakeCall[];
  /** Override the answer for a method. */
  on: Record<string, (call: FakeCall) => unknown>;
  /** Forget all sessions, as if they had expired. */
  expireSessions: () => void;
  restore: () => void;
  count: (method: string) => number;
}

export function installFakeInwx(price = { regPrice: 10, regPriceWithVat: 11.9, premium: false }): FakeInwx {
  const originalFetch = globalThis.fetch;
  const sessions = new Set<string>();
  const calls: FakeCall[] = [];
  const ok = (resData?: unknown) => ({ code: 1000, msg: "Command completed successfully", resData });

  const defaults: FakeInwx["on"] = {
    "account.info": () => ok({ defaultRegistrant: 4711, defaultAdmin: 4712, defaultTech: 1, defaultBilling: 1, defaultNsset: 1 }),
    "nameserverset.info": () => ok({ id: 1, ns: ["ns.example.net", "ns2.example.net"] }),
    "account.unlock": () => ok(),
    "account.logout": () => ({ code: 1500, msg: "Command completed successfully; ending session" }),
    "domain.check": (c) => ok({ domain: [{ domain: c.params.domain[0], avail: 1, status: "free" }] }),
    "domain.getalldomainprices": () => ok({ domain: [{ currency: "EUR", period: "1Y", ...price }] }),
    "domain.create": () => ok({ roId: 99, price: price.regPrice, currency: "EUR" }),
  };

  const fake: FakeInwx = {
    calls,
    on: {},
    expireSessions: () => sessions.clear(),
    restore: () => { globalThis.fetch = originalFetch; },
    count: (method) => calls.filter((c) => c.method === method).length,
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("domrobot.com")) throw new Error(`Blocked in tests: ${url}`);
    const { method, params } = JSON.parse(String(init?.body));
    const cookie = new Headers(init?.headers).get("Cookie");
    const call = { url, method, params, cookie };
    calls.push(call);

    if (method === "account.login") {
      const id = `domrobot=session${calls.length}`;
      sessions.add(id);
      const body = fake.on[method]?.(call) ?? ok({ customerId: 1, tfa: "0" });
      return Response.json(body, { headers: { "Set-Cookie": `${id}; path=/; HttpOnly` } });
    }
    // What the real API answers without a session
    if (!cookie || !sessions.has(cookie)) return Response.json({ code: 2002, msg: "Command use error" });
    return Response.json((fake.on[method] ?? defaults[method])!(call));
  }) as typeof fetch;

  return fake;
}
