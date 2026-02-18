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
