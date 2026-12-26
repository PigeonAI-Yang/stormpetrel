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
    <section className="panel-section" aria-label="连接">
      <div className="panel-heading">
        <div>
          <p className="section-kicker">流量</p>
          <h2>连接</h2>
        </div>
        <div className="heading-actions">
          <span className="count-pill">{connections.length} 个活动连接</span>
          <button type="button" className="button-danger" disabled={connections.length === 0} onClick={onCloseAll}>
            全部关闭
          </button>
        </div>
      </div>
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      {connections.length === 0 ? (
        <div className="empty-inline">当前没有活动连接。产生新流量后会自动显示在这里。</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>目标</th>
                <th>进程</th>
                <th>链路</th>
                <th>规则</th>
                <th className="numeric">上传</th>
                <th className="numeric">下载</th>
                <th>开始时间</th>
                <th><span className="visually-hidden">操作</span></th>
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
                    <button type="button" className="row-action" onClick={() => onCloseConnection(connection.id)}>关闭</button>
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
