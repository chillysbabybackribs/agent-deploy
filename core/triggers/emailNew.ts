import type { TriggerModule } from "../types";

export const emailNewTrigger: TriggerModule = {
  type: "email_new",
  requiredCapabilities: ["gmail_read"],
  run: async (_config, _context) => {
    // TODO: Replace with real Gmail API integration
    return {
      events: [
        {
          id: `email-${Date.now()}`,
          data: {
            subject: "Urgent: server alert",
            from: "alerts@example.com",
            snippet: "CPU usage exceeded 90%",
          },
          timestamp: new Date(),
        },
      ],
    };
  },
};
