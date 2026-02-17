export const CLOUD_ALLOWED = ["gmail_read", "gmail_write", "telegram_send"] as const;

export const LOCAL_ONLY = [
  "fs_write",
  "webhook_post",
  "filesystem_read",
  "filesystem_write",
  "shell_exec",
  "browser_control",
] as const;

export const CONTAINER_ONLY = [] as const;
