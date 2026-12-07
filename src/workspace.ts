import type { UserProfile, WorkspaceNotification, WorkspacePayload } from "./models";
import { defaultProfile } from "./models";

export const WORKSPACE_STORAGE_KEY = "interngrid.website.v2";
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
    username: String(legacy.username ?? "").trim(),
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
    deductLunchBreak: legacy.deductLunchBreak === undefined
      ? defaults.deductLunchBreak
      : legacy.deductLunchBreak === true,
    workDays: decodeList<number>(legacy.workDays, defaults.workDays).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7),
    shiftStart: String(legacy.shiftStart ?? "08:00"),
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

export function saveLocalWorkspace(payload: WorkspacePayload): void {
  localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload));
}

export function clearLocalWorkspace(): void {
  localStorage.removeItem(WORKSPACE_STORAGE_KEY);
}

export function isWorkspaceConfigured(profile: UserProfile): boolean {
  return profile.fullName.trim().length > 0 && profile.updatedAt !== null;
}

export function newSyncId(): string {
  return crypto.randomUUID();
}
