import type { PilotRuntimeResponse } from "../../shared/pilot";
import { workspaceTabs, type WorkspaceTab } from "../navigation";
import type { ThemePreference } from "../theme";
import { LogoMark, NodesIcon, OverviewIcon, RoutingIcon, SettingsIcon } from "./Icons";
import { ThemeSwitcher } from "./ThemeSwitcher";

interface SidebarProps {
  readonly activeTab: WorkspaceTab;
  readonly controllerConnected: boolean | null;
  readonly runtime: PilotRuntimeResponse | null;
  readonly themePreference: ThemePreference;
  readonly onTabChange: (tab: WorkspaceTab) => void;
  readonly onThemeChange: (preference: ThemePreference) => void;
}

function tabIcon(tab: WorkspaceTab) {
  if (tab === "overview") {
    return <OverviewIcon />;
  }
  if (tab === "routing") {
    return <RoutingIcon />;
  }
  if (tab === "nodes") {
    return <NodesIcon />;
  }
  return <SettingsIcon />;
}

function runtimeStatus(controllerConnected: boolean | null, runtime: PilotRuntimeResponse | null): {
  readonly label: string;
  readonly className: string;
} {
  if (runtime?.supervisor.running === true || runtime?.supervisor.health === "running") {
    return { label: "托管运行中", className: "sidebar-status-dot status-dot-ok" };
  }
  if (controllerConnected === true) {
    return { label: "控制器已连接", className: "sidebar-status-dot status-dot-ok" };
  }
  return { label: "待机离线", className: "sidebar-status-dot status-dot-idle" };
}

export function Sidebar({
  activeTab,
  controllerConnected,
  runtime,
  themePreference,
  onTabChange,
  onThemeChange
}: SidebarProps) {
  const status = runtimeStatus(controllerConnected, runtime);
  return (
    <aside className="sidebar" aria-label="Stormpetrel 主导航">
      <div className="sidebar-brand">
        <span className="brand-mark"><LogoMark size={23} /></span>
        <div className="brand-copy">
          <strong>Stormpetrel</strong>
          <span>桌面代理控制台</span>
        </div>
        <span className="version-tag">v0.1</span>
      </div>

      <nav className="sidebar-nav" aria-label="工作区">
        {workspaceTabs.map((tab) => (
          <button
            type="button"
            key={tab.id}
            className={tab.id === activeTab ? "nav-item nav-item-active" : "nav-item"}
            aria-current={tab.id === activeTab ? "page" : undefined}
            onClick={() => onTabChange(tab.id)}
          >
            {tabIcon(tab.id)}
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div className="sidebar-status" aria-label="运行状态">
          <span className={status.className} aria-hidden="true" />
          <span>{status.label}</span>
        </div>
        <ThemeSwitcher preference={themePreference} onChange={onThemeChange} />
      </div>
    </aside>
  );
}
