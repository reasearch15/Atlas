import { describe, expect, it } from "vitest";
import { chicagoWallTimeToUtc } from "../leaderboard/competition-schedule";
import {
  createFakeLeaderboardTelegramClient,
  LeaderboardTelegramApiError,
  type FakeLeaderboardTelegramState
} from "../leaderboard/telegram/leaderboard-telegram.client";
import type { WheelRng } from "../leaderboard/wheel-rng";
import { DAILY_DRAW_PRIZE_CENTS } from "./engagement.constants";
import { candidateDrawWeight, drawReferralWeightAtDeclaration } from "./engagement.draw";
import { planPollMessageCleanup } from "./engagement.poll-cleanup";
import { MemoryEngagementRuntime, type MemoryPoll } from "./engagement.memory";
import { declarationInstantForChicagoDate } from "./engagement.schedule";
import { declarationAnchorChicagoDates } from "./engagement.schedule";
import {
  APPROVED_THOUGHT_DISTRIBUTION,
  assessThoughtBank,
  classifyThoughtUpserts,
  distributionMismatches,
  validateThoughtBank
} from "./thought-bank";
import { approvedThoughtBankPath, loadThoughtCsv } from "./thought-bank-file";
import { formatThoughtMessage, THOUGHT_MESSAGE_TITLE } from "./thought-messages";
import { orderThoughtCycle } from "./thought-rotation";
import { pollOpensAt } from "./engagement.schedule";
import { selectThoughtSlotsToEnsure } from "./thought-schedule";
import { selectThoughtMessagesToPrune } from "./thought-visibility";

const owner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const ownerB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const workspace = "11111111-1111-4111-8111-111111111111";
const integrationId = "i1111111-iiii-4iii-8iii-iiiiiiiiiii1";
const channelId = "-100123";
const contactA = "d1111111-dddd-4ddd-8ddd-ddddddddddd1";
const contactB = "d2222222-dddd-4ddd-8ddd-ddddddddddd2";
const contactC = "d3333333-dddd-4ddd-8ddd-ddddddddddd3";

function thoughts(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    externalId: String(index + 1),
    category: "Funny" as const,
    text: `Thought ${index + 1} stays unique.`
  }));
}

function rngPick(pick: number): WheelRng {
  return {
    nextInt(maxExclusive: number) {
      if (pick < 0 || pick >= maxExclusive) throw new Error(`pick ${pick} outside 0..${maxExclusive - 1}`);
      return pick;
    }
  };
}

function setup(mode: "POLL" | "THOUGHT" = "THOUGHT", rng?: WheelRng) {
  const state: FakeLeaderboardTelegramState = {
    bots: new Map([["token", { id: 1, isBot: true, firstName: "Bot", username: "sayubot" }]]),
    chats: new Map([
      [
        Number(channelId),
        {
          id: Number(channelId),
          type: "channel",
          members: new Map([
            [100, "member"],
            [200, "member"],
            [300, "member"]
          ]),
          messages: [],
          nextMessageId: 1
        }
      ]
    ])
  };
  const client = createFakeLeaderboardTelegramClient(state);
  const runtime = new MemoryEngagementRuntime(() => 0.1, client, state, rng, mode);
  runtime.integrations.push({
    id: integrationId,
    workspaceId: workspace,
    ownerCoadminUserId: owner,
    channelId,
    postingEnabled: true,
    disconnectedAt: null,
    botToken: "token"
  });
  runtime.contacts.set(contactA, { displayName: "Emily" });
  runtime.contacts.set(contactB, { displayName: "John" });
  runtime.contacts.set(contactC, { displayName: "Sarah" });
  runtime.playerLinks.push(
    { botIntegrationId: integrationId, telegramUserId: "100", crmContactId: contactA, ownerCoadminUserId: owner },
    { botIntegrationId: integrationId, telegramUserId: "200", crmContactId: contactB, ownerCoadminUserId: owner },
    { botIntegrationId: integrationId, telegramUserId: "300", crmContactId: contactC, ownerCoadminUserId: owner }
  );
  return { runtime, state, client };
}

function visibleThoughts(state: FakeLeaderboardTelegramState) {
  return (state.chats.get(Number(channelId))?.messages ?? []).filter(
    (message) => !message.deleted && message.text?.includes(THOUGHT_MESSAGE_TITLE)
  );
}

describe("thought bank", () => {
  it("validates the approved CSV counts and rejects a second import as unchanged", async () => {
    const parsed = await loadThoughtCsv(approvedThoughtBankPath());
    const assessment = assessThoughtBank(parsed.rows);
    expect(assessment.issues).toEqual([]);
    expect(assessment.valid).toBe(1000);
    expect(assessment.invalid).toBe(0);
    expect(distributionMismatches(assessment.categoryCounts)).toEqual([]);
    expect(assessment.categoryCounts).toEqual(APPROVED_THOUGHT_DISTRIBUTION);
    const runtime = new MemoryEngagementRuntime();
    const first = runtime.importThoughts(parsed.rows);
    const second = runtime.importThoughts(parsed.rows);
    expect(first.plan).toEqual({ created: 1000, updated: 0, unchanged: 0, rejected: 0 });
    expect(second.plan).toEqual({ created: 0, updated: 0, unchanged: 1000, rejected: 0 });
    expect(new Set(runtime.thoughts.map((thought) => thought.text)).size).toBe(1000);
  });

  it("rejects empty text, unsupported categories, duplicate ids, and duplicate text", () => {
    const assessment = assessThoughtBank([
      { externalId: "1", category: "Funny", text: "Same line" },
      { externalId: "1", category: "Funny", text: "Other line" },
      { externalId: "2", category: "News", text: "Same line" },
      { externalId: "3", category: "Comforting", text: "   " },
      { externalId: "", category: "Motivational", text: "Missing id" }
    ]);
    expect(assessment.invalid).toBe(4);
    expect(assessment.duplicateIds).toEqual(["1"]);
    expect(assessment.issues.join("\n")).toMatch(/unsupported category/);
    expect(assessment.issues.join("\n")).toMatch(/duplicate thought text/);
    expect(assessment.issues.join("\n")).toMatch(/text is required/);
    expect(() => validateThoughtBank(assessment.validated)).not.toThrow();
  });

  it("rejects a thought that cannot fit in one Telegram message", () => {
    const assessment = assessThoughtBank([
      { externalId: "9", category: "Fun fact", text: "x".repeat(4096) }
    ]);
    expect(assessment.invalid).toBe(1);
    expect(assessment.issues.join("\n")).toMatch(/exceeds/);
  });

  it("classifies upserts without writing", () => {
    const incoming = validateThoughtBank(thoughts(2));
    expect(
      classifyThoughtUpserts(
        [{ externalId: "1", category: "Funny", text: "Thought 1 stays unique.", active: true }],
        incoming
      )
    ).toEqual({ created: 1, updated: 0, unchanged: 1, rejected: 0 });
    expect(
      classifyThoughtUpserts(
        [{ externalId: "1", category: "Funny", text: "Edited", active: true }],
        [incoming[0]!]
      )
    ).toEqual({ created: 0, updated: 1, unchanged: 0, rejected: 0 });
  });
});

describe("thought rotation", () => {
  it("gives each coadmin an independent cycle and does not repeat inside it", () => {
    const runtime = new MemoryEngagementRuntime(() => 0.3);
    runtime.importThoughts(thoughts(4));
    const first: string[] = [];
    const second: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      first.push(runtime.drawNextThought(owner, workspace, new Date(index)).thought.id);
      second.push(runtime.drawNextThought(ownerB, workspace, new Date(index)).thought.id);
    }
    expect(new Set(first).size).toBe(4);
    expect(new Set(second).size).toBe(4);
    expect(runtime.thoughtCycles).toHaveLength(2);
    expect(runtime.thoughtCycles[0]!.ownerCoadminUserId).not.toBe(runtime.thoughtCycles[1]!.ownerCoadminUserId);
  });

  it("moves the newest posts to the end of the next cycle", () => {
    const bank = [
      { id: "a", text: "a" },
      { id: "b", text: "b" },
      { id: "c", text: "c" },
      { id: "d", text: "d" }
    ];
    const ordered = orderThoughtCycle(bank, ["a", "b", "c"], () => 0);
    expect(ordered.slice(0, 1).map((item) => item.id)).not.toEqual(["c"]);
    expect(new Set(ordered.map((item) => item.id))).toEqual(new Set(["a", "b", "c", "d"]));
    expect(ordered.slice(-3).map((item) => item.id).sort()).toEqual(["a", "b", "c"]);
  });

  it("repeats the only active thought when the bank cannot satisfy the guard", () => {
    const runtime = new MemoryEngagementRuntime();
    runtime.importThoughts(thoughts(1));
    const first = runtime.drawNextThought(owner, workspace, new Date(1));
    runtime.thoughtPosts.push({
      id: "post",
      workspaceId: workspace,
      ownerCoadminUserId: owner,
      botIntegrationId: integrationId,
      slotKey: "slot",
      opensAt: new Date(1),
      chicagoDate: "2026-08-25",
      status: "POSTED",
      thoughtId: first.thought.id,
      cycleId: first.cycleId,
      thoughtText: first.thought.text,
      category: "Funny",
      channelId,
      telegramMessageId: "1",
      postedAt: new Date(1),
      telegramDeletedAt: null,
      deleteError: null,
      lastError: null
    });
    const second = runtime.drawNextThought(owner, workspace, new Date(2));
    expect(second.thought.id).toBe(first.thought.id);
  });

  it("serializes concurrent claims onto different thoughts", async () => {
    const runtime = new MemoryEngagementRuntime();
    runtime.importThoughts(thoughts(3));
    const now = new Date();
    const [left, right] = await Promise.all([
      runtime.queueDrawThought(owner, workspace, now),
      runtime.queueDrawThought(owner, workspace, now)
    ]);
    expect(left.thought.id).not.toBe(right.thought.id);
  });
});

describe("thought posting", () => {
  it("posts one text message at the Chicago 06:00 and 18:00 slots and does not create polls", async () => {
    const { runtime, state } = setup();
    runtime.importThoughts(thoughts(4));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T06:00:01"));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T18:00:01"));
    expect(runtime.polls).toHaveLength(0);
    expect(runtime.thoughtPosts.map((post) => post.slotKey).sort()).toEqual(
      expect.arrayContaining(["2026-08-25T06:00", "2026-08-25T18:00"])
    );
    const posted = runtime.thoughtPosts.filter((post) => post.status === "POSTED");
    expect(posted).toHaveLength(2);
    expect(visibleThoughts(state)).toHaveLength(2);
    expect(visibleThoughts(state).every((message) => !message.poll)).toBe(true);
    expect(visibleThoughts(state).every((message) => !message.replyMarkup)).toBe(true);
    expect(visibleThoughts(state)[0]?.text).toBe(formatThoughtMessage(posted[0]!.thoughtText!));
    expect(visibleThoughts(state)[0]?.text).not.toMatch(/vote/i);
  });

  it("uses the same Chicago instants across daylight-saving transitions", () => {
    for (const date of ["2026-03-08", "2026-11-01", "2026-08-25"]) {
      const morning = chicagoWallTimeToUtc(`${date}T06:00:01`);
      const slots = selectThoughtSlotsToEnsure(morning).map((slot) => slot.slotKey);
      expect(slots).toContain(`${date}T06:00`);
      expect(slots).toContain(`${date}T18:00`);
      const six = selectThoughtSlotsToEnsure(morning).find((slot) => slot.hour === 6)!;
      expect(six.opensAt.getTime()).toBe(pollOpensAt(date, 6).getTime());
      expect(selectThoughtSlotsToEnsure(morning).find((slot) => slot.hour === 18)!.opensAt.getTime()).toBe(
        pollOpensAt(date, 18).getTime()
      );
    }
  });

  it("does not post a backlog after downtime and does not duplicate a delivered message", async () => {
    const { runtime, state } = setup();
    runtime.importThoughts(thoughts(6));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T06:00:01"));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T06:10:00"));
    expect(visibleThoughts(state)).toHaveLength(1);
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-26T18:00:01"));
    const posted = runtime.thoughtPosts.filter((post) => post.status === "POSTED").map((post) => post.slotKey);
    expect(posted).toEqual(["2026-08-25T06:00", "2026-08-26T18:00"]);
    expect(runtime.thoughtPosts.filter((post) => post.status === "SKIPPED").map((post) => post.slotKey)).toEqual(
      expect.arrayContaining(["2026-08-25T18:00", "2026-08-26T06:00"])
    );
    expect(runtime.outbox.filter((job) => job.jobType === "POST_ENGAGEMENT_THOUGHT")).toHaveLength(2);
  });

  it("retries a failed send once and does not draw a second thought", async () => {
    const { runtime, client } = setup();
    runtime.importThoughts(thoughts(3));
    const original = client.sendMessage.bind(client);
    let failed = false;
    client.sendMessage = async (token, chatId, text, options) => {
      if (!failed) {
        failed = true;
        throw new LeaderboardTelegramApiError({
          httpStatus: 500,
          telegramErrorCode: 500,
          description: "temporary",
          permanent: false
        });
      }
      return original(token, chatId, text, options);
    };
    const when = chicagoWallTimeToUtc("2026-08-25T06:00:01");
    await expect(runtime.sweep(when)).rejects.toThrow(/temporary/);
    expect(runtime.thoughtPosts.filter((post) => post.thoughtId).length).toBe(1);
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T06:05:00"));
    expect(runtime.thoughtPosts.filter((post) => post.status === "POSTED")).toHaveLength(1);
    expect(runtime.thoughtPosts.filter((post) => post.thoughtId)).toHaveLength(1);
  });

  it("resumes a post that already has a Telegram message id without sending again", async () => {
    const { runtime, state } = setup();
    runtime.importThoughts(thoughts(2));
    const when = chicagoWallTimeToUtc("2026-08-25T06:00:01");
    await runtime.sweep(when);
    const post = runtime.thoughtPosts.find((row) => row.status === "POSTED")!;
    post.status = "POSTING";
    const before = state.chats.get(Number(channelId))?.messages.length;
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T06:20:00"));
    expect(state.chats.get(Number(channelId))?.messages.length).toBe(before);
    expect(post.status).toBe("POSTED");
  });
});

describe("thought retention", () => {
  it("keeps the newest three thought messages and preserves rows after deletion", async () => {
    const { runtime, state, client } = setup();
    runtime.importThoughts(thoughts(5));
    await client.sendMessage("token", channelId, "LEADERBOARD STANDINGS");
    for (const instant of [
      "2026-08-25T06:00:01",
      "2026-08-25T18:00:01",
      "2026-08-26T06:00:01",
      "2026-08-26T18:00:01"
    ]) {
      await runtime.sweep(chicagoWallTimeToUtc(instant));
    }
    expect(visibleThoughts(state)).toHaveLength(3);
    expect(runtime.thoughtPosts.filter((post) => post.status === "POSTED")).toHaveLength(4);
    expect(runtime.thoughtPosts.filter((post) => post.telegramDeletedAt)).toHaveLength(1);
    const removed = runtime.thoughtPosts.find((post) => post.telegramDeletedAt);
    expect(removed?.telegramMessageId).toBeTruthy();
    expect(state.chats.get(Number(channelId))?.messages.some((message) => message.text === "LEADERBOARD STANDINGS" && !message.deleted)).toBe(
      true
    );
  });

  it("records a deletion failure and retries without clearing the message id", async () => {
    const { runtime, client } = setup();
    runtime.importThoughts(thoughts(5));
    const original = client.deleteMessage!.bind(client);
    let fail = true;
    client.deleteMessage = async (token, chatId, messageId) => {
      if (fail) throw new Error("delete unavailable");
      return original(token, chatId, messageId);
    };
    for (const instant of ["2026-08-25T06:00:01", "2026-08-25T18:00:01", "2026-08-26T06:00:01", "2026-08-26T18:00:01"]) {
      await runtime.sweep(chicagoWallTimeToUtc(instant));
    }
    const failed = runtime.thoughtPosts.find((post) => post.deleteError === "telegram-delete-failed");
    expect(failed?.telegramMessageId).toBeTruthy();
    expect(failed?.telegramDeletedAt).toBeNull();
    fail = false;
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-27T06:00:01"));
    expect(failed?.telegramDeletedAt).not.toBeNull();
    expect(failed?.telegramMessageId).toBeTruthy();
  });

  it("selects only caller-supplied thought refs", () => {
    const older = {
      id: "1",
      channelId,
      telegramMessageId: "10",
      postedAt: new Date("2026-08-25T11:00:00Z"),
      telegramDeletedAt: null
    };
    expect(selectThoughtMessagesToPrune([older], 3)).toEqual([]);
    expect(
      selectThoughtMessagesToPrune(
        [
          older,
          { ...older, id: "2", telegramMessageId: "11", postedAt: new Date("2026-08-25T23:00:00Z") },
          { ...older, id: "3", telegramMessageId: "12", postedAt: new Date("2026-08-26T11:00:00Z") },
          { ...older, id: "4", telegramMessageId: "13", postedAt: new Date("2026-08-26T23:00:00Z") }
        ],
        3
      ).map((post) => post.id)
    ).toEqual(["1"]);
  });
});

describe("freeplay draw after polls stop", () => {
  it("keeps an existing coadmin eligible from the historical poll date", async () => {
    const { runtime } = setup("THOUGHT", rngPick(0));
    runtime.importThoughts(thoughts(2));
    runtime.polls.push(settledPoll("2026-08-20"));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-26T23:00:00"));
    expect(runtime.polls).toHaveLength(1);
    expect(runtime.draws).toHaveLength(1);
    expect(runtime.claims[0]?.rewardAmountCents).toBe(DAILY_DRAW_PRIZE_CENTS);
    expect(runtime.claims[0]?.source).toBe("ENGAGEMENT_DAILY_DRAW");
    expect(runtime.draws[0]?.status).toBe("ANNOUNCED");
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-26T23:05:00"));
    expect(runtime.draws).toHaveLength(1);
    expect(runtime.claims).toHaveLength(1);
  });

  it("starts a new coadmin on the first posted thought and keeps referral weight", async () => {
    const { runtime } = setup("THOUGHT", rngPick(0));
    const awardedAt = chicagoWallTimeToUtc("2026-08-01T12:00:00");
    runtime.referrals.push({
      id: "ref-1",
      ownerCoadminUserId: owner,
      referrerCrmContactId: contactA,
      status: "ACTIVE",
      awardedAt
    });
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T23:00:00"));
    expect(runtime.draws).toHaveLength(0);
    runtime.importThoughts(thoughts(2));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-26T06:00:01"));
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-26T23:00:00"));
    const declareAt = declarationInstantForChicagoDate("2026-08-26");
    const referralWeight = drawReferralWeightAtDeclaration(awardedAt, declareAt);
    expect(runtime.draws).toHaveLength(1);
    expect(runtime.draws[0]?.winnerCrmContactId).toBe(contactA);
    expect(runtime.draws[0]?.winnerReferralWeight).toBe(referralWeight);
    expect(runtime.draws[0]?.winnerTotalWeight).toBe(candidateDrawWeight(referralWeight));
    expect(runtime.draws[0]?.winnerBaseWeight).toBe(10);
    expect(runtime.claims[0]?.rewardAmountCents).toBe(500);
    expect(runtime.draws[0]?.telegramMessageId).toBeTruthy();
  });

  it("does not let posted thoughts move an existing poll boundary earlier or later", () => {
    expect(
      declarationAnchorChicagoDates({
        pollChicagoDates: ["2026-08-20"],
        postedThoughtChicagoDates: ["2026-08-01", "2026-09-01"]
      })
    ).toEqual(["2026-08-20"]);
    expect(
      declarationAnchorChicagoDates({
        pollChicagoDates: [],
        postedThoughtChicagoDates: ["2026-08-26"]
      })
    ).toEqual(["2026-08-26"]);
  });
});

describe("poll cleanup plan", () => {
  it("lists only stored message ids on the matching channel", () => {
    const plan = planPollMessageCleanup([
      {
        id: "poll-1",
        ownerCoadminUserId: owner,
        botIntegrationId: integrationId,
        channelId,
        telegramHeaderMessageId: "40",
        telegramMessageId: "41",
        headerChannelDeletedAt: null,
        pollChannelDeletedAt: null,
        integrationChannelId: channelId,
        integrationDisconnectedAt: null
      },
      {
        id: "poll-2",
        ownerCoadminUserId: owner,
        botIntegrationId: integrationId,
        channelId: null,
        telegramHeaderMessageId: null,
        telegramMessageId: null,
        headerChannelDeletedAt: null,
        pollChannelDeletedAt: null,
        integrationChannelId: channelId,
        integrationDisconnectedAt: null
      },
      {
        id: "poll-3",
        ownerCoadminUserId: owner,
        botIntegrationId: integrationId,
        channelId: "-100999",
        telegramHeaderMessageId: "9",
        telegramMessageId: "10",
        headerChannelDeletedAt: null,
        pollChannelDeletedAt: null,
        integrationChannelId: channelId,
        integrationDisconnectedAt: null
      }
    ]);
    expect(plan.deleteMessages.map((message) => message.messageId)).toEqual(["40", "41"]);
    expect(plan.skipped.map((row) => row.pollId)).toEqual(["poll-2", "poll-3"]);
  });
});

describe("poll mode regression", () => {
  it("still creates polls when thought mode is off", async () => {
    const { runtime } = setup("POLL");
    runtime.importQuestions([
      {
        externalId: "1",
        category: "Test",
        question: "Question 1?",
        options: ["A", "B", "C", "D"]
      }
    ]);
    await runtime.sweep(chicagoWallTimeToUtc("2026-08-25T06:00:01"));
    expect(runtime.polls.some((poll) => poll.status === "OPEN")).toBe(true);
    expect(runtime.thoughtPosts).toHaveLength(0);
  });
});

function settledPoll(chicagoDate: string): MemoryPoll {
  return {
    id: "historical-poll",
    workspaceId: workspace,
    ownerCoadminUserId: owner,
    botIntegrationId: integrationId,
    slotKey: `${chicagoDate}T06:00`,
    opensAt: chicagoWallTimeToUtc(`${chicagoDate}T06:00:00`),
    closesAt: chicagoWallTimeToUtc(`${chicagoDate}T10:00:00`),
    chicagoDate,
    status: "SETTLED",
    questionId: null,
    cycleId: null,
    questionText: "Old poll",
    option1: "A",
    option2: "B",
    option3: "C",
    option4: "D",
    category: "Test",
    channelId,
    telegramHeaderMessageId: null,
    headerThemeId: null,
    telegramMessageId: null,
    telegramPollId: "tg-poll",
    postedAt: chicagoWallTimeToUtc(`${chicagoDate}T06:00:00`),
    closedAt: chicagoWallTimeToUtc(`${chicagoDate}T10:00:00`),
    closeEditedAt: chicagoWallTimeToUtc(`${chicagoDate}T10:00:00`),
    settledAt: chicagoWallTimeToUtc(`${chicagoDate}T10:00:00`),
    optionCounts: [0, 0, 0, 0],
    winningOptionIndex: null,
    lastError: null
  };
}
