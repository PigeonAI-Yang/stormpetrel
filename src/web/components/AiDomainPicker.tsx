import { useState } from "react";
import { aiDomainPresets, isPresetSelected, togglePresetDomains } from "../workflow-targets";

interface AiDomainPickerProps {
  readonly domains: readonly string[];
  readonly busy: boolean;
  readonly onChange: (domains: readonly string[]) => void;
}

const presetDomainSet: ReadonlySet<string> = new Set(aiDomainPresets.flatMap((preset) => preset.domains));

function validDomain(input: string): boolean {
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(input);
}

export function AiDomainPicker({ domains, busy, onChange }: AiDomainPickerProps) {
  const [customDomain, setCustomDomain] = useState("");
  const customDomains = domains.filter((domain) => !presetDomainSet.has(domain));
  const normalizedCustom = customDomain.trim().toLowerCase();

  function replaceDomain(domain: string, include: boolean): void {
    if (include) {
      onChange([...new Set([...domains, domain])]);
    } else {
      onChange(domains.filter((entry) => entry !== domain));
    }
  }

  function addCustomDomain(): void {
    if (!validDomain(normalizedCustom) || domains.includes(normalizedCustom)) {
      return;
    }
    replaceDomain(normalizedCustom, true);
    setCustomDomain("");
  }

  return (
    <div className="domain-picker">
      <span className="field-label">锁定服务</span>
      <div className="preset-grid">
        {aiDomainPresets.map((preset) => (
          <label className="check-card" key={preset.id}>
            <input
              type="checkbox"
              checked={isPresetSelected(preset, domains)}
              disabled={busy}
              onChange={(event) => onChange(togglePresetDomains(preset, domains, event.target.checked))}
            />
            <span>
              <strong>{preset.label}</strong>
              <small>{preset.domains.join("、")}</small>
            </span>
          </label>
        ))}
      </div>

      <div className="custom-domain-row">
        <input
          value={customDomain}
          disabled={busy}
          placeholder="自定义域名，例如 example.com"
          onChange={(event) => setCustomDomain(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addCustomDomain();
            }
          }}
        />
        <button
          type="button"
          className="button-secondary"
          disabled={busy || !validDomain(normalizedCustom) || domains.includes(normalizedCustom)}
          onClick={addCustomDomain}
        >
          添加域名
        </button>
      </div>
      {normalizedCustom !== "" && !validDomain(normalizedCustom) ? (
        <p className="workflow-hint">请输入标准域名，不要包含协议、路径或端口。</p>
      ) : null}

      <div className="domain-chip-list" aria-label="自定义锁定域名">
        {customDomains.length === 0 ? <span className="workflow-hint">暂无自定义域名</span> : null}
        {customDomains.map((domain) => (
          <button
            type="button"
            className="domain-chip"
            key={domain}
            disabled={busy}
            title="点击移除这个自定义域名"
            onClick={() => replaceDomain(domain, false)}
          >
            {domain} ×
          </button>
        ))}
      </div>
    </div>
  );
}
