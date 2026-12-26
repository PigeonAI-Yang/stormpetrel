import type { ProxiesResponse, ProxyEntry } from "../../shared/control-plane";
import { formatLatency } from "../format";
import type { QueryResult } from "../hooks";

export type DelayMeasurement =
  | { readonly status: "success"; readonly delay: number }
  | { readonly status: "error"; readonly error: string };

interface ProxyGroupsProps {
  readonly state: QueryResult<ProxiesResponse>;
  readonly delayMeasurements: Readonly<Record<string, DelayMeasurement>>;
  readonly pendingDelayNames: ReadonlySet<string>;
  readonly pendingSelection: string | null;
  readonly onSelect: (groupName: string, proxyName: string) => void;
  readonly onTestDelay: (proxyName: string) => void;
}

function isGroup(entry: ProxyEntry): boolean {
  return entry.all !== undefined && entry.all.length > 0;
}

function measuredDelay(
  name: string,
  proxy: ProxyEntry | undefined,
  measurements: Readonly<Record<string, DelayMeasurement>>,
  pending: ReadonlySet<string>
): string {
  if (pending.has(name)) {
    return "testing";
  }
  const measurement = measurements[name];
  if (measurement?.status === "success") {
    return `${measurement.delay} ms`;
  }
  if (measurement?.status === "error") {
    return "failed";
  }
  return formatLatency(proxy?.history);
}

export function ProxyGroups({
  state,
  delayMeasurements,
  pendingDelayNames,
  pendingSelection,
  onSelect,
  onTestDelay
}: ProxyGroupsProps) {
  const proxies = state.data?.proxies ?? [];
  const visible = proxies.filter((proxy) => proxy.hidden !== true);
  const byName = new Map(visible.map((proxy) => [proxy.name, proxy]));
  const groups = visible.filter(isGroup);

  if (state.status === "loading" && state.data === null) {
    return (
      <section className="panel-section" aria-label="Proxy groups">
        <div className="panel-heading"><h2>Proxy groups</h2></div>
        <div className="table-skeleton" />
      </section>
    );
  }

  if (groups.length === 0) {
    return (
      <section className="panel-section" aria-label="Proxy groups">
        <div className="panel-heading"><h2>Proxy groups</h2></div>
        <div className="empty-inline">No proxy groups were returned by the controller.</div>
        {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      </section>
    );
  }

  return (
    <section className="panel-section" aria-label="Proxy groups">
      <div className="panel-heading">
        <div>
          <p className="section-kicker">Routing</p>
          <h2>Proxy groups</h2>
        </div>
        <span className="count-pill">{groups.length} groups</span>
      </div>
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      <div className="proxy-groups">
        {groups.map((group) => {
          const members = group.all ?? [];
          const selectable = group.type === "Selector";
          return (
            <article className="proxy-group" key={group.name}>
              <header>
                <div>
                  <h3>{group.name}</h3>
                  <p>{group.type} · {members.length} nodes</p>
                </div>
                <span className={group.alive ? "state-pill state-ok" : "state-pill state-bad"}>{group.alive ? "alive" : "down"}</span>
              </header>
              <div className="node-list">
                {members.map((memberName) => {
                  const member = byName.get(memberName);
                  const selected = group.now === memberName;
                  const selectionKey = `${group.name}\u0000${memberName}`;
                  const pending = pendingSelection === selectionKey;
                  return (
                    <div className={selected ? "node-row node-row-selected" : "node-row"} key={memberName}>
                      <button
                        type="button"
                        className="node-select"
                        disabled={!selectable || pending}
                        onClick={() => onSelect(group.name, memberName)}
                        title={selectable ? `Select ${memberName}` : `${group.type} selects nodes automatically`}
                      >
                        <span className="node-name">{memberName}</span>
                        <span className="node-meta">
                          {pending ? "selecting" : measuredDelay(memberName, member, delayMeasurements, pendingDelayNames)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="node-test"
                        disabled={pendingDelayNames.has(memberName)}
                        onClick={() => onTestDelay(memberName)}
                      >
                        Test
                      </button>
                    </div>
                  );
                })}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
