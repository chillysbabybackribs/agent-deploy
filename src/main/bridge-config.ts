import { app } from "electron";
import * as fs from "fs";
import * as path from "path";

export interface BridgeConfigFile {
  serverUrl: string;
  authToken: string;
  runtimeId?: string;
}

function getConfigPath(): string {
  return path.join(app.getPath("userData"), "bridge-config.json");
}

export function loadBridgeConfig(): BridgeConfigFile | null {
  try {
    const raw = fs.readFileSync(getConfigPath(), "utf8");
    return JSON.parse(raw) as BridgeConfigFile;
  } catch {
    return null;
  }
}

export function saveBridgeConfig(config: BridgeConfigFile): void {
  fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
  fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), "utf8");
}
