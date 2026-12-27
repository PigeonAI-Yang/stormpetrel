import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ControllerSettings } from "../../shared/control-plane";
import type { PilotRuntimeSettings, UpdatePilotRuntimeSettingsRequest } from "../../shared/pilot";
import { normalizeControllerSettings } from "../api";

interface SettingsPanelProps {
  readonly initialSettings: ControllerSettings;
  readonly runtimeSettings: PilotRuntimeSettings | null;
  readonly onSave: (settings: ControllerSettings) => void;
  readonly onSaveRuntime: (settings: UpdatePilotRuntimeSettingsRequest) => void;
  readonly onClose: () => void;
}

export function SettingsPanel({ initialSettings, runtimeSettings, onSave, onSaveRuntime, onClose }: SettingsPanelProps) {
  const [baseUrl, setBaseUrl] = useState(initialSettings.baseUrl);
  const [secret, setSecret] = useState(initialSettings.secret ?? "");
  const [managedMode, setManagedMode] = useState(runtimeSettings?.managedMode ?? false);
  const [windowsAutostart, setWindowsAutostart] = useState(runtimeSettings?.windowsAutostart ?? false);
  const [systemProxy, setSystemProxy] = useState(runtimeSettings?.systemProxy ?? false);
  const runtimeInitialized = useRef(runtimeSettings !== null);

  useEffect(() => {
    if (runtimeInitialized.current || runtimeSettings === null) {
      return;
    }
    runtimeInitialized.current = true;
    setManagedMode(runtimeSettings.managedMode);
    setWindowsAutostart(runtimeSettings.windowsAutostart);
    setSystemProxy(runtimeSettings.systemProxy);
  }, [runtimeSettings]);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const input: ControllerSettings = { baseUrl };
    if (secret !== "") {
      input.secret = secret;
    }
    onSave(normalizeControllerSettings(input));

    const runtimeInput: UpdatePilotRuntimeSettingsRequest = {};
    if (managedMode !== (runtimeSettings?.managedMode ?? false)) {
      runtimeInput.managedMode = managedMode;
    }
    if (windowsAutostart !== (runtimeSettings?.windowsAutostart ?? false)) {
      runtimeInput.windowsAutostart = windowsAutostart;
    }
    if (systemProxy !== (runtimeSettings?.systemProxy ?? false)) {
      runtimeInput.systemProxy = systemProxy;
    }
    if (Object.values(runtimeInput).some((value) => value !== undefined)) {
      onSaveRuntime(runtimeInput);
    }
  }

  return (
    <section className="settings-panel" aria-labelledby="controller-settings-title">
      <div>
        <p className="section-kicker">运行方式</p>
        <h2 id="controller-settings-title">内核与控制器设置</h2>
        <p className="settings-copy">
          托管内核模式使用 Stormpetrel 独立 runtime 目录、独立控制器和独立混合端口。Windows 开机自启和系统代理默认关闭，只有你明确打开后才会写入系统设置。
        </p>
      </div>
      <form className="settings-form" onSubmit={submit}>
        <label>
          外部控制器地址
          <input
            required
            type="url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="http://127.0.0.1:9090"
            spellCheck={false}
          />
        </label>
        <label>
          密钥
          <input
            type="password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            placeholder="没有可留空"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="switch-label settings-switch">
          <input type="checkbox" checked={managedMode} onChange={(event) => setManagedMode(event.target.checked)} />
          使用 Stormpetrel 托管内核
        </label>
        <label className="switch-label settings-switch">
          <input type="checkbox" checked={windowsAutostart} onChange={(event) => setWindowsAutostart(event.target.checked)} />
          Windows 开机自启（默认关闭）
        </label>
        <label className="switch-label settings-switch">
          <input type="checkbox" checked={systemProxy} onChange={(event) => setSystemProxy(event.target.checked)} />
          启用 Windows 系统代理（默认关闭）
        </label>
        <div className="settings-actions">
          <button type="submit" className="button-primary">保存</button>
          <button type="button" className="button-secondary" onClick={onClose}>取消</button>
        </div>
      </form>
    </section>
  );
}
