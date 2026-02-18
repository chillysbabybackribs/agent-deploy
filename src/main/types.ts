export interface Tab {
  id: string;
  title: string;
  url: string;
  browserView: Electron.BrowserView;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ToolCallEvent {
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResultEvent {
  toolName: string;
  result: string;
  isError: boolean;
}
