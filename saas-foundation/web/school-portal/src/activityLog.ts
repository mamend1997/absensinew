export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  target: string;
  note?: string;
}

export function activityLogStorageKey(schoolId: string): string {
  return `ruang_hadir_activity_log:${schoolId}`;
}

function dispatchActivityLogChange(schoolId: string) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ruang-hadir:activity-log-updated', { detail: { schoolId } }));
  }
}

export function readActivityLogs(schoolId: string): ActivityLogEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(activityLogStorageKey(schoolId)) ?? '[]');
    return Array.isArray(parsed) ? parsed.slice(0, 200) as ActivityLogEntry[] : [];
  } catch {
    return [];
  }
}

export function appendActivityLog(
  schoolId: string,
  entry: Omit<ActivityLogEntry, 'id' | 'timestamp'>,
  actorFallback = 'Sistem',
): ActivityLogEntry {
  const record: ActivityLogEntry = {
    id: globalThis.crypto?.randomUUID?.() ?? `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    actor: entry.actor?.trim() || actorFallback,
    action: entry.action,
    target: entry.target,
    note: entry.note?.trim() || undefined,
  };
  const key = activityLogStorageKey(schoolId);
  const next = [record, ...readActivityLogs(schoolId)].slice(0, 200);
  localStorage.setItem(key, JSON.stringify(next));
  dispatchActivityLogChange(schoolId);
  return record;
}

export function deleteActivityLog(schoolId: string, entryId: string): ActivityLogEntry[] {
  const next = readActivityLogs(schoolId).filter((entry) => entry.id !== entryId);
  localStorage.setItem(activityLogStorageKey(schoolId), JSON.stringify(next));
  dispatchActivityLogChange(schoolId);
  return next;
}

export function clearActivityLogs(schoolId: string): ActivityLogEntry[] {
  localStorage.setItem(activityLogStorageKey(schoolId), '[]');
  dispatchActivityLogChange(schoolId);
  return [];
}
