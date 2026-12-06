import type { User } from "@supabase/supabase-js";
import type { CustomCompany, ShiftLog, SyncTombstone, TaskEntry, WorkspaceNotification, WorkspacePayload } from "./models";
import {
  decodeNotifications,
  normalizeProfile,
  NOTIFICATION_HISTORY_LIMIT,
  OJT_MILESTONE_PERCENTAGES,
  saveLocalWorkspace,
} from "./workspace";
import {
  fetchLocalAccountWorkspace,
  saveLocalAccountWorkspace,
  supabase,
} from "./supabase";

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new Error("The saved Supabase workspace payload is not valid JSON.", { cause: error });
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    throw new Error("The saved Supabase workspace payload must be a JSON object.");
  }
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error("The saved Supabase workspace payload has an unsupported format.");
}

function rowDate(value: { updatedAt?: string | null; createdAt?: string | null; timeIn?: string | null }): number {
  const valueDate = Date.parse(value.updatedAt ?? value.createdAt ?? value.timeIn ?? "");
  return Number.isNaN(valueDate) ? 0 : valueDate;
}

function mergeRows<T extends { syncId: string; updatedAt?: string }>(local: T[], remote: T[]): T[] {
  const merged = new Map<string, T>();
  for (const row of [...local, ...remote]) {
    if (!row.syncId) continue;
    const existing = merged.get(row.syncId);
    if (!existing || rowDate(row) > rowDate(existing)) merged.set(row.syncId, row);
  }
  return [...merged.values()];
}

function mergeTombstones(local: SyncTombstone[], remote: SyncTombstone[]): SyncTombstone[] {
  const merged = new Map<string, SyncTombstone>();
  for (const item of [...local, ...remote]) {
    const key = `${item.entityType}:${item.syncId}`;
    const existing = merged.get(key);
    if (!existing || rowDate(item) > rowDate(existing)) merged.set(key, item);
  }
  return [...merged.values()];
}

function mergeCustomCompanies(local: CustomCompany[], remote: CustomCompany[]): CustomCompany[] {
  const merged = new Map<string, CustomCompany>();
  for (const company of [...local, ...remote]) {
    if (!company.id || !company.name.trim()) continue;
    const existing = merged.get(company.id);
    if (!existing || rowDate(company) > rowDate(existing)) merged.set(company.id, company);
  }
  return [...merged.values()];
}

function latestTimestamp(first: string | null, second: string | null): string | null {
  const firstTime = Date.parse(first ?? "");
  const secondTime = Date.parse(second ?? "");
  if (!Number.isFinite(firstTime)) return Number.isFinite(secondTime) ? second : null;
  return Number.isFinite(secondTime) && secondTime > firstTime ? second : first;
}

function mergeNotifications(
  local: WorkspaceNotification[],
  remote: WorkspaceNotification[],
  clearedAt: string | null,
): WorkspaceNotification[] {
  const merged = new Map<string, WorkspaceNotification>();
  for (const notification of [...local, ...remote]) {
    if (!notification.id) continue;
    const existing = merged.get(notification.id);
    if (!existing || Date.parse(notification.createdAt) > Date.parse(existing.createdAt)) {
      merged.set(notification.id, notification);
    }
  }
  const clearTime = Date.parse(clearedAt ?? "");
  return [...merged.values()]
    .filter((notification) => !Number.isFinite(clearTime) || Date.parse(notification.createdAt) > clearTime)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, NOTIFICATION_HISTORY_LIMIT);
}

function applyTombstones<T extends { syncId: string; updatedAt?: string }>(
  rows: T[],
  tombstones: SyncTombstone[],
  type: SyncTombstone["entityType"],
): T[] {
  const deletions = new Map(
    tombstones.filter((item) => item.entityType === type).map((item) => [item.syncId, rowDate(item)]),
  );
  return rows.filter((row) => {
    const deletedAt = deletions.get(row.syncId);
    return deletedAt === undefined || rowDate(row) > deletedAt;
  });
}

function mergeWorkspace(local: WorkspacePayload, remote: Record<string, unknown>): WorkspacePayload {
  const remoteProfile = normalizeProfile(remote.profile);
  const remoteProfileDate = Date.parse(remoteProfile.updatedAt ?? "");
  const localProfileDate = Date.parse(local.profile.updatedAt ?? "");
  const profile = Number.isFinite(remoteProfileDate) && remoteProfileDate > (Number.isFinite(localProfileDate) ? localProfileDate : 0)
    ? remoteProfile
    : local.profile;
  const tombstones = mergeTombstones(
    local.tombstones,
    Array.isArray(remote.tombstones) ? remote.tombstones as SyncTombstone[] : [],
  );
  const shifts = applyTombstones(
    mergeRows(local.shifts, Array.isArray(remote.shifts) ? remote.shifts as ShiftLog[] : []),
    tombstones,
    "shift",
  );
  const tasks = applyTombstones(
    mergeRows(local.tasks, Array.isArray(remote.tasks) ? remote.tasks as TaskEntry[] : []),
    tombstones,
    "task",
  );
  const notificationsClearedAt = latestTimestamp(
    local.notificationsClearedAt,
    typeof remote.notificationsClearedAt === "string" && !Number.isNaN(Date.parse(remote.notificationsClearedAt))
      ? remote.notificationsClearedAt
      : null,
  );
  const reachedMilestones = [...new Set([
    ...local.reachedMilestones,
    ...(Array.isArray(remote.reachedMilestones)
      ? remote.reachedMilestones.filter((value): value is number =>
          typeof value === "number" && OJT_MILESTONE_PERCENTAGES.some((percentage) => percentage === value),
        )
      : []),
  ])].sort((a, b) => a - b);
  const payload: WorkspacePayload = {
    profile,
    customCompanies: mergeCustomCompanies(
      local.customCompanies,
      Array.isArray(remote.customCompanies) ? remote.customCompanies as CustomCompany[] : [],
    ),
    shifts,
    tasks,
    notifications: mergeNotifications(local.notifications, decodeNotifications(remote.notifications), notificationsClearedAt),
    notificationsClearedAt,
    reachedMilestones,
    tombstones,
    syncedAt: new Date().toISOString(),
  };
  return payload;
}

export async function synchronizeWorkspace(local: WorkspacePayload, user: User): Promise<WorkspacePayload> {
  if (!supabase) throw new Error("Supabase is not configured.");
  const { data: remoteRow, error: readError } = await supabase
    .from("intern_workspaces")
    .select("payload")
    .eq("user_id", user.id)
    .maybeSingle();
  if (readError) throw readError;

  const payload = mergeWorkspace(local, asRecord(remoteRow?.payload));
  saveLocalWorkspace(payload);
  const { error: writeError } = await supabase.from("intern_workspaces").upsert(
    {
      user_id: user.id,
      payload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (writeError) throw writeError;
  return payload;
}

export async function synchronizeLocalAccountWorkspace(
  local: WorkspacePayload,
  sessionToken: string,
): Promise<WorkspacePayload> {
  const remote = asRecord(await fetchLocalAccountWorkspace(sessionToken));
  const payload = mergeWorkspace(local, remote);
  saveLocalWorkspace(payload);
  await saveLocalAccountWorkspace(sessionToken, payload);
  return payload;
}

export async function replaceSyncedWorkspace(payload: WorkspacePayload, user: User): Promise<void> {
  if (!supabase) throw new Error("Supabase is not configured.");
  const { error } = await supabase.from("intern_workspaces").upsert(
    {
      user_id: user.id,
      payload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) throw error;
}

export async function replaceLocalAccountWorkspace(payload: WorkspacePayload, sessionToken: string): Promise<void> {
  await saveLocalAccountWorkspace(sessionToken, payload);
}

export function recordDeletion(
  payload: WorkspacePayload,
  entityType: SyncTombstone["entityType"],
  syncId: string,
): void {
  payload.tombstones = mergeTombstones(payload.tombstones, [{
    entityType,
    syncId,
    updatedAt: new Date().toISOString(),
  }]);
}
