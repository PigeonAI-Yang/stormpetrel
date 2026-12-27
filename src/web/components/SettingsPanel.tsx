import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ControllerSettings } from "../../shared/control-plane";
import type { PilotRuntimeSettings, UpdatePilotRuntimeSettingsRequest } from "../../shared/pilot";
import { normalizeControllerSettings } from "../api";

interface SettingsPanelProps {
  readonly initialSettings: ControllerSettings;
  readonly runtimeSettings: PilotRuntimeSettings | null;
  readonly onSave: (settings: ControllerSettings) => void;
  readonly onSaveRuntime: (settings: UpdatePilotRuntimeSettingsRequest) => void;
}

interface SettingsToggleProps {
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}

function SettingsToggle({ label, description, checked, onChange }: SettingsToggleProps) {
  return (
    <label className="setting-row">
      <span className="setting-copy">
        <strong>{label}</strong>
        <small>{description}</small>
      </span>
      <input
        className="toggle-switch"
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

export function SettingsPanel({ initialSettings, runtimeSettings, onSave, onSaveRuntime }: SettingsPanelProps) {
  const [baseUrl, setBaseUrl] = useState(initialSettings.baseUrl);
  const [secret, setSecret] = useState(initialSettings.secret ?? "");
  const [managedMode, setManagedMode] = useState(runtimeSettings?.managedMode ?? false);
  const [windowsAutostart, setWindowsAutostart] = useState(runtimeSettings?.windowsAutostart ?? false);
  const [systemProxy, setSystemProxy] = useState(runtimeSettings?.systemProxy ?? false);
  const [saved, setSaved] = useState(false);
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
    setSaved(true);
  }

  return (
    <section className="panel-section settings-panel" aria-labelledby="settings-title">
      <div className="panel-heading">
        <div>
          <p className="section-kicker">运行方式</p>
          <h2 id="settings-title">内核与系统接管</h2>
          <p className="muted-line">所有系统级能力默认关闭；保存后才会按你的选择写入。</p>
        </div>
      </div>
      <form className="settings-form" onSubmit={submit}>
        <div className="settings-group">
          <h3>控制器连接</h3>
          <label className="field-row">
            <span>控制器地址</span>
            <input
              required
              type="url"
              value={baseUrl}
              onChange={(event) => {
                setBaseUrl(event.target.value);
                setSaved(false);
              }}
              placeholder="http://127.0.0.1:9090"
              spellCheck={false}
            />
            <small>仅在未开启托管内核时连接这个外部控制器。</small>
          </label>
          <label className="field-row">
            <span>控制器密钥</span>
            <input
              type="password"
              value={secret}
              onChange={(event) => {
                setSecret(event.target.value);
                setSaved(false);
              }}
              placeholder="没有可留空"
              autoComplete="off"
              spellCheck={false}
            />
            <small>密钥只保存在本机浏览器存储中，不会显示在预览 diff 中。</small>
          </label>
        </div>

        <div className="settings-group">
          <h3>内核与系统</h3>
          <SettingsToggle
            label="Stormpetrel 托管内核"
            description="使用独立 runtime 目录、控制器和混合端口，不接管 Clash Verge 文件。"
            checked={managedMode}
            onChange={(value) => {
              setManagedMode(value);
              setSaved(false);
            }}
          />
          <SettingsToggle
            label="Windows 开机自启"
            description="默认关闭；开启后才写入 Windows 自启动项。"
            checked={windowsAutostart}
            onChange={(value) => {
              setWindowsAutostart(value);
              setSaved(false);
            }}
          />
          <SettingsToggle
            label="接管 Windows 系统代理"
            description="默认关闭；开启后系统流量才会指向 Stormpetrel 混合端口。"
            checked={systemProxy}
            onChange={(value) => {
              setSystemProxy(value);
              setSaved(false);
            }}
          />
        </div>

        <div className="settings-footer">
          <span role="status">{saved ? "设置已保存" : "修改后请点击保存"}</span>
          <button type="submit" className="button-primary">保存设置</button>
        </div>
      </form>
    </section>
  );
}
