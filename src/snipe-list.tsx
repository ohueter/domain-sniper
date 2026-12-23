import { theme } from "./core/theme.js";
import type { SnipeTarget } from "./core/features/snipe.js";
import { describeLastCheck, formatAgo, isActiveSnipe, isEngineOverdue } from "./core/features/snipe-report.js";

const STATUS: Record<string, [label: string, color: string]> = {
  registering: ["buying", theme.primary],
  dropping: ["dropping", theme.error],
  expiring: ["expired", theme.pending],
  watching: ["watching", theme.textSecondary],
  failed: ["not bought", theme.error],
  registered: ["bought", theme.primary],
};

const cell = (text: string, width: number) => (text.length >= width ? `${text.slice(0, width - 2)}… ` : text.padEnd(width));

interface SnipeListProps {
  snipes: SnipeTarget[];
  selected: SnipeTarget | null;
  onSelect: (domain: string) => void;
  logs: { id: number; time: string; msg: string; fg: string }[];
  width: number;
  height: number;
}

export function SnipeList({ snipes, selected, onSelect, logs, width, height }: SnipeListProps) {
  const domainWidth = Math.max(20, Math.min(44, width - 60));
  const rows = Math.max(3, height - 19);
  const index = selected ? snipes.indexOf(selected) : 0;
  const first = Math.max(0, Math.min(index - Math.floor(rows / 2), snipes.length - rows));
  const hidden = snipes.length - rows;

  return (
    <box flexGrow={1} flexDirection="column" paddingLeft={2} paddingRight={2} minHeight={0}>
      <box flexDirection="row" gap={2} paddingTop={1} flexShrink={0}>
        <box backgroundColor={theme.warning}><text content=" SNIPE LIST " fg={theme.background} /></box>
        <text content={`${snipes.filter(isActiveSnipe).length} active`} fg={theme.text} />
        {width >= 100 && <text content="The snipe engine watches these and buys them when they become free" fg={theme.textMuted} />}
      </box>
      <text content="" />
      {isEngineOverdue(snipes) && (
        <text content="⚠ The snipe engine does not seem to be running, so nothing is checked or bought. Start it: domsniper snipe run" fg={theme.warning} />
      )}

      {snipes.length === 0 ? (
        <text content="No domains yet. Press a to add one." fg={theme.textSecondary} />
      ) : (
        <box flexDirection="column" flexShrink={0}>
          <text content={`  ${cell("DOMAIN", domainWidth)}${cell("STATUS", 12)}${cell("CHECKED", 11)}${cell("EXPIRES", 15)}MAX PRICE`} fg={theme.textMuted} />
          {snipes.slice(first, first + rows).map((s) => {
            const [label, color] = STATUS[s.status] ?? [s.status, theme.textSecondary];
            const current = s === selected;
            return (
              <box key={s.domain} flexDirection="row" backgroundColor={current ? theme.backgroundPanel : undefined} onMouseDown={() => onSelect(s.domain)}>
                <text content={`${current ? "▸" : " "} ${cell(s.domain, domainWidth)}`} fg={current ? theme.primary : theme.text} />
                <text content={cell(label, 12)} fg={color} />
                <text content={cell(formatAgo(s.lastChecked), 11)} fg={theme.textSecondary} />
                <text content={cell(s.expiryDate?.slice(0, 10) ?? (s.lastChecked ? "not published" : "–"), 15)} fg={theme.textSecondary} />
                <text content={s.maxPrice?.toFixed(2) ?? "no limit"} fg={s.maxPrice ? theme.textSecondary : theme.warning} />
              </box>
            );
          })}
          {hidden > 0 && <text content={`  ${index + 1} of ${snipes.length}`} fg={theme.textDisabled} />}
        </box>
      )}

      {selected && (
        <box flexDirection="column" paddingTop={1} flexShrink={0}>
          <text content={`${selected.domain}: ${describeLastCheck(selected)}`} fg={theme.textSecondary} />
        </box>
      )}

      <box flexGrow={1} />
      <box flexDirection="column" flexShrink={0}>
        {logs.slice(-3).map((l) => <text key={l.id} content={`${l.time} ${l.msg}`} fg={l.fg} />)}
      </box>
    </box>
  );
}
