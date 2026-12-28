import { MAX_OPEN_MEETINGS } from '@meeting/contracts';
import type { AppConfig } from '../config.js';
import { domainError } from '../domain/errors.js';
import { nextMeetingStatus } from '../domain/time.js';
import type { MeetingRepository } from '../repositories/meeting-repository.js';
import type { MeetingRecord } from '../repositories/models.js';
import { authenticateMeetingPassword, type PasswordHasher } from '../security/password-hasher.js';
import { hashSessionToken } from '../security/session-token.js';
import { KeyedMutex } from './keyed-mutex.js';

export type { PasswordHasher } from '../security/password-hasher.js';

export interface Clock {
  now(): number;
}

export interface IdGenerator {
  uuid(): string;
  slug(): string;
  token(): string;
  participantIdentity(): string;
}

export interface MediaService {
  listParticipantIdentities(meetingId: string): Promise<string[]>;
  issueParticipantToken(input: {
    meetingId: string;
    identity: string;
    nickname: string;
    expiresAt: number;
  }): Promise<string>;
  removeParticipant(meetingId: string, identity: string): Promise<void>;
  closeMeeting(meetingId: string): Promise<void>;
}

export interface CreateMeetingInput {
  name: string;
  meetingPassword?: string;
}

export interface JoinMeetingInput {
  nickname: string;
  meetingPassword?: string;
}

export interface MeetingSummary {
  name: string;
  status: MeetingRecord['status'];
  requiresPassword: boolean;
  isFull: boolean;
}

export interface CurrentMeetingSummary extends MeetingSummary {
  slug: string;
  status: 'created' | 'active' | 'grace';
}

export interface OpenMeetingSummary extends CurrentMeetingSummary {
  unavailable?: true;
}

export interface JoinMeetingResult {
  participantIdentity: string;
  participantName: string;
  livekitUrl: string;
  token: string;
  meetingExpiresAt: number;
  permissions: { publishSources: ['microphone'] };
  participantSessionToken: string;
}

export class MeetingService {
  private readonly mutex: KeyedMutex;
  private readonly pendingTerminalNotifications = new Set<string>();
  private readonly terminalListeners = new Set<(slug: string) => void>();

  public constructor(private readonly dependencies: {
    repository: MeetingRepository;
    media: MediaService;
    passwords: PasswordHasher;
    clock: Clock;
    ids: IdGenerator;
    config: AppConfig;
    mutex?: KeyedMutex;
  }) {
    this.mutex = dependencies.mutex ?? new KeyedMutex();
  }

  onTerminal(listener: (slug: string) => void): () => void {
    this.terminalListeners.add(listener);
    return () => this.terminalListeners.delete(listener);
  }

  async createMeeting(
    input: CreateMeetingInput,
    afterCreate?: (meeting: MeetingRecord) => void
  ): Promise<MeetingRecord> {
    if (input.meetingPassword === '') throw new Error('Meeting password must not be empty');

    const now = this.dependencies.clock.now();
    const passwordHash = input.meetingPassword === undefined
      ? null
      : await this.dependencies.passwords.hash(input.meetingPassword);

    try {
      return this.dependencies.repository.transaction(() => {
        if (this.dependencies.repository.countNonTerminal() >= MAX_OPEN_MEETINGS) throw domainError('MEETING_LIMIT_REACHED');
        const meeting = this.dependencies.repository.createMeeting({
          id: this.dependencies.ids.uuid(),
          slug: this.dependencies.ids.slug(),
          name: input.name,
          passwordHash,
          createdAt: now,
          expiresAt: now + this.dependencies.config.meetingTtlMs
        });
        afterCreate?.(meeting);
        return meeting;
      });
    } catch (error) {
      if (isOpenMeetingLimitConflict(error)) throw domainError('MEETING_LIMIT_REACHED');
      throw error;
    }
  }

  async getMeetingSummary(slug: string): Promise<MeetingSummary> {
    const meeting = this.requireMeeting(slug);
    return this.mutex.runExclusive(meeting.id, async () => {
      const { meeting: current, participantCount } = await this.synchronize(this.requireMeeting(slug));

      return {
        name: current.name,
        status: current.status,
        requiresPassword: current.passwordHash !== null,
        isFull: !isTerminal(current) && participantCount >= this.dependencies.config.maxParticipants
      };
    });
  }

  async getCurrentMeetingSummary(): Promise<CurrentMeetingSummary | null> {
    for (const meeting of this.dependencies.repository.listNonTerminal()) {
      const summary = await this.getMeetingSummary(meeting.slug);
      if (summary.status === 'ended' || summary.status === 'expired') continue;
      return { slug: meeting.slug, ...summary, status: summary.status };
    }
    return null;
  }

  async getOpenMeetingSummaries(): Promise<OpenMeetingSummary[]> {
    const summaries = await Promise.all(this.dependencies.repository.listNonTerminal().map(async (meeting): Promise<OpenMeetingSummary | null> => {
      try {
        const summary = await this.getMeetingSummary(meeting.slug);
        if (summary.status === 'ended' || summary.status === 'expired') return null;
        return { slug: meeting.slug, ...summary, status: summary.status };
      } catch {
        const current = this.dependencies.repository.findBySlug(meeting.slug);
        if (!current || current.status === 'ended' || current.status === 'expired') return null;
        // The room still occupies its admission slot. Unknown media occupancy is
        // not presented as available capacity; the UI must honor unavailable.
        return { slug: current.slug, name: current.name, status: current.status,
          requiresPassword: current.passwordHash !== null, isFull: false, unavailable: true };
      }
    }));
    return summaries.filter((value): value is OpenMeetingSummary => value !== null);
  }

  async joinMeeting(slug: string, input: JoinMeetingInput): Promise<JoinMeetingResult> {
    const meeting = this.requireMeeting(slug);
    await this.verifyPassword(meeting, input.meetingPassword);

    return this.mutex.runExclusive(meeting.id, async () => {
      const { meeting: synchronized } = await this.synchronize(this.requireMeeting(slug));
      if (isTerminal(synchronized)) throw domainError('MEETING_EXPIRED');

      const occupied = await this.occupiedIdentities(synchronized);
      const finalized = await this.applyLifecycle(synchronized, occupied.size);
      if (isTerminal(finalized)) throw domainError('MEETING_EXPIRED');
      if (occupied.size >= this.dependencies.config.maxParticipants) throw domainError('MEETING_FULL');

      const now = this.dependencies.clock.now();
      const identity = this.dependencies.ids.participantIdentity();
      const participantSessionToken = this.dependencies.ids.token();
      const token = await this.dependencies.media.issueParticipantToken({
        meetingId: finalized.id,
        identity,
        nickname: input.nickname,
        expiresAt: finalized.expiresAt
      });

      this.dependencies.repository.transaction(() => {
        const current = this.requireMeeting(slug);
        if (isTerminal(current) || this.dependencies.clock.now() >= current.expiresAt) throw domainError('MEETING_EXPIRED');
        this.dependencies.repository.insertReservation({
          identity,
          meetingId: finalized.id,
          nickname: input.nickname,
          issuedAt: now,
          expiresAt: now + this.dependencies.config.reservationTtlMs
        });
        this.dependencies.repository.upsertParticipantSession({
          identity,
          meetingId: finalized.id,
          nickname: input.nickname,
          tokenHash: hashSessionToken(participantSessionToken),
          expiresAt: finalized.expiresAt,
          revokedAt: null
        });
        this.dependencies.repository.updateMeetingLifecycle(finalized.id, {
          status: 'active', emptySince: null, endedAt: null
        });
      });

      return {
        participantIdentity: identity,
        participantName: input.nickname,
        livekitUrl: this.dependencies.config.livekitUrl.toString(),
        token,
        meetingExpiresAt: finalized.expiresAt,
        permissions: { publishSources: ['microphone'] },
        participantSessionToken
      };
    });
  }

  async leaveMeeting(slug: string, identity: string, onRevoked?: () => void, onShareReleased?: () => void): Promise<void> {
    const meeting = this.requireMeeting(slug);
    await this.mutex.runExclusive(meeting.id, async () => {
      const current = this.requireMeeting(slug);
      this.dependencies.repository.transaction(() => {
        this.dependencies.repository.deleteReservation(identity);
        this.dependencies.repository.revokeParticipantSession(identity, this.dependencies.clock.now());
      });
      onRevoked?.();
      await this.dependencies.media.removeParticipant(current.id, identity);
      if (this.dependencies.repository.clearShareIdentityIfMatches(current.id, identity)) onShareReleased?.();
      await this.synchronize(this.requireMeeting(slug));
    });
  }

  async endMeeting(slug: string, authorize?: () => void): Promise<void> {
    const meeting = this.requireMeeting(slug);
    await this.mutex.runExclusive(meeting.id, async () => {
      const current = this.requireMeeting(slug);
      if (isTerminal(current)) return;

      // A transfer may have committed while this request waited for the room.
      authorize?.();
      this.end(current, 'ended');
      // The meeting is terminal in the database from this point on. The media
      // close is best-effort here: a slow or failing LiveKit call must never
      // fail the end request — the host would otherwise see an error while
      // the participants keep talking in the still-open LiveKit room. The
      // cleanup loop retries the close every cycle until it succeeds.
      await this.closeTerminalMedia(this.requireMeeting(slug));
    });
  }

  async runCleanup(onFailure?: () => void): Promise<string[]> {
    const cleaned: string[] = [];
    const reportFailure = () => { try { onFailure?.(); } catch { /* A reporter must not block another room's cleanup. */ } };
    for (const meeting of this.dependencies.repository.listNonTerminal()) {
      try {
        await this.mutex.runExclusive(meeting.id, async () => {
          const current = this.dependencies.repository.findBySlug(meeting.slug);
          if (!current || isTerminal(current)) return;
          const { meeting: synchronized } = await this.synchronize(current);
          if (isTerminal(synchronized)) cleaned.push(synchronized.slug);
        });
      } catch { reportFailure(); }
    }

    for (const terminal of this.dependencies.repository.findTerminalMeetingsAwaitingMediaCleanup()) {
      try {
        await this.mutex.runExclusive(terminal.id, async () => {
          const current = this.dependencies.repository.findBySlug(terminal.slug);
          if (!current || !isTerminal(current) || current.mediaClosedAt !== null) return;
          if (await this.closeTerminalMedia(current)) cleaned.push(current.slug);
          else reportFailure();
        });
      } catch { reportFailure(); }
    }

    const notifications = [...new Set([...this.pendingTerminalNotifications, ...cleaned])];
    this.pendingTerminalNotifications.clear();
    return notifications;
  }

  private requireMeeting(slug: string): MeetingRecord {
    const meeting = this.dependencies.repository.findBySlug(slug);
    if (!meeting) throw domainError('MEETING_NOT_FOUND');
    return meeting;
  }

  private async verifyPassword(meeting: MeetingRecord, password: string | undefined): Promise<void> {
    if (meeting.passwordHash === null) return;
    await authenticateMeetingPassword(this.dependencies.passwords, meeting.passwordHash, password);
  }

  private async synchronize(meeting: MeetingRecord) {
    if (isTerminal(meeting)) return { meeting, participantCount: 0 };
    // The hard lifetime does not depend on an available media control service.
    const participantCount = this.dependencies.clock.now() >= meeting.expiresAt
      ? 0 : (await this.occupiedIdentities(meeting)).size;
    return { meeting: await this.applyLifecycle(meeting, participantCount), participantCount };
  }

  private async applyLifecycle(meeting: MeetingRecord, participantCount: number): Promise<MeetingRecord> {
    const now = this.dependencies.clock.now();
    const transition = nextMeetingStatus({
      status: meeting.status,
      participantCount,
      now,
      expiresAt: meeting.expiresAt,
      emptySince: meeting.emptySince
    });
    if (transition.status === meeting.status && transition.emptySince === meeting.emptySince) return this.requireMeeting(meeting.slug);

    if (transition.status === 'ended' || transition.status === 'expired') {
      if (!this.end(meeting, transition.status, transition.emptySince, meeting.version)) return this.requireMeeting(meeting.slug);
      // Best-effort like `endMeeting`: the lifecycle transition is already
      // committed, and the cleanup loop retries the media close later.
      await this.closeTerminalMedia(this.requireMeeting(meeting.slug));
      return this.requireMeeting(meeting.slug);
    }

    // Webhooks commit independently of the service mutex. Compare the snapshot
    // inside the same immediate transaction as the write, after media I/O.
    return this.dependencies.repository.transaction(() => {
      const current = this.requireMeeting(meeting.slug);
      if (current.version !== meeting.version) return current;
      return this.dependencies.repository.updateMeetingLifecycle(meeting.id, {
        status: transition.status,
        emptySince: transition.emptySince,
        endedAt: null
      });
    });
  }

  private end(meeting: MeetingRecord, status: 'ended' | 'expired', emptySince = meeting.emptySince, expectedVersion?: number): boolean {
    const now = this.dependencies.clock.now();
    const committed = this.dependencies.repository.transaction(() => {
      const current = this.requireMeeting(meeting.slug);
      if (isTerminal(current) || (expectedVersion !== undefined && current.version !== expectedVersion)) return false;
      this.dependencies.repository.updateMeetingLifecycle(meeting.id, { status, emptySince, endedAt: now });
      this.dependencies.repository.revokeParticipantSessionsForMeeting(meeting.id, now);
      this.dependencies.repository.revokeHostSessionsForMeeting(meeting.id, now);
      return true;
    });
    if (!committed) return false;
    // A public summary can expire a room before the scheduled sweep runs.
    // Preserve its signaling notification even if media deletion already succeeded.
    this.pendingTerminalNotifications.add(meeting.slug);
    // Revoke direct peer sessions at commit, before any external media cleanup.
    for (const listener of this.terminalListeners) listener(meeting.slug);
    return true;
  }

  /**
   * Closes the LiveKit room for a terminal meeting. Returns true when the
   * close succeeded (or was already recorded); a failure returns false and
   * the cleanup loop retries on its next cycle. Never throws: the database
   * transition is already committed when this runs, so a media failure must
   * not fail the request that ended the meeting.
   */
  private async closeTerminalMedia(meeting: MeetingRecord): Promise<boolean> {
    if (meeting.mediaClosedAt !== null) return true;
    try {
      await this.dependencies.media.closeMeeting(meeting.id);
    } catch {
      return false;
    }
    this.dependencies.repository.markMeetingMediaClosed(meeting.id, this.dependencies.clock.now());
    return true;
  }

  private async occupiedIdentities(meeting: MeetingRecord): Promise<Set<string>> {
    let connected: string[];
    try {
      connected = await this.dependencies.media.listParticipantIdentities(meeting.id);
    } catch {
      throw domainError('MEDIA_SERVICE_UNAVAILABLE');
    }
    const reserved = this.dependencies.repository.listLiveReservations(meeting.id, this.dependencies.clock.now());
    return new Set([...connected, ...reserved.map((reservation) => reservation.identity)]);
  }
}

function isTerminal(meeting: MeetingRecord): boolean {
  return meeting.status === 'ended' || meeting.status === 'expired';
}

function isOpenMeetingLimitConflict(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'SQLITE_CONSTRAINT_TRIGGER'
    && error.message === 'MEETING_LIMIT_REACHED';
}
