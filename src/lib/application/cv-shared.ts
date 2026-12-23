// ============================================================
// CV SHARED KERNEL
// ============================================================
// Shared types and helpers used by both the extraction layer
// (cv-extraction.ts) and the parsing layer (cv-parser.ts).
// Extracted to break the cv-parser <-> cv-extraction import cycle.
// Public consumers should keep importing from "./cv-parser"
// (or "./cv-extraction"), which re-export these symbols.
// ============================================================

export interface ParsedFieldMeta {
  confidence?: "HIGH" | "MEDIUM" | "LOW";
  source?: { text: string; page?: number | null };
  /** Raw source text snippet that produced this record — shown in review UI. */
  sourceEvidence?: string;
}

export interface ParsedExperience extends ParsedFieldMeta {
  id: string;
  type: string;
  organization: string;
  role: string;
  location: string;
  startDate: string;
  endDate: string;
  currentlyWorking: boolean;
  responsibilities: string;
}

export interface TextBlock {
  text: string;
  page?: number;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
  fontSize?: number;
  isBold?: boolean;
  isItalic?: boolean;
  fontName?: string;
  blockType?: "paragraph" | "heading" | "table" | "list" | "list_item" | "header" | "footer" | "PARAGRAPH" | "HEADING" | "TABLE" | "LIST_ITEM" | "HEADER" | "FOOTER" | "TABLE_ROW" | "TABLE_CELL" | "TEXTBOX" | "OCR_BLOCK";
  order?: number;
  row?: number | null;
  column?: number | null;
  metadata?: Record<string, unknown>;
}

// ============================================================
// SECTION SEGMENTATION TYPES
// ============================================================

export type CanonicalSectionType =
  | "EDUCATION"
  | "EXPERIENCE"
  | "PROJECTS"
  | "SKILLS"
  | "CERTIFICATIONS"
  | "ACHIEVEMENTS"
  | "PUBLICATIONS"
  | "PERSONAL"
  | "SUMMARY"
  | "UNKNOWN_SECTION";

export interface Section {
  type: CanonicalSectionType;
  heading: string | null;  // The detected heading text, null for implicit first section
  headingBlockIndex: number | null;  // Index in blocks array
  startBlockIndex: number;  // Inclusive
  endBlockIndex: number;    // Exclusive
  blocks: TextBlock[];
  confidence: "HIGH" | "MEDIUM" | "LOW";
}

export const MONTH_NAME_TO_NUM: Record<string, string> = {
   jan: "01", january: "01",
   feb: "02", february: "02",
   mar: "03", march: "03",
   apr: "04", april: "04",
   may: "05",
   jun: "06", june: "06",
   jul: "07", july: "07",
   aug: "08", august: "08",
   sep: "09", september: "09",
   oct: "10", october: "10",
   nov: "11", november: "11",
   dec: "12", december: "12",
};

/**
 * Normalize experience date tokens to canonical format.
 * 
 * Input:
 * - fullMatch: the complete matched date string (e.g., "May 2024 - Present", "05/2020 - 08/2020")
 * - year1: month-name start year (group 1)
 * - year2: MM/YYYY start year (group 2)
 * - year3: month-name end year (group 3)
 * - year4: MM/YYYY end year (group 4)
 * - presentKeyword: "present"/"current"/"ongoing" keyword (group 5)
 * 
 * Returns { startDate, endDate } in canonical format:
 * - YYYY-MM when month is known (from month name or MM/YYYY)
 * - YYYY when year-only (no month)
 * - "" (empty) for "present"
 */
export function normalizeExperienceDates(
  fullMatch: string,
  year1: string | undefined,
  year2: string | undefined,
  year3: string | undefined,
  year4: string | undefined,
  presentKeyword: string | undefined
): { startDate: string; endDate: string } {
  let startDate = "";
  let endDate = "";

  // Start date: prefer MM/YYYY format (year2), then month-name format (year1)
  if (year2) {
    // Extract month from fullMatch for MM/YYYY format
    const mmMatch = fullMatch.match(/^(\d{2})\/\d{4}/);
    if (mmMatch) {
      const month = mmMatch[1];
      if (parseInt(month, 10) >= 1 && parseInt(month, 10) <= 12) {
        startDate = `${year2}-${month}`;
      } else {
        startDate = year2;
      }
    } else {
      startDate = year2;
    }
  } else if (year1) {
    // Extract month name from fullMatch
    const monthMatch = fullMatch.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*/i);
    if (monthMatch) {
      const monthKey = monthMatch[1].toLowerCase();
      const monthNum = MONTH_NAME_TO_NUM[monthKey];
      if (monthNum) {
        startDate = `${year1}-${monthNum}`;
      } else {
        startDate = year1;
      }
    } else {
      startDate = year1;
    }
  }

  // End date: check for present first, then explicit end years
  if (presentKeyword) {
    endDate = ""; // Present => empty endDate, currentlyWorking will be true
  } else if (year4) {
    // Extract month from fullMatch for MM/YYYY format (second occurrence)
    // Match all MM/YYYY patterns and take the last one
    const mmMatches = fullMatch.match(/\d{2}\/\d{4}/g);
    if (mmMatches && mmMatches.length >= 2) {
      const lastMatch = mmMatches[mmMatches.length - 1];
      const month = lastMatch.match(/^(\d{2})\/\d{4}/)?.[1];
      if (month && parseInt(month, 10) >= 1 && parseInt(month, 10) <= 12) {
        endDate = `${year4}-${month}`;
      } else {
        endDate = year4;
      }
    } else {
      endDate = year4;
    }
  } else if (year3) {
    // Extract month name from fullMatch (second occurrence for end date)
    // Find the end date portion by looking after the separator
    const parts = fullMatch.split(/(?:-|–|to)/);
    if (parts.length >= 2) {
      const endPart = parts[parts.length - 1].trim();
      const monthMatch = endPart.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*/i);
      if (monthMatch) {
        const monthKey = monthMatch[1].toLowerCase();
        const monthNum = MONTH_NAME_TO_NUM[monthKey];
        if (monthNum) {
          endDate = `${year3}-${monthNum}`;
        } else {
          endDate = year3;
        }
      } else {
        endDate = year3;
      }
    } else {
      endDate = year3;
    }
  }

  return { startDate, endDate };
}

export function generateId(): string {
  return `cv-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
}

export async function extractTextFromPDF(buffer: Buffer): Promise<string> {
  const pdfParseModule: any = await import("pdf-parse");

  // v1.x API: default export is a function
  if (typeof pdfParseModule === "function" || typeof pdfParseModule.default === "function") {
    const pdfParse = pdfParseModule.default || pdfParseModule;
    const data = await pdfParse(buffer);
    return data.text || "";
  }

  // v2.x API: PDFParse class
  if (pdfParseModule.PDFParse) {
    const parser = new pdfParseModule.PDFParse({ data: buffer });
    await parser.load();
    const result = await parser.getText();
    // v2.x returns { text, pages, total } — extract the combined text
    // Strip pdf-parse's page separator markers (e.g. "\n\n-- 1 of 1 --\n\n")
    if (result && typeof result.text === "string") {
      return result.text.replace(/--\s*\d+\s+of\s+\d+\s*--/g, "").trim();
    }
    if (typeof result === "string") return result;
    return "";
  }

  throw new Error("Unsupported pdf-parse API version");
}
