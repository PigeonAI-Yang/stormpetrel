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
        <p className="section-kicker">Controller target</p>
        <h2 id="controller-settings-title">Connect to the local mihomo core</h2>
        <p className="settings-copy">
          Clash Verge usually exposes the controller at <code>http://127.0.0.1:9090</code>. The secret stays in this browser profile.
        </p>
      </div>
      <form className="settings-form" onSubmit={submit}>
        <label>
          Controller URL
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
          Secret
          <input
            type="password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            placeholder="optional"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="settings-actions">
          <button type="submit" className="button-primary">Save target</button>
          <button type="button" className="button-secondary" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </section>
  );
}
