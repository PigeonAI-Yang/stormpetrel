import { useState, type FormEvent } from "react";
import type { ControllerSettings } from "../../shared/control-plane";
import { normalizeControllerSettings } from "../api";

interface SettingsPanelProps {
  readonly initialSettings: ControllerSettings;
  readonly onSave: (settings: ControllerSettings) => void;
  readonly onClose: () => void;
}

export function SettingsPanel({ initialSettings, onSave, onClose }: SettingsPanelProps) {
  const [baseUrl, setBaseUrl] = useState(initialSettings.baseUrl);
  const [secret, setSecret] = useState(initialSettings.secret ?? "");

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const input: ControllerSettings = { baseUrl };
    if (secret !== "") {
      input.secret = secret;
    }
    onSave(normalizeControllerSettings(input));
  }

  return (
    <section className="settings-panel" aria-labelledby="controller-settings-title">
      <div>
        <p className="section-kicker">控制器目标</p>
        <h2 id="controller-settings-title">连接本机 mihomo 内核</h2>
        <p className="settings-copy">
          Clash Verge 通常把控制器开在本机 <code>http://127.0.0.1:9090</code>。 密钥只保存在这个浏览器里。
        </p>
      </div>
      <form className="settings-form" onSubmit={submit}>
        <label>
          控制器地址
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
        <div className="settings-actions">
          <button type="submit" className="button-primary">保存</button>
          <button type="button" className="button-secondary" onClick={onClose}>取消</button>
        </div>
      </form>
    </section>
  );
}
