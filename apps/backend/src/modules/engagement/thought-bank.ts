import { TELEGRAM_MESSAGE_MAX, THOUGHT_CATEGORIES, THOUGHT_TEXT_MAX, type ThoughtCategory } from "./engagement.constants";
import { formatThoughtMessage } from "./thought-messages";

export const APPROVED_THOUGHT_BANK_FILE = "1000_daily_thoughts.csv";
export const APPROVED_THOUGHT_DISTRIBUTION: Readonly<Record<ThoughtCategory, number>> = {
  Funny: 300,
  Motivational: 300,
  "Fun fact": 300,
  Comforting: 100
};

export interface ThoughtInput {
  readonly externalId: string;
  readonly category: string;
  readonly text: string;
  readonly active?: boolean;
}

export interface ValidatedThought {
  readonly externalId: string;
  readonly category: ThoughtCategory;
  readonly text: string;
  readonly active: boolean;
}

export interface ThoughtBankAssessment {
  readonly discovered: number;
  readonly valid: number;
  readonly invalid: number;
  readonly duplicateIds: readonly string[];
  readonly duplicateTexts: readonly string[];
  readonly issues: readonly string[];
  readonly validated: readonly ValidatedThought[];
  readonly categoryCounts: Readonly<Record<string, number>>;
}

export interface ExistingThoughtRow {
  readonly externalId: string;
  readonly category: string;
  readonly text: string;
  readonly active: boolean;
}

export interface ThoughtUpsertPlan {
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly rejected: number;
}

export class ThoughtBankValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Thought bank validation failed (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n${issues.join("\n")}`);
    this.name = "ThoughtBankValidationError";
    this.issues = issues;
  }
}

function cleanLine(value: unknown, field: string, issues: string[], row: string): string {
  if (value == null || typeof value !== "string" || !value.trim()) {
    issues.push(`${row}: ${field} is required`);
    return "";
  }
  const trimmed = value.trim();
  if (/\r|\n|\t/.test(trimmed)) {
    issues.push(`${row}: ${field} must be a single line`);
  }
  return trimmed;
}

export function isThoughtCategory(value: string): value is ThoughtCategory {
  return (THOUGHT_CATEGORIES as readonly string[]).includes(value);
}

export function assessThoughtBank(rows: readonly ThoughtInput[]): ThoughtBankAssessment {
  const issues: string[] = [];
  const seenIds = new Map<string, number>();
  const seenText = new Map<string, number>();
  const duplicateIds: string[] = [];
  const duplicateTexts: string[] = [];
  const validated: ValidatedThought[] = [];
  const categoryCounts: Record<string, number> = {};
  let invalid = 0;

  rows.forEach((row, index) => {
    const label = `row ${index + 1} (id ${row.externalId || "?"})`;
    const before = issues.length;
    const externalId = cleanLine(row.externalId, "externalId", issues, label);
    if (externalId) {
      const previous = seenIds.get(externalId);
      if (previous != null) {
        issues.push(`${label}: duplicate externalId ${externalId} (first seen at row ${previous})`);
        if (!duplicateIds.includes(externalId)) duplicateIds.push(externalId);
      } else {
        seenIds.set(externalId, index + 1);
      }
    }
    const category = cleanLine(row.category, "category", issues, label);
    if (category && !isThoughtCategory(category)) {
      issues.push(`${label}: unsupported category ${category}`);
    }
    const text = cleanLine(row.text, "text", issues, label);
    if (text.length > THOUGHT_TEXT_MAX) {
      issues.push(`${label}: text exceeds ${THOUGHT_TEXT_MAX} characters (${text.length})`);
    }
    if (text && formatThoughtMessage(text).length > TELEGRAM_MESSAGE_MAX) {
      issues.push(`${label}: formatted Telegram message exceeds ${TELEGRAM_MESSAGE_MAX} characters`);
    }
    if (text) {
      const key = text.toLowerCase();
      const previous = seenText.get(key);
      if (previous != null) {
        issues.push(`${label}: duplicate thought text (first seen at row ${previous})`);
        if (!duplicateTexts.includes(text)) duplicateTexts.push(text);
      } else {
        seenText.set(key, index + 1);
      }
    }
    if (issues.length > before) {
      invalid += 1;
      return;
    }
    const approved = category as ThoughtCategory;
    categoryCounts[approved] = (categoryCounts[approved] ?? 0) + 1;
    validated.push({
      externalId,
      category: approved,
      text,
      active: row.active !== false
    });
  });

  return {
    discovered: rows.length,
    valid: validated.length,
    invalid,
    duplicateIds,
    duplicateTexts,
    issues,
    validated,
    categoryCounts
  };
}

export function validateThoughtBank(rows: readonly ThoughtInput[]): ValidatedThought[] {
  const assessment = assessThoughtBank(rows);
  if (assessment.issues.length > 0) {
    throw new ThoughtBankValidationError(assessment.issues);
  }
  return [...assessment.validated];
}

export function distributionMismatches(
  counts: Readonly<Record<string, number>>,
  expected: Readonly<Record<ThoughtCategory, number>> = APPROVED_THOUGHT_DISTRIBUTION
): string[] {
  const issues: string[] = [];
  for (const category of THOUGHT_CATEGORIES) {
    const actual = counts[category] ?? 0;
    if (actual !== expected[category]) {
      issues.push(`${category}: expected ${expected[category]}, found ${actual}`);
    }
  }
  const extra = Object.keys(counts).filter((category) => !isThoughtCategory(category));
  for (const category of extra) {
    issues.push(`${category}: unsupported category count ${counts[category]}`);
  }
  return issues;
}

export function classifyThoughtUpserts(
  existing: readonly ExistingThoughtRow[],
  incoming: readonly ValidatedThought[]
): ThoughtUpsertPlan {
  const byId = new Map(existing.map((row) => [row.externalId, row]));
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  for (const row of incoming) {
    const prior = byId.get(row.externalId);
    if (!prior) {
      created += 1;
      continue;
    }
    if (prior.category === row.category && prior.text === row.text && prior.active === row.active) {
      unchanged += 1;
    } else {
      updated += 1;
    }
  }
  return { created, updated, unchanged, rejected: 0 };
}
