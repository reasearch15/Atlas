import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildPublicLeaderboardCardSvg,
  computeRankMovement,
  formatCountdownLeft,
  formatPrizePoolHero,
  formatRankMovementLabel,
  isValidPngBuffer,
  LEADERBOARD_CARD_HEIGHT,
  LEADERBOARD_CARD_WIDTH,
  renderPublicLeaderboardCard,
  truncateLeaderboardName,
  type LeaderboardCardStanding
} from "./public-leaderboard-card";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SAMPLE_DIR = join(__dirname, "__fixtures__", "leaderboard-cards");

const NOW = new Date("2026-08-13T15:00:00.000Z");
const ENDS = new Date("2026-08-25T02:00:00.000Z"); // ~Tue Aug 25 9PM CDT-ish window

function standing(
  rank: number,
  displayName: string,
  points: number,
  movement?: LeaderboardCardStanding["movement"]
): LeaderboardCardStanding {
  return {
    rank,
    displayName,
    points,
    ...(movement ? { movement } : {})
  };
}

const FULL_TEN: LeaderboardCardStanding[] = [
  standing(1, "Picasso", 67, { kind: "same" }),
  standing(2, "Skylar", 51, { kind: "up", delta: 2 }),
  standing(3, "Alex", 46, { kind: "down", delta: 1 }),
  standing(4, "Jordan", 41, { kind: "up", delta: 1 }),
  standing(5, "Riley", 38),
  standing(6, "Casey", 35, { kind: "down", delta: 2 }),
  standing(7, "Morgan", 30, { kind: "new" }),
  standing(8, "Quinn", 28),
  standing(9, "Avery", 22),
  standing(10, "Reese", 18)
];

describe("public-leaderboard-card helpers", () => {
  it("formats prize pool hero amounts without clipping", () => {
    expect(formatPrizePoolHero(100)).toBe("$1");
    expect(formatPrizePoolHero(25000)).toBe("$250");
    expect(formatPrizePoolHero(100_000)).toBe("$1,000");
    expect(formatPrizePoolHero(1_000_000)).toBe("$10,000");
    expect(formatPrizePoolHero(12_345_678)).toBe("$123,456.78");
  });

  it("formats countdown buckets", () => {
    expect(formatCountdownLeft(new Date(NOW.getTime() + 4 * 86400_000 + 12 * 3600_000), NOW)).toBe(
      "4D 12H LEFT"
    );
    expect(formatCountdownLeft(new Date(NOW.getTime() - 1000), NOW)).toBe("ENDED");
  });

  it("computes rank movement safely", () => {
    expect(computeRankMovement("a", 1, null)).toBeNull();
    expect(computeRankMovement("a", 1, [])).toBeNull();
    expect(computeRankMovement("a", 1, [{ crmContactId: "b", rank: 1 }])).toEqual({ kind: "new" });
    expect(computeRankMovement("a", 1, [{ crmContactId: "a", rank: 3 }])).toEqual({
      kind: "up",
      delta: 2
    });
    expect(computeRankMovement("a", 4, [{ crmContactId: "a", rank: 2 }])).toEqual({
      kind: "down",
      delta: 2
    });
    expect(formatRankMovementLabel({ kind: "up", delta: 2 })).toBe("▲2");
    expect(formatRankMovementLabel({ kind: "down", delta: 1 })).toBe("▼1");
    expect(formatRankMovementLabel({ kind: "same" })).toBe("—");
    expect(formatRankMovementLabel({ kind: "new" })).toBe("NEW");
  });

  it("truncates unicode names safely", () => {
    expect(truncateLeaderboardName("Picasso", 14)).toBe("Picasso");
    expect(truncateLeaderboardName("Kapnocap85", 14)).toBe("Kapnocap85");
    expect(truncateLeaderboardName("AlexanderTheGreat123", 14).endsWith("…")).toBe(true);
    expect(truncateLeaderboardName("🔥PLAYER🔥EXTRA", 8).includes("…")).toBe(true);
    expect(truncateLeaderboardName("José", 14)).toBe("José");
  });
});

describe("renderPublicLeaderboardCard", () => {
  async function assertPng(input: Parameters<typeof renderPublicLeaderboardCard>[0]) {
    const result = await renderPublicLeaderboardCard(input);
    expect(isValidPngBuffer(result.png)).toBe(true);
    expect(result.width).toBe(LEADERBOARD_CARD_WIDTH);
    expect(result.height).toBe(LEADERBOARD_CARD_HEIGHT);
    expect(result.imageBytes).toBeGreaterThan(5_000);
    expect(result.renderMs).toBeLessThan(5_000);
    const meta = await (await import("sharp")).default(result.png).metadata();
    expect(meta.width).toBe(LEADERBOARD_CARD_WIDTH);
    expect(meta.height).toBe(LEADERBOARD_CARD_HEIGHT);
    expect(meta.format).toBe("png");
    return result;
  }

  it("renders 0 players", async () => {
    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [],
      now: NOW
    });
  });

  it("renders 1–3 players and full top 10", async () => {
    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 100,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [standing(1, "Solo", 0)],
      now: NOW
    });
    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 100,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [standing(1, "A", 10), standing(2, "B", 5)],
      now: NOW
    });
    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 100,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [standing(1, "A", 10), standing(2, "B", 5), standing(3, "C", 1)],
      now: NOW
    });
    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: FULL_TEN,
      now: NOW
    });
  });

  it("handles prize sizes, long/unicode names, large points, frozen", async () => {
    for (const cents of [100, 25000, 100_000, 1_000_000, 12_345_678]) {
      await assertPng({
        brandName: "SAYU GAMING HUB",
        prizePoolCents: cents,
        endsAt: ENDS,
        timezone: "America/Chicago",
        competitionStatus: "ACTIVE",
        standings: FULL_TEN,
        now: NOW
      });
    }

    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [
        standing(1, "AlexanderTheGreat123", 999_999),
        standing(2, "🔥PLAYER🔥", 50),
        standing(3, "José María", 40),
        standing(4, "Владимир", 30),
        standing(5, "玩家名字很长", 20)
      ],
      now: NOW
    });

    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: new Date(NOW.getTime() + 45 * 60_000),
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: FULL_TEN.slice(0, 3),
      now: NOW
    });

    await assertPng({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "FROZEN",
      standings: FULL_TEN,
      now: NOW,
      theme: "FROZEN"
    });
  }, 15_000);

  it("SVG includes empty-state copy, prize text, and how-to-climb", () => {
    const svg = buildPublicLeaderboardCardSvg({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [],
      now: NOW,
      climbTips: [
        { icon: "💵", title: "DEPOSIT", detail: "$1 = 1 PT" },
        { icon: "🎡", title: "48H WHEEL", detail: "$40+ → spin up to 40 PTS" }
      ]
    });
    expect(svg).toContain("The race starts here.");
    expect(svg).toContain("$250");
    expect(svg).toContain("HOW TO CLIMB");
    expect(svg).toContain("$1 = 1 PT");
    expect(svg).toContain("SPIN");
    expect(svg).toContain("$40+");
  });

  it("keeps podium crowns, avatars, and names in separate vertical bands", () => {
    const cases = [
      ["Al", "Bo", "Cy"],
      ["AlexanderTheGreat123", "SuperLongDisplayNameXYZ", "José María González de la Cruz"],
      ["A Very Long Name With Spaces", "Name With Spaces Too", "Another Spaced Name Here"]
    ];
    for (const names of cases) {
      const svg = buildPublicLeaderboardCardSvg({
        brandName: "SAYU GAMING HUB",
        prizePoolCents: 1_234_567,
        endsAt: ENDS,
        timezone: "America/Chicago",
        competitionStatus: "ACTIVE",
        standings: names.map((displayName, index) => standing(index + 1, displayName, 10)),
        now: NOW
      });
      for (const rank of ["1", "2", "3"] as const) {
        const clip = svg.match(
          new RegExp(`id="clip-${rank}"><rect x="([\\d.]+)" y="([\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`)
        );
        const avatarClip = svg.match(
          new RegExp(
            `id="avatar-clip-${rank}"><rect x="([\\d.]+)" y="([\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`
          )
        );
        expect(clip, names.join(" / ")).not.toBeNull();
        expect(avatarClip).not.toBeNull();
        const nameTop = Number(clip?.[2]);
        const nameBottom = nameTop + Number(clip?.[4]);
        const avatarBottom = Number(avatarClip?.[2]) + Number(avatarClip?.[4]);
        expect(nameTop).toBeGreaterThan(avatarBottom);
        const block = svg.split(`clip-path="url(#clip-${rank})"`)[1]?.split("</g>")[0] ?? "";
        const texts = [...block.matchAll(/y="([\d.]+)"[^>]*font-size="([\d.]+)"[^>]*>([^<]*)</g)];
        expect(texts.length).toBeGreaterThan(0);
        expect(texts.length).toBeLessThanOrEqual(2);
        for (const text of texts) {
          const baseline = Number(text[1]);
          const size = Number(text[2]);
          const glyphTop = baseline - size * 0.95;
          const glyphBottom = baseline + size * 0.25;
          expect(glyphTop).toBeGreaterThanOrEqual(nameTop - 0.5);
          expect(glyphBottom).toBeLessThanOrEqual(nameBottom + 0.5);
          expect(text[3]?.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("renders digit-containing CRM names without rewriting them to Player", () => {
    const svg = buildPublicLeaderboardCardSvg({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [standing(1, "Kapnocap85", 50)],
      now: NOW
    });
    expect(svg).toContain("Kapnocap85");
  });

  it("renders the production rank-9 alphanumeric nickname instead of Player", () => {
    const svg = buildPublicLeaderboardCardSvg({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 25000,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: [standing(9, "580.1a", 45)],
      now: NOW
    });
    expect(svg).toContain("580.1a");
    expect(svg).not.toContain("45 PTS");
    expect(svg).not.toMatch(/>Player</);
    expect(svg).not.toContain("@Zombie24");
  });

  it("writes visual inspection sample PNGs", async () => {
    mkdirSync(SAMPLE_DIR, { recursive: true });

    const refTen: LeaderboardCardStanding[] = [
      standing(1, "Picasso", 67, { kind: "same" }),
      standing(2, "Jake", 20),
      standing(3, "A.", 10),
      standing(4, "Morgan Grindstaff", 10),
      standing(5, "Homer Cardenas", 0),
      standing(6, "L. J.", 0),
      standing(7, "TanDra DaviDson", 0),
      standing(8, "Amanda Mauricio", 0),
      standing(9, "S F", 0),
      standing(10, "Bee Arnett", 0)
    ];

    const climbTips = [
      { icon: "💵", title: "DEPOSIT", detail: "$1 = 1 PT" },
      { icon: "🤝", title: "REFER", detail: "Milestones up to 300 PTS" },
      { icon: "🎁", title: "PROMOTIONS", detail: "Verified promo bonuses" },
      { icon: "🎡", title: "48H WHEEL", detail: "$40+ → spin up to 40 PTS" }
    ];

    const samples: Array<{
      name: string;
      cents: number;
      standings: LeaderboardCardStanding[];
    }> = [
      { name: "after-250-full10.png", cents: 159, standings: refTen },
      { name: "sample-1-250-full10.png", cents: 159, standings: refTen },
      {
        name: "sample-0-zero-pool.png",
        cents: 0,
        standings: refTen.map((s) => ({ ...s, points: 0 }))
      },
      {
        name: "sample-2-1-three.png",
        cents: 100,
        standings: [standing(1, "Picasso", 12), standing(2, "Jake", 8), standing(3, "A.", 3)]
      },
      {
        name: "sample-3-10000-long-names.png",
        cents: 1_000_000,
        standings: [
          standing(1, "AlexanderTheGreat123", 901),
          standing(2, "SuperLongDisplayNameXYZ", 880),
          standing(3, "🔥ChampionKing🔥", 850),
          standing(4, "JoséMaríaGonzález", 720),
          standing(5, "PlayerWithVeryLongHandle99", 610),
          standing(6, "AnotherExtremelyLongUser", 500),
          standing(7, "Shorty", 400),
          standing(8, "中文昵称测试选手", 300),
          standing(9, "ВладимирИванов", 200),
          standing(10, "Quinn", 100)
        ]
      }
    ];

    const renderTimes: number[] = [];
    for (const sample of samples) {
      const result = await renderPublicLeaderboardCard({
        brandName: "SAYU GAMING HUB",
        prizePoolCents: sample.cents,
        endsAt: ENDS,
        timezone: "America/Chicago",
        competitionStatus: "ACTIVE",
        standings: sample.standings,
        now: NOW,
        climbTips
      });
      writeFileSync(join(SAMPLE_DIR, sample.name), result.png);
      expect(isValidPngBuffer(result.png)).toBe(true);
      renderTimes.push(result.renderMs);
    }

    // Telegram-ish mobile preview (~420px wide in chat).
    const full = await renderPublicLeaderboardCard({
      brandName: "SAYU GAMING HUB",
      prizePoolCents: 159,
      endsAt: ENDS,
      timezone: "America/Chicago",
      competitionStatus: "ACTIVE",
      standings: refTen,
      now: NOW,
      climbTips
    });
    const mobile = await (await import("sharp")).default(full.png)
      .resize(420, Math.round((420 * LEADERBOARD_CARD_HEIGHT) / LEADERBOARD_CARD_WIDTH), {
        fit: "fill"
      })
      .png()
      .toBuffer();
    const review: Array<{ name: string; input: Parameters<typeof renderPublicLeaderboardCard>[0] }> = [
      {
        name: "review-active-ten.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 12269,
          endsAt: new Date("2026-11-19T02:00:00.000Z"),
          timezone: "America/Chicago",
          competitionStatus: "ACTIVE",
          standings: [
            standing(1, "Redface", 90),
            standing(2, "Joe Mashburn", 80),
            standing(3, "Janet Prado", 70),
            standing(4, "Amanda Mauricio", 60),
            standing(5, "Sttc.La", 50),
            standing(6, "Kimberly Amea", 40),
            standing(7, "Tanya McLemore", 30),
            standing(8, "Joe Blanford", 20),
            standing(9, "Poko", 10),
            standing(10, "John Mccloud", 5)
          ],
          now: new Date("2026-11-18T08:17:00.000Z"),
          climbTips
        }
      },
      {
        name: "review-active-two.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 2500,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "ACTIVE",
          standings: [standing(1, "Redface", 20), standing(2, "Joe Mashburn", 10)],
          now: NOW,
          climbTips
        }
      },
      {
        name: "review-active-zero.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 0,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "ACTIVE",
          standings: [],
          now: NOW,
          climbTips
        }
      },
      {
        name: "review-long-names.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 1_234_567,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "ACTIVE",
          standings: [
            standing(1, "AlexanderTheGreat123", 1),
            standing(2, "SuperLongDisplayNameXYZ", 1),
            standing(3, "José María González de la Cruz", 1),
            standing(4, "PlayerWithVeryLongHandle99", 1),
            standing(5, "AnotherExtremelyLongUserName", 1)
          ],
          now: NOW,
          climbTips
        }
      },
      {
        name: "review-unicode.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 9999,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "ACTIVE",
          standings: [
            standing(1, "🔥Champion", 1),
            standing(2, "玩家名字很长", 1),
            standing(3, "Владимир", 1),
            standing(4, "José", 1),
            standing(5, "580.1a", 1)
          ],
          now: NOW,
          climbTips
        }
      },
      {
        name: "review-large-pool.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 1_234_567,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "ACTIVE",
          standings: FULL_TEN,
          now: NOW,
          climbTips
        }
      },
      {
        name: "review-final-three.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 12269,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "FINALIZED",
          standings: FULL_TEN.slice(0, 3),
          now: NOW,
          climbTips
        }
      },
      {
        name: "review-final-two.png",
        input: {
          brandName: "SAYU GAMING HUB",
          prizePoolCents: 8000,
          endsAt: ENDS,
          timezone: "America/Chicago",
          competitionStatus: "FINALIZED",
          standings: [standing(1, "Redface", 20), standing(2, "Tanya McLemore", 10)],
          now: NOW,
          climbTips
        }
      }
    ];
    for (const item of review) {
      const result = await renderPublicLeaderboardCard(item.input);
      writeFileSync(join(SAMPLE_DIR, item.name), result.png);
      expect(isValidPngBuffer(result.png)).toBe(true);
      expect(result.svg).not.toContain("45 PTS");
      if (item.input.competitionStatus === "FINALIZED") {
        expect(result.svg).toContain("FINAL RESULTS");
        expect(result.svg).not.toContain("COMPETITION IS LIVE");
      }
    }

    writeFileSync(join(SAMPLE_DIR, "mobile-preview-420.png"), mobile);
    expect(isValidPngBuffer(mobile)).toBe(true);
    expect(Math.max(...renderTimes)).toBeLessThan(5000);
  });
});
