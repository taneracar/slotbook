/**
 * Bookable resources. Kept in code on purpose: the interesting part of this
 * project is the reservation write path, not resource CRUD. All times are UTC.
 */
export interface Resource {
  id: string;
  name: string;
  /** Opening hour, UTC, inclusive. */
  opensHour: number;
  /** Closing hour, UTC, exclusive: the last slot ends at this hour. */
  closesHour: number;
  slotMinutes: number;
}

export const RESOURCES: readonly Resource[] = [
  { id: "court-1", name: "Tennis court 1", opensHour: 14, closesHour: 22, slotMinutes: 60 },
  { id: "court-2", name: "Tennis court 2", opensHour: 14, closesHour: 22, slotMinutes: 60 },
  { id: "studio-a", name: "Recording studio A", opensHour: 16, closesHour: 20, slotMinutes: 30 },
];

export function findResource(id: string): Resource | undefined {
  return RESOURCES.find((r) => r.id === id);
}
