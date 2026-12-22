import { useEffect, useRef, useState } from "react";
import { loadScanList, updateScanList } from "./core/db.js";
import type { DomainEntry } from "./core/types.js";

/** On the way to a result. Until it is there, the last result stays saved. */
const UNFINISHED: DomainEntry["status"][] = ["checking", "registering"];

export function getScanListChanges(before: DomainEntry[], after: DomainEntry[]): { changed: DomainEntry[]; removed: string[] } {
  const known = new Map(before.map((d) => [d.domain, d]));
  const changed = after.filter((d) => known.get(d.domain) !== d && (!known.has(d.domain) || !UNFINISHED.includes(d.status)));
  const kept = new Set(after.map((d) => d.domain));
  return { changed, removed: before.filter((d) => !kept.has(d.domain)).map((d) => d.domain) };
}

/** The scanned domains. They stay in the database until they are removed from the list. */
export function useScanList(onError: (message: string) => void) {
  const loadError = useRef<unknown>(null);
  const [domains, setDomains] = useState<DomainEntry[]>(() => {
    try { return loadScanList(); } catch (err: unknown) { loadError.current = err; return []; }
  });
  const saved = useRef(domains);

  useEffect(() => {
    const report = (what: string, err: unknown) => onError(`The list could not be ${what}: ${err instanceof Error ? err.message : "unknown error"}`);
    if (loadError.current) { report("loaded", loadError.current); loadError.current = null; }
    // Only what changed here, because a second dashboard may use the same list
    const { changed, removed } = getScanListChanges(saved.current, domains);
    saved.current = domains;
    try { updateScanList(changed, removed); } catch (err: unknown) { report("saved", err); }
  }, [domains]);

  return [domains, setDomains] as const;
}
