import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { GoogleGenAI } from '@google/genai';

export interface ProcessedTable {
  sheetName: string;
  columns: string[];
  sampleRows: (string | number)[][];
  rowCount: number;
}

export type ShareFolderFileType = 'excel' | 'word' | 'pdf' | 'image' | 'text' | 'other';

export interface ProcessedShareFile {
  fileId: string;
  fileName: string;
  folderId: string;
  folderName: string;
  mimeType: string;
  sizeBytes: number;
  storagePath: string;
  downloadUrl: string;
  uploadedBy: string;
  uploadedAt: string;
  fileType: ShareFolderFileType;
  extractedText: string;
  summary: string;
  tables?: ProcessedTable[];
  keyEntities?: string[];
  processedAt: number;
  status: 'ready' | 'processing' | 'error';
  error?: string;
}

const STORAGE_DIR = path.join(process.cwd(), '.data', 'share_processed_files');
const knowledgeBase = new Map<string, ProcessedShareFile>();
let initialized = false;

function ensureStorageDir(): void {
  try {
    if (!fs.existsSync(STORAGE_DIR)) {
      fs.mkdirSync(STORAGE_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('[ShareFileProcessor] Failed to create storage dir:', err);
  }
}

function cleanKey(raw?: string): string {
  const val = (raw || '').trim();
  if (!val || val === 'undefined' || val === 'null') return '';
  return val;
}

function getGeminiApiKey(): string {
  return (
    cleanKey(process.env.GEMINI_API_KEY) ||
    cleanKey(process.env.GEMINI_FREE_API_KEY) ||
    cleanKey(process.env.GEMINI_PAID_API_KEY)
  );
}

export function detectFileType(fileName: string, mimeType: string): ShareFolderFileType {
  const lowerName = (fileName || '').toLowerCase();
  const lowerMime = (mimeType || '').toLowerCase();

  if (
    lowerName.endsWith('.xlsx') ||
    lowerName.endsWith('.xls') ||
    lowerName.endsWith('.csv') ||
    lowerName.endsWith('.tsv') ||
    lowerName.endsWith('.ods') ||
    lowerMime.includes('spreadsheet') ||
    lowerMime.includes('excel') ||
    lowerMime === 'text/csv'
  ) {
    return 'excel';
  }

  if (
    lowerName.endsWith('.docx') ||
    lowerName.endsWith('.doc') ||
    lowerMime.includes('wordprocessingml') ||
    lowerMime.includes('msword')
  ) {
    return 'word';
  }

  if (lowerName.endsWith('.pdf') || lowerMime === 'application/pdf') {
    return 'pdf';
  }

  if (
    lowerName.endsWith('.png') ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.webp') ||
    lowerName.endsWith('.gif') ||
    lowerName.endsWith('.bmp') ||
    lowerName.endsWith('.svg') ||
    lowerMime.startsWith('image/')
  ) {
    return 'image';
  }

  if (
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.md') ||
    lowerName.endsWith('.json') ||
    lowerName.endsWith('.html') ||
    lowerName.endsWith('.xml') ||
    lowerName.endsWith('.yaml') ||
    lowerName.endsWith('.yml') ||
    lowerName.endsWith('.log') ||
    lowerName.endsWith('.sql') ||
    lowerName.endsWith('.js') ||
    lowerName.endsWith('.ts') ||
    lowerName.endsWith('.py') ||
    lowerMime.startsWith('text/') ||
    lowerMime.includes('json') ||
    lowerMime.includes('xml')
  ) {
    return 'text';
  }

  return 'other';
}

/**
 * Parses spreadsheets (Excel .xlsx, .xls, .csv, .tsv, .ods) into clean tables and structured text
 */
function parseSpreadsheet(buf: Buffer): { extractedText: string; tables: ProcessedTable[] } {
  try {
    const workbook = XLSX.read(buf, { type: 'buffer' });
    const tables: ProcessedTable[] = [];
    const textLines: string[] = [];

    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;

      const rawRows: (string | number | boolean | null)[][] = XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        defval: '',
      });

      if (!rawRows || rawRows.length === 0) continue;

      // Filter empty rows
      const nonEmptyRows = rawRows.filter((r) => r.some((c) => String(c ?? '').trim() !== ''));
      if (nonEmptyRows.length === 0) continue;

      const headerRow = nonEmptyRows[0].map((c) => String(c ?? '').trim());
      const dataRows = nonEmptyRows.slice(1);

      const sampleRows = dataRows.slice(0, 40).map((r) =>
        r.map((c) => {
          if (c === null || c === undefined) return '';
          return typeof c === 'number' ? c : String(c).trim();
        })
      );

      tables.push({
        sheetName,
        columns: headerRow,
        sampleRows,
        rowCount: nonEmptyRows.length,
      });

      textLines.push(`### Sheet: "${sheetName}" (${nonEmptyRows.length} total rows, ${headerRow.length} columns)`);
      textLines.push(`Columns: ${headerRow.join(' | ')}`);

      // Add preview rows as Markdown table
      const previewRows = sampleRows.slice(0, 20);
      for (let i = 0; i < previewRows.length; i++) {
        textLines.push(`Row ${i + 1}: ${previewRows[i].join(' | ')}`);
      }
      if (dataRows.length > 20) {
        textLines.push(`... and ${dataRows.length - 20} additional rows in this sheet.`);
      }
      textLines.push('');
    }

    return {
      extractedText: textLines.join('\n').trim(),
      tables,
    };
  } catch (err) {
    return {
      extractedText: `[Spreadsheet Parsing Notice]: Could not read spreadsheet binary cleanly (${err instanceof Error ? err.message : String(err)}).`,
      tables: [],
    };
  }
}

/**
 * Parses Word documents (.docx, .doc) by extracting XML contents or printable strings
 */
function parseWordDocument(buf: Buffer, fileName: string): string {
  try {
    if (fileName.toLowerCase().endsWith('.docx')) {
      // .docx is a zip file. Use XLSX.CFB or zip parsing to find word/document.xml
      const cfb = XLSX.CFB.read(buf, { type: 'buffer' });
      // Look for word/document.xml in cfb entries
      let documentXmlEntry = XLSX.CFB.find(cfb, 'word/document.xml');
      if (!documentXmlEntry) {
        documentXmlEntry = XLSX.CFB.find(cfb, '/word/document.xml');
      }

      if (documentXmlEntry && documentXmlEntry.content) {
        const xmlContent = Buffer.isBuffer(documentXmlEntry.content)
          ? documentXmlEntry.content.toString('utf-8')
          : Buffer.from(documentXmlEntry.content).toString('utf-8');

        // Extract paragraphs and tables from word/document.xml
        const cleanParagraphs: string[] = [];
        // Match paragraphs <w:p ...>...</w:p>
        const pMatches = xmlContent.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [];
        for (const pXml of pMatches) {
          // Inside each paragraph, get text elements <w:t ...>text</w:t>
          const tMatches = pXml.match(/<w:t[ >][\s\S]*?<\/w:t>/g) || [];
          const pText = tMatches
            .map((t: string) => t.replace(/<[^>]+>/g, ''))
            .join('')
            .trim();
          if (pText) {
            cleanParagraphs.push(pText);
          }
        }

        if (cleanParagraphs.length > 0) {
          return cleanParagraphs.join('\n\n');
        }
      }
    }
  } catch (err) {
    console.warn('[ShareFileProcessor] Word XML parse fallback triggered:', err);
  }

  // Fallback: extract readable strings
  return extractPrintableStrings(buf);
}

/**
 * Extracts printable ASCII and UTF-8 strings from arbitrary binary buffers
 */
function extractPrintableStrings(buf: Buffer, minLen = 4): string {
  const str = buf.toString('latin1');
  const matches = str.match(/[A-Za-z0-9\s.,;:!?@#%&*()_+\-=\[\]{}'"/<>\r\n]{4,}/g) || [];
  const clean = matches
    .map((s) => s.trim())
    .filter((s) => s.length >= minLen && !/^[\s0-9]+$/.test(s))
    .slice(0, 400)
    .join(' ');
  return clean.slice(0, 8000) || '[No plain text could be extracted from this binary file]';
}

/**
 * Extracts raw PDF text strings from PDF stream
 */
function extractRawPdfStrings(buf: Buffer): string {
  const text = buf.toString('latin1');
  // Look for text in PDF objects / BT ... ET blocks
  const btMatches = text.match(/BT[\s\S]*?ET/g) || [];
  const extractedParts: string[] = [];

  for (const block of btMatches.slice(0, 150)) {
    const tjMatches = block.match(/\((.*?)\)\s*T[jd]/g) || [];
    for (const tj of tjMatches) {
      const inner = tj.replace(/^\(/, '').replace(/\)\s*T[jd]$/, '').trim();
      if (inner && inner.length > 1) {
        extractedParts.push(inner);
      }
    }
  }

  if (extractedParts.length > 10) {
    return extractedParts.join(' ');
  }

  return extractPrintableStrings(buf, 5);
}

/**
 * Uses Gemini API to extract thorough text, tables, and analysis from PDF, Image, or complex documents
 */
async function processWithGemini(
  buf: Buffer,
  mimeType: string,
  fileName: string,
  apiKey: string
): Promise<{ extractedText: string; summary: string }> {
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const isPdf = mimeType.includes('pdf') || fileName.toLowerCase().endsWith('.pdf');
    const isImage = mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(fileName);

    const safeMime = isPdf
      ? 'application/pdf'
      : isImage
        ? mimeType || 'image/png'
        : 'application/octet-stream';

    const base64Data = buf.toString('base64');

    const prompt = isPdf
      ? `You are an expert document intelligence engine. Extract the complete, thorough contents of this PDF file named "${fileName}".
Instructions:
1. Provide an Executive Summary with document purpose, key dates, entities, and main findings.
2. Extract all Tables, Numerical Data, Financial Figures, or lists in clean Markdown tables with exact numbers and headings.
3. Transcribe or summarize all major Sections, Articles, Policies, or Points thoroughly so an AI assistant can answer any factual query about this document accurately.
Keep the output structured with Markdown headings.`
      : isImage
        ? `You are an expert visual and OCR document analyzer. Thoroughly extract all text, tables, graphs, handwritten notes, metrics, and visual details from this image named "${fileName}".
Instructions:
1. Transcribe all text verbatim (OCR).
2. If there are tables, charts, or forms, format them as structured Markdown tables.
3. Provide a clear summary of what this image shows and all key takeaways.`
        : `Thoroughly extract and summarize the contents of this file named "${fileName}". Extract all key data points, text, and tables.`;

    const resp = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: safeMime,
                data: base64Data,
              },
            },
            {
              text: prompt,
            },
          ],
        },
      ],
    });

    const output = (resp.text || '').trim();
    if (output) {
      // Create concise summary from the first 400 characters or summary section
      const summaryMatch = output.match(/(?:executive summary|summary)[\s\S]*?(?=\n##|\n#|\n\n[A-Z]|$)/i);
      const summary = summaryMatch
        ? summaryMatch[0].slice(0, 1000).replace(/^[#\s]+/, '').trim()
        : output.slice(0, 600).trim();

      return {
        extractedText: output,
        summary: summary || `Document "${fileName}" processed successfully.`,
      };
    }
  } catch (err) {
    console.warn('[ShareFileProcessor] Gemini multimodal processing error:', err);
  }

  return {
    extractedText: '',
    summary: '',
  };
}

/**
 * Summarizes extracted text using Gemini or heuristic extraction
 */
async function generateSummary(
  text: string,
  fileName: string,
  fileType: ShareFolderFileType,
  apiKey: string
): Promise<string> {
  if (!text || text.length < 20) {
    return `Empty or minimal content in ${fileName}.`;
  }

  if (apiKey && text.length > 200) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const resp = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Provide a concise, 2-3 sentence executive summary of the following document named "${fileName}" (${fileType}). Focus on key figures, topics, parties involved, and purpose:
---
${text.slice(0, 10000)}
---`,
              },
            ],
          },
        ],
      });

      const res = (resp.text || '').trim();
      if (res) return res;
    } catch {
      // fallback to heuristic
    }
  }

  // Heuristic summary
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 15 && !l.startsWith('Row ') && !l.startsWith('###'));
  return lines.slice(0, 3).join(' ') || `${fileName} (${fileType}): Contains ${text.length} characters of data.`;
}

/**
 * Initializes processor by scanning .data/share_processed_files/ and populating memory cache
 */
export function initShareFileProcessor(): void {
  if (initialized) return;
  initialized = true;
  ensureStorageDir();

  try {
    const files = fs.readdirSync(STORAGE_DIR);
    let count = 0;
    for (const f of files) {
      if (f.endsWith('.json')) {
        try {
          const raw = fs.readFileSync(path.join(STORAGE_DIR, f), 'utf-8');
          const data = JSON.parse(raw) as ProcessedShareFile;
          if (data && data.fileId) {
            knowledgeBase.set(data.fileId, data);
            count++;
          }
        } catch {
          // ignore corrupted file
        }
      }
    }
    console.log(`[ShareFileProcessor] Loaded ${count} processed share file(s) into AI Knowledge Base.`);
  } catch (err) {
    console.warn('[ShareFileProcessor] Error reading stored processed files:', err);
  }
}

/**
 * Saves a processed record to disk and memory cache
 */
export function saveProcessedShareFile(record: ProcessedShareFile): void {
  ensureStorageDir();
  knowledgeBase.set(record.fileId, record);
  try {
    const filePath = path.join(STORAGE_DIR, `${record.fileId}.json`);
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf-8');
  } catch (err) {
    console.warn(`[ShareFileProcessor] Failed to persist file ${record.fileId} to disk:`, err);
  }
}

/**
 * Deletes a processed file from memory cache and disk
 */
export function deleteProcessedShareFile(fileId: string): boolean {
  ensureStorageDir();
  const existed = knowledgeBase.delete(fileId);
  try {
    const filePath = path.join(STORAGE_DIR, `${fileId}.json`);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (err) {
    console.warn(`[ShareFileProcessor] Failed to delete file ${fileId} from disk:`, err);
  }
  return existed;
}

/**
 * Retrieves all processed files currently in memory
 */
export function getAllProcessedShareFiles(): ProcessedShareFile[] {
  initShareFileProcessor();
  return Array.from(knowledgeBase.values()).sort((a, b) => b.processedAt - a.processedAt);
}

/**
 * Retrieves a single processed file by fileId
 */
export function getProcessedShareFile(fileId: string): ProcessedShareFile | null {
  initShareFileProcessor();
  return knowledgeBase.get(fileId) || null;
}

/**
 * Core processor: takes file metadata and binary buffer, parses and indexes it for AI
 */
export async function processShareFileBuffer(params: {
  fileId: string;
  fileName: string;
  folderId?: string;
  folderName?: string;
  mimeType?: string;
  sizeBytes?: number;
  storagePath?: string;
  downloadUrl?: string;
  uploadedBy?: string;
  uploadedAt?: string;
  buffer: Buffer;
}): Promise<ProcessedShareFile> {
  initShareFileProcessor();

  const fileType = detectFileType(params.fileName, params.mimeType || '');
  const apiKey = getGeminiApiKey();

  let extractedText = '';
  let tables: ProcessedTable[] = [];
  let summary = '';

  try {
    if (fileType === 'excel') {
      const res = parseSpreadsheet(params.buffer);
      extractedText = res.extractedText;
      tables = res.tables;
      summary = await generateSummary(extractedText, params.fileName, fileType, apiKey);
    } else if (fileType === 'word') {
      extractedText = parseWordDocument(params.buffer, params.fileName);
      summary = await generateSummary(extractedText, params.fileName, fileType, apiKey);
    } else if (fileType === 'pdf') {
      // First try Gemini multimodal extraction
      if (apiKey) {
        const geminiRes = await processWithGemini(params.buffer, 'application/pdf', params.fileName, apiKey);
        if (geminiRes.extractedText) {
          extractedText = geminiRes.extractedText;
          summary = geminiRes.summary;
        }
      }
      // If Gemini wasn't available or returned empty, fallback to raw PDF strings
      if (!extractedText) {
        extractedText = extractRawPdfStrings(params.buffer);
        summary = await generateSummary(extractedText, params.fileName, fileType, apiKey);
      }
    } else if (fileType === 'image') {
      if (apiKey) {
        const geminiRes = await processWithGemini(
          params.buffer,
          params.mimeType || 'image/png',
          params.fileName,
          apiKey
        );
        extractedText = geminiRes.extractedText;
        summary = geminiRes.summary;
      }
      if (!extractedText) {
        extractedText = `Image asset "${params.fileName}" (${params.mimeType || 'image'}).`;
        summary = `Image file "${params.fileName}".`;
      }
    } else if (fileType === 'text') {
      extractedText = params.buffer.toString('utf-8');
      summary = await generateSummary(extractedText, params.fileName, fileType, apiKey);
    } else {
      // Generic fallback
      extractedText = extractPrintableStrings(params.buffer);
      summary = await generateSummary(extractedText, params.fileName, fileType, apiKey);
    }
  } catch (err) {
    console.error(`[ShareFileProcessor] Error processing file "${params.fileName}":`, err);
    extractedText = `[Processing notice]: Error reading contents (${err instanceof Error ? err.message : String(err)}).`;
    summary = `File "${params.fileName}" could not be parsed completely.`;
  }

  // Extract key entities (words/numbers of significance)
  const keyEntities = Array.from(
    new Set(
      (extractedText.match(/\b([A-Z][a-zA-Z0-9_-]{2,}|\$[0-9,]+(?:\.[0-9]+)?|[0-9,]+(?:\.[0-9]+)?%?)\b/g) || [])
        .filter((w) => w.length > 2 && !/^(AND|THE|FOR|WITH|FROM|THIS|THAT|THESE)$/i.test(w))
        .slice(0, 30)
    )
  );

  const record: ProcessedShareFile = {
    fileId: params.fileId,
    fileName: params.fileName,
    folderId: params.folderId || '',
    folderName: params.folderName || 'Root',
    mimeType: params.mimeType || 'application/octet-stream',
    sizeBytes: params.sizeBytes || params.buffer.length,
    storagePath: params.storagePath || '',
    downloadUrl: params.downloadUrl || '',
    uploadedBy: params.uploadedBy || 'User',
    uploadedAt: params.uploadedAt || new Date().toISOString(),
    fileType,
    extractedText,
    summary,
    tables: tables.length > 0 ? tables : undefined,
    keyEntities: keyEntities.length > 0 ? keyEntities : undefined,
    processedAt: Date.now(),
    status: 'ready',
  };

  saveProcessedShareFile(record);
  return record;
}

/**
 * Builds the contextual knowledge block that feeds into Krishna 2.0 AI prompt
 */
export function getShareFolderKnowledgeContext(maxChars = 65000): string {
  const files = getAllProcessedShareFiles();
  if (files.length === 0) {
    return '[SHARE FOLDER KNOWLEDGE BASE]\nNo processed files currently in Share Folder.';
  }

  const sections: string[] = [
    `[SHARE FOLDER KNOWLEDGE BASE & UPLOADED FILE CONTENTS]`,
    `Currently ${files.length} file(s) are processed in the backend server and directly connected with Krishna 2.0 AI.`,
    `You have FULL READ ACCESS to every detail, figure, table, and line in these files. When the user asks any question about uploaded documents, files, data, finances, policies, employees, or requests reports based on them, answer accurately citing the file name and folder!`,
    '',
  ];

  let currentChars = sections.join('\n').length;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const sizeKb = Math.max(1, Math.round(f.sizeBytes / 1024));

    const fileHeader = `--- FILE #${i + 1}: "${f.fileName}" (Folder: "${f.folderName}", Type: ${f.fileType.toUpperCase()}, Size: ${sizeKb} KB, Uploaded by: ${f.uploadedBy}) ---`;
    const summaryLine = `Summary: ${f.summary}`;

    let contentSnippet = f.extractedText;
    // Cap content snippet if too large per file
    const maxSnippetPerFile = Math.min(18000, Math.floor((maxChars - currentChars) / Math.max(1, files.length - i)));
    if (contentSnippet.length > maxSnippetPerFile) {
      contentSnippet = contentSnippet.slice(0, maxSnippetPerFile) + '\n... [Remaining content truncated for brevity]';
    }

    const block = [fileHeader, summaryLine, 'Extracted Content & Data:', contentSnippet, ''].join('\n');
    if (currentChars + block.length > maxChars) {
      // Just include header and summary if out of space
      const shortBlock = [fileHeader, summaryLine, ''].join('\n');
      sections.push(shortBlock);
      break;
    } else {
      sections.push(block);
      currentChars += block.length;
    }
  }

  return sections.join('\n');
}
