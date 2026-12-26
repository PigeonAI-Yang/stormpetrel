import { useMemo, useState } from "react";
import type { RulesResponse } from "../../shared/control-plane";
import type { QueryResult } from "../hooks";

interface RulesTableProps {
  readonly state: QueryResult<RulesResponse>;
  readonly pendingRuleIndexes: ReadonlySet<number>;
  readonly onToggleRule: (index: number, disabled: boolean) => void;
}

const renderedRuleLimit = 250;

export function RulesTable({ state, pendingRuleIndexes, onToggleRule }: RulesTableProps) {
  const [filter, setFilter] = useState("");
  const rules = useMemo(() => {
    const allRules = state.data?.rules ?? [];
    const query = filter.trim().toLowerCase();
    if (query === "") {
      return allRules;
    }
    return allRules.filter((rule) => `${rule.type} ${rule.payload} ${rule.proxy}`.toLowerCase().includes(query));
  }, [filter, state.data]);
  const visibleRules = rules.slice(0, renderedRuleLimit);

  return (
    <section className="panel-section" aria-label="Rules">
      <div className="panel-heading">
        <div>
          <p className="section-kicker">Matching</p>
          <h2>Rules</h2>
        </div>
        <label className="filter-control">
          <span className="visually-hidden">Filter rules</span>
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter rules" spellCheck={false} />
        </label>
      </div>
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      {rules.length === 0 ? (
        <div className="empty-inline">No rules match this filter.</div>
      ) : (
        <>
          <div className="table-wrap table-wrap-rules">
            <table>
              <thead>
                <tr>
                  <th className="numeric">#</th>
                  <th>Type</th>
                  <th>Payload</th>
                  <th>Target</th>
                  <th className="numeric">Hits</th>
                  <th>Enabled</th>
                </tr>
              </thead>
              <tbody>
                {visibleRules.map((rule) => {
                  const disabled = rule.extra?.disabled === true;
                  return (
                    <tr key={rule.index} className={disabled ? "rule-disabled" : undefined}>
                      <td className="numeric">{rule.index}</td>
                      <td>{rule.type}</td>
                      <td className="payload-cell">{rule.payload || "—"}</td>
                      <td>{rule.proxy}</td>
                      <td className="numeric">{rule.extra?.hitCount ?? 0}</td>
                      <td>
                        <label className="switch-label">
                          <input
                            type="checkbox"
                            checked={!disabled}
                            disabled={pendingRuleIndexes.has(rule.index)}
                            onChange={(event) => onToggleRule(rule.index, !event.target.checked)}
                          />
                          <span>{disabled ? "off" : "on"}</span>
                        </label>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {rules.length > renderedRuleLimit ? (
            <p className="muted-line table-limit">Showing {renderedRuleLimit} of {rules.length} matching rules. Narrow the filter to edit a later rule.</p>
          ) : null}
        </>
      )}
    </section>
  );
}
