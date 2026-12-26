import type { ConnectionsResponse } from "../../shared/control-plane";
import { compactChain, connectionDestination, connectionProcess, connectionSource, formatBytes, formatClock } from "../format";
import type { QueryResult } from "../hooks";

interface ConnectionsTableProps {
  readonly state: QueryResult<ConnectionsResponse>;
  readonly onCloseConnection: (id: string) => void;
  readonly onCloseAll: () => void;
}

export function ConnectionsTable({ state, onCloseConnection, onCloseAll }: ConnectionsTableProps) {
  const connections = state.data?.connections ?? [];

  return (
    <section className="panel-section" aria-label="Connections">
      <div className="panel-heading">
        <div>
          <p className="section-kicker">Traffic</p>
          <h2>Connections</h2>
        </div>
        <div className="heading-actions">
          <span className="count-pill">{connections.length} active</span>
          <button type="button" className="button-danger" disabled={connections.length === 0} onClick={onCloseAll}>
            Close all
          </button>
        </div>
      </div>
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      {connections.length === 0 ? (
        <div className="empty-inline">No active connections. New traffic will appear here without refreshing the page.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Destination</th>
                <th>Process</th>
                <th>Chain</th>
                <th>Rule</th>
                <th className="numeric">Up</th>
                <th className="numeric">Down</th>
                <th>Started</th>
                <th><span className="visually-hidden">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {connections.map((connection) => (
                <tr key={connection.id}>
                  <td>
                    <div className="primary-cell">{connectionDestination(connection.metadata)}</div>
                    <div className="secondary-cell">{connectionSource(connection.metadata)}</div>
                  </td>
                  <td>{connectionProcess(connection.metadata)}</td>
                  <td className="chain-cell">{compactChain(connection.chains)}</td>
                  <td>{connection.rule === "" ? "—" : `${connection.rule} ${connection.rulePayload}`}</td>
                  <td className="numeric">{formatBytes(connection.upload)}</td>
                  <td className="numeric">{formatBytes(connection.download)}</td>
                  <td>{formatClock(connection.start)}</td>
                  <td>
                    <button type="button" className="row-action" onClick={() => onCloseConnection(connection.id)}>Close</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
