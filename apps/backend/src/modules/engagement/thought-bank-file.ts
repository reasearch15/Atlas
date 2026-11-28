import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APPROVED_THOUGHT_BANK_FILE } from "./thought-bank";
import type { ThoughtInput } from "./thought-bank";

export interface ThoughtCsvParse {
  readonly rows: readonly ThoughtInput[];
  readonly skippedBlank: number;
}

function dataDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "data");
}

export function approvedThoughtBankPath(): string {
  return resolve(dataDir(), APPROVED_THOUGHT_BANK_FILE);
}

export function isApprovedThoughtBankPath(filePath: string): boolean {
  const resolved = isAbsolute(filePath) ? filePath : resolve(filePath);
  return resolved === approvedThoughtBankPath();
}

/** Minimal RFC 4180 reader. Supports quotes, escaped quotes, and a leading BOM. */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell);
      cell = "";
      if (row.some((value) => value.trim().length > 0)) rows.push(row);
      row = [];
      continue;
    }
    cell += char;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((value) => value.trim().length > 0)) rows.push(row);
  }
  return rows;
}

export function thoughtsFromCsv(text: string): ThoughtCsvParse {
  const table = parseCsv(text);
  if (table.length === 0) return { rows: [], skippedBlank: 0 };
  const header = table[0]!.map((value) => value.trim().toLowerCase());
  const idIndex = header.indexOf("id");
  const categoryIndex = header.indexOf("category");
  const textIndex = header.indexOf("thought");
  if (idIndex < 0 || categoryIndex < 0 || textIndex < 0) {
    throw new Error("Thought CSV must include id, category, and thought columns");
  }
  const rows: ThoughtInput[] = [];
  let skippedBlank = 0;
  for (const cells of table.slice(1)) {
    const externalId = cells[idIndex]?.trim() ?? "";
    const category = cells[categoryIndex]?.trim() ?? "";
    const thought = cells[textIndex]?.trim() ?? "";
    if (!externalId && !category && !thought) {
      skippedBlank += 1;
      continue;
    }
    rows.push({ externalId, category, text: thought });
  }
  return { rows, skippedBlank };
}

export async function loadThoughtCsv(filePath: string): Promise<ThoughtCsvParse> {
  const text = await readFile(filePath, "utf8");
  return thoughtsFromCsv(text);
}
