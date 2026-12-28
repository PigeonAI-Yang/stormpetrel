import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  desktopServerBinaryName,
  executableExtension,
  sidecarFileName
} from "../scripts/build-desktop-server";

const root = path.resolve(import.meta.dirname, "..");

function readProjectFile(file: string): string {
  return readFileSync(path.join(root, file), "utf8");
}

describe("desktop sidecar build helpers", () => {
  test("uses the Tauri target-triple sidecar filename contract", () => {
    expect(desktopServerBinaryName).toBe("stormpetrel-server");
    expect(executableExtension("win32")).toBe(".exe");
    expect(executableExtension("linux")).toBe("");
    expect(sidecarFileName("x86_64-pc-windows-msvc", "win32")).toBe(
      "stormpetrel-server-x86_64-pc-windows-msvc.exe"
    );
    expect(sidecarFileName("x86_64-unknown-linux-gnu", "linux")).toBe(
      "stormpetrel-server-x86_64-unknown-linux-gnu"
    );
  });
});

describe("Tauri desktop tray shell configuration", () => {
  const config = JSON.parse(readProjectFile("src-tauri/tauri.conf.json")) as {
    build: {
      beforeDevCommand: string;
      devUrl: string;
      beforeBuildCommand: string;
      frontendDist: string;
    };
    app: {
      windows: { label: string; title: string; visible: boolean }[];
    };
    bundle: {
      icon: string[];
      resources: Record<string, string>;
      externalBin: string[];
      windows: {
        nsis: { installMode: string; installerHooks: string };
        wix: { fragmentPaths: string[] };
      };
    };
  };

  test("loads only loopback control-plane and Vite URLs", () => {
    expect(config.build.devUrl).toBe("http://127.0.0.1:5173");
    expect(config.build.frontendDist).toBe("http://127.0.0.1:8787");
  });

  test("builds the web assets and host sidecar before desktop dev or bundle commands", () => {
    expect(config.build.beforeDevCommand).toContain("bun run build");
    expect(config.build.beforeDevCommand).toContain("bun run desktop:server");
    expect(config.build.beforeBuildCommand).toContain("bun run build");
    expect(config.build.beforeBuildCommand).toContain("bun run desktop:server");
  });

  test("declares the deterministic main window and tray-capable bundle assets", () => {
    expect(config.app.windows).toHaveLength(1);
    expect(config.app.windows[0]).toMatchObject({
      label: "main",
      title: "Stormpetrel 暴风海燕",
      visible: true
    });
    expect(config.bundle.externalBin).toEqual(["binaries/stormpetrel-server"]);
    expect(config.bundle.resources).toEqual({ "../dist/web/": "web/" });
    for (const icon of config.bundle.icon) {
      expect(existsSync(path.join(root, "src-tauri", icon))).toBe(true);
    }
  });


  test("requests one elevated install and installs the Windows service from both installer families", () => {
    expect(config.bundle.windows.nsis).toEqual({
      installMode: "perMachine",
      installerHooks: "windows/hooks.nsh"
    });
    expect(config.bundle.windows.wix.fragmentPaths).toEqual(["windows/service-install.wxs"]);

    const nsisHook = readProjectFile("src-tauri/windows/hooks.nsh");
    expect(nsisHook).toContain("NSIS_HOOK_POSTINSTALL");
    expect(nsisHook).toContain('stormpetrel-server.exe" service install');
    expect(nsisHook).toContain("Abort");
    expect(nsisHook).toContain("NSIS_HOOK_PREUNINSTALL");
    expect(nsisHook).toContain('stormpetrel-server.exe" service uninstall');

    const wixFragment = readProjectFile("src-tauri/windows/service-install.wxs");
    expect(wixFragment).toContain('FileKey="Bin_stormpetrel_server.exe"');
    expect(wixFragment).toContain('ExeCommand="service install"');
    expect(wixFragment).toContain('Execute="deferred"');
    expect(wixFragment).toContain('Impersonate="no"');
    expect(wixFragment).toContain('Return="check"');
    expect(wixFragment).toContain('ExeCommand="service uninstall"');
  });

  test("builds the desktop control-plane sidecar with Cargo instead of the Bun runtime", () => {
    const buildScript = readProjectFile("scripts/build-desktop-server.ts");

    expect(buildScript).toContain('"cargo"');
    expect(buildScript).toContain('"--release"');
    expect(buildScript).toContain('path.join(root, "src-tauri", "server", "Cargo.toml")');
    expect(buildScript).not.toContain('"--compile"');
    expect(buildScript).not.toContain("bun build");
  });

  test("keeps Rust crate versions pinned and enables the tray icon feature", () => {
    const cargoToml = readProjectFile("src-tauri/Cargo.toml");

    expect(cargoToml).toContain('tauri = { version = "=2.13.1", features = ["tray-icon"] }');
    expect(cargoToml).toContain('tauri-plugin-shell = "=2.6.0"');
    expect(cargoToml).toContain('tauri-plugin-single-instance = "=2.5.5"');
    expect(cargoToml).toContain('tauri-build = { version = "=2.8.1"');
  });

  test("implements close-to-tray, tray menu actions, single-instance restore, and managed-server cleanup", () => {
    const source = readProjectFile("src-tauri/src/main.rs");

    for (const required of [
      "TrayIconBuilder::with_id",
      "show_menu_on_left_click(false)",
      "WindowEvent::CloseRequested",
      "api.prevent_close()",
      "window.destroy()",
      "recreate_main_window",
      "WebviewWindowBuilder::from_config",
      "api.prevent_exit()",
      "tauri_plugin_single_instance::init",
      "spawn_bundled_server",
      "STORMPETREL_LAYER_MODE",
      "managed-sidecar",
      "x-stormpetrel-token",
      "layer_a_exit_plan",
      "/api/desktop/ping",
      "read_to_end",
      "kill_on_drop(true)",
      "stop_managed_server",
      "reconcile_windows_autostart",
      "configured_windows_autostart_enabled",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      "RunEvent::ExitRequested",
      "\"打开面板\"",
      "\"隐藏到托盘\"",
      "\"退出 Stormpetrel\""
    ]) {
      expect(source).toContain(required);
    }
    expect(source.match(/reconcile_windows_autostart\(\);/g)?.length).toBeGreaterThanOrEqual(2);
    expect(source).not.toContain("spawn_source_server");
    expect(source).not.toContain("bun.exe");
  });

  test("does not expose shell execution to frontend JavaScript capabilities", () => {
    const capabilities = JSON.parse(readProjectFile("src-tauri/capabilities/default.json")) as {
      permissions: unknown[];
    };

    expect(capabilities.permissions).toEqual(["core:default"]);
  });
});
