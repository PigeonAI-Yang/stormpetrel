import { modeSchema, type HealthResponse, type Mode, type OverviewResponse } from "../../shared/control-plane";
import { formatBytes } from "../format";
import type { QueryResult } from "../hooks";

interface OverviewProps {
  readonly state: QueryResult<OverviewResponse>;
  readonly healthState: QueryResult<HealthResponse>;
  readonly pendingMode: boolean;
  readonly onModeChange: (mode: Mode) => void;
}

function controllerLabel(health: HealthResponse | null): string {
  if (health?.controller.connected === true) {
    return `mihomo ${health.controller.version}`;
  }
  if (health?.controller.connected === false) {
    return health.controller.error;
  }
  return "checking controller";
}

export function Overview({ state, healthState, pendingMode, onModeChange }: OverviewProps) {
  const overview = state.data;
  const health = healthState.data;
  const connected = health?.controller.connected === true;

  if (overview === null && state.status === "loading") {
    return (
      <section className="overview-grid" aria-label="Controller overview">
        {Array.from({ length: 4 }, (_, index) => <div className="metric-skeleton" key={index} />)}
      </section>
    );
  }

  if (overview === null) {
    return (
      <section className="empty-state">
        <div className="status-orb status-orb-error" aria-hidden="true" />
        <div>
          <h2>Controller is not answering</h2>
          <p>{state.error ?? controllerLabel(health)}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="overview-panel" aria-label="Controller overview">
      <div className="core-identity">
        <div className={`status-orb ${connected ? "status-orb-ok" : "status-orb-error"}`} aria-hidden="true" />
        <div>
          <p className="section-kicker">Core</p>
          <h1>{controllerLabel(health)}</h1>
          <p className="muted-line">
            {overview.meta ? "Meta build" : "mihomo build"} · {overview.allowLan ? "LAN exposed" : "local inbound"} · log {overview.logLevel}
          </p>
        </div>
      </div>

      <div className="overview-controls">
        <label className="mode-control">
          Mode
          <select
            value={overview.mode}
            disabled={pendingMode || !connected}
            onChange={(event) => {
              const parsed = modeSchema.safeParse(event.target.value);
              if (parsed.success) {
                onModeChange(parsed.data);
              }
            }}
          >
            <option value="rule">rule</option>
            <option value="global">global</option>
            <option value="direct">direct</option>
          </select>
        </label>
      </div>

      <dl className="metrics-row">
        <div>
          <dt>Active connections</dt>
          <dd>{overview.activeConnections}</dd>
        </div>
        <div>
          <dt>Uploaded</dt>
          <dd>{formatBytes(overview.uploadTotal)}</dd>
        </div>
        <div>
          <dt>Downloaded</dt>
          <dd>{formatBytes(overview.downloadTotal)}</dd>
        </div>
        <div>
          <dt>Core memory</dt>
          <dd>{formatBytes(overview.memory)}</dd>
        </div>
      </dl>
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
    </section>
  );
}
