"use client";

import type {
  ApiErrorBody,
  AdminDashboardResponse,
  AdminCoadminDetail,
  AdminCoadminListItem,
  AdminLoginResponse,
  AdminTrustedDeviceDto,
  AuthResponse,
  CoadminDashboardResponse,
  StaffDetail,
  StaffListItem,
  TenantLoginResponse,
  DashboardStats,
  MeResponse,
  AuditLogDto,
  CrmAssigneeDto,
  CrmConversationPanelDto,
  CrmConversationStatus,
  CrmInboxCountsDto,
  CrmNoteDto,
  CrmTagDto,
  DeveloperAppDto,
  FreeplayPlayerStatusDto,
  FreeplaySpinResultDto,
  FreeplayStaffClaimDto,
  FreeplayStaffStatusDto,
  LeaderboardAdminCompetitionDto,
  LeaderboardPendingFinalizationDto,
  LeaderboardCompetitionReviewDto,
  LeaderboardCompetitionSummaryDto,
  LeaderboardCurrentBoardDto,
  LeaderboardDepositResultDto,
  LeaderboardDepositHistoryPageDto,
  LeaderboardEventsPageDto,
  LeaderboardGiveInfoResultDto,
  LeaderboardPayoutDto,
  LeaderboardPlayerSearchHitDto,
  LeaderboardPlayerStatusDto,
  LeaderboardPoolRateHistoryDto,
  LeaderboardPromotionResultDto,
  LeaderboardReferralAdminRowDto,
  LeaderboardReferralResultDto,
  LeaderboardSettingsDto,
  LeaderboardStandingFilter,
  LeaderboardStandingsPageDto,
  LeaderboardTelegramIntegrationDto,
  LeaderboardTelegramSendLatestDto,
  LeaderboardWheelConfigVersionDto,
  LeaderboardWheelSettingsDto,
  LeaderboardWheelSpinResultDto,
  LeaderboardWheelStatusDto,
  TelegramAccountDto,
  TelegramAccountPermanentDeleteResponse,
  TelegramChatDto,
  TelegramChatIdentityBackfillResult,
  TelegramMediaPresignInput,
  TelegramMessageDto,
  TelegramSendMediaInput,
  InternalMessageDto,
  InternalMessageThreadDto
} from "@atlas/shared";
import { useAuthStore } from "@/stores/auth-store";
import { clearRoleAuthBootstrap, markRoleAuthenticated } from "@/lib/auth-bootstrap";
import { handleFailedSessionRefresh, refreshPathFor, refreshSessionForPath } from "@/lib/auth-refresh";
import { ApiClientError } from "@/lib/api-client-error";
import { publicApiUrl } from "@/lib/public-api-url";
import { clearRoleSensitiveClientCaches } from "@/lib/sensitive-cache";
import { isPasswordChangeRequired } from "@/lib/tenant-login-response";
import {
  clearTenantPasswordChangeChallenge,
  pauseTenantCookieRefresh,
  resumeTenantCookieRefresh
} from "@/lib/tenant-password-change-storage";

const baseUrl = publicApiUrl;

/**
 * Applies a successful login/refresh response to client auth state.
 */
function applyAuthenticatedSession(accessToken: string, user: AuthResponse["user"]): void {
  clearRoleAuthBootstrap();
  clearRoleSensitiveClientCaches();
  useAuthStore.getState().setSession(accessToken, user);
  markRoleAuthenticated(user.role);
}

/**
 * Performs an authenticated JSON request against the Atlas API.
 * On 401 ACCESS_TOKEN_EXPIRED (or UNAUTHORIZED for refreshable routes), refreshes once
 * via a shared lock and retries the original request exactly once with the same body.
 */
export async function apiRequest<T>(path: string, init: RequestInit = {}, retryOnUnauthorized = true): Promise<T> {
  const token = useAuthStore.getState().accessToken;
  const hasJsonBody = typeof init.body === "string" && init.body.length > 0;
  const headers = {
    ...(hasJsonBody ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...init.headers
  };
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    credentials: "include",
    headers
  });

  const isAuthChallengePath = path.endsWith("/login") || path.endsWith("/change-password") || path.endsWith("/verify-device") || path.endsWith("/resend-code");

  if (response.status === 401 && retryOnUnauthorized && !isAuthChallengePath) {
    const errorBody = (await response.clone().json().catch(() => null)) as ApiErrorBody | null;
    const code = errorBody?.error?.code;
    const canRefresh =
      code === "ACCESS_TOKEN_EXPIRED" || (code === "UNAUTHORIZED" && refreshPathFor(path) !== null) || (!code && refreshPathFor(path) !== null);

    if (canRefresh) {
      const refreshed = await refreshSessionForPath(path);
      if (refreshed) {
        return apiRequest<T>(path, init, false);
      }
      if (code === "ACCESS_TOKEN_EXPIRED" || refreshPathFor(path) !== null) {
        handleFailedSessionRefresh();
        throw new Error("ACCESS_TOKEN_EXPIRED: Your session expired. Please sign in again.");
      }
    }
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
    const code = body?.error.code ?? "";
    const message = body?.error.message ?? "Request failed";
    const retryAfterHeader = response.headers?.get?.("Retry-After") ?? null;
    const retryAfterFromHeader = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    const retryAfterSeconds =
      typeof body?.error.retryAfterSeconds === "number"
        ? body.error.retryAfterSeconds
        : Number.isFinite(retryAfterFromHeader)
          ? retryAfterFromHeader
          : undefined;
    throw new ApiClientError(code, message, response.status, retryAfterSeconds);
  }

  return (await response.json()) as T;
}

/**
 * Authenticates the user and stores their access token in memory-backed app state.
 */
export async function login(payload: { email: string; password: string; workspaceSlug?: string }): Promise<AuthResponse> {
  const response = await apiRequest<AuthResponse>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  applyAuthenticatedSession(response.accessToken, response.user);
  return response;
}

/**
 * Starts the Platform Admin login flow.
 */
export async function adminLogin(payload: { email: string; password: string }): Promise<AdminLoginResponse> {
  const response = await apiRequest<AdminLoginResponse>("/api/admin-auth/login", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  if (!("requiresVerification" in response)) {
    applyAuthenticatedSession(response.accessToken, response.user);
  }
  return response;
}

/**
 * Completes Platform Admin new-device verification.
 */
export async function adminVerifyDevice(payload: { challengeId: string; code: string }): Promise<AuthResponse> {
  const response = await apiRequest<AuthResponse>("/api/admin-auth/verify-device", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  applyAuthenticatedSession(response.accessToken, response.user);
  return response;
}

/**
 * Requests a replacement Platform Admin verification code.
 */
export async function adminResendCode(challengeId: string): Promise<{ maskedEmail: string; expiresAt: string; resendAvailableAt: string }> {
  return apiRequest("/api/admin-auth/resend-code", { method: "POST", body: JSON.stringify({ challengeId }) });
}

/**
 * Completes Coadmin first-login password change.
 */
export async function coadminChangePassword(payload: {
  passwordChangeToken: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<AuthResponse> {
  const response = await apiRequest<AuthResponse>("/api/coadmin-auth/change-password", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  clearTenantPasswordChangeChallenge("coadmin");
  applyAuthenticatedSession(response.accessToken, response.user);
  return response;
}

/**
 * Starts the Staff login flow.
 */
export async function staffLogin(payload: { username: string; password: string }): Promise<TenantLoginResponse> {
  pauseTenantCookieRefresh();
  try {
    const response = await apiRequest<TenantLoginResponse>("/api/staff-auth/login", {
      method: "POST",
      body: JSON.stringify(payload)
    });
    if (!isPasswordChangeRequired(response)) {
      resumeTenantCookieRefresh();
      applyAuthenticatedSession(response.accessToken, response.user);
    }
    // Password-change challenges keep the probe pause until storeTenantPasswordChangeChallenge / clear.
    return response;
  } catch (error) {
    resumeTenantCookieRefresh();
    throw error;
  }
}

/**
 * Starts the Coadmin login flow.
 */
export async function coadminLogin(payload: { username: string; password: string }): Promise<TenantLoginResponse> {
  pauseTenantCookieRefresh();
  try {
    const response = await apiRequest<TenantLoginResponse>("/api/coadmin-auth/login", {
      method: "POST",
      body: JSON.stringify(payload)
    });
    if (!isPasswordChangeRequired(response)) {
      resumeTenantCookieRefresh();
      applyAuthenticatedSession(response.accessToken, response.user);
    }
    return response;
  } catch (error) {
    resumeTenantCookieRefresh();
    throw error;
  }
}

/**
 * Starts the tenant login flow without exposing role selection in the UI.
 */
export async function tenantLogin(payload: { username: string; password: string }): Promise<{ role: "coadmin" | "staff"; response: TenantLoginResponse }> {
  try {
    return { role: "coadmin", response: await coadminLogin(payload) };
  } catch (coadminError) {
    try {
      return { role: "staff", response: await staffLogin(payload) };
    } catch (staffError) {
      throw staffError instanceof Error ? staffError : coadminError;
    }
  }
}

/**
 * Completes Staff first-login password change.
 */
export async function staffChangePassword(payload: {
  passwordChangeToken: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<AuthResponse> {
  const response = await apiRequest<AuthResponse>("/api/staff-auth/change-password", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  clearTenantPasswordChangeChallenge("staff");
  applyAuthenticatedSession(response.accessToken, response.user);
  return response;
}

/**
 * Clears the active API session on the server and client.
 */
export async function logout(): Promise<void> {
  const { unregisterLocalPushDevice } = await import("@/features/notifications/push-client");
  await unregisterLocalPushDevice().catch(() => undefined);
  await apiRequest<{ success: true }>("/api/auth/logout", { method: "POST" }).catch(() => ({ success: true }));
  clearRoleAuthBootstrap();
  useAuthStore.getState().clearSession();
}

/**
 * Clears the active Platform Admin session on the server and client.
 */
export async function adminLogout(): Promise<void> {
  await apiRequest<{ success: true }>("/api/admin-auth/logout", { method: "POST" }).catch(() => ({ success: true }));
  clearRoleAuthBootstrap();
  useAuthStore.getState().clearSession();
}

/**
 * Clears the active Coadmin session on the server and client.
 */
export async function coadminLogout(): Promise<void> {
  const { unregisterLocalPushDevice } = await import("@/features/notifications/push-client");
  await unregisterLocalPushDevice().catch(() => undefined);
  await apiRequest<{ success: true }>("/api/coadmin-auth/logout", { method: "POST" }).catch(() => ({ success: true }));
  clearRoleAuthBootstrap();
  useAuthStore.getState().clearSession();
}

/**
 * Clears the active Staff session on the server and client.
 */
export async function staffLogout(): Promise<void> {
  const { unregisterLocalPushDevice } = await import("@/features/notifications/push-client");
  await unregisterLocalPushDevice().catch(() => undefined);
  await apiRequest<{ success: true }>("/api/staff-auth/logout", { method: "POST" }).catch(() => ({ success: true }));
  clearRoleAuthBootstrap();
  useAuthStore.getState().clearSession();
}

export const api = {
  me: () => apiRequest<MeResponse>("/api/auth/me"),
  adminMe: () => apiRequest<AuthResponse["user"]>("/api/admin-auth/me"),
  adminDashboard: () => apiRequest<AdminDashboardResponse>("/api/admin/dashboard"),
  adminCoadmins: (params?: { search?: string; status?: string }) => {
    const query = new URLSearchParams();
    if (params?.search) query.set("search", params.search);
    if (params?.status) query.set("status", params.status);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return apiRequest<AdminCoadminListItem[]>(`/api/admin/coadmins${suffix}`);
  },
  createAdminCoadmin: (payload: {
    username: string;
    temporaryPassword: string;
    confirmTemporaryPassword: string;
  }) => apiRequest<AdminCoadminDetail & { temporaryPassword: string }>("/api/admin/coadmins", { method: "POST", body: JSON.stringify(payload) }),
  adminCoadmin: (id: string) => apiRequest<AdminCoadminDetail>(`/api/admin/coadmins/${id}`),
  resetCoadminPassword: (id: string, temporaryPassword: string) =>
    apiRequest<AdminCoadminDetail & { temporaryPassword: string }>(`/api/admin/coadmins/${id}/reset-password`, {
      method: "POST",
      body: JSON.stringify({ temporaryPassword })
    }),
  suspendCoadmin: (id: string) => apiRequest<AdminCoadminDetail>(`/api/admin/coadmins/${id}/suspend`, { method: "POST" }),
  reactivateCoadmin: (id: string) => apiRequest<AdminCoadminDetail>(`/api/admin/coadmins/${id}/reactivate`, { method: "POST" }),
  archiveCoadmin: (id: string) => apiRequest<AdminCoadminDetail>(`/api/admin/coadmins/${id}/archive`, { method: "POST" }),
  adminDevices: () => apiRequest<AdminTrustedDeviceDto[]>("/api/admin-auth/devices"),
  revokeAdminDevice: (deviceId: string) => apiRequest<{ success: true }>(`/api/admin-auth/devices/${deviceId}`, { method: "DELETE" }),
  revokeAllAdminDevices: () => apiRequest<{ success: true }>("/api/admin-auth/devices", { method: "DELETE" }),
  coadminMe: () => apiRequest<AuthResponse["user"]>("/api/coadmin-auth/me"),
  coadminDashboard: () => apiRequest<CoadminDashboardResponse>("/api/coadmin-auth/dashboard"),
  coadminDevices: () => apiRequest<AdminTrustedDeviceDto[]>("/api/coadmin-auth/devices"),
  revokeCoadminDevice: (deviceId: string) => apiRequest<{ success: true }>(`/api/coadmin-auth/devices/${deviceId}`, { method: "DELETE" }),
  revokeAllCoadminDevices: () => apiRequest<{ success: true }>("/api/coadmin-auth/devices", { method: "DELETE" }),
  staffMe: () => apiRequest<AuthResponse["user"]>("/api/staff-auth/me"),
  staffDevices: () => apiRequest<AdminTrustedDeviceDto[]>("/api/staff-auth/devices"),
  revokeStaffDevice: (deviceId: string) => apiRequest<{ success: true }>(`/api/staff-auth/devices/${deviceId}`, { method: "DELETE" }),
  revokeAllStaffDevices: () => apiRequest<{ success: true }>("/api/staff-auth/devices", { method: "DELETE" }),
  staffMembers: () => apiRequest<StaffListItem[]>("/api/staff"),
  createStaff: (payload: {
    fullName: string;
    username: string;
    temporaryPassword: string;
    confirmTemporaryPassword: string;
    contactEmail?: string;
    status: string;
  }) => apiRequest<{ id: string; temporaryPassword: string }>("/api/staff", { method: "POST", body: JSON.stringify(payload) }),
  staffMember: (id: string) => apiRequest<StaffDetail>(`/api/staff/${id}`),
  resetStaffPassword: (id: string, temporaryPassword: string) =>
    apiRequest<{ id: string; temporaryPassword: string }>(`/api/staff/${id}/reset-password`, { method: "POST", body: JSON.stringify({ temporaryPassword }) }),
  suspendStaff: (id: string) => apiRequest<StaffDetail>(`/api/staff/${id}/suspend`, { method: "POST" }),
  reactivateStaff: (id: string) => apiRequest<StaffDetail>(`/api/staff/${id}/reactivate`, { method: "POST" }),
  archiveStaff: (id: string) => apiRequest<StaffDetail>(`/api/staff/${id}/archive`, { method: "POST" }),
  revokeStaffSession: (staffId: string, sessionId: string) => apiRequest<StaffDetail>(`/api/staff/${staffId}/sessions/${sessionId}`, { method: "DELETE" }),
  revokeAllStaffSessions: (staffId: string) => apiRequest<StaffDetail>(`/api/staff/${staffId}/sessions`, { method: "DELETE" }),
  internalThreads: () => apiRequest<InternalMessageThreadDto[]>("/api/internal-messages/threads"),
  internalThreadMessages: (staffId: string) =>
    apiRequest<InternalMessageDto[]>(`/api/internal-messages/threads/${staffId}`),
  sendInternalMessage: (staffId: string, body: string) =>
    apiRequest<InternalMessageDto>(`/api/internal-messages/threads/${staffId}/messages`, {
      method: "POST",
      body: JSON.stringify({ body })
    }),
  markInternalMessageRead: (messageId: string) =>
    apiRequest<InternalMessageDto>(`/api/internal-messages/messages/${messageId}/read`, { method: "POST" }),
  revokeCoadminSession: (coadminId: string, sessionId: string) => apiRequest<AdminCoadminDetail>(`/api/admin/coadmins/${coadminId}/sessions/${sessionId}`, { method: "DELETE" }),
  revokeAllCoadminSessions: (coadminId: string) => apiRequest<AdminCoadminDetail>(`/api/admin/coadmins/${coadminId}/sessions`, { method: "DELETE" }),
  dashboardStats: () => apiRequest<DashboardStats>("/api/dashboard/stats"),
  auditLogs: () => apiRequest<AuditLogDto[]>("/api/audit-logs"),
  users: () =>
    apiRequest<
      Array<{
        id: string;
        email: string;
        name: string;
        role: string;
        status: string;
        workspaceId: string | null;
        createdAt: string;
      }>
    >("/api/users"),
  workspaces: () =>
    apiRequest<Array<{ id: string; name: string; slug: string; createdAt: string; _count: { users: number; sessions: number } }>>(
      "/api/workspaces"
    ),
  developerApps: () => apiRequest<DeveloperAppDto[]>("/api/developer-apps"),
  createDeveloperApp: (payload: { displayName: string; provider?: "TELEGRAM"; apiId: number; apiHash: string }) =>
    apiRequest<DeveloperAppDto>("/api/developer-apps", {
      method: "POST",
      body: JSON.stringify({ provider: "TELEGRAM", ...payload })
    }),
  updateDeveloperApp: (id: string, payload: { displayName?: string; apiId?: number; apiHash?: string; status?: "ACTIVE" | "DISABLED" }) =>
    apiRequest<DeveloperAppDto>(`/api/developer-apps/${id}`, { method: "PATCH", body: JSON.stringify(payload) }),
  enableDeveloperApp: (id: string) => apiRequest<DeveloperAppDto>(`/api/developer-apps/${id}/enable`, { method: "POST" }),
  disableDeveloperApp: (id: string) => apiRequest<DeveloperAppDto>(`/api/developer-apps/${id}/disable`, { method: "POST" }),
  deleteDeveloperApp: (id: string) => apiRequest<DeveloperAppDto>(`/api/developer-apps/${id}`, { method: "DELETE" }),
  telegramAccounts: () => apiRequest<TelegramAccountDto[]>("/api/telegram/accounts"),
  createTelegramAccount: (developerAppId: string, displayName: string) =>
    apiRequest<TelegramAccountDto>("/api/telegram/accounts", { method: "POST", body: JSON.stringify({ developerAppId, displayName }) }),
  startTelegramAuth: (accountId: string) => apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/start-auth`, { method: "POST" }),
  submitTelegramPhone: (accountId: string, phoneNumber: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/submit-phone`, { method: "POST", body: JSON.stringify({ phoneNumber }) }),
  submitTelegramCode: (accountId: string, code: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/submit-code`, { method: "POST", body: JSON.stringify({ code }) }),
  submitTelegramPassword: (accountId: string, password: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/submit-password`, { method: "POST", body: JSON.stringify({ password }) }),
  cancelTelegramAuth: (accountId: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/cancel-auth`, { method: "POST" }),
  reauthorizeTelegramAccount: (accountId: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/reauthorize`, { method: "POST" }),
  restartTelegramAuthorization: (accountId: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}/restart-authorization`, { method: "POST" }),
  disconnectTelegramAccount: (accountId: string) =>
    apiRequest<TelegramAccountDto>(`/api/telegram/accounts/${accountId}`, { method: "DELETE" }),
  permanentDeleteTelegramAccount: (accountId: string, confirmation: string) =>
    apiRequest<TelegramAccountPermanentDeleteResponse>(`/api/telegram/accounts/${accountId}/permanent-delete`, {
      method: "POST",
      body: JSON.stringify({ confirmation })
    }),
  telegramChats: (accountId: string) => apiRequest<TelegramChatDto[]>(`/api/telegram/accounts/${accountId}/chats`),
  refreshTelegramChatMetadata: (accountId: string) =>
    apiRequest<{ queued: true; accountId: string }>(`/api/telegram/accounts/${accountId}/chats/refresh-metadata`, { method: "POST" }),
  telegramChatIdentityBackfillResult: (accountId: string) =>
    apiRequest<TelegramChatIdentityBackfillResult | null>(`/api/telegram/accounts/${accountId}/chats/refresh-metadata`),
  telegramMessages: (accountId: string, chatId: string) =>
    apiRequest<TelegramMessageDto[]>(`/api/telegram/accounts/${accountId}/chats/${chatId}/messages`),
  telegramChatMessages: (chatId: string, signal?: AbortSignal) =>
    apiRequest<TelegramMessageDto[]>(`/api/telegram/chats/${chatId}/messages`, signal ? { signal } : {}),
  telegramMarkChatRead: (chatId: string) =>
    apiRequest<{ unreadCount: 0; chatId: string }>(`/api/telegram/chats/${chatId}/read`, { method: "POST" }),
  telegramMediaAccess: (messageId: string, variant: "media" | "thumbnail" = "media") =>
    apiRequest<{ url: string }>(`/api/telegram/messages/${messageId}/media-access?variant=${variant}`),
  retryFailedMessage: (messageId: string) =>
    apiRequest<TelegramMessageDto>(`/api/telegram/messages/${messageId}/retry`, { method: "POST" }),
  deleteMessage: (messageId: string, scope: "EVERYONE" | "ATLAS_ONLY", idempotencyKey?: string) =>
    apiRequest<{ messageId: string; status: "QUEUED" | "DELETED"; scope: "EVERYONE" | "ATLAS_ONLY" }>(
      `/api/telegram/messages/${messageId}`,
      {
        method: "DELETE",
        body: JSON.stringify({
          scope,
          ...(idempotencyKey ? { idempotencyKey } : {})
        })
      }
    ),
  sendChatText: (chatId: string, text: string, idempotencyKey: string, replyToTelegramMessageId?: string) =>
    apiRequest<TelegramMessageDto>(`/api/telegram/chats/${chatId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text,
        idempotencyKey,
        ...(replyToTelegramMessageId ? { replyToTelegramMessageId } : {})
      })
    }),
  presignChatMedia: (chatId: string, body: TelegramMediaPresignInput) =>
    apiRequest<{ uploadUrl: string; storageKey: string; expiresInSeconds: number }>(
      `/api/telegram/chats/${chatId}/media/presign`,
      {
        method: "POST",
        body: JSON.stringify(body)
      }
    ),
  sendChatMedia: (chatId: string, body: TelegramSendMediaInput) =>
    apiRequest<TelegramMessageDto>(`/api/telegram/chats/${chatId}/media`, {
      method: "POST",
      body: JSON.stringify(body)
    }),
  sendTelegramText: (accountId: string, chatId: string, text: string, idempotencyKey: string) =>
    apiRequest<TelegramMessageDto>(`/api/telegram/accounts/${accountId}/chats/${chatId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, idempotencyKey })
    }),
  crmPanel: (chatId: string) => apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/panel`),
  pyeCashCapability: (chatId: string) =>
    apiRequest<{
      enabled: boolean;
      testMode: boolean;
      maxAmountCents: number;
      userAllowed: boolean;
      chatAllowed: boolean;
      canSend: boolean;
    }>(`/api/pye-cash/chats/${chatId}/capability`),
  pyeCashInvoices: (chatId: string) =>
    apiRequest<{ invoices: Array<{
      id: string;
      amountCents: number;
      creationState: "CREATING" | "READY" | "UNKNOWN" | "FAILED";
      deliveryState: "NOT_SENT" | "QUEUED" | "SENT" | "FAILED";
      paymentState: "UNCONFIRMED" | "PAID" | "EXPIRED" | "UNKNOWN";
      expiresAt: string | null;
      errorCategory: string | null;
    }> }>(`/api/pye-cash/chats/${chatId}/invoices`),
  pyeCashCreateInvoice: (chatId: string, body: { amountCents: number; idempotencyKey: string }) =>
    apiRequest<{ invoice: {
      id: string;
      amountCents: number;
      creationState: "CREATING" | "READY" | "UNKNOWN" | "FAILED";
      deliveryState: "NOT_SENT" | "QUEUED" | "SENT" | "FAILED";
      paymentState: "UNCONFIRMED" | "PAID" | "EXPIRED" | "UNKNOWN";
      expiresAt: string | null;
      errorCategory: string | null;
    } }>(`/api/pye-cash/chats/${chatId}/invoices`, { method: "POST", body: JSON.stringify(body) }),
  pyeCashQueueQr: (chatId: string, invoiceId: string) =>
    apiRequest<{ invoice: {
      id: string;
      amountCents: number;
      creationState: "CREATING" | "READY" | "UNKNOWN" | "FAILED";
      deliveryState: "NOT_SENT" | "QUEUED" | "SENT" | "FAILED";
      paymentState: "UNCONFIRMED" | "PAID" | "EXPIRED" | "UNKNOWN";
      expiresAt: string | null;
      errorCategory: string | null;
    } }>(`/api/pye-cash/chats/${chatId}/invoices/${invoiceId}/qr`, { method: "POST" }),
  crmClaim: (chatId: string) => apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/claim`, { method: "POST" }),
  crmRelease: (chatId: string) => apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/release`, { method: "POST" }),
  crmAssign: (chatId: string, assigneeUserId: string | null) =>
    apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/assign`, {
      method: "POST",
      body: JSON.stringify({ assigneeUserId })
    }),
  crmSetStatus: (chatId: string, status: CrmConversationStatus) =>
    apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/status`, {
      method: "POST",
      body: JSON.stringify({ status })
    }),
  crmNotes: (chatId: string) => apiRequest<CrmNoteDto[]>(`/api/crm/chats/${chatId}/notes`),
  crmCreateNote: (chatId: string, body: string) =>
    apiRequest<CrmNoteDto>(`/api/crm/chats/${chatId}/notes`, { method: "POST", body: JSON.stringify({ body }) }),
  crmUpdateNote: (chatId: string, noteId: string, body: string) =>
    apiRequest<CrmNoteDto>(`/api/crm/chats/${chatId}/notes/${noteId}`, { method: "PATCH", body: JSON.stringify({ body }) }),
  crmTags: () => apiRequest<CrmTagDto[]>("/api/crm/tags"),
  crmCreateTag: (payload: { name: string; color: string }) =>
    apiRequest<CrmTagDto>("/api/crm/tags", { method: "POST", body: JSON.stringify(payload) }),
  crmUpdateTag: (tagId: string, payload: { name?: string; color?: string; archived?: boolean }) =>
    apiRequest<CrmTagDto>(`/api/crm/tags/${tagId}`, { method: "PATCH", body: JSON.stringify(payload) }),
  crmAddChatTag: (chatId: string, tagId: string) =>
    apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/tags`, { method: "POST", body: JSON.stringify({ tagId }) }),
  crmRemoveChatTag: (chatId: string, tagId: string) =>
    apiRequest<CrmConversationPanelDto>(`/api/crm/chats/${chatId}/tags/${tagId}`, { method: "DELETE" }),
  crmInboxCounts: () => apiRequest<CrmInboxCountsDto>("/api/crm/inbox/counts"),
  crmAssignees: () => apiRequest<CrmAssigneeDto[]>("/api/crm/assignees"),
  freeplayPlayerStatus: (crmContactId: string) =>
    apiRequest<FreeplayPlayerStatusDto>(`/api/freeplay/player/${crmContactId}/status`),
  freeplayStaffStatus: (crmContactId: string) =>
    apiRequest<FreeplayStaffStatusDto>(`/api/freeplay/staff/${crmContactId}/status`),
  freeplaySpin: (payload: { readonly crmContactId: string; readonly chatId?: string | null; readonly idempotencyKey: string }) =>
    apiRequest<FreeplaySpinResultDto>("/api/freeplay/spin", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  freeplayClaim: (claimId: string, payload?: { readonly fulfillmentNote?: string }) =>
    apiRequest<FreeplayStaffClaimDto>(`/api/freeplay/claims/${claimId}/claim`, {
      method: "POST",
      body: JSON.stringify(payload ?? {})
    }),

  leaderboardCurrent: () => apiRequest<LeaderboardCurrentBoardDto>("/api/leaderboard/current"),

  leaderboardStandings: (params: {
    readonly filter?: LeaderboardStandingFilter;
    readonly q?: string;
    readonly page?: number;
    readonly pageSize?: number;
  } = {}) => {
    const query = new URLSearchParams();
    if (params.filter) query.set("filter", params.filter);
    if (params.q) query.set("q", params.q);
    if (params.page != null) query.set("page", String(params.page));
    if (params.pageSize != null) query.set("pageSize", String(params.pageSize));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return apiRequest<LeaderboardStandingsPageDto>(`/api/leaderboard/standings${suffix}`);
  },

  leaderboardPlayer: (crmContactId: string) =>
    apiRequest<LeaderboardPlayerStatusDto>(`/api/leaderboard/player/${crmContactId}`),

  leaderboardPlayersSearch: (params: {
    readonly q: string;
    readonly excludeContactId?: string;
    readonly limit?: number;
  }) => {
    const query = new URLSearchParams();
    query.set("q", params.q);
    if (params.excludeContactId) query.set("excludeContactId", params.excludeContactId);
    if (params.limit != null) query.set("limit", String(params.limit));
    return apiRequest<readonly LeaderboardPlayerSearchHitDto[]>(
      `/api/leaderboard/players/search?${query.toString()}`
    );
  },

  leaderboardBindParticipant: (crmContactId: string) =>
    apiRequest<{ readonly crmContactId: string; readonly ownerCoadminUserId: string }>(
      "/api/leaderboard/participants/bind",
      { method: "POST", body: JSON.stringify({ crmContactId }) }
    ),

  leaderboardEnsureAutoBind: (crmContactId: string) =>
    apiRequest<{
      readonly crmContactId: string;
      readonly status: string;
      readonly ownerCoadminUserId: string;
      readonly reason?: string;
    }>("/api/leaderboard/participants/ensure-auto-bind", {
      method: "POST",
      body: JSON.stringify({ crmContactId })
    }),

  leaderboardParticipantsBackfill: (payload: { readonly dryRun?: boolean }) =>
    apiRequest<{
      readonly scanned: number;
      readonly bound: number;
      readonly alreadyBound: number;
      readonly ambiguous: number;
      readonly skipped: number;
      readonly failed: number;
      readonly dryRun: boolean;
    }>("/api/leaderboard/participants/backfill", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardDeposit: (payload: {
    readonly crmContactId: string;
    readonly amountCents: number;
    readonly idempotencyKey: string;
    readonly reason?: string;
  }) =>
    apiRequest<LeaderboardDepositResultDto>("/api/leaderboard/deposits", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardDepositHistory: (opts?: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly actorUserId?: string;
    readonly crmContactId?: string;
  }) => {
    const query = new URLSearchParams();
    if (opts?.cursor) query.set("cursor", opts.cursor);
    if (opts?.limit != null) query.set("limit", String(opts.limit));
    if (opts?.actorUserId) query.set("actorUserId", opts.actorUserId);
    if (opts?.crmContactId) query.set("crmContactId", opts.crmContactId);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return apiRequest<LeaderboardDepositHistoryPageDto>(
      `/api/leaderboard/deposits/history${suffix}`
    );
  },

  leaderboardSetReferral: (payload: {
    readonly referrerCrmContactId: string;
    readonly referredCrmContactId: string;
    readonly idempotencyKey: string;
  }) =>
    apiRequest<LeaderboardReferralResultDto>("/api/leaderboard/referrals", {
      method: "PUT",
      body: JSON.stringify(payload)
    }),

  leaderboardPromotion: (payload: {
    readonly crmContactId: string;
    readonly idempotencyKey: string;
    readonly reason?: string;
  }) =>
    apiRequest<LeaderboardPromotionResultDto>("/api/leaderboard/promotions", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardGiveInfo: (payload: {
    readonly crmContactId: string;
    readonly chatId: string;
    readonly idempotencyKey: string;
  }) =>
    apiRequest<LeaderboardGiveInfoResultDto>("/api/leaderboard/give-info", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardSettings: () => apiRequest<LeaderboardSettingsDto>("/api/leaderboard/settings"),

  leaderboardSetEnabled: (payload: { readonly enabled: boolean; readonly confirmDisable?: boolean }) =>
    apiRequest<LeaderboardSettingsDto>("/api/leaderboard/settings/enabled", {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardSetPoolRate: (payload: {
    readonly poolRateBps: 200 | 300 | 400 | 500;
    readonly reason?: string;
  }) =>
    apiRequest<LeaderboardSettingsDto>("/api/leaderboard/settings/pool-rate", {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardPoolRateHistory: () =>
    apiRequest<readonly LeaderboardPoolRateHistoryDto[]>("/api/leaderboard/settings/pool-rate-history"),

  leaderboardAdminCompetition: () =>
    apiRequest<LeaderboardAdminCompetitionDto | null>("/api/leaderboard/admin/competition"),

  leaderboardPendingFinalizations: () =>
    apiRequest<readonly LeaderboardPendingFinalizationDto[]>("/api/leaderboard/admin/pending-finalizations"),

  leaderboardEvents: (params: {
    readonly page: number;
    readonly pageSize: number;
    readonly type?: string;
    readonly crmContactId?: string;
  }) => {
    const query = new URLSearchParams();
    query.set("page", String(params.page));
    query.set("pageSize", String(params.pageSize));
    if (params.type) query.set("type", params.type);
    if (params.crmContactId) query.set("crmContactId", params.crmContactId);
    return apiRequest<LeaderboardEventsPageDto>(`/api/leaderboard/events?${query.toString()}`);
  },

  leaderboardReverseEvent: (
    eventId: string,
    payload: { readonly reason: string; readonly idempotencyKey: string }
  ) =>
    apiRequest<unknown>(`/api/leaderboard/events/${eventId}/reverse`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardReferrals: () =>
    apiRequest<readonly LeaderboardReferralAdminRowDto[]>("/api/leaderboard/referrals"),

  leaderboardOverrideReferral: (
    referralId: string,
    payload: {
      readonly newReferrerCrmContactId: string;
      readonly reason: string;
      readonly idempotencyKey: string;
    }
  ) =>
    apiRequest<unknown>(`/api/leaderboard/referrals/${referralId}/override`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardCompetitionReview: (competitionId: string) =>
    apiRequest<LeaderboardCompetitionReviewDto>(
      `/api/leaderboard/competitions/${competitionId}/review`
    ),

  leaderboardSetEligibility: (
    competitionId: string,
    crmContactId: string,
    body: {
      readonly membershipStatus: "ELIGIBLE" | "NOT_ELIGIBLE" | "PENDING_REVIEW";
      readonly reason?: string;
      readonly ineligibilityReason?: string;
      readonly idempotencyKey: string;
      readonly explicitOverride?: boolean;
    }
  ) =>
    apiRequest<unknown>(
      `/api/leaderboard/competitions/${competitionId}/eligibility/${crmContactId}`,
      { method: "POST", body: JSON.stringify(body) }
    ),

  leaderboardEngagementMode: () =>
    apiRequest<{ mode: "POLL" | "THOUGHT" | null; effectiveMode: "POLL" | "THOUGHT" }>("/api/leaderboard/telegram-integration/engagement"),

  leaderboardSetEngagementMode: (mode: "POLL" | "THOUGHT" | null) =>
    apiRequest<{ mode: "POLL" | "THOUGHT" | null; effectiveMode: "POLL" | "THOUGHT" }>("/api/leaderboard/telegram-integration/engagement", {
      method: "PATCH", body: JSON.stringify({ mode })
    }),

  leaderboardTelegramIntegration: () =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration"),

  leaderboardTelegramConnect: (payload: { readonly token: string }) =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration/connect", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardTelegramTest: () =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration/test", {
      method: "POST",
      body: JSON.stringify({})
    }),

  leaderboardTelegramRotateToken: (payload: { readonly token: string }) =>
    apiRequest<LeaderboardTelegramIntegrationDto>(
      "/api/leaderboard/telegram-integration/rotate-token",
      { method: "POST", body: JSON.stringify(payload) }
    ),

  leaderboardTelegramSetChannel: (payload: { readonly channelRef: string }) =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration/channel", {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardTelegramVerifyChannel: () =>
    apiRequest<LeaderboardTelegramIntegrationDto>(
      "/api/leaderboard/telegram-integration/verify-channel",
      { method: "POST", body: JSON.stringify({}) }
    ),

  leaderboardTelegramSetPosting: (payload: { readonly postingEnabled: boolean }) =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration/posting", {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardTelegramSetPlayDestination: (payload: { readonly playTelegramUsername: string | null }) =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration/play-destination", {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardTelegramSendLatest: () =>
    apiRequest<LeaderboardTelegramSendLatestDto>("/api/leaderboard/telegram-integration/send-latest", {
      method: "POST",
      body: JSON.stringify({})
    }),

  leaderboardTelegramDisconnect: (payload: { readonly confirm: true }) =>
    apiRequest<LeaderboardTelegramIntegrationDto>("/api/leaderboard/telegram-integration", {
      method: "DELETE",
      body: JSON.stringify(payload)
    }),

  leaderboardTelegramRegisterWebhook: () =>
    apiRequest<LeaderboardTelegramIntegrationDto>(
      "/api/leaderboard/telegram-integration/register-webhook",
      { method: "POST", body: JSON.stringify({}) }
    ),

  leaderboardFinalize: (
    competitionId: string,
    payload: { readonly idempotencyKey: string; readonly confirm: true }
  ) =>
    apiRequest<unknown>(`/api/leaderboard/competitions/${competitionId}/finalize`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardPayouts: (competitionId?: string) => {
    const query = new URLSearchParams();
    if (competitionId) query.set("competitionId", competitionId);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return apiRequest<readonly LeaderboardPayoutDto[]>(`/api/leaderboard/payouts${suffix}`);
  },

  leaderboardMarkPayout: (
    payoutId: string,
    payload: {
      readonly status: "PAID" | "VOID";
      readonly notes?: string;
      readonly confirm: true;
      readonly idempotencyKey: string;
    }
  ) =>
    apiRequest<LeaderboardPayoutDto>(`/api/leaderboard/payouts/${payoutId}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardWheelStatus: (crmContactId: string) =>
    apiRequest<LeaderboardWheelStatusDto>(`/api/leaderboard/wheel/status/${crmContactId}`),

  leaderboardWheelSpin: (payload: {
    readonly crmContactId: string;
    readonly idempotencyKey: string;
  }) =>
    apiRequest<LeaderboardWheelSpinResultDto>("/api/leaderboard/wheel/spin", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardWheelSettings: () =>
    apiRequest<LeaderboardWheelSettingsDto>("/api/leaderboard/wheel/settings"),

  leaderboardWheelPatchSettings: (payload: {
    readonly enabled?: boolean;
  }) =>
    apiRequest<LeaderboardWheelSettingsDto>("/api/leaderboard/wheel/settings", {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  leaderboardWheelEnsureApproved: () =>
    apiRequest<LeaderboardWheelSettingsDto>("/api/leaderboard/wheel/config/ensure-approved", {
      method: "POST",
      body: JSON.stringify({})
    }),

  leaderboardWheelCreateVersion: (payload: {
    readonly distribution: readonly { readonly points: number; readonly weight: number }[];
  }) =>
    apiRequest<LeaderboardWheelConfigVersionDto>("/api/leaderboard/wheel/config/versions", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  leaderboardWheelActivateVersion: (versionId: string) =>
    apiRequest<LeaderboardWheelSettingsDto>(
      `/api/leaderboard/wheel/config/versions/${versionId}/activate`,
      { method: "POST", body: JSON.stringify({}) }
    )
};

export const apiBaseUrl = baseUrl;
