import type { ConnectionMetadata, ProxyHistory } from "../shared/control-plane";

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return "—";
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const;
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const digits = size >= 100 || unitIndex === 0 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[unitIndex]}`;
}

export function formatLatency(history: readonly ProxyHistory[] | undefined): string {
  const latest = history?.at(-1);
  return latest === undefined ? "—" : `${latest.delay} 毫秒`;
}

export function formatClock(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function formatDateTime(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

export function connectionDestination(metadata: ConnectionMetadata): string {
  const host = metadata.host ?? metadata.sniffHost ?? metadata.destinationIP ?? "未知";
  return metadata.destinationPort === undefined ? host : `${host}:${metadata.destinationPort}`;
}

export function connectionSource(metadata: ConnectionMetadata): string {
  const host = metadata.sourceIP ?? "本机";
  return metadata.sourcePort === undefined ? host : `${host}:${metadata.sourcePort}`;
}

export function connectionProcess(metadata: ConnectionMetadata): string {
  return metadata.process ?? metadata.processPath ?? "—";
}

export function compactChain(chains: readonly string[]): string {
  return chains.length === 0 ? "直连" : chains.join(" → ");
}
