import type { CustomCompany, UserProfile, WorkspaceNotification, WorkspacePayload } from "./models";
import { defaultProfile } from "./models";

export const WORKSPACE_STORAGE_KEY = "interngrid.website.v2";
const LEGACY_STORAGE_KEY = "interngrid.website.v1";
export const NOTIFICATION_HISTORY_LIMIT = 20;
export const OJT_MILESTONE_PERCENTAGES = [25, 50, 75, 90, 100] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeList<T>(value: unknown, fallback: T[]): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

function decodeCustomCompanies(value: unknown): CustomCompany[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): CustomCompany[] => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string" || !entry.name.trim()) return [];
    const now = new Date().toISOString();
    return [{
      id: entry.id,
      name: entry.name.trim(),
      industry: String(entry.industry ?? ""),
      area: String(entry.area ?? ""),
      address: String(entry.address ?? ""),
      supervisorName: String(entry.supervisorName ?? ""),
      moaStatus: String(entry.moaStatus ?? ""),
      createdAt: String(entry.createdAt ?? now),
      updatedAt: String(entry.updatedAt ?? entry.createdAt ?? now),
    }];
  });
}

export function decodeNotifications(value: unknown): WorkspaceNotification[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): WorkspaceNotification[] => {
    if (!isRecord(entry) || typeof entry.id !== "string" ||
      (entry.kind !== "shift-completed" && entry.kind !== "milestone") ||
      typeof entry.title !== "string" || typeof entry.message !== "string" ||
      typeof entry.createdAt !== "string" || Number.isNaN(Date.parse(entry.createdAt))) return [];
    return [{
      id: entry.id,
      kind: entry.kind,
      title: entry.title.slice(0, 120),
      message: entry.message.slice(0, 500),
      createdAt: entry.createdAt,
    }];
  }).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, NOTIFICATION_HISTORY_LIMIT);
}

function decodeMilestones(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((percentage): percentage is number =>
    typeof percentage === "number" &&
    OJT_MILESTONE_PERCENTAGES.some((validPercentage) => validPercentage === percentage),
  ))].sort((a, b) => a - b);
}

function validTimestamp(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

export function normalizeProfile(value: unknown): UserProfile {
  if (!isRecord(value)) return defaultProfile();
  const legacy = value;
  const defaults = defaultProfile();
  const rawDefaultBreak = legacy.defaultBreakMins ?? legacy.defaultBreak;
  const defaultBreakMins = rawDefaultBreak === undefined || rawDefaultBreak === null
    ? defaults.defaultBreakMins
    : Number(rawDefaultBreak);
  const profile: UserProfile = {
    ...defaults,
    id: typeof legacy.id === "number" ? legacy.id : 1,
    fullName: String(legacy.fullName ?? legacy.name ?? ""),
    avatarDataUrl: typeof legacy.avatarDataUrl === "string" &&
      legacy.avatarDataUrl.length <= 400_000 &&
      /^data:image\/webp;base64,[a-z0-9+/]+=*$/i.test(legacy.avatarDataUrl)
      ? legacy.avatarDataUrl
      : null,
    studentId: String(legacy.studentId ?? ""),
    schoolName: String(legacy.schoolName ?? legacy.school ?? ""),
    course: String(legacy.course ?? ""),
    companyName: String(legacy.companyName ?? legacy.company ?? ""),
    companyDirectoryId: typeof legacy.companyDirectoryId === "string" ? legacy.companyDirectoryId : (typeof legacy.companyId === "string" ? legacy.companyId : null),
    department: String(legacy.department ?? ""),
    roleTitle: String(legacy.roleTitle ?? ""),
    supervisorName: String(legacy.supervisorName ?? legacy.supervisor ?? ""),
    supervisorContact: String(legacy.supervisorContact ?? ""),
    workMode: String(legacy.workMode ?? "on-site"),
    targetHours: Number(legacy.targetHours) > 0 ? Number(legacy.targetHours) : defaults.targetHours,
    defaultBreakMins: Number.isFinite(defaultBreakMins) && defaultBreakMins >= 0 ? defaultBreakMins : defaults.defaultBreakMins,
    workDays: decodeList<number>(legacy.workDays, defaults.workDays).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7),
    shiftStart: String(legacy.shiftStart ?? "09:00"),
    shiftEnd: String(legacy.shiftEnd ?? "17:00"),
    targetStartDate: typeof legacy.targetStartDate === "string" ? legacy.targetStartDate : null,
    accentColor: typeof legacy.accentColor === "number" ? legacy.accentColor : defaults.accentColor,
    themeMode: legacy.themeMode === "light" || legacy.themeMode === "dark" ? legacy.themeMode : "system",
    use24HourFormat: legacy.use24HourFormat === true || legacy.use24HourFormat === 1,
    breakPresets: decodeList<number>(legacy.breakPresets, defaults.breakPresets).filter((minutes) => Number.isInteger(minutes) && minutes >= 0),
    shiftReminderEnabled: legacy.shiftReminderEnabled === true,
    bookmarkedCompanyIds: decodeList<string>(legacy.bookmarkedCompanyIds, []).filter((id) => typeof id === "string"),
    updatedAt: typeof legacy.updatedAt === "string" ? legacy.updatedAt : null,
  };
  if (profile.workDays.length === 0) profile.workDays = [...defaults.workDays];
  if (profile.breakPresets.length === 0) profile.breakPresets = [...defaults.breakPresets];
  return profile;
}

export function createEmptyWorkspace(): WorkspacePayload {
  return {
    profile: defaultProfile(),
    customCompanies: [],
    shifts: [],
    tasks: [],
    notifications: [],
    notificationsClearedAt: null,
    reachedMilestones: [],
    tombstones: [],
  };
}

function migrateLegacyWorkspace(value: unknown): WorkspacePayload {
  if (!isRecord(value)) return createEmptyWorkspace();
  const legacyProfile = normalizeProfile(value.profile);
  const shifts = Array.isArray(value.shifts) ? value.shifts.filter(isRecord) : [];
  const tasks = Array.isArray(value.tasks) ? value.tasks.filter(isRecord) : [];
  return {
    profile: legacyProfile,
    customCompanies: decodeCustomCompanies(value.customCompanies),
    shifts: shifts.map((shift) => {
      const timeIn = String(shift.timeIn ?? new Date().toISOString());
      const date = String(shift.date ?? timeIn.slice(0, 10));
      return {
        date,
        timeIn,
        timeOut: typeof shift.timeOut === "string" ? shift.timeOut : null,
        breakMins: Math.max(0, Number(shift.breakMins) || 0),
        netMinutes: Math.max(0, Number(shift.netMinutes) || 0),
        status: shift.status === "completed" ? "completed" as const : "active" as const,
        workMode: String(shift.workMode ?? "on-site"),
        syncId: String(shift.syncId ?? crypto.randomUUID()),
        updatedAt: String(shift.updatedAt ?? shift.timeOut ?? timeIn),
      };
    }),
    tasks: tasks.map((task) => {
      const createdAt = String(task.createdAt ?? new Date().toISOString());
      return {
        description: String(task.description ?? ""),
        categoryTag: String(task.categoryTag ?? task.category ?? "General"),
        photoPath: null,
        createdAt,
        syncId: String(task.syncId ?? crypto.randomUUID()),
        shiftSyncId: typeof task.shiftSyncId === "string" ? task.shiftSyncId : null,
        updatedAt: String(task.updatedAt ?? createdAt),
      };
    }),
    notifications: decodeNotifications(value.notifications),
    notificationsClearedAt: validTimestamp(value.notificationsClearedAt),
    reachedMilestones: decodeMilestones(value.reachedMilestones),
    tombstones: [],
  };
}

export function loadLocalWorkspace(): WorkspacePayload {
  const current = localStorage.getItem(WORKSPACE_STORAGE_KEY);
  if (current) {
    const parsed: unknown = JSON.parse(current);
    if (!isRecord(parsed) || !Array.isArray(parsed.shifts) || !Array.isArray(parsed.tasks)) {
      throw new Error("Saved workspace has an invalid format.");
    }
    const notificationsClearedAt = validTimestamp(parsed.notificationsClearedAt);
    return {
      profile: normalizeProfile(parsed.profile),
      customCompanies: decodeCustomCompanies(parsed.customCompanies),
      shifts: parsed.shifts as WorkspacePayload["shifts"],
      tasks: parsed.tasks as WorkspacePayload["tasks"],
      notifications: decodeNotifications(parsed.notifications).filter((notification) =>
        !notificationsClearedAt || Date.parse(notification.createdAt) > Date.parse(notificationsClearedAt),
      ),
      notificationsClearedAt,
      reachedMilestones: decodeMilestones(parsed.reachedMilestones),
      tombstones: Array.isArray(parsed.tombstones) ? parsed.tombstones as WorkspacePayload["tombstones"] : [],
      ...(typeof parsed.syncedAt === "string" ? { syncedAt: parsed.syncedAt } : {}),
    };
  }
  const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
  if (!legacy) return createEmptyWorkspace();
  const migrated = migrateLegacyWorkspace(JSON.parse(legacy));
  localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(migrated));
  localStorage.removeItem(LEGACY_STORAGE_KEY);
  return migrated;
}

export function saveLocalWorkspace(payload: WorkspacePayload): void {
  localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload));
}

export function clearLocalWorkspace(): void {
  localStorage.removeItem(WORKSPACE_STORAGE_KEY);
  localStorage.removeItem(LEGACY_STORAGE_KEY);
}

export function isWorkspaceConfigured(profile: UserProfile): boolean {
  return profile.fullName.trim().length > 0 && profile.updatedAt !== null;
}

export function newSyncId(): string {
  return crypto.randomUUID();
}
