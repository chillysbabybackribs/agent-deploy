import { randomUUID } from "node:crypto";
import { config as loadEnv } from "dotenv";
import { getTemplateById, resolveTemplate } from "../core/templates";

loadEnv();

interface CreateAgentArgs {
  userId: string;
  templateId: string;
  runtimeType?: "local" | "cloud";
  vars?: Record<string, unknown>;
}

interface AgentCreatorDb {
  user: {
    findUnique: (args: { where: { id: string } }) => Promise<{ id: string } | null>;
    create: (args: {
      data: { id: string; email: string; name: string };
    }) => Promise<{ id: string }>;
  };
  agent: {
    create: (args: {
      data: {
        id: string;
        userId: string;
        name: string;
        runtimeType: "local" | "cloud";
        enabled: boolean;
        config: Record<string, unknown>;
      };
      select: { id: true };
    }) => Promise<{ id: string }>;
  };
}

function parseArgFrom(argv: string[], name: string): string | null {
  const prefix = `--${name}=`;
  const arg = argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function parseMaybeJson(value: string): unknown {
  const trimmed = value.trim();
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("\"") ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function parseVarsFromArgs(argv: string[]): Record<string, unknown> {
  const inlineVars = parseArgFrom(argv, "vars");
  let vars: Record<string, unknown> = {};
  if (inlineVars) {
    try {
      const parsed = JSON.parse(inlineVars);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("must be a JSON object");
      }
      vars = parsed as Record<string, unknown>;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid --vars JSON: ${message}`);
    }
  }

  const varPrefix = "--var=";
  for (const arg of argv.filter((v) => v.startsWith(varPrefix))) {
    const kv = arg.slice(varPrefix.length);
    const eq = kv.indexOf("=");
    if (eq <= 0 || eq === kv.length - 1) {
      throw new Error("Invalid --var format. Use --var=key=value");
    }
    const key = kv.slice(0, eq).trim();
    const value = kv.slice(eq + 1);
    if (!key) {
      throw new Error("Invalid --var format. Key cannot be empty");
    }
    vars[key] = parseMaybeJson(value);
  }

  return vars;
}

function parseArgs(argv = process.argv): CreateAgentArgs {
  const userId = parseArgFrom(argv, "user-id") || process.env.RUNTIME_DEV_USER_ID;
  const templateId = parseArgFrom(argv, "template");
  const runtimeTypeRaw = parseArgFrom(argv, "runtime-type");
  const vars = parseVarsFromArgs(argv);

  if (!userId) {
    throw new Error("Missing user id. Pass --user-id=<id> or set RUNTIME_DEV_USER_ID");
  }
  if (!templateId) {
    throw new Error("Missing template id. Pass --template=<id>");
  }
  if (runtimeTypeRaw && runtimeTypeRaw !== "local" && runtimeTypeRaw !== "cloud") {
    throw new Error("Invalid --runtime-type. Supported: local, cloud");
  }
  return {
    userId,
    templateId,
    runtimeType: (runtimeTypeRaw as "local" | "cloud" | null) ?? undefined,
    vars,
  };
}

function applyRuntimeType(config: Record<string, unknown>, runtimeType: "local" | "cloud") {
  return {
    ...config,
    runtimeType,
  };
}

export async function createAgentFromTemplate(
  args: CreateAgentArgs,
  db?: AgentCreatorDb
): Promise<{ agentId: string; templateId: string }> {
  const resolvedDb = db ?? (await getDefaultDb());
  const template = getTemplateById(args.templateId);
  if (!template) {
    throw new Error(`Unknown template '${args.templateId}'`);
  }
  const resolved = resolveTemplate(template, args.vars);
  const runtimeType = args.runtimeType ?? template.runtimeType;

  const user =
    (await resolvedDb.user.findUnique({ where: { id: args.userId } })) ||
    (await resolvedDb.user.create({
      data: {
        id: args.userId,
        email: `template-${args.userId}@local.test`,
        name: "Template Local User",
      },
    }));

  const created = await resolvedDb.agent.create({
    data: {
      id: randomUUID(),
      userId: user.id,
      name: template.name,
      runtimeType,
      enabled: true,
      config: applyRuntimeType(resolved.config, runtimeType),
    },
    select: { id: true },
  });

  return { agentId: created.id, templateId: template.id };
}

async function getDefaultDb(): Promise<AgentCreatorDb> {
  const { prisma } = await import("../lib/db");
  return prisma as unknown as AgentCreatorDb;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const template = getTemplateById(args.templateId);
  if (!template) {
    throw new Error(`Unknown template '${args.templateId}'`);
  }
  const resolved = resolveTemplate(template, args.vars);
  const runtimeType = args.runtimeType ?? template.runtimeType;
  const created = await createAgentFromTemplate(args);
  console.log(
    JSON.stringify({
      event: "agent_created",
      agentId: created.agentId,
      templateId: created.templateId,
      runtimeType,
      vars: resolved.vars,
      resolvedConfig: applyRuntimeType(resolved.config, runtimeType),
    })
  );
}

const isMain = typeof require !== "undefined" && require.main === module;

if (isMain) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        event: "agent_create_failed",
        error: err instanceof Error ? err.message : String(err),
      })
    );
    process.exit(1);
  });
}

export { parseArgs, applyRuntimeType, parseVarsFromArgs };
