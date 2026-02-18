import * as fs from "fs";
import * as os from "node:os";
import * as path from "path";
import { exec as execCallback } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(execCallback);

const REPORT_CHAR_THRESHOLD = 2200;
const REPORT_TOOLCALL_THRESHOLD = 6;
const AUTO_ENTERPRISE_REPORTS_ENABLED = process.env.AUTO_ENTERPRISE_REPORTS === "1";
const DEFAULT_REPORT_RETENTION_DAYS = 30;
const DEFAULT_MAX_REPORT_BUNDLES = 120;
const MAX_REPORT_RETENTION_DAYS = (() => {
  const raw = Number(process.env.REPORT_RETENTION_DAYS ?? DEFAULT_REPORT_RETENTION_DAYS);
  if (!Number.isFinite(raw)) return DEFAULT_REPORT_RETENTION_DAYS;
  return Math.max(1, Math.min(Math.floor(raw), 365));
})();
const MAX_REPORT_BUNDLES = (() => {
  const raw = Number(process.env.MAX_REPORT_BUNDLES ?? DEFAULT_MAX_REPORT_BUNDLES);
  if (!Number.isFinite(raw)) return DEFAULT_MAX_REPORT_BUNDLES;
  return Math.max(10, Math.min(Math.floor(raw), 5000));
})();

export interface ReportArtifact {
  kind: string;
  path: string;
}

export interface ReportBundle {
  directory: string;
  artifacts: ReportArtifact[];
}

export interface ReportEvidenceItem {
  evidenceId: string;
  url: string;
  title: string;
  sourceType: string;
  searchQuery?: string;
}

export interface ReportTelemetry {
  toolCalls: number;
  toolFailures: number;
  toolsUsed: string[];
  modelCalls: number;
  modelLatencyMs: number;
  toolLatencyByName: Record<string, number>;
}

export interface ReportOrchestration {
  mode: string;
  complexity: number;
  policyPath: string;
  preferredTools: string[];
}

export interface ReportContextSnapshot {
  currentPage: { url: string; title: string } | null;
  tokenEstimate: number;
  repeatPatterns: Array<{ key: string; count: number; lastSeen: string }>;
  osContext: { platform: string; timeOfDay: string; timezone: string };
}

export interface ReportBuildInput {
  userText: string;
  finalResponse: string;
  intent: string;
  orchestration: ReportOrchestration;
  telemetry: ReportTelemetry;
  context: ReportContextSnapshot | null;
  evidence: ReportEvidenceItem[];
}

interface ReportServiceOptions {
  userDataDir: string;
  hasBinary: (name: string) => Promise<boolean>;
}

interface ReportQueueItem {
  input: ReportBuildInput;
  resolve: (bundle: ReportBundle | null) => void;
  reject: (error: Error) => void;
}

export class ReportService {
  private readonly userDataDir: string;
  private readonly hasBinary: (name: string) => Promise<boolean>;
  private readonly queue: ReportQueueItem[] = [];
  private queueRunning = false;

  constructor(options: ReportServiceOptions) {
    this.userDataDir = options.userDataDir;
    this.hasBinary = options.hasBinary;
    this.pruneReportBundles();
  }

  private getReportsDirPath(): string {
    return path.join(this.userDataDir, "reports");
  }

  pruneReportBundles(): void {
    try {
      const base = this.getReportsDirPath();
      if (!fs.existsSync(base)) return;
      const cutoffMs = Date.now() - MAX_REPORT_RETENTION_DAYS * 86_400_000;
      const bundles = fs
        .readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
          const fullPath = path.join(base, entry.name);
          const st = fs.statSync(fullPath);
          return { fullPath, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (let i = 0; i < bundles.length; i += 1) {
        const row = bundles[i];
        if (i >= MAX_REPORT_BUNDLES || row.mtimeMs < cutoffMs) {
          fs.rmSync(row.fullPath, { recursive: true, force: true });
        }
      }
    } catch {
      // best effort retention
    }
  }

  shouldCreateEnterpriseReport(input: ReportBuildInput): boolean {
    const explicitRequest = this.hasExplicitExportRequest(input.userText);
    if (explicitRequest) return true;
    if (!AUTO_ENTERPRISE_REPORTS_ENABLED) return false;
    if (!this.isAutoReportIntent(input.intent)) return false;
    if ((input.orchestration.complexity ?? 0) >= 4) return true;
    if ((input.finalResponse?.length ?? 0) >= REPORT_CHAR_THRESHOLD) return true;
    if ((input.telemetry.toolCalls ?? 0) >= REPORT_TOOLCALL_THRESHOLD) return true;
    if ((input.evidence?.length ?? 0) >= 5) return true;
    if ((input.context?.tokenEstimate ?? 0) >= 700) return true;
    return false;
  }

  private hasExplicitExportRequest(userText: string): boolean {
    const text = userText.trim();
    if (!text) return false;
    const createVerb = /\b(create|generate|build|produce|export|save|write|package|deliver|output)\b/i;
    const reportTarget = /\b(report|brief|deliverable|document)\b/i;
    const fileTarget = /\b(docx|pdf|spreadsheet|excel|xlsx|pptx|presentation)\b/i;
    if (createVerb.test(text) && (reportTarget.test(text) || fileTarget.test(text))) {
      return true;
    }
    return false;
  }

  private isAutoReportIntent(intent: string): boolean {
    return intent === "architecture" || intent === "research" || intent === "general";
  }

  formatReportMessage(bundle: ReportBundle): string {
    const lines = [`Enterprise report package created at \`${bundle.directory}\`:`, "Files:"];
    for (const artifact of bundle.artifacts) {
      lines.push(`- ${artifact.kind}: \`${artifact.path}\``);
    }
    return lines.join("\n");
  }

  async maybeCreateEnterpriseReportBundle(input: ReportBuildInput): Promise<ReportBundle | null> {
    if (!this.shouldCreateEnterpriseReport(input)) return null;
    return this.createEnterpriseReportBundle(input);
  }

  queueEnterpriseReportBundle(input: ReportBuildInput): Promise<ReportBundle | null> {
    if (!this.shouldCreateEnterpriseReport(input)) {
      return Promise.resolve(null);
    }
    return new Promise<ReportBundle | null>((resolve, reject) => {
      this.queue.push({ input, resolve, reject });
      void this.pumpQueue();
    });
  }

  private async pumpQueue(): Promise<void> {
    if (this.queueRunning) return;
    this.queueRunning = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        if (!item) continue;
        try {
          const bundle = await this.createEnterpriseReportBundle(item.input);
          item.resolve(bundle);
        } catch (err) {
          item.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.queueRunning = false;
    }
  }

  private async createEnterpriseReportBundle(input: ReportBuildInput): Promise<ReportBundle> {
    this.pruneReportBundles();

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const slug = this.sanitizeFileSlug(input.userText.split(/\s+/).slice(0, 12).join(" "));
    const bundleDir = path.join(this.getReportsDirPath(), `${timestamp}-${slug}`);
    fs.mkdirSync(bundleDir, { recursive: true });

    const reportMdPath = path.join(bundleDir, "report.md");
    const reportTxtPath = path.join(bundleDir, "report.txt");
    const reportHtmlPath = path.join(bundleDir, "report.html");
    const reportJsonPath = path.join(bundleDir, "report.json");
    const reportCsvPath = path.join(bundleDir, "evidence.csv");

    const generatedAt = new Date().toISOString();
    const evidenceRows = input.evidence ?? [];
    const evidenceTable =
      evidenceRows.length === 0
        ? "No evidence ledger entries were captured."
        : evidenceRows
            .map(
              (row, idx) =>
                `${idx + 1}. [${row.evidenceId}] ${row.title || "(untitled)"}\n   - URL: ${row.url}\n   - Source: ${row.sourceType}${
                  row.searchQuery ? `\n   - Query: ${row.searchQuery}` : ""
                }`
            )
            .join("\n");

    const reportMarkdown = [
      "# Enterprise Report",
      "",
      `Generated: ${generatedAt}`,
      "",
      "## Request",
      input.userText,
      "",
      "## Outcome",
      input.finalResponse,
      "",
      "## Execution Metadata",
      `- Intent: ${input.intent}`,
      `- Orchestration mode: ${input.orchestration.mode}`,
      `- Complexity: ${input.orchestration.complexity}`,
      `- Tool calls: ${input.telemetry.toolCalls}`,
      `- Model calls: ${input.telemetry.modelCalls}`,
      `- Tool failures: ${input.telemetry.toolFailures}`,
      "",
      "## Evidence Ledger",
      evidenceTable,
      "",
    ].join("\n");

    const reportJson = {
      generatedAt,
      request: input.userText,
      outcome: input.finalResponse,
      intent: input.intent,
      orchestration: input.orchestration,
      telemetry: input.telemetry,
      context: input.context,
      evidence: evidenceRows,
    };

    const csvLines = ["evidence_id,title,url,source_type,search_query"];
    for (const row of evidenceRows) {
      const cells = [
        row.evidenceId ?? "",
        row.title ?? "",
        row.url ?? "",
        row.sourceType ?? "",
        row.searchQuery ?? "",
      ].map((value) => `"${String(value).replace(/"/g, '""')}"`);
      csvLines.push(cells.join(","));
    }

    const reportHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Enterprise Report</title></head>
<body style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;padding:24px;max-width:980px;margin:0 auto">
  <h1>Enterprise Report</h1>
  <p><strong>Generated:</strong> ${this.escapeHtml(generatedAt)}</p>
  <h2>Request</h2>
  <pre style="white-space:pre-wrap">${this.escapeHtml(input.userText)}</pre>
  <h2>Outcome</h2>
  <pre style="white-space:pre-wrap">${this.escapeHtml(input.finalResponse)}</pre>
  <h2>Execution Metadata</h2>
  <ul>
    <li>Intent: ${this.escapeHtml(input.intent)}</li>
    <li>Mode: ${this.escapeHtml(input.orchestration.mode)}</li>
    <li>Complexity: ${this.escapeHtml(String(input.orchestration.complexity))}</li>
    <li>Tool calls: ${this.escapeHtml(String(input.telemetry.toolCalls))}</li>
    <li>Model calls: ${this.escapeHtml(String(input.telemetry.modelCalls))}</li>
  </ul>
</body>
</html>`;

    fs.writeFileSync(reportMdPath, reportMarkdown, "utf8");
    fs.writeFileSync(reportTxtPath, input.finalResponse, "utf8");
    fs.writeFileSync(reportHtmlPath, reportHtml, "utf8");
    fs.writeFileSync(reportJsonPath, JSON.stringify(reportJson, null, 2), "utf8");
    fs.writeFileSync(reportCsvPath, csvLines.join("\n"), "utf8");

    const artifacts: ReportArtifact[] = [
      { kind: "Markdown", path: reportMdPath },
      { kind: "Text", path: reportTxtPath },
      { kind: "HTML", path: reportHtmlPath },
      { kind: "JSON", path: reportJsonPath },
      { kind: "CSV (Excel-compatible)", path: reportCsvPath },
    ];

    const reportDocxPath = path.join(bundleDir, "report.docx");
    const reportPdfPath = path.join(bundleDir, "report.pdf");
    const reportXlsxPath = path.join(bundleDir, "evidence.xlsx");

    if (await this.hasBinary("pandoc")) {
      const mdQ = JSON.stringify(reportMdPath);
      const docxQ = JSON.stringify(reportDocxPath);
      const pdfQ = JSON.stringify(reportPdfPath);
      if (await this.runReportConversion(`pandoc ${mdQ} -o ${docxQ}`, reportDocxPath)) {
        artifacts.push({ kind: "DOCX", path: reportDocxPath });
      }
      if (await this.runReportConversion(`pandoc ${mdQ} -o ${pdfQ}`, reportPdfPath)) {
        artifacts.push({ kind: "PDF", path: reportPdfPath });
      }
    }

    let xlsxCreated = false;
    if (await this.hasBinary("soffice")) {
      const dirQ = JSON.stringify(bundleDir);
      const htmlQ = JSON.stringify(reportHtmlPath);
      const csvQ = JSON.stringify(reportCsvPath);
      if (!artifacts.some((a) => a.kind === "DOCX")) {
        if (await this.runReportConversion(`soffice --headless --convert-to docx --outdir ${dirQ} ${htmlQ}`, reportDocxPath)) {
          artifacts.push({ kind: "DOCX", path: reportDocxPath });
        }
      }
      if (!artifacts.some((a) => a.kind === "PDF")) {
        if (await this.runReportConversion(`soffice --headless --convert-to pdf --outdir ${dirQ} ${htmlQ}`, reportPdfPath)) {
          artifacts.push({ kind: "PDF", path: reportPdfPath });
        }
      }
      if (await this.runReportConversion(`soffice --headless --convert-to xlsx --outdir ${dirQ} ${csvQ}`, reportXlsxPath)) {
        artifacts.push({ kind: "XLSX", path: reportXlsxPath });
        xlsxCreated = true;
      }
    }

    if (!xlsxCreated && (await this.createSimpleXlsxFromCsv(reportCsvPath, reportXlsxPath))) {
      artifacts.push({ kind: "XLSX", path: reportXlsxPath });
    }

    return { directory: bundleDir, artifacts };
  }

  private sanitizeFileSlug(input: string): string {
    return (
      String(input ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64) || "report"
    );
  }

  private escapeHtml(value: string): string {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private async runReportConversion(command: string, expectedPath: string): Promise<boolean> {
    try {
      await execAsync(command, {
        shell: "/bin/bash",
        timeout: 120_000,
        maxBuffer: 6 * 1024 * 1024,
      });
      return fs.existsSync(expectedPath);
    } catch {
      return false;
    }
  }

  private parseCsvLine(line: string): string[] {
    const cells: string[] = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
          continue;
        }
        inQuotes = !inQuotes;
        continue;
      }
      if (ch === "," && !inQuotes) {
        cells.push(current);
        current = "";
        continue;
      }
      current += ch;
    }
    cells.push(current);
    return cells;
  }

  private csvToRows(csvText: string): string[][] {
    return String(csvText ?? "")
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => this.parseCsvLine(line));
  }

  private columnName(idx: number): string {
    let n = idx + 1;
    let name = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      name = String.fromCharCode(65 + rem) + name;
      n = Math.floor((n - 1) / 26);
    }
    return name;
  }

  private async createSimpleXlsxFromCsv(csvPath: string, xlsxPath: string): Promise<boolean> {
    try {
      if (!(await this.hasBinary("zip"))) return false;
      if (!fs.existsSync(csvPath)) return false;
      const rows = this.csvToRows(fs.readFileSync(csvPath, "utf8"));
      if (rows.length === 0) return false;

      const xmlEsc = (value: string) =>
        String(value ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");

      const sheetRows = rows
        .map((row, rIdx) => {
          const rowCells = row
            .map((value, cIdx) => {
              const ref = `${this.columnName(cIdx)}${rIdx + 1}`;
              return `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(value)}</t></is></c>`;
            })
            .join("");
          return `<row r="${rIdx + 1}">${rowCells}</row>`;
        })
        .join("");

      const files: Array<{ relPath: string; contents: string }> = [
        {
          relPath: "[Content_Types].xml",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`,
        },
        {
          relPath: "_rels/.rels",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
        },
        {
          relPath: "docProps/app.xml",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <Application>Agent Runtime</Application>
</Properties>`,
        },
        {
          relPath: "docProps/core.xml",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>Evidence</dc:title>
</cp:coreProperties>`,
        },
        {
          relPath: "xl/workbook.xml",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Evidence" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`,
        },
        {
          relPath: "xl/_rels/workbook.xml.rels",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
        },
        {
          relPath: "xl/styles.xml",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf/></cellStyleXfs>
  <cellXfs count="1"><xf xfId="0"/></cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`,
        },
        {
          relPath: "xl/worksheets/sheet1.xml",
          contents: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetRows}</sheetData>
</worksheet>`,
        },
      ];

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-runtime-xlsx-"));
      try {
        for (const file of files) {
          const fullPath = path.join(tmpRoot, file.relPath);
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, file.contents, "utf8");
        }
        const outQ = JSON.stringify(xlsxPath);
        await execAsync(`cd ${JSON.stringify(tmpRoot)} && zip -qr ${outQ} .`, {
          shell: "/bin/bash",
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      return fs.existsSync(xlsxPath);
    } catch {
      return false;
    }
  }
}
