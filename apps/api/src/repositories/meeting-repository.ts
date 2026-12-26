import type {
  AuditEvent,
  JoinReservation,
  HostSession,
  MeetingRecord,
  NewMeetingRecord,
  ParticipantSession,
  ShareUpdateResult
} from './models.js';

export interface MeetingRepository {
  checkReadWrite(): void;
  transaction<T>(fn: () => T): T;
  createMeeting(input: NewMeetingRecord): MeetingRecord;
  findBySlug(slug: string): MeetingRecord | null;
  findNonTerminal(): MeetingRecord | null;
  listNonTerminal(): MeetingRecord[];
  countNonTerminal(): number;
  findTerminalMeetingsAwaitingMediaCleanup(): MeetingRecord[];
  updateMeetingLifecycle(meetingId: string, input: {
    status: MeetingRecord['status'];
    emptySince: number | null;
    endedAt: number | null;
  }): MeetingRecord;
  markMeetingMediaClosed(meetingId: string, at: number): void;
  listLiveReservations(meetingId: string, now: number): JoinReservation[];
  insertReservation(value: JoinReservation): void;
  deleteReservation(identity: string): void;
  createHostSession(value: HostSession): void;
  findHostSessionByTokenHash(tokenHash: string, now: number): HostSession | null;
  currentHostSession(meetingId: string, now: number): HostSession | null;
  bindHostParticipant(hostId: string, identity: string): void;
  setHostTokenHash(hostId: string, tokenHash: string): void;
  revokeHostSessionsForMeeting(meetingId: string, at: number): void;
  upsertParticipantSession(value: ParticipantSession): void;
  findParticipantSessionByTokenHash(tokenHash: string, now: number): ParticipantSession | null;
  findParticipantSessionByTokenHashIncludingRevoked(tokenHash: string, now: number): ParticipantSession | null;
  findParticipantSessionByIdentity(identity: string, now: number): ParticipantSession | null;
  findParticipantSessionByIdentityIncludingRevoked(identity: string): ParticipantSession | null;
  listActiveParticipantSessions(meetingId: string, now: number): ParticipantSession[];
  insertAuditEvent(value: AuditEvent): void;
  revokeParticipantSession(identity: string, at: number): void;
  revokeParticipantSessionsForMeeting(meetingId: string, at: number): void;
  trySetShareIdentity(meetingId: string, version: number, identity: string | null): ShareUpdateResult;
  clearShareIdentityIfMatches(meetingId: string, identity: string): boolean;
  markWebhookProcessed(eventId: string, at: number): boolean;
}
