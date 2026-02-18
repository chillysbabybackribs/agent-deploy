export {};

declare global {
  interface Window {
    runtime: {
      navigate: (url: string) => Promise<void>;
      getCurrentUrl: () => Promise<string>;
      goBack: () => Promise<void>;
      goForward: () => Promise<void>;
      reload: () => Promise<void>;
      createTab: (url?: string) => Promise<void>;
      closeTab: (tabId: string) => Promise<void>;
      activateTab: (tabId: string) => Promise<void>;
      getTabs: () => Promise<Array<{ id: string; title: string; url: string; active: boolean }>>;
      minimizeWindow: () => Promise<void>;
      maximizeWindow: () => Promise<void>;
      closeWindow: () => Promise<void>;
      setActivePanelTab: (tab: string) => Promise<{ tab: string }>;
      getActivePanelTab: () => Promise<{ tab: string }>;
      chatHasApiKey: () => Promise<boolean>;
      chatSetApiKey: (key: string) => Promise<{ ok: boolean }>;
      chatGetModels: () => Promise<Array<{ id: string; label: string; shortLabel: string }>>;
      chatGetSelectedModel: () => Promise<{ id: string; label: string; shortLabel: string } | null>;
      chatSetModel: (modelId: string) => Promise<{ ok: boolean; model: { id: string; label: string; shortLabel: string } }>;
      chatGetHistory: () => Promise<Array<{ role: "user" | "assistant"; content: string }>>;
      chatNew: () => Promise<{ ok: boolean }>;
      chatGetUsage: () => Promise<{ totals: { requests: number; inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number; totalTokens: number; costUsd: number } }>;
      chatResetUsage: () => Promise<{ ok: boolean; usage: { totals: { requests: number; inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number; totalTokens: number; costUsd: number } } }>;
      chatSend: (text: string) => Promise<{ ok: boolean; text?: string; error?: string }>;
      onToolCall: (cb: (event: { toolName: string; args: Record<string, unknown> }) => void) => void;
      onToolResult: (cb: (event: { toolName: string; result: string; isError: boolean }) => void) => void;
      onThinking: (cb: (thinking: boolean) => void) => void;
      onUrlChanged: (cb: (url: string) => void) => void;
      onTitleChanged: (cb: (title: string) => void) => void;
      onTabsUpdated: (cb: (tabs: Array<{ id: string; title: string; url: string; active: boolean }>) => void) => void;
      onChatUsage: (cb: (usage: unknown) => void) => void;
      onPanelSwitchTab: (cb: (tab: string) => void) => void;
      onPanelTabChanged: (cb: (tab: string) => void) => void;
    };
  }
}
