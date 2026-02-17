import { bridgeSmokeTemplate } from "./bridge-smoke";
import { gmailE2eLabelerTemplate } from "./gmail-e2e-labeler";
import { localFileWriterTemplate } from "./local-file-writer";
import { localWebhookPingerTemplate } from "./local-webhook-pinger";

export const CORE_AGENT_PACK_TEMPLATES = [
  bridgeSmokeTemplate,
  localFileWriterTemplate,
  gmailE2eLabelerTemplate,
  localWebhookPingerTemplate,
];
