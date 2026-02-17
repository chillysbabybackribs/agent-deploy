// Phase-1 test utility: deterministic trigger that emits exactly one event per run.
// Used for e2e runtime verification. Not for production use.

import type { TriggerModule } from "../types";

export const manualFireTrigger: TriggerModule = {
  type: "manual_fire",
  requiredCapabilities: [],
  requiredCredentials: [],
  run: async (_config, _context) => {
    return {
      events: [
        {
          id: `manual-${Date.now()}`,
          data: {},
          timestamp: new Date(),
          provider: "internal",
          externalId: "manual-1",
        },
      ],
    };
  },
};
