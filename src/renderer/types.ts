// Type declarations for the runtime API exposed via preload.ts

interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

interface RuntimeAPI {
  togglePanel: () => Promise<boolean>;
  getPanelVisible: () => Promise<boolean>;
  navigate: (url: string) => Promise<void>;
  minimizeWindow: () => Promise<void>;
  maximizeWindow: () => Promise<void>;
  closeWindow: () => Promise<void>;
  getCurrentUrl: () => Promise<string>;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;
  reload: () => Promise<void>;
  createTab: (url?: string) => Promise<TabInfo>;
  closeTab: (tabId: string) => Promise<void>;
  activateTab: (tabId: string) => Promise<void>;
  getTabs: () => Promise<TabInfo[]>;
  onUrlChanged: (cb: (url: string) => void) => void;
  onTitleChanged: (cb: (title: string) => void) => void;
  onTabsUpdated: (cb: (tabs: TabInfo[]) => void) => void;

  // Chat
  chatHasApiKey: () => Promise<boolean>;
  chatSetApiKey: (key: string) => Promise<{ ok: boolean }>;
  chatGetHistory: () => Promise<ChatMessage[]>;
  chatClear: () => Promise<{ ok: boolean }>;
  chatAbort: () => Promise<{ ok: boolean }>;
  chatSend: (text: string) => Promise<{ ok: boolean }>;
  onChatChunk: (cb: (chunk: string) => void) => void;
  onChatDone: (cb: () => void) => void;
  onChatError: (cb: (error: string) => void) => void;
}

declare global {
  interface Window {
    runtime: RuntimeAPI;
  }
}

export {};
