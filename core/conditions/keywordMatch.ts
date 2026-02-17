import type { ConditionModule } from "../types";

export const keywordMatchCondition: ConditionModule = {
  type: "keyword_match",
  evaluate: (config, event) => {
    const keyword = String(config.keyword ?? "").toLowerCase();
    const field = String(config.field ?? "subject");
    const value = String(event.data[field] ?? "").toLowerCase();
    return value.includes(keyword);
  },
};
