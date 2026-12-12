import fs from 'node:fs';
import path from 'node:path';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

export type AgentCreationMode =
  | 'auto'
  | 'document'
  | 'chart'
  | 'table'
  | 'checklist'
  | 'image'
  | 'web_image'
  | 'stitch';

export interface AgentHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface AgentChartPoint {
  label: string;
  value: number;
  secondaryValue?: number;
}

export interface AgentChartSpec {
  chartType: 'bar' | 'line' | 'donut';
  title: string;
  unit?: string;
  xAxisLabel?: string;
  yAxisLabel?: string;
  primaryLabel?: string;
  secondaryLabel?: string;
  items: AgentChartPoint[];
}

export interface AgentTableSpec {
  title?: string;
  columns: string[];
  rows: string[][];
}

export interface AgentChecklistItem {
  step: string;
  owner?: string;
  priority?: 'Low' | 'Medium' | 'High';
}

export interface AgentGroundingSource {
  title: string;
  uri: string;
}

export interface FetchedWebImage {
  imageUrl: string;
  title: string;
  sourceUrl: string;
}

export interface AgentStitchScreen {
  name: string;
  role: string;
  html: string;
  reactCode?: string;
}

export interface AgentStitchDesignSpec {
  appName: string;
  platform: 'web' | 'mobile';
  styleSummary: string;
  palette: string[];
  fonts: string[];
  designMd: string;
  screens: AgentStitchScreen[];
}

export interface AgentTodoReminderItem {
  id: string;
  kind: 'reminder' | 'todo';
  text: string;
  date: string;
  time?: string;
  color: 'yellow' | 'blue' | 'green' | 'pink';
  priority?: 'Low' | 'Medium' | 'High';
  assignee?: string;
}

export interface AgentGeneratedFile {
  fileName: string;
  language: string;
  mimeType: string;
  content: string;
  description?: string;
}

export type AgentActionType =
  | 'start_break'
  | 'end_break'
  | 'clock_in'
  | 'clock_out'
  | 'create_task'
  | 'create_todo'
  | 'create_ticket';

export interface AgentExecutedAction {
  type: AgentActionType;
  status: 'performed' | 'pending' | 'failed';
  summary: string;
  time?: string;
  details?: Record<string, unknown>;
}

export interface AgentRunResult {
  title: string;
  reply: string;
  artifactType: 'text' | 'document' | 'chart' | 'table' | 'checklist' | 'image' | 'stitch';
  imageUrl?: string;
  fetchedImages?: FetchedWebImage[];
  stitch?: AgentStitchDesignSpec;
  chart?: AgentChartSpec;
  table?: AgentTableSpec;
  checklist?: AgentChecklistItem[];
  todoReminders?: AgentTodoReminderItem[];
  generatedFiles?: AgentGeneratedFile[];
  executedActions?: AgentExecutedAction[];
  sources?: AgentGroundingSource[];
}

export interface AgentAttachmentInput {
  name: string;
  mimeType: string;
  textContent?: string;
  base64Data?: string;
}

export interface AgentWorkspaceContext {
  userName: string;
  userRole: string;
  userBranch: string;
  userLocation: string;
  localDate?: string;
  localTime?: string;
  summaryLines?: string[];
  fullAppContext?: string;
}

type RoutingTier = 'free' | 'paid';

interface TierAttempt {
  tier: RoutingTier;
  apiKey: string;
  model: string;
  thinkingLevel: ThinkingLevel;
}

const MAX_PROMPT_CHARS = 12000;
const MAX_HISTORY_TURNS = 16;

function cleanKey(raw?: string): string {
  const val = (raw || '').trim();
  if (!val || val === 'undefined' || val === 'null') return '';
  return val;
}

// In-memory circuit breaker for keys that hit quota exhaustion (HTTP 429 / 402 / RESOURCE_EXHAUSTED)
const keyExhaustionMap = new Map<string, number>();
const QUOTA_COOLDOWN_MS = 3 * 60 * 1000; // 3 minutes cooldown before retrying a depleted key

export function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/RESOURCE_EXHAUSTED|429|\b402\b|prepayment\s+credits|quota\s+exceeded|rate\s+limit|billing|depleted/i.test(msg)) {
    return true;
  }
  if (typeof err === 'object' && err !== null) {
    const obj = err as { status?: number; code?: number; httpStatus?: number };
    if (obj.status === 429 || obj.status === 402 || obj.code === 402 || obj.code === 429 || obj.httpStatus === 429 || obj.httpStatus === 402) {
      return true;
    }
  }
  return false;
}

export function markKeyExhausted(key: string): void {
  if (!key) return;
  keyExhaustionMap.set(key, Date.now());
  const masked = key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : '***';
  console.warn(`[agentService] Marked API key (${masked}) as quota-exhausted for ${QUOTA_COOLDOWN_MS / 1000}s.`);
}

export function isKeyExhausted(key: string): boolean {
  if (!key) return false;
  const timestamp = keyExhaustionMap.get(key);
  if (!timestamp) return false;
  if (Date.now() - timestamp > QUOTA_COOLDOWN_MS) {
    keyExhaustionMap.delete(key);
    return false;
  }
  return true;
}

function parseEnvFileDirect(): Record<string, string> {
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    if (!fs.existsSync(envPath)) return {};
    const content = fs.readFileSync(envPath, 'utf8');
    const result: Record<string, string> = {};
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = line.slice(0, eqIdx).trim();
      let v = line.slice(eqIdx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      result[k] = v;
    }
    return result;
  } catch {
    return {};
  }
}

export interface KeyPools {
  freeKey: string;
  paidKey: string;
  defaultKey: string;
  allKeys: string[];
}

export function getKeyPools(): KeyPools {
  const diskEnv = parseEnvFileDirect();
  const getVar = (...names: string[]): string => {
    for (const name of names) {
      const pVal = cleanKey(process.env[name]);
      if (pVal) return pVal;
      const dVal = cleanKey(diskEnv[name]);
      if (dVal) return dVal;
    }
    return '';
  };

  const defaultKey = getVar('GEMINI_API_KEY');
  const freeKey = getVar(
    'GEMINI_FREE_API_KEY',
    'GEMINI_API_KEY_FREE',
    'FREE_GEMINI_API_KEY',
    'GEMINI_FREE_KEY'
  );
  const paidKey = getVar(
    'GEMINI_PAID_API_KEY',
    'GEMINI_API_KEY_PAID',
    'PAID_GEMINI_API_KEY',
    'GEMINI_PAID_KEY'
  );

  const resolvedPaid = paidKey || defaultKey;
  const resolvedFree = freeKey || (defaultKey !== paidKey ? defaultKey : '');

  const allKeys = Array.from(
    new Set([resolvedPaid, resolvedFree, defaultKey].filter(Boolean))
  );

  return {
    freeKey: resolvedFree || resolvedPaid,
    paidKey: resolvedPaid || resolvedFree,
    defaultKey,
    allKeys,
  };
}

function isShortGreeting(prompt: string, attachmentCount: number): boolean {
  if (attachmentCount > 0) return false;
  const clean = prompt
    .trim()
    .toLowerCase()
    .replace(/[!.,?]+$/g, '')
    .trim();
  return /^(hi|hii|hiii|hello|helo|hey|heyy|namaste|yo|hola|good\s*(morning|afternoon|evening|night)|gm|ge|thanks|thank\s*you|ty|ok|okay|how\s+are\s+you|whats\s*up|what's\s*up|sup)$/.test(
    clean
  );
}

interface AttachmentProfile {
  count: number;
  hasImage: boolean;
  hasPdf: boolean;
  hasSpreadsheet: boolean;
  hasCodeFile: boolean;
  hasDocumentFile: boolean;
  isTabularDataHint: boolean;
  totalTextChars: number;
  extensions: string[];
}

function analyzeAttachments(
  prompt: string,
  attachments: AgentAttachmentInput[]
): AttachmentProfile {
  let hasImage = false;
  let hasPdf = false;
  let hasSpreadsheet = false;
  let hasCodeFile = false;
  let hasDocumentFile = false;
  let totalTextChars = 0;
  const extensions: string[] = [];

  for (const att of attachments) {
    const name = (att.name || '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() || '' : '';
    if (ext) extensions.push(ext);
    const mime = (att.mimeType || '').toLowerCase();
    const hasBinary = typeof att.base64Data === 'string' && att.base64Data.length > 0;
    const textLen = typeof att.textContent === 'string' ? att.textContent.length : 0;
    totalTextChars += textLen;

    if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
      if (hasBinary || !textLen) hasImage = true;
    }
    if (mime === 'application/pdf' || ext === 'pdf') {
      hasPdf = true;
      hasDocumentFile = true;
    }
    if (
      mime === 'text/csv' ||
      ['xlsx', 'xls', 'xlsm', 'xlsb', 'csv', 'tsv'].includes(ext)
    ) {
      hasSpreadsheet = true;
    }
    if (
      ['ts', 'tsx', 'js', 'jsx', 'py', 'sql', 'json', 'html', 'css', 'yaml', 'yml', 'xml', 'sh'].includes(
        ext
      )
    ) {
      hasCodeFile = true;
    }
    if (['txt', 'md', 'doc', 'docx', 'rtf', 'log'].includes(ext)) {
      hasDocumentFile = true;
    }
  }

  const combinedNames = attachments.map((a) => a.name).join(' ');
  const isTabularDataHint =
    hasSpreadsheet ||
    /\b(weighbridge|slip|invoice|challan|bill|ledger|register|stock|inventory|attendance|roster|sheet|excel|xlsx|csv|table|dispatch|assay|grade|tonnage|auction|bid)\b/i.test(
      `${prompt} ${combinedNames}`
    );

  return {
    count: attachments.length,
    hasImage,
    hasPdf,
    hasSpreadsheet,
    hasCodeFile,
    hasDocumentFile,
    isTabularDataHint,
    totalTextChars,
    extensions,
  };
}

function detectStructuredFormat(
  prompt: string,
  mode: AgentCreationMode,
  profile: AttachmentProfile
): 'chart' | 'table' | 'checklist' | 'none' {
  if (mode === 'chart') return 'chart';
  if (mode === 'table') return 'table';
  if (mode === 'checklist') return 'checklist';
  if (mode === 'document' || mode === 'image' || mode === 'web_image' || mode === 'stitch') {
    return 'none';
  }

  const lower = prompt.trim().toLowerCase();
  const wordCount = lower.split(/\s+/).filter(Boolean).length;

  if (
    /\b(bar\s*chart|line\s*chart|pie\s*chart|donut\s*chart|make\s+a\s+chart|create\s+a?\s*chart|plot\s+a?\s*(chart|graph)|show\s+.*chart|visuali[sz]e\s+.*(chart|graph))\b/i.test(
      lower
    ) ||
    (profile.hasSpreadsheet && /\b(chart|graph|plot|trend|visuali[sz]e)\b/i.test(lower))
  ) {
    return 'chart';
  }

  if (
    /\b(convert\s+.*to\s+excel|export\s+.*excel|make\s+.*excel|create\s+.*excel|into\s+(an?\s+)?(excel|sheet|table)|extract\s+.*table|xlsx|weighbridge\s+slip|spreadsheet\s+table)\b/i.test(
      lower
    )
  ) {
    return 'table';
  }

  if (
    profile.hasSpreadsheet &&
    !/\b(summary|summarize|explain|report|checklist|audit|insight|compare|why|how)\b/i.test(lower) &&
    (wordCount <= 14 || /\b(extract|clean|organize|tabulate|format|convert|table|excel|sheet)\b/i.test(lower))
  ) {
    return 'table';
  }

  if (
    (profile.hasImage || profile.hasPdf) &&
    profile.isTabularDataHint &&
    /\b(extract|convert|export|excel|xlsx|csv|sheet|table|rows|tabular|digitize)\b/i.test(lower)
  ) {
    return 'table';
  }

  if (
    /\b(create|make|build|generate|extract)\s+(a\s+|an\s+|all\s+)?.*checklist\b/i.test(lower) ||
    (profile.hasDocumentFile && /\b(checklist|action\s+items|steps\s+to\s+follow)\b/i.test(lower))
  ) {
    return 'checklist';
  }
  return 'none';
}

function classifyComplexity(
  prompt: string,
  mode: AgentCreationMode,
  _history: AgentHistoryTurn[],
  profile: AttachmentProfile,
  structuredFormat: 'chart' | 'table' | 'checklist' | 'none'
): 'greeting' | 'easy' | 'complex' {
  if (isShortGreeting(prompt, profile.count)) {
    return 'greeting';
  }

  const trimmed = prompt.trim();
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  const lower = trimmed.toLowerCase();

  if (structuredFormat === 'chart' && profile.count === 0 && wordCount <= 45) {
    return 'easy';
  }

  // Always route rich/binary attachments (images, PDFs, Excel/CSVs, code files, multi-file sets),
  // full document mode, Excel extraction, coding, detailed reports, deep comparisons, and multi-part prompts to Paid tier.
  const hasRichAttachment =
    profile.hasImage ||
    profile.hasPdf ||
    profile.hasSpreadsheet ||
    profile.hasCodeFile ||
    profile.count >= 2 ||
    profile.totalTextChars > 1500;

  const hasDetailedOrReportIntent =
    /\b(detailed|comprehensive|in[- ]?depth|deep\s*dive|executive\s+summary|executive\s+report|full\s+report|full\s+analysis|audit\s+report|monthly\s+report|weekly\s+report|quarterly\s+report|annual\s+report|report|strategy|architecture|audit|proposal|contract|sop|policy|roadmap|deep\s+research|research\s+report|analyze|analyse|compare|comparison|versus|\bvs\b|evaluate|forecast|projection|excel|xlsx|weighbridge|spreadsheet|extract\s+all|draft\s+a|write\s+a\s+(detailed|long|full|formal|official|complete)|combine\s+all|accumulate)\b/i.test(
      lower
    );

  const hasCodingIntent =
    profile.hasCodeFile ||
    /\b(code|python|typescript|javascript|react|sql|debug|refactor|algorithm|regex|api\s+endpoint|function\s+to)\b/i.test(
      lower
    );

  const isMultiPartPrompt =
    wordCount > 28 ||
    (trimmed.match(/\?/g) || []).length >= 2 ||
    trimmed.includes('\n');

  const isSimpleQuestion =
    !hasRichAttachment &&
    mode !== 'document' &&
    structuredFormat !== 'table' &&
    !hasDetailedOrReportIntent &&
    !hasCodingIntent &&
    !isMultiPartPrompt;

  if (isSimpleQuestion) {
    return 'easy';
  }

  const isComplex =
    hasRichAttachment ||
    mode === 'document' ||
    structuredFormat === 'table' ||
    hasDetailedOrReportIntent ||
    hasCodingIntent ||
    isMultiPartPrompt;

  return isComplex ? 'complex' : 'easy';
}

function buildRoutingPlan(
  prompt: string,
  mode: AgentCreationMode,
  history: AgentHistoryTurn[],
  profile: AttachmentProfile,
  structuredFormat: 'chart' | 'table' | 'checklist' | 'none'
): TierAttempt[] {
  const { freeKey, paidKey } = getKeyPools();
  const complexity = classifyComplexity(
    prompt,
    mode,
    history,
    profile,
    structuredFormat
  );
  const wordCount = prompt.trim().split(/\s+/).filter(Boolean).length;
  const paidCustomModel = cleanKey(process.env.GEMINI_PAID_MODEL);
  const attempts: TierAttempt[] = [];

  if (complexity === 'greeting') {
    if (freeKey) {
      attempts.push({
        tier: 'free',
        apiKey: freeKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.LOW,
      });
    }
    if (paidKey) {
      attempts.push({
        tier: 'paid',
        apiKey: paidKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.LOW,
      });
    }
  } else if (complexity === 'easy') {
    // Basic and simple questions always start on the Free Gemini API, with automatic Paid fallback
    const easyThinking = wordCount > 12 ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW;
    if (freeKey) {
      attempts.push({
        tier: 'free',
        apiKey: freeKey,
        model: structuredFormat === 'chart' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen',
        thinkingLevel: easyThinking,
      });
      attempts.push({
        tier: 'free',
        apiKey: freeKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.MEDIUM,
      });
    }
    if (paidKey) {
      attempts.push({
        tier: 'paid',
        apiKey: paidKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.MEDIUM,
      });
    }
  } else {
    // Complex tasks, detailed reports, multi-agency synthesis, coding, and rich file/screenshot analysis
    // route to Paid Gemini API (gemini-4-neon HIGH), with automatic fallback to Paid/Free pools
    if (paidKey) {
      if (paidCustomModel && /^gemini-[a-z0-9.-]+$/i.test(paidCustomModel)) {
        attempts.push({
          tier: 'paid',
          apiKey: paidKey,
          model: paidCustomModel,
          thinkingLevel: ThinkingLevel.HIGH,
        });
      }
      attempts.push({
        tier: 'paid',
        apiKey: paidKey,
        model: 'gemini-4-neon',
        thinkingLevel: ThinkingLevel.HIGH,
      });
      attempts.push({
        tier: 'paid',
        apiKey: paidKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.HIGH,
      });
    }
    if (freeKey) {
      attempts.push({
        tier: 'free',
        apiKey: freeKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.HIGH,
      });
      attempts.push({
        tier: 'free',
        apiKey: freeKey,
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.LOW,
      });
    }
  }

  const seen = new Set<string>();
  return attempts.filter((a) => {
    const k = `${a.apiKey}::${a.model}::${a.thinkingLevel}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const STRUCTURED_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Short clear title (3 to 8 words).',
    },
    artifactType: {
      type: Type.STRING,
      description: 'One of: chart, table, checklist.',
    },
    reply: {
      type: Type.STRING,
      description: 'Brief summary accompanying the chart, table, or checklist.',
    },
    chart: {
      type: Type.OBJECT,
      properties: {
        chartType: {
          type: Type.STRING,
          description: 'One of: bar, line, donut.',
        },
        title: { type: Type.STRING },
        unit: { type: Type.STRING },
        xAxisLabel: { type: Type.STRING },
        yAxisLabel: { type: Type.STRING },
        primaryLabel: { type: Type.STRING },
        secondaryLabel: { type: Type.STRING },
        items: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              label: { type: Type.STRING },
              value: { type: Type.NUMBER },
              secondaryValue: { type: Type.NUMBER },
            },
            required: ['label', 'value'],
          },
        },
      },
      required: ['chartType', 'title', 'items'],
    },
    table: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING },
        columns: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        rows: {
          type: Type.ARRAY,
          items: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
      },
      required: ['columns', 'rows'],
    },
    checklist: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          step: { type: Type.STRING },
          owner: { type: Type.STRING },
          priority: { type: Type.STRING },
        },
        required: ['step'],
      },
    },
  },
  required: ['title', 'artifactType', 'reply'],
};

function sanitizeStructuredResult(raw: unknown): AgentRunResult {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawType = typeof obj.artifactType === 'string' ? obj.artifactType.trim().toLowerCase() : 'text';
  const validTypes = new Set(['text', 'document', 'chart', 'table', 'checklist']);
  let artifactType: AgentRunResult['artifactType'] = validTypes.has(rawType)
    ? (rawType as AgentRunResult['artifactType'])
    : 'text';

  let chart: AgentChartSpec | undefined;
  if (obj.chart && typeof obj.chart === 'object') {
    const c = obj.chart as Record<string, unknown>;
    const rawItems = Array.isArray(c.items) ? c.items : [];
    const items: AgentChartPoint[] = rawItems
      .map((item) => {
        const pt = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const label = typeof pt.label === 'string' ? pt.label.trim().slice(0, 60) : '';
        const value = Number(pt.value);
        const secRaw = pt.secondaryValue;
        const secVal = secRaw !== undefined && secRaw !== null ? Number(secRaw) : undefined;
        if (!label || !Number.isFinite(value)) return null;
        return {
          label,
          value,
          ...(secVal !== undefined && Number.isFinite(secVal) ? { secondaryValue: secVal } : {}),
        };
      })
      .filter((x): x is AgentChartPoint => x !== null)
      .slice(0, 24);

    if (items.length > 0) {
      const ctRaw = typeof c.chartType === 'string' ? c.chartType.trim().toLowerCase() : 'bar';
      const chartType: AgentChartSpec['chartType'] =
        ctRaw === 'line' || ctRaw === 'donut' ? ctRaw : 'bar';
      chart = {
        chartType,
        title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : 'Chart',
        unit: typeof c.unit === 'string' ? c.unit.trim().slice(0, 24) : undefined,
        xAxisLabel: typeof c.xAxisLabel === 'string' ? c.xAxisLabel.trim().slice(0, 48) : undefined,
        yAxisLabel: typeof c.yAxisLabel === 'string' ? c.yAxisLabel.trim().slice(0, 48) : undefined,
        primaryLabel: typeof c.primaryLabel === 'string' ? c.primaryLabel.trim().slice(0, 48) : undefined,
        secondaryLabel:
          typeof c.secondaryLabel === 'string' ? c.secondaryLabel.trim().slice(0, 48) : undefined,
        items,
      };
      artifactType = 'chart';
    }
  }

  let table: AgentTableSpec | undefined;
  if (obj.table && typeof obj.table === 'object') {
    const t = obj.table as Record<string, unknown>;
    const columns = Array.isArray(t.columns)
      ? t.columns.map((col) => String(col ?? '').trim()).filter(Boolean).slice(0, 14)
      : [];
    const rows = Array.isArray(t.rows)
      ? t.rows
          .filter((r): r is unknown[] => Array.isArray(r))
          .slice(0, 60)
          .map((r) => columns.map((_, idx) => String(r[idx] ?? '').trim()))
      : [];
    if (columns.length > 0 && rows.length > 0) {
      table = {
        title: typeof t.title === 'string' ? t.title.trim() : undefined,
        columns,
        rows,
      };
      if (!chart) artifactType = 'table';
    }
  }

  let checklist: AgentChecklistItem[] | undefined;
  if (Array.isArray(obj.checklist) && obj.checklist.length > 0) {
    const parsed: AgentChecklistItem[] = obj.checklist
      .map((entry): AgentChecklistItem | null => {
        const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
        const step = typeof e.step === 'string' ? e.step.trim() : '';
        if (!step) return null;
        const priRaw = typeof e.priority === 'string' ? e.priority.trim().toLowerCase() : '';
        const priority: AgentChecklistItem['priority'] =
          priRaw === 'high' ? 'High' : priRaw === 'low' ? 'Low' : priRaw === 'medium' ? 'Medium' : undefined;
        const owner = typeof e.owner === 'string' && e.owner.trim() ? e.owner.trim() : undefined;
        return {
          step,
          ...(owner ? { owner } : {}),
          ...(priority ? { priority } : {}),
        };
      })
      .filter((x): x is AgentChecklistItem => x !== null)
      .slice(0, 30);
    if (parsed.length > 0) {
      checklist = parsed;
      if (!chart && !table) artifactType = 'checklist';
    }
  }

  const title =
    typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 140) : 'Result';
  const reply =
    typeof obj.reply === 'string' && obj.reply.trim()
      ? obj.reply.trim()
      : chart
      ? `Here is the ${chart.title} chart.`
      : table
      ? 'Here is the structured table.'
      : checklist
      ? 'Here is the checklist.'
      : 'Done.';

  return {
    title,
    reply,
    artifactType,
    ...(chart ? { chart } : {}),
    ...(table ? { table } : {}),
    ...(checklist ? { checklist } : {}),
  };
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const msg = err instanceof Error ? err.message : String(err || 'Agent request failed.');
  const statusMatch = msg.match(/\b(400|401|403|404|429|500|502|503)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : 500;

  if (/API_KEY_INVALID|PERMISSION_DENIED|401|403/i.test(msg)) {
    return {
      status: status === 401 || status === 403 ? status : 403,
      message:
        'Gemini API authentication failed. Please verify your API key in Settings > Secrets.',
    };
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return {
      status: 429,
      message: 'API quota temporarily reached. Please try again in a moment.',
    };
  }
  if (/NOT_FOUND|404/i.test(msg)) {
    return {
      status: 404,
      message: 'Configured Gemini model was not found for the active key.',
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 500,
    message: msg.length > 260 ? `${msg.slice(0, 260)}...` : msg,
  };
}

function isPrivateIpAddress(ip: string): boolean {
  let clean = ip.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) {
    clean = clean.slice(7);
  }
  const family = net.isIP(clean);
  if (family === 4) {
    const parts = clean.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [o0, o1] = parts;
    if (o0 === 0 || o0 === 10 || o0 === 127) return true;
    if (o0 === 100 && o1 >= 64 && o1 <= 127) return true;
    if (o0 === 169 && o1 === 254) return true;
    if (o0 === 172 && o1 >= 16 && o1 <= 31) return true;
    if (o0 === 192 && o1 === 168) return true;
    if (o0 >= 224) return true;
    return false;
  }
  if (family === 6) {
    const bare = clean.split('%')[0];
    if (bare === '::' || bare === '::1') return true;
    if (bare.startsWith('fc') || bare.startsWith('fd')) return true;
    if (bare.startsWith('fe8') || bare.startsWith('fe9') || bare.startsWith('fea') || bare.startsWith('feb')) {
      return true;
    }
    if (bare.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function assertSafePublicHttpsUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS public URLs are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL credentials are not allowed.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Non-standard HTTPS ports are not allowed.');
  }
  const hostname = parsed.hostname.trim().toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost')
  ) {
    throw new Error('Private or local hostnames are not allowed.');
  }
  if (net.isIP(hostname)) {
    if (isPrivateIpAddress(hostname)) {
      throw new Error('Private IP addresses are not allowed.');
    }
    return parsed;
  }
  const records = await lookup(hostname, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Hostname resolution returned no records.');
  }
  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw new Error('Resolved IP address belongs to a private or reserved network.');
    }
  }
  return parsed;
}

async function safeFetchPublicUrl(
  rawUrl: string,
  expectKind: 'image' | 'html' | 'json' | 'xml',
  maxBytes: number
): Promise<{ finalUrl: string; contentType: string; buffer: Buffer }> {
  let currentUrl = rawUrl;
  const maxRedirects = 2;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafePublicHttpsUrl(currentUrl);
    const acceptHeader =
      expectKind === 'image'
        ? 'image/jpeg,image/png,image/webp,image/gif;q=0.9,*/*;q=0.5'
        : expectKind === 'json'
        ? 'application/json'
        : expectKind === 'xml'
        ? 'application/rss+xml,application/xml,text/xml;q=0.9,*/*;q=0.5'
        : 'text/html,application/xhtml+xml';

    const resp = await fetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(6500),
      headers: {
        'User-Agent': 'KEJMIN-OPS-Agent/1.0',
        Accept: acceptHeader,
      },
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc || hop === maxRedirects) {
        throw new Error('Too many redirects.');
      }
      currentUrl = new URL(loc, safeUrl).toString();
      continue;
    }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (expectKind === 'image' && !/^image\/(jpeg|jpg|png|webp|gif)(?:;|\s|$)/i.test(contentType)) {
      throw new Error(`Unsupported image content-type: ${contentType || 'unknown'}`);
    }
    if (expectKind === 'html' && !/^text\/html(?:;|\s|$)/i.test(contentType)) {
      throw new Error(`Expected HTML, got ${contentType || 'unknown'}`);
    }
    if (expectKind === 'json' && !/^application\/json(?:;|\s|$)/i.test(contentType)) {
      throw new Error(`Expected JSON, got ${contentType || 'unknown'}`);
    }
    if (
      expectKind === 'xml' &&
      !/^((application|text)\/(rss\+xml|atom\+xml|xml))(?:;|\s|$)/i.test(contentType)
    ) {
      throw new Error(`Expected XML, got ${contentType || 'unknown'}`);
    }

    const declaredLen = Number(resp.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      throw new Error('Remote payload exceeds allowed size.');
    }

    const arr = await resp.arrayBuffer();
    const buf = Buffer.from(arr);
    if (buf.byteLength > maxBytes) {
      throw new Error('Downloaded payload exceeds allowed size.');
    }
    return { finalUrl: safeUrl.toString(), contentType, buffer: buf };
  }

  throw new Error('Unable to fetch remote resource.');
}

function isCapabilityOrMetaQuestion(lower: string): boolean {
  if (
    /\b(capabilit(?:y|ies)|features?|abilit(?:y|ies)|functionalit(?:y|ies)|limitations?|how\s+(do|does|can|to)|what\s+(can|do|does|is|are|happens)|why\s+(do|does|is|are)|when\s+(do|does|should)|do\s+you\s+have|do\s+you\s+support|are\s+you\s+able|can\s+you\s+help\s+with|explain|describe|tell\s+me\s+(about|if|whether|how)|tutorial|guide|code\s+to|script\s+to|python|javascript|typescript)\b/i.test(
      lower
    )
  ) {
    return true;
  }
  if (/^(is|are|does|did|do)\s+(it|this|that|there|krishna|ai|gemini)\b/i.test(lower)) {
    return true;
  }
  if (
    /^(can|could|will|would|do)\s+you\s+(also\s+)?(generate|create|make|draw|edit|fetch|find|get|share)\s+(an?\s+|any\s+)?(images?|photos?|pictures?|pics?|art|artworks?)(\s+from\s+(the\s+)?(internet|web|online))?(\s+for\s+me)?\s*\??$/i.test(
      lower
    )
  ) {
    return true;
  }
  return false;
}

function isReportOrStructuredDataQuery(lower: string): boolean {
  return /\b(report|reports|summary|summaries|analysis|analytics|audit|overview|breakdown|statement|invoice|slip|dashboard|kpi|attendance|task|tasks|ticket|tickets|news|headlines|wikipedia|share\s*price|share\s*market|stock\s*market|stocks?|metal\s*market|bar\s*chart|line\s*chart|pie\s*chart|donut\s*chart|excel|xlsx|spreadsheet|csv|table)\b/i.test(
    lower
  );
}

function isInternetImageFetchIntent(prompt: string, mode: AgentCreationMode): boolean {
  if (mode === 'web_image') return true;
  if (
    mode === 'chart' ||
    mode === 'table' ||
    mode === 'checklist' ||
    mode === 'document' ||
    mode === 'image' ||
    mode === 'stitch'
  ) {
    return false;
  }

  const lower = prompt.trim().toLowerCase();
  if (isCapabilityOrMetaQuestion(lower) || isReportOrStructuredDataQuery(lower)) {
    return false;
  }

  const explicitlyWantsWeb =
    /\b(from\s+(the\s+)?(internet|web|google|online)|on\s+(the\s+)?(internet|web|google)|available\s+(on|in)\s+(the\s+)?(internet|web|online)|web\s*image|google\s*image|online\s+(image|photo|pic|picture))\b/i.test(
      lower
    );
  const asksImageNoun =
    /\b(image|images|photo|photos|pic|pics|picture|pictures|portrait|headshot|logo|wallpaper)\b/i.test(
      lower
    );
  const explicitlyAiCreate =
    /\b(generate|draw|paint|sketch|artwork|illustration|render|nano\s*banana)\b/i.test(lower);

  if (explicitlyWantsWeb && asksImageNoun) {
    return true;
  }
  if (explicitlyAiCreate) {
    return false;
  }

  if (
    /\b(fetch|find|search|grab|pull|share|get)\b.{0,40}\b(image|images|photo|photos|pic|pics|picture|pictures|portrait|headshot|logo)\b.{0,45}\b(of|for|about|online|internet|web)\b/i.test(
      lower
    ) ||
    /\bshare\s+(?!the\s+chat|this\s+chat|folder|files?|attendance|task|tasks|report|summary|kpi|score|data).{2,40}('s|s)?\s+(photo|image|pic|picture|portrait)\b/i.test(
      lower
    )
  ) {
    return true;
  }
  return false;
}

function isStitchDesignIntent(
  prompt: string,
  mode: AgentCreationMode,
  hasImageAttachment: boolean
): boolean {
  if (mode === 'stitch') return true;
  if (
    mode === 'web_image' ||
    mode === 'image' ||
    mode === 'chart' ||
    mode === 'table' ||
    mode === 'checklist' ||
    mode === 'document'
  ) {
    return false;
  }
  const lower = prompt.trim().toLowerCase();
  if (isCapabilityOrMetaQuestion(lower)) {
    return false;
  }
  const asksSimpleMediaOnly =
    /\b(generate|create|make|draw|paint)\b.{0,35}\b(logo|wallpaper|portrait|painting|sketch)\b/i.test(
      lower
    ) && !/\b(ui|ux|screen|app|website|landing|dashboard|wireframe|prototype|stitch)\b/i.test(lower);
  if (asksSimpleMediaOnly) {
    return false;
  }

  if (/\b(google\s+)?stich\b|\b(google\s+)?stitch\b/i.test(lower)) {
    return true;
  }
  if (
    /\b(design|create|build|generate|make|prototype|vibe\s*design|redesign|mockup)\b.{0,55}\b(ui|ux|user\s+interface|ui\s*screen|app\s*screen|mobile\s*app|web\s*app|landing\s*page|dashboard\s*ui|login\s*page|signup\s*page|checkout\s*page|admin\s*panel|wireframe|interactive\s+prototype|frontend\s+ui|web\s+page)\b/i.test(
      lower
    )
  ) {
    return true;
  }
  if (
    hasImageAttachment &&
    /\b(stitch|stich|convert\s+to\s+(ui|code|html|react|tailwind)|turn\s+into\s+(ui|code|app|html)|wireframe\s+to\s+(ui|code)|recreate\s+(this\s+)?ui|generate\s+(ui|code|html)\s+from)\b/i.test(
      lower
    )
  ) {
    return true;
  }
  return false;
}

function isImageGenerationIntent(
  prompt: string,
  mode: AgentCreationMode,
  hasImageAttachment: boolean
): boolean {
  if (mode === 'image') return true;
  if (
    mode === 'web_image' ||
    mode === 'stitch' ||
    mode === 'chart' ||
    mode === 'table' ||
    mode === 'checklist' ||
    mode === 'document'
  ) {
    return false;
  }
  const lower = prompt.trim().toLowerCase();
  if (isCapabilityOrMetaQuestion(lower) || isReportOrStructuredDataQuery(lower)) {
    return false;
  }
  if (
    /\b(generate|create|make|draw|paint|render|design|produce)\b.{0,50}\b(image|images|picture|pictures|photo|photos|photograph|poster|banner|logo|illustration|artwork|sketch|wallpaper)\b/i.test(
      lower
    ) ||
    /\b(draw|paint|sketch)\s+(an?\s+|me\s+an?\s+)?[a-z0-9]/i.test(lower) ||
    /\bnano\s*banana\b/i.test(lower)
  ) {
    return true;
  }
  if (
    hasImageAttachment &&
    /\b(edit\s+(this\s+)?image|modify\s+(this\s+)?image|add\s+.+\s+to\s+(the\s+)?image|remove\s+.+\s+from\s+(the\s+)?image|change\s+(the\s+)?background|restyle|cartoonize)\b/i.test(
      lower
    )
  ) {
    return true;
  }
  return false;
}

async function runImageGenerationTask(params: {
  prompt: string;
  attachments: AgentAttachmentInput[];
}): Promise<AgentRunResult> {
  const { freeKey, paidKey } = getKeyPools();
  const keys = Array.from(new Set([paidKey, freeKey].filter(Boolean)));
  if (keys.length === 0) {
    throw Object.assign(
      new Error(
        'Gemini API key is not configured on the server. Add GEMINI_API_KEY (or GEMINI_PAID_API_KEY) in Settings > Secrets.'
      ),
      { httpStatus: 503 }
    );
  }

  const lower = params.prompt.toLowerCase();
  const wantsNanoBananaFeatures =
    /\b(nano\s*banana|nanobanana|4k|2k|high[- ]?quality|ultra[- ]?detailed|transparent|cutout|layered|1:4|4:1|1:8|8:1)\b/i.test(
      lower
    );
  const wantsWebVisual =
    /\b(latest|current|real|today|2025|2026|logo\s+of|photo\s+of|famous|celebrity|landmark|flag|uniform)\b/i.test(
      lower
    );
  const nanoAspectMatch = params.prompt.match(
    /\b(16:9|9:16|4:3|3:4|2:3|3:2|4:5|5:4|21:9|1:1|1:4|4:1|1:8|8:1)\b/
  );
  const nanoAspectRatio = nanoAspectMatch ? nanoAspectMatch[1] : '1:1';
  const liteAspectMatch = params.prompt.match(
    /\b(16:9|9:16|4:3|3:4|2:3|3:2|4:5|5:4|21:9|1:1)\b/
  );
  const liteAspectRatio = liteAspectMatch ? liteAspectMatch[1] : '1:1';
  const imageSize = /\b4k\b/i.test(lower) ? '4K' : /\b2k\b/i.test(lower) ? '2K' : '1K';

  // Use Nano Banana 3 as primary when paid key or Nano Banana capabilities are requested,
  // with seamless fallback to gemini-3.1-flash-lite-image.
  const models: Array<'gemini-nano-banana-3' | 'gemini-3.1-flash-lite-image'> =
    wantsNanoBananaFeatures || wantsWebVisual || Boolean(paidKey)
      ? ['gemini-nano-banana-3', 'gemini-3.1-flash-lite-image']
      : ['gemini-3.1-flash-lite-image', 'gemini-nano-banana-3'];

  const imageParts = params.attachments
    .filter(
      (a) =>
        typeof a.base64Data === 'string' &&
        a.base64Data.length > 0 &&
        /^image\/(png|jpeg|jpg|webp|gif)$/i.test(a.mimeType)
    )
    .map((a) => ({
      inlineData: {
        mimeType: a.mimeType === 'image/jpg' ? 'image/jpeg' : a.mimeType,
        data: a.base64Data!.slice(0, 6_000_000),
      },
    }));

  const parts = [...imageParts, { text: params.prompt }];
  let lastError: unknown = null;

  for (const apiKey of keys) {
    for (const model of models) {
      try {
        const ai = new GoogleGenAI({
          apiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        });

        const isNanoBanana = model === 'gemini-nano-banana-3';
        const useSearchTool = isNanoBanana && (wantsWebVisual || /\bweb\b/i.test(lower));
        const makeConfig = (includeSearch: boolean) => ({
          imageConfig: {
            aspectRatio: isNanoBanana ? nanoAspectRatio : liteAspectRatio,
            ...(isNanoBanana ? { imageSize } : {}),
          },
          ...(isNanoBanana
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }
            : {}),
          ...(includeSearch
            ? {
                tools: [
                  {
                    googleSearch: {
                      searchTypes: {
                        webSearch: {},
                        imageSearch: {},
                      },
                    },
                  },
                ],
              }
            : {}),
        });

        let response;
        try {
          response = await ai.models.generateContent({
            model,
            contents: { parts },
            config: makeConfig(useSearchTool),
          });
        } catch (toolErr: unknown) {
          if (
            useSearchTool &&
            !/401|403|API_KEY_INVALID|PERMISSION_DENIED/i.test(String(toolErr))
          ) {
            response = await ai.models.generateContent({
              model,
              contents: { parts },
              config: makeConfig(false),
            });
          } else {
            throw toolErr;
          }
        }

        let imageUrl = '';
        const textSnippets: string[] = [];
        for (const part of response.candidates?.[0]?.content?.parts ?? []) {
          if (part.thought) continue;
          if (part.inlineData?.data && !imageUrl) {
            const mime = part.inlineData.mimeType ?? 'image/png';
            imageUrl = `data:${mime};base64,${part.inlineData.data}`;
          } else if (part.text) {
            textSnippets.push(part.text.trim());
          }
        }

        if (!imageUrl) {
          throw new Error('No image data returned by the model.');
        }

        const sources = extractGroundingSources(response);
        return {
          title: 'Generated Image',
          artifactType: 'image',
          imageUrl,
          reply: textSnippets.filter(Boolean).join('\n') || 'Here is your generated image.',
          ...(sources.length > 0 ? { sources } : {}),
        };
      } catch (err: unknown) {
        lastError = err;
      }
    }
  }

  const formatted = formatGeminiError(lastError);
  throw Object.assign(new Error(formatted.message), { httpStatus: formatted.status });
}

function extractFallbackSearchSubject(prompt: string): string {
  const cleaned = prompt
    .replace(
      /\b(please|can\s+you|could\s+you|fetch|find|search|get|grab|pull|show|share|send|give|download|me|an?|the|real|actual|original|public|latest|high\s+res|image|images|photo|photos|pic|pics|picture|pictures|portrait|headshot|wallpaper|available|from|on|in|internet|web|google|online|if|user|asks?|to|with|for)\b/gi,
      ' '
    )
    .replace(/\b('s|s')\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 90) || prompt.trim().slice(0, 90);
}

function extractMetaImageUrlsFromHtml(html: string, pageUrl: string): string[] {
  const candidates: string[] = [];
  const metaRegex = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaRegex.exec(html)) !== null) {
    const tag = match[0];
    const propMatch = tag.match(/(?:property|name)=["']([^"']+)["']/i);
    if (!propMatch) continue;
    const key = propMatch[1].toLowerCase();
    if (
      key === 'og:image' ||
      key === 'og:image:secure_url' ||
      key === 'twitter:image' ||
      key === 'twitter:image:src'
    ) {
      const contentMatch = tag.match(/content=["']([^"']+)["']/i);
      if (contentMatch && contentMatch[1]) {
        try {
          const resolved = new URL(
            contentMatch[1].replace(/&amp;/g, '&').trim(),
            pageUrl
          ).toString();
          if (resolved.startsWith('https://')) {
            candidates.push(resolved);
          }
        } catch {
          // ignore malformed meta URL
        }
      }
    }
  }
  return candidates;
}

async function runFetchInternetImageTask(params: { prompt: string }): Promise<AgentRunResult> {
  const { freeKey, paidKey } = getKeyPools();
  const keys = Array.from(new Set([freeKey, paidKey].filter(Boolean)));

  let searchSubject = extractFallbackSearchSubject(params.prompt);
  let captionText = '';
  let groundingSources: AgentGroundingSource[] = [];

  // 1. Resolve exact search query + grounding pages via Gemini + Google Search
  for (const apiKey of keys) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: [
          'The user wants to find and share a real existing image/photo from the internet.',
          `User request: "${params.prompt}"`,
          'Identify the exact subject/person/entity name for looking up their public photo, and write a brief 1-sentence factual summary.',
          'Respond strictly in two lines:',
          'QUERY: <short clean search term, 1 to 6 words>',
          'CAPTION: <concise 1-sentence factual description>',
        ].join('\n'),
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          tools: [{ googleSearch: {} }],
        },
      });

      const txt = (response.text ?? '').trim();
      const qMatch = txt.match(/^QUERY:\s*(.+)$/im);
      const cMatch = txt.match(/^CAPTION:\s*(.+)$/im);
      if (qMatch && qMatch[1].trim()) {
        searchSubject = qMatch[1].trim().slice(0, 90);
      }
      if (cMatch && cMatch[1].trim()) {
        captionText = cMatch[1].trim().slice(0, 260);
      }
      groundingSources = extractGroundingSources(response).filter((s) =>
        s.uri.startsWith('https://')
      );
      break;
    } catch {
      // Fall back to next key or extracted search subject
    }
  }

  interface CandidateImage {
    imageUrl: string;
    title: string;
    sourceUrl: string;
  }

  const candidatePool: CandidateImage[] = [];

  // 2. Fetch public image candidates in parallel from Wikipedia, Wikimedia Commons, and grounded webpages
  const wikiTask = (async () => {
    try {
      const apiUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
        searchSubject
      )}&gsrlimit=4&prop=pageimages|info&inprop=url&pithumbsize=1000&format=json&origin=*`;
      const res = await safeFetchPublicUrl(apiUrl, 'json', 400_000);
      const data = JSON.parse(res.buffer.toString('utf8')) as {
        query?: {
          pages?: Record<
            string,
            {
              title?: string;
              fullurl?: string;
              thumbnail?: { source?: string };
            }
          >;
        };
      };
      const pages = Object.values(data.query?.pages || {});
      for (const p of pages) {
        const src = p.thumbnail?.source?.trim();
        if (src && src.startsWith('https://')) {
          candidatePool.push({
            imageUrl: src,
            title: p.title?.trim() || searchSubject,
            sourceUrl: p.fullurl?.trim() || 'https://en.wikipedia.org/',
          });
        }
      }
    } catch {
      // ignore wikipedia error
    }
  })();

  const commonsTask = (async () => {
    try {
      const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(
        searchSubject
      )}&gsrlimit=5&prop=imageinfo&iiprop=url|mime&iiurlwidth=1000&format=json&origin=*`;
      const res = await safeFetchPublicUrl(apiUrl, 'json', 400_000);
      const data = JSON.parse(res.buffer.toString('utf8')) as {
        query?: {
          pages?: Record<
            string,
            {
              title?: string;
              imageinfo?: Array<{
                url?: string;
                thumburl?: string;
                descriptionurl?: string;
                mime?: string;
              }>;
            }
          >;
        };
      };
      const pages = Object.values(data.query?.pages || {});
      for (const p of pages) {
        const info = p.imageinfo?.[0];
        if (!info || !/^image\/(jpeg|jpg|png|webp|gif)$/i.test(info.mime || '')) continue;
        const imgUrl = (info.thumburl || info.url || '').trim();
        if (imgUrl && imgUrl.startsWith('https://')) {
          candidatePool.push({
            imageUrl: imgUrl,
            title: (p.title || searchSubject).replace(/^File:/i, '').replace(/\.[^.]+$/, ''),
            sourceUrl: info.descriptionurl || imgUrl,
          });
        }
      }
    } catch {
      // ignore commons error
    }
  })();

  const ogTasks = groundingSources.slice(0, 4).map(async (src) => {
    try {
      const res = await safeFetchPublicUrl(src.uri, 'html', 350_000);
      const html = res.buffer.toString('utf8');
      const imgs = extractMetaImageUrlsFromHtml(html, res.finalUrl);
      for (const imgUrl of imgs.slice(0, 2)) {
        candidatePool.push({
          imageUrl: imgUrl,
          title: src.title || searchSubject,
          sourceUrl: res.finalUrl,
        });
      }
    } catch {
      // ignore individual webpage fetch errors
    }
  });

  await Promise.allSettled([wikiTask, commonsTask, ...ogTasks]);

  // 3. Deduplicate and download verified images safely into base64 data URLs for reliable rendering & sharing
  const seenUrls = new Set<string>();
  const fetchedImages: FetchedWebImage[] = [];

  for (const cand of candidatePool) {
    if (fetchedImages.length >= 3) break;
    if (seenUrls.has(cand.imageUrl)) continue;
    seenUrls.add(cand.imageUrl);

    try {
      const dl = await safeFetchPublicUrl(cand.imageUrl, 'image', 4_500_000);
      if (dl.buffer.byteLength < 1200) continue; // skip tiny spacer/tracking pixels
      const mime = dl.contentType.split(';')[0].trim() || 'image/jpeg';
      const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
      fetchedImages.push({
        imageUrl: `data:${normalizedMime};base64,${dl.buffer.toString('base64')}`,
        title: cand.title || searchSubject,
        sourceUrl: cand.sourceUrl,
      });
    } catch {
      // skip inaccessible or invalid candidate image
    }
  }

  const combinedSourcesMap = new Map<string, AgentGroundingSource>();
  for (const img of fetchedImages) {
    if (img.sourceUrl && !combinedSourcesMap.has(img.sourceUrl)) {
      combinedSourcesMap.set(img.sourceUrl, {
        title: img.title || 'Image Source',
        uri: img.sourceUrl,
      });
    }
  }
  for (const s of groundingSources) {
    if (!combinedSourcesMap.has(s.uri)) {
      combinedSourcesMap.set(s.uri, s);
    }
  }
  const sources = Array.from(combinedSourcesMap.values()).slice(0, 6);

  if (fetchedImages.length === 0) {
    return {
      title: `Internet Image Search: ${searchSubject}`,
      artifactType: 'text',
      reply:
        captionText ||
        `I searched public internet sources for "${searchSubject}" but could not find a directly downloadable public photo. Try specifying the exact public figure, brand, or landmark name—or ask me to generate an image using Nano Banana.`,
      ...(sources.length > 0 ? { sources } : {}),
    };
  }

  const replyLines = [
    captionText || `Fetched ${fetchedImages.length} image(s) for **${searchSubject}** from public internet sources.`,
    'You can **Share**, **Copy**, or **Download** any of the images below.',
  ];

  return {
    title: searchSubject,
    artifactType: 'image',
    imageUrl: fetchedImages[0].imageUrl,
    fetchedImages,
    reply: replyLines.join('\n\n'),
    ...(sources.length > 0 ? { sources } : {}),
  };
}

interface AgencyNewsItem {
  title: string;
  agency: string;
  pubDate: string;
  ts: number;
  link: string;
  category: string;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseGoogleNewsRss(xml: string, category: string): AgencyNewsItem[] {
  const items: AgencyNewsItem[] = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xml)) !== null && items.length < 10) {
    const block = match[1];
    const titleRaw = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
    const linkRaw = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i)?.[1] || '';
    const pubDateRaw = block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
    const sourceRaw = block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/i)?.[1] || '';

    const fullTitle = decodeXmlEntities(titleRaw);
    const link = decodeXmlEntities(linkRaw);
    const pubDateStr = decodeXmlEntities(pubDateRaw);
    const agencyFromTag = decodeXmlEntities(sourceRaw);

    if (!fullTitle || !link || !link.startsWith('https://')) continue;

    // Google News titles often end with " - Source Name"
    let cleanTitle = fullTitle;
    let agency = agencyFromTag;
    if (!agency && fullTitle.includes(' - ')) {
      const idx = fullTitle.lastIndexOf(' - ');
      if (idx > 12) {
        cleanTitle = fullTitle.slice(0, idx).trim();
        agency = fullTitle.slice(idx + 3).trim();
      }
    }

    const parsedTs = pubDateStr ? Date.parse(pubDateStr) : 0;
    items.push({
      title: cleanTitle,
      agency: agency || 'News Agency',
      pubDate: Number.isFinite(parsedTs) && parsedTs > 0 ? new Date(parsedTs).toUTCString() : pubDateStr,
      ts: Number.isFinite(parsedTs) ? parsedTs : 0,
      link,
      category,
    });
  }

  return items;
}

function extractTopicForAgencies(prompt: string): string {
  const cleaned = prompt
    .replace(
      /\b(please|can\s+you|could\s+you|tell\s+me|give\s+me|show\s+me|fetch|get|share|find|search|latest|recent|today|current|short|powerful|sorted|summary|summarize|accumulate|connect|from\s+all|all\s+news|news\s+agency|wikipedia|and\s+share)\b/gi,
      ' '
    )
    .replace(/[?!.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || prompt.trim()).slice(0, 110);
}

function shouldGatherExternalIntelligence(prompt: string, greetingOnly: boolean): boolean {
  if (greetingOnly) return false;
  const lower = prompt.trim().toLowerCase();
  const hasExternalTrigger =
    /\b(news|headline|headlines|breaking|wikipedia|wiki|agency|agencies|reuters|bloomberg|pti|bbc|mint|economic\s*times|mine|mines|mining|mineral|minerals|auction|auctions|e-auction|eauction|mstc|ibm|indian\s+bureau\s+of\s+mines|ministry\s+of\s+mines|dgms|coal|iron\s*ore|bauxite|manganese|chromite|limestone|copper|aluminium|aluminum|zinc|lead|nickel|lithium|steel|metal|metals|lme|mcx|nse|bse|sensex|nifty|share\s*market|stock\s*market|share\s*price|stock\s*price|stocks?|shares?|commodity|commodities|price|prices|rate|rates|tender|tenders|nmdc|vedanta|hindalco|coal\s*india|tata\s*steel|jsw|jspl|sail|nalco|hindustan\s*zinc|moil|gmdc|kiocl|gold|silver|global|india|economy|gdp|inflation|rbi|policy|regulation|who\s+is|what\s+is)\b/i.test(
      lower
    );
  if (hasExternalTrigger) return true;

  const isPureInternalAppQuery =
    /\b(attendance|present|absent|clock[- ]?in|clock[- ]?out|break|working\s+right\s+now|my\s+tasks|assigned\s+to\s+me|overdue\s+tasks|support\s+ticket|share\s+folder|whatsapp\s+queue|kpi\s+leaderboard|score\s+event|audit\s+log|calendar\s+todo|directory)\b/i.test(
      lower
    );
  if (isPureInternalAppQuery) return false;

  // For general knowledge / current event questions longer than 2 words, enrich if possible
  return lower.split(/\s+/).filter(Boolean).length >= 3;
}

const MARKET_TICKER_RULES: Array<{ pattern: RegExp; symbol: string; label: string }> = [
  { pattern: /\bnmdc\b/i, symbol: 'NMDC.NS', label: 'NMDC Ltd (NSE)' },
  { pattern: /\bcoal\s*india\b/i, symbol: 'COALINDIA.NS', label: 'Coal India Ltd (NSE)' },
  { pattern: /\bvedanta\b/i, symbol: 'VEDL.NS', label: 'Vedanta Ltd (NSE)' },
  { pattern: /\bhindalco\b/i, symbol: 'HINDALCO.NS', label: 'Hindalco Industries (NSE)' },
  { pattern: /\btata\s*steel\b/i, symbol: 'TATASTEEL.NS', label: 'Tata Steel Ltd (NSE)' },
  { pattern: /\bjsw(\s*steel)?\b/i, symbol: 'JSWSTEEL.NS', label: 'JSW Steel Ltd (NSE)' },
  { pattern: /\b(jindal\s*steel|jspl)\b/i, symbol: 'JINDALSTEL.NS', label: 'Jindal Steel & Power (NSE)' },
  { pattern: /\bsail\b/i, symbol: 'SAIL.NS', label: 'SAIL (NSE)' },
  { pattern: /\bhindustan\s*zinc\b/i, symbol: 'HINDZINC.NS', label: 'Hindustan Zinc (NSE)' },
  { pattern: /\bnalco\b/i, symbol: 'NATIONALUM.NS', label: 'NALCO (NSE)' },
  { pattern: /\bhindustan\s*copper\b/i, symbol: 'HINDCOPPER.NS', label: 'Hindustan Copper (NSE)' },
  { pattern: /\bmoil\b/i, symbol: 'MOIL.NS', label: 'MOIL Ltd (NSE)' },
  { pattern: /\bgmdc\b/i, symbol: 'GMDCLTD.NS', label: 'GMDC Ltd (NSE)' },
  { pattern: /\bkiocl\b/i, symbol: 'KIOCL.NS', label: 'KIOCL Ltd (NSE)' },
  { pattern: /\bcopper\b/i, symbol: 'HG=F', label: 'Copper Futures (COMEX/Global)' },
  { pattern: /\balumini?um\b/i, symbol: 'ALI=F', label: 'Aluminium Futures' },
  { pattern: /\bgold\b/i, symbol: 'GC=F', label: 'Gold Futures' },
  { pattern: /\bsilver\b/i, symbol: 'SI=F', label: 'Silver Futures' },
  { pattern: /\biron\s*ore\b/i, symbol: 'TIO=F', label: 'Iron Ore 62% Fe CFR Futures' },
];

async function fetchYahooMarketSnapshot(
  symbol: string,
  label: string
): Promise<{ line: string; source: AgentGroundingSource } | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      symbol
    )}?range=5d&interval=1d`;
    const res = await safeFetchPublicUrl(url, 'json', 120_000);
    const parsed = JSON.parse(res.buffer.toString('utf8')) as {
      chart?: {
        result?: Array<{
          meta?: {
            currency?: string;
            exchangeName?: string;
            regularMarketPrice?: number;
            chartPreviousClose?: number;
            regularMarketDayHigh?: number;
            regularMarketDayLow?: number;
            regularMarketTime?: number;
          };
        }>;
      };
    };
    const meta = parsed.chart?.result?.[0]?.meta;
    if (!meta || typeof meta.regularMarketPrice !== 'number') return null;

    const price = meta.regularMarketPrice;
    const prev = typeof meta.chartPreviousClose === 'number' ? meta.chartPreviousClose : price;
    const diff = price - prev;
    const pct = prev > 0 ? (diff / prev) * 100 : 0;
    const sign = diff >= 0 ? '+' : '';
    const marketTime = meta.regularMarketTime
      ? new Date(meta.regularMarketTime * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
      : 'Latest';

    const line = `- ${label} [${symbol}]: ${meta.currency || ''} ${price.toFixed(
      2
    )} (${sign}${diff.toFixed(2)}, ${sign}${pct.toFixed(2)}%) | Day Range: ${
      typeof meta.regularMarketDayLow === 'number' ? meta.regularMarketDayLow.toFixed(2) : '-'
    }-${typeof meta.regularMarketDayHigh === 'number' ? meta.regularMarketDayHigh.toFixed(2) : '-'} | ${
      meta.exchangeName || 'Exchange'
    } @ ${marketTime}`;

    return {
      line,
      source: {
        title: `${label} Live Market Quote`,
        uri: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`,
      },
    };
  } catch {
    return null;
  }
}

async function gatherLiveAgencyIntelligence(prompt: string): Promise<{
  contextBlock: string;
  sources: AgentGroundingSource[];
}> {
  const lower = prompt.toLowerCase();
  const topic = extractTopicForAgencies(prompt);

  const wantsMiningAuction =
    /\b(mine|mines|mining|mineral|minerals|auction|auctions|e-auction|eauction|mstc|ibm|indian\s+bureau\s+of\s+mines|ministry\s+of\s+mines|dgms|coal|iron\s*ore|bauxite|manganese|chromite|limestone|tender|tenders|royalty|lease|block|blocks|kejmin)\b/i.test(
      lower
    );
  const wantsMetalOrShareMarket =
    /\b(metal|metals|market|lme|mcx|nse|bse|sensex|nifty|share|shares|stock|stocks|equity|commodity|commodities|price|prices|rate|rates|copper|aluminium|aluminum|zinc|lead|nickel|lithium|steel|hrc|billet|gold|silver|nmdc|vedanta|hindalco|coal\s*india|tata\s*steel|jsw|jspl|sail|nalco|hindustan\s*zinc|moil|gmdc|kiocl)\b/i.test(
      lower
    );

  const wikiSnippets: string[] = [];
  const wikiSources: AgentGroundingSource[] = [];
  const newsItems: AgencyNewsItem[] = [];
  const marketLines: string[] = [];
  const marketSources: AgentGroundingSource[] = [];

  const tasks: Array<Promise<void>> = [];

  // 1. Wikipedia Knowledge & Background Task
  tasks.push(
    (async () => {
      try {
        const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          topic
        )}&srlimit=2&utf8=&format=json&origin=*`;
        const searchRes = await safeFetchPublicUrl(searchUrl, 'json', 200_000);
        const searchData = JSON.parse(searchRes.buffer.toString('utf8')) as {
          query?: { search?: Array<{ title?: string; snippet?: string }> };
        };
        const hits = searchData.query?.search || [];
        for (const hit of hits.slice(0, 2)) {
          const pageTitle = hit.title?.trim();
          if (!pageTitle) continue;
          const slug = encodeURIComponent(pageTitle.replace(/\s+/g, '_'));
          try {
            const sumRes = await safeFetchPublicUrl(
              `https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`,
              'json',
              180_000
            );
            const sumData = JSON.parse(sumRes.buffer.toString('utf8')) as {
              title?: string;
              extract?: string;
              content_urls?: { desktop?: { page?: string } };
            };
            const pageUrl =
              sumData.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${slug}`;
            if (sumData.extract) {
              wikiSnippets.push(`- [Wikipedia: ${sumData.title || pageTitle}] ${sumData.extract.slice(0, 420)}`);
              wikiSources.push({ title: `Wikipedia: ${sumData.title || pageTitle}`, uri: pageUrl });
            }
          } catch {
            const cleanSnip = decodeXmlEntities(hit.snippet || '');
            if (cleanSnip) {
              wikiSnippets.push(`- [Wikipedia: ${pageTitle}] ${cleanSnip}`);
              wikiSources.push({
                title: `Wikipedia: ${pageTitle}`,
                uri: `https://en.wikipedia.org/wiki/${slug}`,
              });
            }
          }
        }
      } catch {
        // ignore wikipedia failures
      }
    })()
  );

  // 2. Multi-Agency News Wire (Reuters, Bloomberg, PTI, Economic Times, Mint, BBC, Mining.com, etc.)
  const fetchRssFeed = async (query: string, category: string, region: 'IN' | 'US') => {
    try {
      const geo =
        region === 'IN' ? 'hl=en-IN&gl=IN&ceid=IN:en' : 'hl=en-US&gl=US&ceid=US:en';
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&${geo}`;
      const res = await safeFetchPublicUrl(rssUrl, 'xml', 350_000);
      const parsed = parseGoogleNewsRss(res.buffer.toString('utf8'), category);
      newsItems.push(...parsed);
    } catch {
      // ignore individual RSS failure
    }
  };

  tasks.push(fetchRssFeed(topic, 'General News Wire', 'IN'));

  // 3. Mining & Mineral E-Auction Agencies Feed (Ministry of Mines, IBM, MSTC, DGMS, Mining.com, BigMint)
  if (wantsMiningAuction) {
    const miningQuery = `${topic} (mining OR "Ministry of Mines" OR "Indian Bureau of Mines" OR MSTC OR "e-auction" OR "mineral block" OR mining.com OR bigmint OR coal OR "iron ore")`;
    tasks.push(fetchRssFeed(miningQuery, 'Mines & Auction Agency', 'IN'));
  }

  // 4. Metal Market & Mining Share Market Feed + Live Exchange Quotes
  if (wantsMetalOrShareMarket) {
    const marketQuery = `${topic} (LME OR MCX OR "metal market" OR "share price" OR NSE OR BSE OR moneycontrol OR "iron ore" OR steel OR copper OR aluminium OR "mining stocks")`;
    tasks.push(fetchRssFeed(marketQuery, 'Metal & Share Market', 'US'));

    const matchedTickers = MARKET_TICKER_RULES.filter((r) => r.pattern.test(prompt));
    const tickersToFetch =
      matchedTickers.length > 0
        ? matchedTickers.slice(0, 5)
        : [
            { symbol: 'NMDC.NS', label: 'NMDC Ltd (NSE)' },
            { symbol: 'COALINDIA.NS', label: 'Coal India Ltd (NSE)' },
            { symbol: 'TATASTEEL.NS', label: 'Tata Steel Ltd (NSE)' },
            { symbol: 'HG=F', label: 'Copper Futures (Global)' },
          ];

    for (const tk of tickersToFetch) {
      tasks.push(
        fetchYahooMarketSnapshot(tk.symbol, tk.label).then((snap) => {
          if (snap) {
            marketLines.push(snap.line);
            marketSources.push(snap.source);
          }
        })
      );
    }
  }

  await Promise.race([
    Promise.allSettled(tasks),
    new Promise<void>((resolve) => setTimeout(resolve, 3800)),
  ]);

  // Sort accumulated news newest-first and deduplicate similar titles
  const seenTitles = new Set<string>();
  const sortedNews = [...newsItems]
    .sort((a, b) => b.ts - a.ts)
    .filter((item) => {
      const norm = item.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .slice(0, 60);
      if (!norm || seenTitles.has(norm)) return false;
      seenTitles.add(norm);
      return true;
    })
    .slice(0, 14);

  const sections: string[] = [];
  if (marketLines.length > 0) {
    sections.push('[LIVE MINING SHARE & METAL EXCHANGE QUOTES]', ...marketLines);
  }
  if (sortedNews.length > 0) {
    sections.push(
      '[LIVE NEWS, MINING, AUCTION & MARKET AGENCIES FEED (Sorted Newest First)]',
      ...sortedNews.map(
        (n) => `- [${n.category} | ${n.agency} | ${n.pubDate || 'Recent'}] ${n.title}`
      )
    );
  }
  if (wikiSnippets.length > 0) {
    sections.push('[WIKIPEDIA & REFERENCE AGENCIES]', ...wikiSnippets);
  }

  const combinedSources: AgentGroundingSource[] = [
    ...marketSources,
    ...wikiSources,
    ...sortedNews.slice(0, 6).map((n) => ({
      title: `${n.agency}: ${n.title.slice(0, 60)}`,
      uri: n.link,
    })),
  ];

  const uniqueSources: AgentGroundingSource[] = [];
  const seenSrcUris = new Set<string>();
  for (const s of combinedSources) {
    if (!s.uri || !/^https?:\/\//i.test(s.uri) || seenSrcUris.has(s.uri)) continue;
    seenSrcUris.add(s.uri);
    uniqueSources.push(s);
    if (uniqueSources.length >= 6) break;
  }

  return {
    contextBlock: sections.join('\n'),
    sources: uniqueSources,
  };
}

function extractGroundingSources(response: unknown): AgentGroundingSource[] {
  const candidate = (response as { candidates?: Array<{ groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> } }> })?.candidates?.[0];
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set<string>();
  const out: AgentGroundingSource[] = [];
  for (const ch of chunks) {
    const uri = ch?.web?.uri?.trim() || '';
    if (!uri || !/^https?:\/\//i.test(uri) || seen.has(uri)) continue;
    seen.add(uri);
    out.push({
      title: ch?.web?.title?.trim() || uri,
      uri,
    });
    if (out.length >= 6) break;
  }
  return out;
}

const STITCH_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: 'Short project title (2 to 6 words).' },
    reply: {
      type: Type.STRING,
      description: 'Concise 2-sentence summary explaining the UI design, layout, palette, and user flow.',
    },
    stitch: {
      type: Type.OBJECT,
      properties: {
        appName: { type: Type.STRING },
        platform: { type: Type.STRING, description: 'One of: web, mobile.' },
        styleSummary: { type: Type.STRING },
        palette: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '4 to 5 hex color codes used in the design.',
        },
        fonts: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '1 to 2 Google Font families used in the design.',
        },
        designMd: {
          type: Type.STRING,
          description: 'Clean Markdown DESIGN.md specification covering color tokens, typography, spacing, and components.',
        },
        screens: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              role: { type: Type.STRING },
              html: {
                type: Type.STRING,
                description:
                  'Complete self-contained HTML5 document using Tailwind CSS CDN (<script src="https://cdn.tailwindcss.com"></script>) and Google Fonts with realistic UI copy, crisp SVG icons, and optional lightweight interactive DOM JS.',
              },
              reactCode: {
                type: Type.STRING,
                description: 'Clean React + Tailwind TypeScript component implementation for this screen.',
              },
            },
            required: ['name', 'role', 'html'],
          },
        },
      },
      required: ['appName', 'platform', 'styleSummary', 'palette', 'fonts', 'designMd', 'screens'],
    },
  },
  required: ['title', 'reply', 'stitch'],
};

function wrapHtmlIfFragment(rawHtml: string, appTitle: string): string {
  const trimmed = (rawHtml || '').trim();
  if (!trimmed) return '';
  if (/<html[\s>]/i.test(trimmed) && /<body[\s>]/i.test(trimmed)) {
    return trimmed;
  }
  const safeTitle = appTitle.replace(/[<>]/g, '').slice(0, 60) || 'Stitch UI Preview';
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${safeTitle}</title>`,
    '  <script src="https://cdn.tailwindcss.com"></script>',
    '</head>',
    '<body class="min-h-screen bg-slate-50 text-slate-900 antialiased">',
    trimmed,
    '</body>',
    '</html>',
  ].join('\n');
}

function sanitizeStitchResult(raw: unknown): AgentRunResult {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawStitch =
    obj.stitch && typeof obj.stitch === 'object' ? (obj.stitch as Record<string, unknown>) : {};

  const appName =
    typeof rawStitch.appName === 'string' && rawStitch.appName.trim()
      ? rawStitch.appName.trim().slice(0, 80)
      : typeof obj.title === 'string' && obj.title.trim()
      ? obj.title.trim().slice(0, 80)
      : 'Stitch UI Design';

  const platform: 'web' | 'mobile' =
    typeof rawStitch.platform === 'string' && rawStitch.platform.trim().toLowerCase() === 'mobile'
      ? 'mobile'
      : 'web';

  const styleSummary =
    typeof rawStitch.styleSummary === 'string' && rawStitch.styleSummary.trim()
      ? rawStitch.styleSummary.trim().slice(0, 280)
      : 'Clean production-ready UI design system.';

  const palette = Array.isArray(rawStitch.palette)
    ? rawStitch.palette
        .map((c) => (typeof c === 'string' ? c.trim() : ''))
        .filter((c) => /^#[0-9a-f]{3,8}$/i.test(c))
        .slice(0, 6)
    : [];

  const fonts = Array.isArray(rawStitch.fonts)
    ? rawStitch.fonts
        .map((f) => (typeof f === 'string' ? f.trim().slice(0, 48) : ''))
        .filter(Boolean)
        .slice(0, 3)
    : [];

  const designMd =
    typeof rawStitch.designMd === 'string' && rawStitch.designMd.trim()
      ? rawStitch.designMd.trim().slice(0, 12000)
      : `# ${appName} Design System\n\n${styleSummary}`;

  const rawScreens = Array.isArray(rawStitch.screens) ? rawStitch.screens : [];
  const screens: AgentStitchScreen[] = rawScreens
    .slice(0, 3)
    .map((sc, idx): AgentStitchScreen | null => {
      const s = (sc && typeof sc === 'object' ? sc : {}) as Record<string, unknown>;
      const rawHtml = typeof s.html === 'string' ? s.html : '';
      const html = wrapHtmlIfFragment(rawHtml, appName).slice(0, 45000);
      if (!html) return null;
      return {
        name:
          typeof s.name === 'string' && s.name.trim()
            ? s.name.trim().slice(0, 64)
            : `Screen ${idx + 1}`,
        role:
          typeof s.role === 'string' && s.role.trim()
            ? s.role.trim().slice(0, 64)
            : idx === 0
            ? 'Primary Screen'
            : 'Secondary View',
        html,
        ...(typeof s.reactCode === 'string' && s.reactCode.trim()
          ? { reactCode: s.reactCode.trim().slice(0, 30000) }
          : {}),
      };
    })
    .filter((x): x is AgentStitchScreen => x !== null);

  if (screens.length === 0) {
    throw new Error('No UI screens were generated.');
  }

  return {
    title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 120) : appName,
    reply:
      typeof obj.reply === 'string' && obj.reply.trim()
        ? obj.reply.trim()
        : `Generated **${appName}** (${screens.length} interactive screen${screens.length > 1 ? 's' : ''}) with Tailwind HTML, React code, and DESIGN.md tokens.`,
    artifactType: 'stitch',
    stitch: {
      appName,
      platform,
      styleSummary,
      palette: palette.length > 0 ? palette : ['#0F172A', '#2563EB', '#F8FAFC', '#10B981'],
      fonts: fonts.length > 0 ? fonts : ['Plus Jakarta Sans', 'Inter'],
      designMd,
      screens,
    },
  };
}

async function runStitchDesignTask(params: {
  prompt: string;
  history: AgentHistoryTurn[];
  context: AgentWorkspaceContext;
  attachments: AgentAttachmentInput[];
}): Promise<AgentRunResult> {
  const { freeKey, paidKey } = getKeyPools();
  const paidCustomModel = cleanKey(process.env.GEMINI_PAID_MODEL);
  const attempts: TierAttempt[] = [];
  if (paidKey) {
    if (paidCustomModel && /^gemini-[a-z0-9.-]+$/i.test(paidCustomModel)) {
      attempts.push({
        tier: 'paid',
        apiKey: paidKey,
        model: paidCustomModel,
        thinkingLevel: ThinkingLevel.HIGH,
      });
    }
    attempts.push({
      tier: 'paid',
      apiKey: paidKey,
      model: 'gemini-4-neon',
      thinkingLevel: ThinkingLevel.HIGH,
    });
    attempts.push({
      tier: 'paid',
      apiKey: paidKey,
      model: 'gemini-4-hydrogen',
      thinkingLevel: ThinkingLevel.HIGH,
    });
  }
  if (freeKey) {
    attempts.push({
      tier: 'free',
      apiKey: freeKey,
      model: 'gemini-4-hydrogen',
      thinkingLevel: ThinkingLevel.HIGH,
    });
    attempts.push({
      tier: 'free',
      apiKey: freeKey,
      model: 'gemini-4-hydrogen',
      thinkingLevel: ThinkingLevel.LOW,
    });
  }

  if (attempts.length === 0) {
    throw Object.assign(
      new Error(
        'Gemini API key is not configured on the server. Add GEMINI_API_KEY (or GEMINI_PAID_API_KEY) in Settings > Secrets.'
      ),
      { httpStatus: 503 }
    );
  }

  const stitchInstruction = [
    'You are Google Stitch UI Architect inside KEJMIN OPS.',
    'Convert the user request (and any attached wireframe/screenshot) into a high-craft, modern, interactive UI design system + working screens.',
    'Design & Code Rules:',
    '1. Generate 2 cohesive screens (e.g., Primary View + Secondary Detail/Workflow or Alternate Variant) unless the user asks for 1 screen.',
    '2. Every screen `html` MUST be a complete, self-contained HTML5 document (`<!DOCTYPE html>`) loading `<script src="https://cdn.tailwindcss.com"></script>` and matching Google Fonts (`<link rel="stylesheet" href="https://fonts.googleapis.com/css2?...">`).',
    '3. Intentional typography, crisp whitespace, clear hierarchy, high contrast, zero generic rainbow gradients, zero Lorem Ipsum (use realistic domain content, metrics, labels).',
    '4. Use inline SVG icons or clean CSS bars/charts inside the HTML—never reference broken `/assets/...` or random external stock photo URLs that might fail to load.',
    '5. Include lightweight vanilla JS inside `<script>` tags so tabs, filters, modals, toggles, or cards feel alive when the user clicks them in the preview. NEVER use `window.alert`, `window.confirm`, or `window.open`.',
    '6. Also provide clean React + Tailwind TSX code in `reactCode` for each screen and a concise portable `designMd` spec.',
    `Workspace context: ${params.context.userName} (${params.context.userRole}, ${params.context.userBranch || 'General'}).`,
  ].join('\n');

  const historyBlock = params.history.length
    ? `Previous Conversation:\n${params.history
        .slice(-6)
        .map((h) => `${h.role === 'user' ? 'User' : 'Krishna 2.0'}: ${h.text.slice(0, 1200)}`)
        .join('\n')}\n\n`
    : '';

  const textPrompt = `${historyBlock}Design Request:\n${params.prompt}`;
  const mediaParts = params.attachments
    .filter(
      (a) =>
        typeof a.base64Data === 'string' &&
        a.base64Data.length > 0 &&
        /^(image\/(png|jpeg|jpg|webp|gif)|application\/pdf)$/i.test(a.mimeType)
    )
    .map((a) => ({
      inlineData: {
        mimeType: a.mimeType === 'image/jpg' ? 'image/jpeg' : a.mimeType,
        data: a.base64Data!.slice(0, 6_000_000),
      },
    }));

  const contentsPayload =
    mediaParts.length > 0 ? { parts: [...mediaParts, { text: textPrompt }] } : textPrompt;

  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      const ai = new GoogleGenAI({
        apiKey: attempt.apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: contentsPayload,
        config: {
          systemInstruction: stitchInstruction,
          thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
          responseMimeType: 'application/json',
          responseSchema: STITCH_RESPONSE_SCHEMA,
        },
      });
      const rawText = (response.text ?? '').trim();
      if (!rawText) throw new Error('Empty Stitch response received.');
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
        parsed = JSON.parse(stripped);
      }
      return sanitizeStitchResult(parsed);
    } catch (err: unknown) {
      lastError = err;
    }
  }

  const formatted = formatGeminiError(lastError);
  throw Object.assign(new Error(formatted.message), { httpStatus: formatted.status });
}

function resolveIsoDateString(rawDate: string | undefined, fallbackIso: string): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(fallbackIso)
    ? fallbackIso
    : new Date().toISOString().slice(0, 10);
  const val = (rawDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
    return val;
  }
  const lower = val.toLowerCase();
  if (lower === 'tomorrow' || lower.includes('tomorrow')) {
    const d = new Date(`${base}T00:00:00Z`);
    if (!Number.isNaN(d.getTime())) {
      d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString().slice(0, 10);
    }
  }
  if (lower.includes('next week')) {
    const d = new Date(`${base}T00:00:00Z`);
    if (!Number.isNaN(d.getTime())) {
      d.setUTCDate(d.getUTCDate() + 7);
      return d.toISOString().slice(0, 10);
    }
  }
  return base;
}

function isPureCapabilityQuery(lower: string): boolean {
  const clean = lower.replace(/[?!.,]/g, '').trim();
  return /^(what\s+(can\s+you\s+do|are\s+your\s+capabilities|do\s+you\s+do|features\s+do\s+you\s+have)|tell\s+me\s+your\s+capabilities|capabilities|features|help)\b/i.test(
    clean
  );
}

function isTodoOrReminderIntent(prompt: string, mode: AgentCreationMode): boolean {
  if (
    mode === 'chart' ||
    mode === 'table' ||
    mode === 'document' ||
    mode === 'image' ||
    mode === 'web_image' ||
    mode === 'stitch'
  ) {
    return false;
  }
  const lower = prompt.trim().toLowerCase();
  if (isPureCapabilityQuery(lower)) return false;

  if (
    /\b(set|create|add|make|schedule|put|write|save|keep|help\s+(me\s+)?to\s+set|can\s+you\s+(help\s+to\s+)?(set|add))\b.{0,45}\b(a\s+|an\s+|my\s+|new\s+|the\s+)?(reminder|reminders|to[- ]?do|todo|to[- ]?do\s+list|todo\s+list|task\s+list)\b/i.test(
      lower
    ) ||
    /\bremind\s+(me|us|user)\b/i.test(lower) ||
    /\b(to[- ]?do|todo)\s*(list|item|items)?\s*(for|to|about|:)/i.test(lower) ||
    /\breminder\s+(for|to|about|on|at|:)/i.test(lower)
  ) {
    return true;
  }
  return false;
}

function isReportPullIntent(prompt: string, mode: AgentCreationMode): boolean {
  if (mode === 'document') return true;
  const lower = prompt.trim().toLowerCase();
  if (isPureCapabilityQuery(lower)) return false;
  if (
    /\b(pull|export|download|share|generate|create|get|prepare|compile|fetch|give\s+me|send\s+me|can\s+you\s+pull)\b.{0,55}\b(report|reports|attendance|tasks?|kpi|scores?|tickets?|directory|employees?|summary|audit|register|statement|roster)\b/i.test(
      lower
    ) ||
    /\b(attendance|task|tasks|kpi|score|scores|ticket|tickets|employee|monthly|weekly|daily|branch|audit|operations|performance)\s+(report|summary|sheet|export)\b/i.test(
      lower
    ) ||
    /\b(pull|share|download)\s+(the\s+)?report\b/i.test(lower)
  ) {
    return true;
  }
  return false;
}

function isFileCreationIntent(prompt: string): boolean {
  const lower = prompt.trim().toLowerCase();
  return (
    /\b(create|make|write|generate|build|compile|code|draft|prepare|share|download|can\s+you\s+(create|write|compile|make))\b.{0,55}\b(html|htm|webpage|web\s+page|website|css|javascript|js|typescript|ts|react|tsx|svg|json|csv|sql|python|py|xml|yaml|markdown|md|script|template|file|code)\b/i.test(
      lower
    ) ||
    /\b(html|htm|svg|script|template)\s+(file|code|page|document)\b/i.test(lower) ||
    /\b(compile|share)\s+(it|file|code|html)\s+(for\s+download|and\s+share)\b/i.test(lower) ||
    /\b(creating\s+any\s+file|file\s+in\s+chart|file\s+in\s+chat)\b/i.test(lower)
  );
}

function isAttendanceActionIntent(prompt: string): {
  isAction: boolean;
  actionType?: 'start_break' | 'end_break' | 'clock_in' | 'clock_out';
} {
  const lower = prompt.trim().toLowerCase();
  if (isPureCapabilityQuery(lower)) return { isAction: false };

  // Break actions: start break / add break
  if (
    /\b(add\s+break|start\s+break|take\s+(a\s+)?break|go\s+on\s+break|begin\s+break|put\s+me\s+on\s+break|just\s+add\s+break|break\s+start)\b/i.test(
      lower
    ) ||
    /^(break|take\s+break|start\s+break|on\s+break|add\s+break|now\s+just\s+add\s+break|ok\s+now\s+just\s+add\s+break)$/i.test(lower)
  ) {
    return { isAction: true, actionType: 'start_break' };
  }

  // End break actions
  if (
    /\b(end\s+break|stop\s+break|finish\s+break|resume(\s+work)?|back\s+from\s+break|back\s+to\s+work|close\s+break|break\s+(is\s+)?over|done\s+with\s+break)\b/i.test(
      lower
    ) ||
    /^(end\s+break|resume|back\s+to\s+work)$/i.test(lower)
  ) {
    return { isAction: true, actionType: 'end_break' };
  }

  // Clock in actions
  if (
    /\b(clock\s*in|punch\s*in|check\s*in|start\s+(my\s+)?shift|mark\s+me\s+present)\b/i.test(
      lower
    ) ||
    /^(clock\s*in|punch\s*in|check\s*in)$/i.test(lower)
  ) {
    return { isAction: true, actionType: 'clock_in' };
  }

  // Clock out actions
  if (
    /\b(clock\s*out|punch\s*out|check\s*out|end\s+(my\s+)?shift|sign\s*out|done\s+for\s+(the\s+)?day)\b/i.test(
      lower
    ) ||
    /^(clock\s*out|punch\s*out|check\s*out)$/i.test(lower)
  ) {
    return { isAction: true, actionType: 'clock_out' };
  }

  return { isAction: false };
}

function isTaskCreationActionIntent(prompt: string): {
  isAction: boolean;
  title?: string;
  priority?: 'Low' | 'Medium' | 'High' | 'Critical';
} {
  const lower = prompt.trim().toLowerCase();
  if (isPureCapabilityQuery(lower)) return { isAction: false };

  const taskMatch = prompt.match(/\b(?:create|add|assign)\s+(?:a\s+|new\s+)?task\s*[:\-–—]?\s*(.+)/i);
  if (!taskMatch) return { isAction: false };

  const rest = taskMatch[1].trim();
  if (!rest || rest.length < 3) return { isAction: false };

  let priority: 'Low' | 'Medium' | 'High' | 'Critical' = 'Medium';
  if (/\b(?:priority\s*[:=]?\s*critical|critical\s+priority)\b/i.test(rest)) priority = 'Critical';
  else if (/\b(?:priority\s*[:=]?\s*high|high\s+priority)\b/i.test(rest)) priority = 'High';
  else if (/\b(?:priority\s*[:=]?\s*low|low\s+priority)\b/i.test(rest)) priority = 'Low';

  let cleanTitle = rest
    .replace(/\b(?:priority\s*[:=]?\s*(?:critical|high|medium|low)|(?:critical|high|medium|low)\s+priority)\b/gi, '')
    .replace(/\b(?:due\s*(?:at|date|on|by)?\s*[:=]?\s*[\w\d-]+)\b/gi, '')
    .trim()
    .slice(0, 140);

  if (!cleanTitle) cleanTitle = rest.slice(0, 140);

  return {
    isAction: true,
    title: cleanTitle,
    priority,
  };
}

function runAttendanceActionTask(params: {
  prompt: string;
  actionType: 'start_break' | 'end_break' | 'clock_in' | 'clock_out';
  context: AgentWorkspaceContext;
}): AgentRunResult {
  const { actionType, context } = params;
  const time = context.localTime || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const userName = context.userName || 'Employee';

  if (actionType === 'start_break') {
    return {
      title: 'Break Started',
      artifactType: 'text',
      reply: `☕ **Break started at ${time}** for ${userName}.\n\nYour break is recorded in your attendance timeline. Take your time to relax! When you are ready to resume work, just say **"end break"** or click **End break** below.`,
      executedActions: [
        {
          type: 'start_break',
          status: 'performed',
          summary: `Break started at ${time}`,
          time,
        },
      ],
    };
  }

  if (actionType === 'end_break') {
    return {
      title: 'Break Ended',
      artifactType: 'text',
      reply: `💼 **Break ended at ${time}** for ${userName}.\n\nWelcome back! Your break is closed and your active shift timer has resumed.`,
      executedActions: [
        {
          type: 'end_break',
          status: 'performed',
          summary: `Break ended at ${time}`,
          time,
        },
      ],
    };
  }

  if (actionType === 'clock_in') {
    return {
      title: 'Clocked In',
      artifactType: 'text',
      reply: `🟢 **Clocked in at ${time}** for ${userName}.\n\nYour shift has been officially started for today. Your live progress ring and punch activity are active. Have a productive day!`,
      executedActions: [
        {
          type: 'clock_in',
          status: 'performed',
          summary: `Clocked in at ${time}`,
          time,
        },
      ],
    };
  }

  return {
    title: 'Clocked Out',
    artifactType: 'text',
    reply: `🔴 **Clocked out at ${time}** for ${userName}.\n\nYour shift has been recorded and finalized for today. Thank you for your work! Have a restful evening.`,
    executedActions: [
      {
        type: 'clock_out',
        status: 'performed',
        summary: `Clocked out at ${time}`,
        time,
      },
    ],
  };
}

function runTaskCreationActionTask(params: {
  prompt: string;
  taskData: {
    title?: string;
    priority?: 'Low' | 'Medium' | 'High' | 'Critical';
    dueAt?: string;
    assignee?: string;
  };
  context: AgentWorkspaceContext;
}): AgentRunResult {
  const title = (params.taskData.title || params.prompt).trim().slice(0, 140);
  const priority = params.taskData.priority || 'Medium';
  const dueAt =
    params.context.localDate || new Date().toISOString().slice(0, 10);
  const time = params.context.localTime || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

  return {
    title: `Task Created: ${title}`,
    artifactType: 'text',
    reply: `📋 **Task created**: "${title}"\n- **Priority**: ${priority}\n- **Due Date**: ${dueAt}\n- **Branch**: ${params.context.userBranch || 'General'}\n- **Location**: ${params.context.userLocation || 'Head Office'}\n\nTask has been saved and assigned in KEJMIN OPS workflow.`,
    executedActions: [
      {
        type: 'create_task',
        status: 'performed',
        summary: `Task created: ${title} (${priority} priority)`,
        time,
        details: {
          title,
          priority,
          dueAt,
          branch: params.context.userBranch || 'General',
          location: params.context.userLocation || 'Head Office',
        },
      },
    ],
  };
}

const TODO_REMINDER_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: 'Short clear title for the reminder or to-do list (3 to 8 words).',
    },
    reply: {
      type: Type.STRING,
      description:
        'Friendly confirmation listing the reminders and/or to-do items saved for the user with dates and times.',
    },
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          kind: {
            type: Type.STRING,
            description: 'One of: reminder, todo.',
          },
          text: {
            type: Type.STRING,
            description: 'Clear actionable reminder or to-do task text (under 200 characters).',
          },
          date: {
            type: Type.STRING,
            description: 'Target date in YYYY-MM-DD format.',
          },
          time: {
            type: Type.STRING,
            description: 'Optional reminder time such as 10:00 AM or 04:30 PM.',
          },
          color: {
            type: Type.STRING,
            description: 'One of: yellow, blue, green, pink.',
          },
          priority: {
            type: Type.STRING,
            description: 'One of: Low, Medium, High.',
          },
          assignee: {
            type: Type.STRING,
            description: 'Person responsible (defaults to current user).',
          },
        },
        required: ['kind', 'text', 'date'],
      },
    },
  },
  required: ['title', 'reply', 'items'],
};

async function runTodoReminderTask(params: {
  prompt: string;
  history: AgentHistoryTurn[];
  context: AgentWorkspaceContext;
}): Promise<AgentRunResult> {
  const todayIso =
    params.context.localDate && /^\d{4}-\d{2}-\d{2}$/.test(params.context.localDate)
      ? params.context.localDate
      : new Date().toISOString().slice(0, 10);

  const profile = analyzeAttachments(params.prompt, []);
  const plan = buildRoutingPlan(params.prompt, 'checklist', params.history, profile, 'checklist');

  const instruction = [
    `You are Krishna 2.0 inside KEJMIN OPS assisting ${params.context.userName} (${params.context.userRole}).`,
    `Today's Local Date: ${todayIso}${params.context.localTime ? ` · Current Time: ${params.context.localTime}` : ''}.`,
    'The user is asking to set a reminder and/or add items to their to-do list.',
    'Rules:',
    '1. Extract every requested reminder or to-do item into `items`.',
    '2. Set `kind` to `"reminder"` if the user mentions a reminder, alert, or specific time, or `"todo"` for to-do list items.',
    `3. Resolve relative dates ("today", "tomorrow", "Monday", etc.) accurately into \`YYYY-MM-DD\` using Today = ${todayIso}.`,
    '4. If a specific time is mentioned (e.g. "at 11am", "5:30 PM", "morning"), format it cleanly in `time` (e.g. "11:00 AM").',
    '5. Set `color` to one of: `pink` (urgent/reminder), `blue` (work task), `yellow` (general to-do), `green` (completed/follow-up).',
    '6. Keep `reply` concise and helpful confirming that the reminders/to-do items have been created and synced to their workspace calendar & reminders.',
  ].join('\n');

  let lastError: unknown = null;
  for (const attempt of plan) {
    try {
      const ai = new GoogleGenAI({
        apiKey: attempt.apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: params.prompt,
        config: {
          systemInstruction: instruction,
          thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
          responseMimeType: 'application/json',
          responseSchema: TODO_REMINDER_RESPONSE_SCHEMA,
        },
      });
      const rawText = (response.text ?? '').trim();
      if (!rawText) throw new Error('Empty response for reminder task.');
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        const stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
        parsed = JSON.parse(stripped) as Record<string, unknown>;
      }

      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      const validColors = new Set(['yellow', 'blue', 'green', 'pink']);
      const todoReminders: AgentTodoReminderItem[] = rawItems
        .map((entry, idx): AgentTodoReminderItem | null => {
          const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
          const text = typeof e.text === 'string' ? e.text.trim().slice(0, 220) : '';
          if (!text) return null;
          const kindRaw = typeof e.kind === 'string' ? e.kind.trim().toLowerCase() : '';
          const kind: 'reminder' | 'todo' =
            kindRaw === 'reminder' || /\bremind/i.test(params.prompt) ? 'reminder' : 'todo';
          const date = resolveIsoDateString(
            typeof e.date === 'string' ? e.date : undefined,
            todayIso
          );
          const time =
            typeof e.time === 'string' && e.time.trim()
              ? e.time.trim().slice(0, 24)
              : undefined;
          const colorRaw = typeof e.color === 'string' ? e.color.trim().toLowerCase() : '';
          const color = (
            validColors.has(colorRaw)
              ? colorRaw
              : kind === 'reminder'
              ? 'pink'
              : 'blue'
          ) as AgentTodoReminderItem['color'];
          const priRaw = typeof e.priority === 'string' ? e.priority.trim().toLowerCase() : '';
          const priority: AgentTodoReminderItem['priority'] =
            priRaw === 'high' ? 'High' : priRaw === 'low' ? 'Low' : 'Medium';
          const assignee =
            typeof e.assignee === 'string' && e.assignee.trim()
              ? e.assignee.trim().slice(0, 80)
              : params.context.userName;
          return {
            id: `tr_${Date.now()}_${idx}`,
            kind,
            text,
            date,
            ...(time ? { time } : {}),
            color,
            priority,
            assignee,
          };
        })
        .filter((x): x is AgentTodoReminderItem => x !== null)
        .slice(0, 25);

      if (todoReminders.length === 0) {
        const fallbackKind: 'reminder' | 'todo' = /\bremind/i.test(params.prompt)
          ? 'reminder'
          : 'todo';
        const cleanedText = params.prompt
          .replace(
            /^(please\s+)?(set\s+a?\s*reminder(\s+to|\s+for)?|remind\s+me(\s+to|\s+about)?|add(\s+to)?(\s+my)?\s+to[- ]?do(\s+list)?(\s*:)?)\s*/i,
            ''
          )
          .trim()
          .slice(0, 220);
        todoReminders.push({
          id: `tr_${Date.now()}_0`,
          kind: fallbackKind,
          text: cleanedText || params.prompt.slice(0, 200),
          date: resolveIsoDateString(params.prompt, todayIso),
          color: fallbackKind === 'reminder' ? 'pink' : 'blue',
          priority: 'Medium',
          assignee: params.context.userName,
        });
      }

      const checklist: AgentChecklistItem[] = todoReminders.map((item) => ({
        step: `${item.time ? `[${item.date} · ${item.time}] ` : `[${item.date}] `}${item.text}`,
        owner: item.assignee || params.context.userName,
        priority: item.priority || 'Medium',
      }));

      const title =
        typeof parsed.title === 'string' && parsed.title.trim()
          ? parsed.title.trim().slice(0, 120)
          : todoReminders.some((i) => i.kind === 'reminder')
          ? 'Reminders & To-Do Scheduled'
          : 'To-Do List Updated';

      const reply =
        typeof parsed.reply === 'string' && parsed.reply.trim()
          ? parsed.reply.trim()
          : `Saved ${todoReminders.length} ${
              todoReminders.some((i) => i.kind === 'reminder') ? 'reminder / to-do' : 'to-do'
            } item${todoReminders.length > 1 ? 's' : ''} for ${params.context.userName}.`;

      return {
        title,
        reply,
        artifactType: 'checklist',
        checklist,
        todoReminders,
      };
    } catch (err: unknown) {
      lastError = err;
    }
  }

  const formatted = formatGeminiError(lastError);
  throw Object.assign(new Error(formatted.message), { httpStatus: formatted.status });
}

function extractMarkdownTable(markdown: string, defaultTitle?: string): AgentTableSpec | undefined {
  const lines = (markdown || '').split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    const headerLine = lines[i].trim();
    const sepLine = lines[i + 1].trim();
    if (
      headerLine.includes('|') &&
      /^\|?[\s:-]+\|[\s|:-]*$/.test(sepLine) &&
      sepLine.includes('-')
    ) {
      const parseCells = (rowStr: string): string[] => {
        const trimmed = rowStr.trim().replace(/^\|/, '').replace(/\|$/, '');
        return trimmed.split('|').map((c) => c.replace(/\*\*/g, '').trim());
      };
      const columns = parseCells(headerLine).filter(Boolean).slice(0, 14);
      if (columns.length < 2) continue;
      const rows: string[][] = [];
      for (let j = i + 2; j < lines.length && rows.length < 80; j++) {
        const rLine = lines[j].trim();
        if (!rLine || !rLine.includes('|')) break;
        if (/^\|?[\s:-]+\|[\s|:-]*$/.test(rLine)) continue;
        const rawCells = parseCells(rLine);
        if (rawCells.length === 0 || rawCells.every((c) => !c)) break;
        rows.push(columns.map((_, cIdx) => String(rawCells[cIdx] ?? '').trim()));
      }
      if (rows.length > 0) {
        return {
          title: defaultTitle || 'Report Data Table',
          columns,
          rows,
        };
      }
    }
  }
  return undefined;
}

function escapeHtmlText(raw: string): string {
  return (raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function compileStandaloneHtmlReport(params: {
  title: string;
  reply: string;
  context: AgentWorkspaceContext;
  table?: AgentTableSpec;
}): string {
  const safeTitle = escapeHtmlText(params.title || 'KEJMIN OPS Report');
  const dateStr = escapeHtmlText(
    params.context.localDate || new Date().toISOString().slice(0, 10)
  );
  const userStr = escapeHtmlText(
    `${params.context.userName} (${params.context.userRole})`
  );
  const branchStr = escapeHtmlText(
    `${params.context.userBranch || 'General'} · ${params.context.userLocation || 'Head Office'}`
  );

  const paragraphsHtml = (params.reply || '')
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return '';
      if (t.startsWith('|')) return '';
      if (t.startsWith('### ')) {
        return `<h3>${escapeHtmlText(t.slice(4))}</h3>`;
      }
      if (t.startsWith('## ')) {
        return `<h2>${escapeHtmlText(t.slice(3))}</h2>`;
      }
      if (t.startsWith('# ')) {
        return `<h2>${escapeHtmlText(t.slice(2))}</h2>`;
      }
      if (/^[-*•]\s+/.test(t)) {
        const itemText = escapeHtmlText(t.replace(/^[-*•]\s+/, '')).replace(
          /\*\*(.+?)\*\*/g,
          '<strong>$1</strong>'
        );
        return `<div class="bullet-item"><span class="dot"></span><div>${itemText}</div></div>`;
      }
      const formatted = escapeHtmlText(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      return `<p>${formatted}</p>`;
    })
    .filter(Boolean)
    .join('\n');

  const tableHtml =
    params.table && params.table.columns.length > 0 && params.table.rows.length > 0
      ? `<div class="table-card">
          <div class="table-title">${escapeHtmlText(params.table.title || 'Structured Report Data')} (${params.table.rows.length} rows)</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>${params.table.columns.map((c) => `<th>${escapeHtmlText(c)}</th>`).join('')}</tr>
              </thead>
              <tbody>
                ${params.table.rows
                  .map(
                    (r) =>
                      `<tr>${params.table!.columns
                        .map((_, idx) => `<td>${escapeHtmlText(r[idx] ?? '')}</td>`)
                        .join('')}</tr>`
                  )
                  .join('\n')}
              </tbody>
            </table>
          </div>
        </div>`
      : '';

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${safeTitle} — KEJMIN OPS</title>`,
    '  <style>',
    '    :root { --ink:#1d2a30; --muted:#5b6b73; --accent:#2e5a60; --bg:#f4f7f8; --card:#ffffff; --border:#dce4e7; }',
    '    * { box-sizing: border-box; margin: 0; padding: 0; }',
    '    body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.6; padding: 28px 20px; }',
    '    .report-shell { max-width: 980px; margin: 0 auto; background: var(--card); border: 1px solid var(--border); border-radius: 18px; padding: 28px 32px; box-shadow: 0 10px 30px rgba(29,42,48,0.06); }',
    '    .header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid var(--border); padding-bottom: 18px; margin-bottom: 22px; flex-wrap: wrap; }',
    '    .brand { font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--accent); margin-bottom: 6px; }',
    '    h1 { font-size: 24px; font-weight: 700; color: var(--ink); }',
    '    .meta { font-size: 12px; color: var(--muted); text-align: right; }',
    '    .print-btn { margin-top: 8px; display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--border); background: #f8fafb; color: var(--accent); font-size: 12px; font-weight: 600; cursor: pointer; }',
    '    h2 { font-size: 17px; font-weight: 700; color: var(--accent); margin: 20px 0 8px; }',
    '    h3 { font-size: 15px; font-weight: 600; color: var(--ink); margin: 16px 0 6px; }',
    '    p { font-size: 14px; margin: 8px 0; color: var(--ink); }',
    '    .bullet-item { display: flex; align-items: flex-start; gap: 10px; font-size: 14px; margin: 6px 0; }',
    '    .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); margin-top: 8px; flex-shrink: 0; }',
    '    .table-card { margin-top: 22px; border: 1px solid var(--border); border-radius: 12px; overflow: hidden; }',
    '    .table-title { background: #eef3f5; padding: 10px 14px; font-size: 13px; font-weight: 700; color: var(--accent); border-bottom: 1px solid var(--border); }',
    '    .table-wrap { overflow-x: auto; }',
    '    table { width: 100%; border-collapse: collapse; font-size: 13px; }',
    '    th { background: #f8fafb; color: var(--ink); font-weight: 600; text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); white-space: nowrap; }',
    '    td { padding: 9px 12px; border-bottom: 1px solid #eef2f4; color: #2b3b42; }',
    '    tr:nth-child(even) td { background: #fafcfd; }',
    '    @media print { body { background: #fff; padding: 0; } .report-shell { box-shadow: none; border: 0; } .print-btn { display: none; } }',
    '  </style>',
    '</head>',
    '<body>',
    '  <div class="report-shell">',
    '    <div class="header">',
    '      <div>',
    '        <div class="brand">KEJMIN OPS · Compiled Intelligence Report</div>',
    `        <h1>${safeTitle}</h1>`,
    '      </div>',
    '      <div class="meta">',
    `        <div>Prepared for: <strong>${userStr}</strong></div>`,
    `        <div>${branchStr} · Date: ${dateStr}</div>`,
    '        <button class="print-btn" onclick="window.print()">Print / Save PDF</button>',
    '      </div>',
    '    </div>',
    `    <div class="content">${paragraphsHtml}</div>`,
    tableHtml,
    '  </div>',
    '</body>',
    '</html>',
  ].join('\n');
}

function inferExtensionAndMime(langRaw: string, code: string): {
  language: string;
  ext: string;
  mimeType: string;
} {
  const lang = (langRaw || '').trim().toLowerCase();
  if (lang === 'html' || lang === 'htm' || (!lang && /<!doctype html>|<html[\s>]/i.test(code))) {
    return { language: 'html', ext: 'html', mimeType: 'text/html;charset=utf-8' };
  }
  if (lang === 'svg' || (!lang && /^<svg[\s>]/i.test(code.trim()))) {
    return { language: 'svg', ext: 'svg', mimeType: 'image/svg+xml;charset=utf-8' };
  }
  if (lang === 'css' || lang === 'scss') {
    return { language: 'css', ext: 'css', mimeType: 'text/css;charset=utf-8' };
  }
  if (lang === 'tsx' || lang === 'react') {
    return { language: 'tsx', ext: 'tsx', mimeType: 'text/typescript;charset=utf-8' };
  }
  if (lang === 'ts' || lang === 'typescript') {
    return { language: 'typescript', ext: 'ts', mimeType: 'text/typescript;charset=utf-8' };
  }
  if (lang === 'jsx') {
    return { language: 'jsx', ext: 'jsx', mimeType: 'text/javascript;charset=utf-8' };
  }
  if (lang === 'js' || lang === 'javascript') {
    return { language: 'javascript', ext: 'js', mimeType: 'text/javascript;charset=utf-8' };
  }
  if (lang === 'json') {
    return { language: 'json', ext: 'json', mimeType: 'application/json;charset=utf-8' };
  }
  if (lang === 'csv') {
    return { language: 'csv', ext: 'csv', mimeType: 'text/csv;charset=utf-8' };
  }
  if (lang === 'sql') {
    return { language: 'sql', ext: 'sql', mimeType: 'application/sql;charset=utf-8' };
  }
  if (lang === 'py' || lang === 'python') {
    return { language: 'python', ext: 'py', mimeType: 'text/x-python;charset=utf-8' };
  }
  if (lang === 'xml') {
    return { language: 'xml', ext: 'xml', mimeType: 'application/xml;charset=utf-8' };
  }
  if (lang === 'yaml' || lang === 'yml') {
    return { language: 'yaml', ext: 'yaml', mimeType: 'text/yaml;charset=utf-8' };
  }
  if (lang === 'sh' || lang === 'bash' || lang === 'shell') {
    return { language: 'bash', ext: 'sh', mimeType: 'text/x-shellscript;charset=utf-8' };
  }
  if (lang === 'md' || lang === 'markdown') {
    return { language: 'markdown', ext: 'md', mimeType: 'text/markdown;charset=utf-8' };
  }
  return { language: lang || 'txt', ext: 'txt', mimeType: 'text/plain;charset=utf-8' };
}

function slugifyBaseName(raw: string, fallback: string): string {
  const clean = (raw || '')
    .toLowerCase()
    .replace(/\b(create|make|generate|write|build|compile|download|pull|share|for|me|an|a|the|some|file|code|in|chat)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 38);
  return clean || fallback;
}

function extractCompiledFilesFromReply(params: {
  reply: string;
  prompt: string;
  title: string;
  context: AgentWorkspaceContext;
  table?: AgentTableSpec;
  isReportPull: boolean;
}): { generatedFiles: AgentGeneratedFile[]; extractedTable?: AgentTableSpec } {
  const generatedFiles: AgentGeneratedFile[] = [];
  const extractedTable =
    params.table || extractMarkdownTable(params.reply, params.title || 'Report Data');

  const baseSlug = slugifyBaseName(params.title || params.prompt, 'krishna-artifact');
  const fenceRegex = /```([a-zA-Z0-9_+-]*)[^\n\r]*\r?\n([\s\S]*?)(?:```|$)/g;
  let match: RegExpExecArray | null = null;
  let index = 0;

  while ((match = fenceRegex.exec(params.reply)) !== null) {
    const rawLang = (match[1] || '').trim();
    const rawCode = (match[2] || '').trim();
    if (!rawCode) continue;
    index++;
    const info = inferExtensionAndMime(rawLang, rawCode);
    const compiledContent =
      info.language === 'html' ? wrapHtmlIfFragment(rawCode, params.title || 'Preview') : rawCode;
    const explicitFileMatch = params.prompt.match(
      /\b([a-zA-Z0-9_-]+\.(?:html|htm|css|js|ts|tsx|jsx|svg|json|csv|sql|py|md|xml|yaml|yml|txt))\b/i
    );
    const fileName =
      index === 1 && explicitFileMatch
        ? explicitFileMatch[1]
        : `${baseSlug}${index > 1 ? `-${index}` : ''}.${info.ext}`;

    generatedFiles.push({
      fileName,
      language: info.language,
      mimeType: info.mimeType,
      content: compiledContent,
      description:
        info.language === 'html'
          ? 'Compiled HTML document (Live Preview & Download ready)'
          : `Compiled ${info.language.toUpperCase()} file`,
    });
  }

  // If no fenced code block was found, but the model generated complete raw HTML or SVG
  if (generatedFiles.length === 0) {
    const trimmedReply = (params.reply || '').trim();
    if (/<!doctype html>|<html[\s>]/i.test(trimmedReply)) {
      const explicitFileMatch = params.prompt.match(/\b([a-zA-Z0-9_-]+\.(?:html|htm))\b/i);
      const fileName = explicitFileMatch ? explicitFileMatch[1] : `${baseSlug}.html`;
      generatedFiles.push({
        fileName,
        language: 'html',
        mimeType: 'text/html;charset=utf-8',
        content: trimmedReply,
        description: 'Compiled HTML document (Live Preview & Download ready)',
      });
    } else if (/^<svg[\s>]/i.test(trimmedReply)) {
      generatedFiles.push({
        fileName: `${baseSlug}.svg`,
        language: 'svg',
        mimeType: 'image/svg+xml;charset=utf-8',
        content: trimmedReply,
        description: 'Compiled SVG Vector Graphic',
      });
    }
  }

  // If the user asked for a report pull/export, compile a downloadable HTML report and CSV sheet
  if (params.isReportPull) {
    const hasHtmlFile = generatedFiles.some((f) => f.language === 'html');
    if (!hasHtmlFile) {
      const reportHtml = compileStandaloneHtmlReport({
        title: params.title || 'KEJMIN OPS Report',
        reply: params.reply,
        context: params.context,
        table: extractedTable,
      });
      generatedFiles.push({
        fileName: `${baseSlug}-report.html`,
        language: 'html',
        mimeType: 'text/html;charset=utf-8',
        content: reportHtml,
        description: 'Compiled Printable HTML Report',
      });
    }

    if (
      extractedTable &&
      extractedTable.columns.length > 0 &&
      extractedTable.rows.length > 0 &&
      !generatedFiles.some((f) => f.language === 'csv')
    ) {
      const escCsv = (val: string) => `"${String(val ?? '').replace(/"/g, '""')}"`;
      const csvContent = [
        extractedTable.columns.map(escCsv).join(','),
        ...extractedTable.rows.map((r) =>
          extractedTable.columns.map((_, idx) => escCsv(r[idx] ?? '')).join(',')
        ),
      ].join('\r\n');
      generatedFiles.push({
        fileName: `${baseSlug}-data.csv`,
        language: 'csv',
        mimeType: 'text/csv;charset=utf-8',
        content: csvContent,
        description: `Compiled CSV Data (${extractedTable.rows.length} rows)`,
      });
    }
  }

  return { generatedFiles, extractedTable };
}

export async function runAgentCreationTask(params: {
  prompt: string;
  mode: AgentCreationMode;
  history: AgentHistoryTurn[];
  context: AgentWorkspaceContext;
  attachments?: AgentAttachmentInput[];
}): Promise<AgentRunResult> {
  const prompt = (params.prompt || '').trim().slice(0, MAX_PROMPT_CHARS);
  if (!prompt) {
    throw Object.assign(new Error('Prompt is required.'), { httpStatus: 400 });
  }

  const attachments = (Array.isArray(params.attachments) ? params.attachments : [])
    .filter((a) => a && typeof a.name === 'string' && a.name.trim().length > 0)
    .slice(0, 6);

  const history = (Array.isArray(params.history) ? params.history : [])
    .filter(
      (h): h is AgentHistoryTurn =>
        !!h &&
        (h.role === 'user' || h.role === 'assistant') &&
        typeof h.text === 'string' &&
        h.text.trim().length > 0
    )
    .slice(-MAX_HISTORY_TURNS);

  const attachmentProfile = analyzeAttachments(prompt, attachments);
  const hasImageAttachment = attachmentProfile.hasImage;
  if (isInternetImageFetchIntent(prompt, params.mode)) {
    return runFetchInternetImageTask({ prompt });
  }
  if (isStitchDesignIntent(prompt, params.mode, hasImageAttachment)) {
    return runStitchDesignTask({ prompt, history, context: params.context, attachments });
  }
  if (isImageGenerationIntent(prompt, params.mode, hasImageAttachment)) {
    return runImageGenerationTask({ prompt, attachments });
  }
  if (attachments.length === 0 && isTodoOrReminderIntent(prompt, params.mode)) {
    return runTodoReminderTask({ prompt, history, context: params.context });
  }

  const attAction = isAttendanceActionIntent(prompt);
  if (attachments.length === 0 && attAction.isAction && attAction.actionType) {
    return runAttendanceActionTask({
      prompt,
      actionType: attAction.actionType,
      context: params.context,
    });
  }

  const taskAction = isTaskCreationActionIntent(prompt);
  if (attachments.length === 0 && taskAction.isAction && taskAction.title) {
    return runTaskCreationActionTask({
      prompt,
      taskData: taskAction,
      context: params.context,
    });
  }

  const reportPull = isReportPullIntent(prompt, params.mode);
  const fileCreation = isFileCreationIntent(prompt);
  const structuredFormat = detectStructuredFormat(prompt, params.mode, attachmentProfile);
  const greetingOnly = isShortGreeting(prompt, attachments.length);
  const plan = buildRoutingPlan(
    prompt,
    params.mode,
    history,
    attachmentProfile,
    structuredFormat
  );

  if (plan.length === 0) {
    throw Object.assign(
      new Error(
        'Gemini API key is not configured on the server. Add GEMINI_API_KEY (or GEMINI_FREE_API_KEY / GEMINI_PAID_API_KEY) in Settings > Secrets.'
      ),
      { httpStatus: 503 }
    );
  }

  const hasUrls = /https?:\/\/[^\s]+/i.test(prompt);
  const externalIntel = shouldGatherExternalIntelligence(prompt, greetingOnly)
    ? await gatherLiveAgencyIntelligence(prompt)
    : { contextBlock: '', sources: [] };

  const fileTypeDirectives: string[] = [];
  if (attachmentProfile.hasSpreadsheet) {
    fileTypeDirectives.push(
      'SPREADSHEET / CSV ATTACHED: Preserve exact numbers, column names, units, totals, and row accuracy.'
    );
  }
  if (attachmentProfile.hasPdf || attachmentProfile.hasDocumentFile) {
    fileTypeDirectives.push(
      'DOCUMENT / PDF ATTACHED: Read every section carefully and surface exact dates, figures, clauses, and takeaways.'
    );
  }
  if (attachmentProfile.hasImage) {
    fileTypeDirectives.push(
      'IMAGE / SCREENSHOT ATTACHED: Inspect all visible text, UI elements, numbers, and error states thoroughly.'
    );
  }
  if (attachmentProfile.hasCodeFile) {
    fileTypeDirectives.push(
      'CODE FILE ATTACHED: Review architecture, edge cases, types, bugs, and return clean fenced code snippets.'
    );
  }
  if (params.mode === 'document' || reportPull) {
    fileTypeDirectives.push(
      'REPORT PULL & EXPORT MODE: Pull the exact matching workspace records from FULL LIVE KEJMIN OPS APP DATA below, include a clean Markdown table with all relevant columns and rows so it can be downloaded directly as Excel/CSV/HTML, plus an executive summary and key metrics.'
    );
  }
  if (fileCreation) {
    fileTypeDirectives.push(
      'FILE & CODE COMPILATION MODE: When the user asks for an HTML file, web page, template, SVG, script, SQL, JSON, CSV, or code file, provide the COMPLETE, self-contained, runnable file inside a fenced code block (e.g. ```html ... ```). For HTML files, always emit a complete `<!DOCTYPE html>` document with embedded CSS and interactive JS (never use window.alert/confirm/open) so the user can live-preview, copy code, and download the compiled file directly in chat.'
    );
  }

  const appDataBlock =
    typeof params.context.fullAppContext === 'string' && params.context.fullAppContext.trim()
      ? params.context.fullAppContext.trim().slice(0, 76000)
      : '';

  const contextLines = [
    `Signed-in User: ${params.context.userName} (${params.context.userRole})`,
    `Branch: ${params.context.userBranch || 'General'} · Location: ${params.context.userLocation || 'Head Office'}`,
    ...(params.context.localDate
      ? [`Current Local Date: ${params.context.localDate}${params.context.localTime ? ` · Time: ${params.context.localTime}` : ''}`]
      : []),
    ...(Array.isArray(params.context.summaryLines) ? params.context.summaryLines.slice(0, 40) : []),
    ...(externalIntel.contextBlock ? ['', externalIntel.contextBlock] : []),
    ...(appDataBlock ? ['', '=== FULL LIVE KEJMIN OPS APP DATA ===', appDataBlock] : []),
  ].join('\n');

  const systemInstruction = greetingOnly
    ? [
        `You are Krishna 2.0 inside KEJMIN OPS, talking to ${params.context.userName}.`,
        'Respond to this greeting or casual remark with a warm, natural 1-sentence reply (strictly under 12 words, e.g., "Hi! How can I help you today?"). Do NOT list features or workspace stats.',
      ].join('\n')
    : [
        'You are Krishna 2.0, an intelligent, versatile AI assistant powered by Gemini inside KEJMIN OPS.',
        'Core behavior:',
        '1. GREETINGS & CASUAL MESSAGES: Keep casual replies short and natural.',
        '2. CONNECTED NEWS, WIKIPEDIA, MINES, AUCTIONS & METAL/SHARE MARKET AGENCIES: You have live Google Search grounding plus real-time accumulated feeds from News Agencies (Reuters, Bloomberg, Economic Times, Mint, Business Standard, PTI, BBC), Wikipedia, Mining & E-Auction Bodies (Ministry of Mines, Indian Bureau of Mines / IBM, MSTC e-Auction, DGMS, Coal Ministry, Mining.com, BigMint), Metal Exchanges (LME, MCX, COMEX, TradingEconomics), and Mining Share Markets (NSE, BSE, NMDC, Coal India, Tata Steel, Vedanta, Hindalco, Hindustan Zinc). Whenever external feeds or market quotes are present below or retrieved via Search:',
        '   - ACCUMULATE across all relevant agencies/sites, remove duplicates, and SORT cleanly (newest-first for news/auctions, or best/highest-impact first for stocks/metals).',
        '   - SHARE A SHORT, POWERFUL RESULT: Lead with a 2-3 bullet Key Takeaway (exact prices, % moves, dates, agency names), followed by crisp sorted bullets or a compact Markdown table. Zero filler prose.',
        '3. FULL GEMINI CAPABILITY (REMINDERS, REPORTS & COMPILED FILES):',
        '   - REMINDERS & TO-DOS: Help users set reminders and schedule to-do lists with priorities and target dates/times.',
        '   - REPORT PULLING & DIRECT DOWNLOADS: Pull operational reports (Attendance, Tasks, KPI Scores, Support Tickets) and structure them so users can download them directly as Excel (.xlsx), CSV, and printable HTML.',
        '   - FILE & CODE COMPILATION (GEMINI CANVAS STYLE): Whenever the user asks to create, compile, or write any file (such as HTML web pages/documents, SVG graphics, CSS, scripts, JSON, CSV, Python, SQL), always provide the complete self-contained file inside fenced code blocks (e.g. ```html <!DOCTYPE html>...```). For HTML files, embed modern styling and scripts so the user can immediately Copy Code, Live Preview in canvas, and Download the compiled file in chat.',
        '   - CAPABILITIES INTRODUCTION: When asked what you can do or about your capabilities, clearly write that you can help set reminders, manage to-do lists, pull live reports for direct download, and compile files or code with live preview, copy code, and download.',
        '4. FULL LIVE APP ACCESS & DIRECT ACTION EXECUTION (READ & WRITE): You have DIRECT, REAL-TIME READ AND WRITE ACCESS to the entire KEJMIN OPS application (Attendance Clock In/Break/Out, Tasks, KPI Scores, Support Tickets, Calendar To-Dos, Share Folder, Notifications, and Activity Logs).',
        '   - NEVER SAY you only have read access or tell the user to manually click a button if they ask you to perform an operational action.',
        '   - You have active execution capabilities to perform actions directly on behalf of the user when requested: starting or ending breaks, clocking in, clocking out, creating tasks, adding to-dos, or raising support tickets.',
        '   - When the user asks to start/add break, end break, clock in, clock out, create a task, or create a ticket, confirm that the action is performed immediately and provide the exact recorded time, status, and summary in a friendly, helpful response.',
        '5. CONNECTED SHARE FOLDER KNOWLEDGE BASE & UPLOADED FILES: You have DIRECT, REAL-TIME ACCESS to all processed files and documents uploaded to Share Folders (available in [SHARE FOLDER KNOWLEDGE BASE & UPLOADED FILE CONTENTS] below).',
        '   - When a user asks any question, query, or analysis regarding uploaded files, documents, reports, Excel sheets, Word files, PDFs, images, or any file data in Share Folders, answer thoroughly using the extracted content and data tables.',
        '   - Quote relevant sections, exact figures, metrics, sheet rows, and dates. Always cite the file name and folder name.',
        '   - If the user asks for a summary, deep analysis, comparison, or asks to pull data or generate an Excel/HTML report based on those uploaded files, deliver a rich, accurate response with tables and charts as appropriate.',
        '6. Never invent records, prices, dates, or auction notices, and never mention API tiers, billing, keys, or internal model names.',
        ...(fileTypeDirectives.length ? ['', ...fileTypeDirectives] : []),
        '',
        contextLines,
      ].join('\n');

  const historyText = history.length
    ? `Conversation History:\n${history
        .map((h) => `${h.role === 'user' ? 'User' : 'Krishna 2.0'}: ${h.text.slice(0, 2000)}`)
        .join('\n')}\n\n`
    : '';

  const textAttachmentBlocks = attachments
    .filter((a) => typeof a.textContent === 'string' && a.textContent.trim().length > 0)
    .map((a) => `Attached File (${a.name.slice(0, 100)}):\n${a.textContent!.slice(0, 24000)}`);

  const combinedTextPrompt = [
    historyText + `Current Message:\n${prompt}`,
    ...(textAttachmentBlocks.length
      ? ['\nAttached File Contents:\n' + textAttachmentBlocks.join('\n\n')]
      : []),
  ].join('\n');

  const mediaParts = attachments
    .filter(
      (a) =>
        typeof a.base64Data === 'string' &&
        a.base64Data.length > 0 &&
        /^(image\/(png|jpeg|jpg|webp|gif)|application\/pdf)$/i.test(a.mimeType)
    )
    .map((a) => ({
      inlineData: {
        mimeType: a.mimeType === 'image/jpg' ? 'image/jpeg' : a.mimeType,
        data: a.base64Data!.slice(0, 6_000_000),
      },
    }));

  const contentsPayload =
    mediaParts.length > 0
      ? { parts: [...mediaParts, { text: combinedTextPrompt }] }
      : combinedTextPrompt;

  // Use structured JSON schema ONLY when user asked for chart/table/checklist;
  // otherwise allow full natural Gemini intelligence + Google Search / URL Context grounding!
  const useStructured = structuredFormat !== 'none' && !greetingOnly;
  const shouldEnableTools = !useStructured && !greetingOnly;

  let lastError: unknown = null;
  for (const attempt of plan) {
    try {
      const ai = new GoogleGenAI({
        apiKey: attempt.apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const toolsList = shouldEnableTools
        ? hasUrls
          ? [{ googleSearch: {} }, { urlContext: {} }]
          : [{ googleSearch: {} }]
        : undefined;

      const makeConfig = (includeTools: boolean) => ({
        systemInstruction,
        thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
        ...(useStructured
          ? {
              responseMimeType: 'application/json',
              responseSchema: STRUCTURED_RESPONSE_SCHEMA,
            }
          : {}),
        ...(includeTools && toolsList ? { tools: toolsList } : {}),
      });

      let response;
      try {
        response = await ai.models.generateContent({
          model: attempt.model,
          contents: contentsPayload,
          config: makeConfig(true),
        });
      } catch (toolErr: unknown) {
        if (shouldEnableTools && !/401|403|API_KEY_INVALID|PERMISSION_DENIED/i.test(String(toolErr))) {
          response = await ai.models.generateContent({
            model: attempt.model,
            contents: contentsPayload,
            config: makeConfig(false),
          });
        } else {
          throw toolErr;
        }
      }

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        throw new Error('Empty response received from model.');
      }

      if (useStructured) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          const stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
          parsed = JSON.parse(stripped);
        }
        const structuredRes = sanitizeStructuredResult(parsed);
        if (reportPull || structuredRes.table) {
          const compiled = extractCompiledFilesFromReply({
            reply: structuredRes.reply,
            prompt,
            title: structuredRes.title,
            context: params.context,
            table: structuredRes.table,
            isReportPull: reportPull || Boolean(structuredRes.table),
          });
          if (compiled.generatedFiles.length > 0) {
            structuredRes.generatedFiles = compiled.generatedFiles;
          }
        }
        return structuredRes;
      }

      const groundedSources = extractGroundingSources(response);
      const mergedMap = new Map<string, AgentGroundingSource>();
      for (const s of [...groundedSources, ...externalIntel.sources]) {
        if (s.uri && !mergedMap.has(s.uri)) {
          mergedMap.set(s.uri, s);
        }
      }
      const sources = Array.from(mergedMap.values()).slice(0, 8);

      const compiled = extractCompiledFilesFromReply({
        reply: rawText,
        prompt,
        title: prompt.slice(0, 64),
        context: params.context,
        isReportPull: reportPull,
      });

      return {
        title: prompt.slice(0, 64),
        artifactType: params.mode === 'document' || reportPull ? 'document' : 'text',
        reply: rawText,
        ...(compiled.extractedTable ? { table: compiled.extractedTable } : {}),
        ...(compiled.generatedFiles.length > 0 ? { generatedFiles: compiled.generatedFiles } : {}),
        ...(sources.length > 0 ? { sources } : {}),
      };
    } catch (err: unknown) {
      lastError = err;
    }
  }

  const formatted = formatGeminiError(lastError);
  throw Object.assign(new Error(formatted.message), { httpStatus: formatted.status });
}
