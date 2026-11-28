/**
 * Import the approved daily thought bank.
 *
 * Validate only (no database write):
 *   pnpm --filter @atlas/backend engagement:import-thoughts -- --validate-only
 *
 * Import into the database named by DATABASE_URL:
 *   pnpm --filter @atlas/backend engagement:import-thoughts
 *
 * Optional file:
 *   pnpm --filter @atlas/backend engagement:import-thoughts -- --file path/to/thoughts.csv
 *
 * The bundled file is used when --file is omitted:
 *   apps/backend/src/modules/engagement/data/1000_daily_thoughts.csv
 *
 * Never run at app startup. Upserts by external id and does not delete missing rows.
 */
import { isAbsolute, resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { EngagementService } from "../engagement.service";
import {
  APPROVED_THOUGHT_DISTRIBUTION,
  assessThoughtBank,
  distributionMismatches,
  ThoughtBankValidationError
} from "../thought-bank";
import { approvedThoughtBankPath, isApprovedThoughtBankPath, loadThoughtCsv } from "../thought-bank-file";

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function readArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

async function main(): Promise<void> {
  const specified = readArg("--file");
  const filePath = specified
    ? isAbsolute(specified)
      ? specified
      : resolve(process.cwd(), specified)
    : approvedThoughtBankPath();
  const validateOnly = hasFlag("--validate-only");
  const parsed = await loadThoughtCsv(filePath);
  const assessment = assessThoughtBank(parsed.rows);
  const distributionIssues =
    isApprovedThoughtBankPath(filePath) || hasFlag("--expect-approved")
      ? distributionMismatches(assessment.categoryCounts)
      : [];
  const report = {
    filePath,
    discovered: assessment.discovered,
    valid: assessment.valid,
    invalid: assessment.invalid,
    rejected: assessment.invalid,
    duplicateIds: assessment.duplicateIds,
    duplicateTexts: assessment.duplicateTexts.length,
    categoryCounts: assessment.categoryCounts,
    skippedBlank: parsed.skippedBlank,
    distributionIssues
  };
  console.log(JSON.stringify(report, null, 2));
  if (assessment.issues.length > 0 || distributionIssues.length > 0) {
    throw new ThoughtBankValidationError([...assessment.issues, ...distributionIssues]);
  }
  if (validateOnly) {
    console.log(JSON.stringify({ validateOnly: true, created: 0, updated: 0, unchanged: 0, rejected: 0 }, null, 2));
    return;
  }
  const prisma = new PrismaClient();
  try {
    const result = await new EngagementService(prisma).importThoughtBank(assessment.validated);
    console.log(JSON.stringify({ filePath, ...result }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
