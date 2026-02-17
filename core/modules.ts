import { registerTrigger, registerAction, registerCondition } from "./registry";
import { gmailNewTrigger } from "./triggers/gmailNew";
import { manualFireTrigger } from "./triggers/manualFire";
import { telegramNotifyAction } from "./actions/telegramNotify";
import { fsWriteAction } from "./actions/fsWrite";
import { webhookPostAction } from "./actions/webhookPost";
import { gmailApplyLabelAction } from "./actions/gmailApplyLabel";
import { keywordMatchCondition } from "./conditions/keywordMatch";

registerTrigger(gmailNewTrigger);
registerTrigger(manualFireTrigger);
registerAction(telegramNotifyAction);
registerAction(fsWriteAction);
registerAction(webhookPostAction);
registerAction(gmailApplyLabelAction);
registerCondition(keywordMatchCondition);
