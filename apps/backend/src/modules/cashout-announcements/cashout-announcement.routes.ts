import { registerTopGames } from "./top-games.routes";
import { decryptSecret, type EncryptedSecret } from "@atlas/shared/session-encryption";
import { HttpLeaderboardTelegramClient } from "../leaderboard/telegram/leaderboard-telegram.client";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";

const label = z.string().trim().min(1).max(60).regex(/^[\p{L}\p{N} .&'()-]+$/u);
const reference = z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9._:/-]+$/);
const actor = z.string().trim().min(1).max(120);
const cents = z.number().int().min(1).max(2147483647);
const fields = z.object({ gameId: z.string().regex(/^[a-z0-9_]{1,40}$/), gameName: label, amountCents: cents });
const submission = fields.extend({
  eventId: z.string().uuid(), reference: reference.optional(), actor, source: z.enum(["automatic", "manual"]),
  completed: z.literal(true), occurredAt: z.string().datetime().optional()
}).strict();
const action = z.object({
  actor, command: z.enum(["verify", "release", "retry", "reconcile", "remove", "correct"]),
  reason: z.string().trim().min(3).max(300), payoutKey: reference.optional(),
  verificationReference: reference.optional(), messageId: z.string().regex(/^[1-9]\d{0,12}$/).optional(),
  correction: fields.strict().optional()
}).strict();

export function formatCashoutAnnouncement(game: string, amountCents: number): string {
  const escaped = game.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amountCents / 100);
  return [
    "✨🌟 <b>HURRAY!</b> 🌟✨", "🎉 Payment successfully completed!", "🎮 <b>Game:</b> " + escaped,
    "💵 <b>Cash-out:</b> " + amount, "💫 Thank you for being part of our community! 💖", "✨━━━━━━━━━━━━✨"
  ].join("\n\n");
}

function authorized(header: unknown): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const digest = (secret: string) => createHash("sha256").update(secret).digest();
  return [process.env.PICASSO_ATLAS_TOKEN, process.env.PICASSO_ATLAS_PREVIOUS_TOKEN].some(
    token => Boolean(token && token.length >= 32 && timingSafeEqual(digest(token), digest(header.slice(7))))
  );
}

export const cashoutAnnouncementRoutes: FastifyPluginAsync = async app => {
  app.addHook("onRequest", async (req, reply) => {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.raw.socket.remoteAddress ?? "") ||
        req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || !authorized(req.headers.authorization)) {
      return reply.code(403).send({ error: "Forbidden" });
    }
  });

  const integration = async () => {
    const id = process.env.PICASSO_ATLAS_INTEGRATION_ID;
    const channelId = process.env.PICASSO_ATLAS_CHANNEL_ID;
    if (!id || !channelId) return null;
    const row = await app.prisma.leaderboardBotIntegration.findFirst({
      where: { id, channelId, disconnectedAt: null },
      select: { id: true, channelId: true, workspaceId: true, ownerCoadminUserId: true, postingEnabled: true }
    });
    return row ? { ...row, channelId } : null;
  };

  registerTopGames(app, integration);

  function wakeDelivery(jobId: string | undefined): void {
    if (!jobId) return;
    void app.leaderboardTelegramOutbox.wake(jobId).catch(() => {
      app.log.warn({ outboxId: jobId }, "Cash-out announcement wake failed; maintenance will retry");
    });
  }

  app.post("/preview", async (req, reply) => {
    const input = fields.strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid announcement fields" });
    return { templateVersion: 1, html: formatCashoutAnnouncement(input.data.gameName, input.data.amountCents) };
  });

  app.post("/events", async (req, reply) => {
    const input = submission.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid announcement event" });
    const scope = await integration();
    if (!scope) return reply.code(503).send({ error: "Announcement destination unavailable" });
    const { completed: _, occurredAt, reference: submittedReference, ...event } = input.data;
    const ownerAttestation = event.source === "manual" && submittedReference === undefined;
    const data = { ...event, reference: submittedReference ?? "manual:" + event.eventId };
    if (data.source === "automatic" && (!occurredAt || Date.parse(occurredAt) > Date.now() || !/^picasso:out-[0-9]+$/.test(submittedReference ?? ""))) {
      return reply.code(400).send({ error: "Invalid automatic payout identity or time" });
    }
    const inputHash = createHash("sha256").update(JSON.stringify(input.data)).digest("hex");
    const committed = await app.prisma.$transaction(async tx => {
      const key = { integrationId: scope.id, channelId: scope.channelId };
      const policy = await tx.cashoutAnnouncementSettings.findUnique({ where: { integrationId_channelId: key } });
      const manual = data.source === "manual";
      const approved = !manual && process.env.PICASSO_VERIFICATION_STANDARD === "staff-attestation";
      const eligible = manual ? policy?.manual : approved && policy?.automatic && policy.automaticSince &&
        occurredAt && Date.parse(occurredAt) >= policy.automaticSince.getTime();
      const publish = eligible && scope.postingEnabled && process.env.PICASSO_PUBLICATION_APPROVED === "true";
      if (ownerAttestation && !publish) {
        const existing = await tx.cashoutAnnouncement.findUnique({
          where: { integrationId_eventId: { integrationId: scope.id, eventId: data.eventId } }
        });
        if (existing) return { row: existing, jobId: undefined };
        if (process.env.PICASSO_PUBLICATION_APPROVED !== "true") return { blocked: "PUBLICATION_NOT_APPROVED" };
        if (!policy?.manual) return { blocked: "MANUAL_DISABLED" };
        return { blocked: "CHANNEL_POSTING_DISABLED" };
      }
      const row = await tx.cashoutAnnouncement.upsert({
        where: { integrationId_eventId: { integrationId: scope.id, eventId: data.eventId } },
        update: {},
        create: {
          ...data, ...key, inputHash, status: publish ? "pending" : "held",
          payoutKey: data.reference,
          verifier: manual ? data.actor : approved ? "policy:staff-attestation" : null,
          verificationReference: (manual && !ownerAttestation) || approved ? data.reference : null,
          workspaceId: scope.workspaceId, ownerCoadminUserId: scope.ownerCoadminUserId
        }
      });
      if (manual && row.inputHash === inputHash) {
        await tx.cashoutAnnouncementAudit.upsert({
          where: { id: row.id }, update: {},
          create: { id: row.id, integrationId: scope.id, announcementId: row.id, actor: data.actor,
            action: "confirm_completed", detail: { reference: data.reference, amountCents: data.amountCents, gameId: data.gameId,
              ...(ownerAttestation ? { verificationMethod: "owner-attestation" } : {}) } }
        });
      }
      if (row.inputHash === inputHash && row.status === "pending" && row.revision === 1) {
        const idempotencyKey = "cashout:" + row.id + ":1";
        const job = await tx.leaderboardTelegramOutbox.upsert({
          where: { idempotencyKey }, update: {},
          select: { id: true, status: true, nextAttemptAt: true },
          create: { workspaceId: scope.workspaceId, ownerCoadminUserId: scope.ownerCoadminUserId,
            botIntegrationId: scope.id, jobType: "PUBLISH_CASHOUT_ANNOUNCEMENT", idempotencyKey,
            payloadJson: { announcementId: row.id, revision: 1, operation: "send" } }
        });
        // An idempotent replay can wake a queued job, but must not skip retry backoff.
        return { row, jobId: job.status === "QUEUED" && !job.nextAttemptAt ? job.id : undefined };
      }
      return { row, jobId: undefined };
    }).catch(async error => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        if (ownerAttestation) {
          // A concurrent retry can race on any of the unique indexes. Recover its committed receipt.
          const existing = await app.prisma.cashoutAnnouncement.findUnique({
            where: { integrationId_eventId: { integrationId: scope.id, eventId: data.eventId } }
          });
          if (existing) return { row: existing, jobId: undefined };
        }
        return null;
      }
      throw error;
    });
    if (!committed) return reply.code(409).send({ error: "This payout already has an announcement" });
    if (!committed.row) return reply.code(409).send({ code: committed.blocked });
    const { row, jobId } = committed;
    if (row.inputHash !== inputHash) return reply.code(409).send({ code: "SUBMISSION_CONFLICT", error: "Event identity conflict" });
    wakeDelivery(jobId);
    return { id: row.id, eventId: row.eventId, status: row.status };
  });

  app.get("/", async (req, reply) => {
    const scope = await integration();
    if (!scope) return reply.code(503).send({ error: "Announcement destination unavailable" });
    const where = { integrationId: scope.id, channelId: scope.channelId };
    const query = z.object({ cursor: z.string().uuid().optional() }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: "Invalid history cursor" });
    const cursor = query.data.cursor;
    if (cursor && !await app.prisma.cashoutAnnouncement.findFirst({ where: { ...where, id: cursor }, select: { id: true } })) {
      return reply.code(404).send({ error: "History cursor not found" });
    }
    const [settings, rows] = await Promise.all([
      app.prisma.cashoutAnnouncementSettings.findUnique({ where: { integrationId_channelId: where } }),
      app.prisma.cashoutAnnouncement.findMany({
        where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 26,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
      })
    ]);
    return {
      settings: settings ?? { automatic: false, manual: false }, announcements: rows.slice(0, 25),
      nextCursor: rows.length > 25 ? rows[24]?.id : null, destination: scope.channelId,
      permissionStatus: scope.postingEnabled ? "Configured, checked again at dispatch" : "Channel posting disabled",
      publicationApproved: process.env.PICASSO_PUBLICATION_APPROVED === "true"
    };
  });

  app.get("/delivery-health", async (_req, reply) => {
    const scope = await integration();
    if (!scope) return reply.code(503).send({ error: "Announcement destination unavailable" });
    const worker = app.leaderboardTelegramWorker;
    const workerReady = worker?.isRunning() && !worker.isPaused() && (await worker.client).status === "ready";
    const cutoff = new Date(Date.now() - 120_000);
    const [counts] = await app.prisma.$queryRaw<Array<{ failed: number; unknown: number; stuck: number }>>`
      SELECT count(*) FILTER (WHERE a.status = 'failed')::int AS failed,
             count(*) FILTER (WHERE a.status = 'unknown')::int AS unknown,
             count(*) FILTER (WHERE
               (a.status = 'pending' AND a.created_at <= ${cutoff}
                 AND (q.id IS NULL OR q.status NOT IN ('QUEUED', 'RETRY_SCHEDULED', 'DISPATCHING')))
               OR (q.status = 'DISPATCHING' AND q.updated_at <= ${cutoff})
               OR (q.status IN ('QUEUED', 'RETRY_SCHEDULED') AND COALESCE(q.next_attempt_at, q.created_at) <= ${cutoff})
             )::int AS stuck
      FROM cashout_announcements a
      LEFT JOIN leaderboard_telegram_outbox q ON q.idempotency_key = concat('cashout:', a.id, ':', a.revision)
      WHERE a.integration_id = ${scope.id}::uuid AND a.channel_id = ${scope.channelId}
    `;
    return { workerReady: Boolean(workerReady), ...counts };
  });

  app.get("/permissions", async (_req, reply) => {
    const scope = await integration();
    if (!scope) return reply.code(503).send({ error: "Announcement destination unavailable" });
    const row = await app.prisma.leaderboardBotIntegration.findFirst({
      where: { id: scope.id, channelId: scope.channelId, disconnectedAt: null },
      select: { encryptedBotToken: true }
    });
    if (!row) return reply.code(503).send({ error: "Announcement destination unavailable" });
    try {
      const token = decryptSecret(row.encryptedBotToken as unknown as EncryptedSecret, app.env.TELEGRAM_SESSION_ENCRYPTION_KEY);
      const client = new HttpLeaderboardTelegramClient();
      const bot = await client.getMe(token);
      const member = await client.getChatMember(token, scope.channelId, bot.id);
      const owner = member.status === "creator";
      const admin = member.status === "administrator";
      return {
        canPost: scope.postingEnabled && (owner || admin && member.canPostMessages === true),
        canEdit: owner || admin && (member.canEditMessages === true || member.canPostMessages === true),
        canDelete: owner || admin && (member.canDeleteMessages === true || member.canPostMessages === true)
      };
    } catch {
      return reply.code(503).send({ error: "Channel permissions could not be verified" });
    }
  });

  app.post("/settings", async (req, reply) => {
    const input = z.object({ actor, automatic: z.boolean(), manual: z.boolean() }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send({ code: "INVALID_PUBLICATION_SETTINGS", error: "Both publication settings must be booleans" });
    const scope = await integration();
    if (!scope) return reply.code(503).send({ error: "Announcement destination unavailable" });
    const { actor: staff, ...settings } = input.data;
    if ((settings.automatic || settings.manual) && process.env.PICASSO_PUBLICATION_APPROVED !== "true") {
      return reply.code(409).send({ code: "PUBLICATION_NOT_APPROVED", error: "Public publication approval is required" });
    }
    const key = { integrationId: scope.id, channelId: scope.channelId };
    return app.prisma.$transaction(async tx => {
      const previous = await tx.cashoutAnnouncementSettings.findUnique({ where: { integrationId_channelId: key } });
      const automaticSince = settings.automatic ? (previous?.automaticSince ?? new Date()) : null;
      const saved = await tx.cashoutAnnouncementSettings.upsert({
        where: { integrationId_channelId: key }, create: { ...key, ...settings, automaticSince },
        update: { ...settings, automaticSince }, select: { automatic: true, manual: true }
      });
      await tx.cashoutAnnouncementAudit.create({ data: { integrationId: scope.id, actor: staff, action: "settings", detail: saved } });
      return saved;
    });
  });

  app.post("/:id/actions", async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    const input = action.safeParse(req.body);
    if (!id.success || !input.success) return reply.code(400).send({ error: "Invalid announcement action" });
    const scope = await integration();
    if (!scope) return reply.code(503).send({ error: "Announcement destination unavailable" });
    const data = input.data;
    try {
      const result = await app.prisma.$transaction(async tx => {
        const row = await tx.cashoutAnnouncement.findFirst({
          where: { id: id.data, integrationId: scope.id, channelId: scope.channelId }
        });
        if (!row) return { code: 404, error: "Announcement not found" };
        const revision = row.revision + 1;
        let update: Prisma.CashoutAnnouncementUpdateManyMutationInput;
        let operation: "send" | "edit" | "remove" | undefined;
        if (data.command === "release" && row.source === "manual" && row.status === "held" && row.operation === "send") {
          update = { status: "pending", verifier: data.actor, payoutKey: row.payoutKey ?? row.reference,
            verificationReference: row.verificationReference ?? row.reference };
          operation = "send";
        } else if (data.command === "verify" && row.source === "automatic" && row.status === "held" && data.payoutKey && data.verificationReference && data.actor !== row.actor) {
          update = { verifier: data.actor, payoutKey: row.payoutKey ?? data.payoutKey, verificationReference: data.verificationReference };
        } else if (data.command === "reconcile" && row.status === "unknown") {
          update = row.operation === "remove" && !data.messageId ? { status: "removed" } : data.messageId
            ? { status: "published", telegramMessageId: data.messageId, publishedAt: new Date() }
            : { status: "failed" };
        } else if (data.command === "correct" && row.status === "published" && data.correction && data.verificationReference) {
          update = { ...data.correction, verificationReference: data.verificationReference, verifier: data.actor, status: "pending" };
          operation = "edit";
        } else if (data.command === "remove" && row.status === "published") {
          update = { status: "pending" };
          operation = "remove";
        } else if ((data.command === "release" && row.status === "held" || data.command === "retry" && row.status === "failed") && row.verifier && row.payoutKey) {
          update = { status: "pending" };
          operation = row.operation === "remove" ? "remove" : row.telegramMessageId ? "edit" : "send";
        } else {
          return { code: 409, error: "Action requires a different status or a verified payment" };
        }
        if (operation) {
          const policy = await tx.cashoutAnnouncementSettings.findUnique({
            where: { integrationId_channelId: { integrationId: scope.id, channelId: scope.channelId } }
          });
          if (process.env.PICASSO_PUBLICATION_APPROVED !== "true" || !scope.postingEnabled ||
              (operation === "send" && !policy?.[row.source === "automatic" ? "automatic" : "manual"])) {
            return { code: 409, error: "Publication is disabled" };
          }
        }
        const changed = await tx.cashoutAnnouncement.updateMany({ where: { id: row.id, revision: row.revision }, data: { ...update, revision, ...(operation ? { operation } : {}) } });
        if (!changed.count) return { code: 409, error: "Announcement changed, refresh and try again" };
        await tx.cashoutAnnouncementAudit.create({
          data: { integrationId: scope.id, announcementId: row.id, actor: data.actor, action: data.command,
            detail: { reason: data.reason, priorRevision: row.revision, priorGame: row.gameName, priorAmountCents: row.amountCents } }
        });
        if (operation) {
          const job = await tx.leaderboardTelegramOutbox.create({
            select: { id: true },
            data: { workspaceId: scope.workspaceId, ownerCoadminUserId: scope.ownerCoadminUserId,
              botIntegrationId: scope.id, jobType: "PUBLISH_CASHOUT_ANNOUNCEMENT",
              idempotencyKey: "cashout:" + row.id + ":" + revision, payloadJson: { announcementId: row.id, revision, operation } }
          });
          return { code: 200, id: row.id, jobId: job.id };
        }
        return { code: 200, id: row.id };
      });
      const { jobId, ...response } = result;
      wakeDelivery(jobId);
      return reply.code(response.code).send(response);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return reply.code(409).send({ error: "This payout already has an announcement" });
      }
      throw error;
    }
  });
};
