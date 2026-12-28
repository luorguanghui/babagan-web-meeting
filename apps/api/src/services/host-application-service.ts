import type { AppConfig } from '../config.js';
import { domainError } from '../domain/errors.js';
import { SessionAuthenticationError } from '../http/auth.js';
import {
  NORMAL_PUBLISH_SOURCES,
  SHARE_PUBLISH_SOURCES,
  type MediaService
} from '../livekit/media-service.js';
import type { MeetingRepository } from '../repositories/meeting-repository.js';
import type { HostSession, MeetingRecord, ParticipantSession } from '../repositories/models.js';
import type { PasswordHasher } from '../security/password-hasher.js';
import { hashSessionToken } from '../security/session-token.js';
import { KeyedMutex } from './keyed-mutex.js';
import type { Clock, IdGenerator } from './meeting-service.js';
import { MeetingService } from './meeting-service.js';

export type ActiveHostSession = HostSession;

export class HostApplicationService {
  private readonly mutex: KeyedMutex;

  constructor(private readonly dependencies: {
    repository: MeetingRepository;
    meetings: MeetingService;
    media: MediaService;
    passwords: PasswordHasher;
    clock: Clock;
    ids: IdGenerator;
    config: AppConfig;
    mutex?: KeyedMutex;
  }) {
    this.mutex = dependencies.mutex ?? new KeyedMutex();
  }

  async createMeeting(input: {
    adminPassword: string;
    name: string;
    meetingPassword?: string;
  }): Promise<{ meeting: MeetingRecord; rawHostToken: string }> {
    const valid = await this.dependencies.passwords.verify(
      this.dependencies.config.adminPasswordHash,
      input.adminPassword
    );
    if (!valid) throw domainError('ADMIN_AUTH_FAILED');
    return this.createAuthorizedMeeting(input);
  }

  async createAuthorizedMeeting(input: {
    name: string;
    meetingPassword?: string;
  }): Promise<{ meeting: MeetingRecord; rawHostToken: string }> {
    const now = this.dependencies.clock.now();
    const rawHostToken = this.dependencies.ids.token();
    const meeting = await this.dependencies.meetings.createMeeting({
      name: input.name,
      meetingPassword: input.meetingPassword
    }, (created) => {
      this.dependencies.repository.createHostSession({
        id: this.dependencies.ids.uuid(),
        meetingId: created.id,
        tokenHash: hashSessionToken(rawHostToken),
        createdAt: now,
        expiresAt: created.expiresAt,
        revokedAt: null
      });
    });
    return { meeting, rawHostToken };
  }

  authenticate(rawToken: string | null, slug: string, participantToken?: string | null): ActiveHostSession {
    const { repository, clock } = this.dependencies;
    const now = clock.now();
    let host = rawToken ? repository.findHostSessionByTokenHash(hashSessionToken(rawToken), now) : null;
    if (!host) {
      const participant = participantToken
        ? repository.findParticipantSessionByTokenHash(hashSessionToken(participantToken), now) : null;
      if (!participant) throw new SessionAuthenticationError();
      host = repository.currentHostSession(participant.meetingId, now);
      if (!host || host.participantIdentity !== participant.identity) throw new SessionAuthenticationError();
    }
    this.authorize(host, slug);
    return host;
  }

  /** Rejoining creates a new participant identity. Only a still-current host
   * cookie may move the badge to it. A former creator cannot reclaim the role. */
  bindOnJoin(rawToken: string | null, slug: string, identity: string): boolean {
    if (!rawToken) return false;
    const { repository, clock } = this.dependencies;
    return repository.transaction(() => {
      const host = repository.findHostSessionByTokenHash(hashSessionToken(rawToken), clock.now());
      if (!host || repository.findBySlug(slug)?.id !== host.meetingId ||
        repository.findParticipantSessionByIdentity(identity, clock.now())?.meetingId !== host.meetingId) return false;
      repository.bindHostParticipant(host.id, identity);
      return true;
    });
  }

  hostState(participant: ParticipantSession, rawToken: string | null) {
    const { repository, clock, ids } = this.dependencies;
    return repository.transaction(() => {
      const now = clock.now();
      const member = repository.findParticipantSessionByIdentity(participant.identity, now);
      if (!member || member.meetingId !== participant.meetingId || member.tokenHash !== participant.tokenHash) {
        throw new SessionAuthenticationError();
      }
      const host = repository.currentHostSession(participant.meetingId, now);
      const hasCookie = !!rawToken && host?.tokenHash === hashSessionToken(rawToken);
      // Support a creator who joined before the host-identity migration.
      const bound = !!host && !host.participantIdentity && hasCookie;
      if (bound) repository.bindHostParticipant(host.id, participant.identity);
      const hostIdentity = bound ? participant.identity : host?.participantIdentity ?? null;
      let rawHostToken: string | undefined;
      if (host && hostIdentity === participant.identity && !hasCookie) {
        // The recipient already has authority via their participant session.
        // Only their own authenticated response can carry a rejoin credential.
        rawHostToken = ids.token();
        repository.setHostTokenHash(host.id, hashSessionToken(rawHostToken));
      }
      return { hostIdentity, rawHostToken, bound };
    });
  }

  async transferHost(host: ActiveHostSession, slug: string, actor: ParticipantSession, identity: string): Promise<void> {
    const { repository, clock, ids, media } = this.dependencies;
    const meeting = this.authorize(host, slug);
    await this.mutex.runExclusive(meeting.id, async () => {
      const validate = () => {
        this.authorize(host, slug);
        const now = clock.now();
        const current = repository.currentHostSession(meeting.id, now);
        const sender = repository.findParticipantSessionByIdentity(actor.identity, now);
        if (!sender || sender.tokenHash !== actor.tokenHash || sender.meetingId !== meeting.id
          || (current?.participantIdentity && current.participantIdentity !== sender.identity)) {
          throw new SessionAuthenticationError();
        }
        const target = repository.findParticipantSessionByIdentity(identity, now);
        if (identity === sender.identity || target?.meetingId !== meeting.id) throw domainError('HOST_TRANSFER_UNAVAILABLE');
      };
      validate();
      let connected: Set<string>;
      try { connected = await media.listParticipantIdentities(meeting.id); }
      catch { throw domainError('MEDIA_SERVICE_UNAVAILABLE'); }
      if (!connected.has(identity) || !connected.has(actor.identity)) throw domainError('HOST_TRANSFER_UNAVAILABLE');
      repository.transaction(() => {
        validate();
        const now = clock.now();
        repository.revokeHostSessionsForMeeting(meeting.id, now);
        const id = ids.uuid();
        // No usable host cookie exists during handoff. The designated live
        // participant can act immediately, including before hostState runs.
        repository.createHostSession({
          id, meetingId: meeting.id, tokenHash: hashSessionToken(ids.token()),
          createdAt: now, expiresAt: meeting.expiresAt, revokedAt: null
        });
        repository.bindHostParticipant(id, identity);
        this.insertAudit('host_transferred', meeting.id, identity, JSON.stringify({ from: actor.identity }), now);
      });
    });
  }

  checkDatabase(): void {
    this.dependencies.repository.checkReadWrite();
  }

  async endMeeting(host: ActiveHostSession, slug: string): Promise<void> {
    const meeting = this.authorize(host, slug);
    await this.dependencies.meetings.endMeeting(slug, () => this.authorize(host, slug));
    this.insertAudit('meeting_ended_by_host', meeting.id, null);
  }

  async endMeetingWithAdminPassword(slug: string, adminPassword: string): Promise<void> {
    const valid = await this.dependencies.passwords.verify(
      this.dependencies.config.adminPasswordHash,
      adminPassword
    );
    if (!valid) throw domainError('ADMIN_AUTH_FAILED');

    const meeting = this.requireUsableMeeting(slug);
    await this.dependencies.meetings.endMeeting(slug);
    this.insertAudit('meeting_ended_by_admin_password', meeting.id, null);
  }

  async kickParticipant(
    host: ActiveHostSession, slug: string, identity: string, onRevoked?: () => void, onShareReleased?: () => void
  ): Promise<void> {
    const meeting = this.authorize(host, slug);
    await this.mutex.runExclusive(meeting.id, async () => {
      this.authorize(host, slug);
      const activeParticipant = this.dependencies.repository.findParticipantSessionByIdentity(
        identity,
        this.dependencies.clock.now()
      );
      const participant = activeParticipant
        ?? this.dependencies.repository.findParticipantSessionByIdentityIncludingRevoked(identity);
      const now = this.dependencies.clock.now();
      this.dependencies.repository.transaction(() => {
        if (activeParticipant?.meetingId === meeting.id) {
          this.dependencies.repository.revokeParticipantSession(identity, now);
        }
        this.dependencies.repository.insertAuditEvent({
          id: this.dependencies.ids.uuid(),
          eventType: 'participant_kicked',
          meetingId: meeting.id,
          subjectId: identity,
          occurredAt: now,
          metadataJson: '{}'
        });
      });
      if (!participant || participant.meetingId !== meeting.id) return;
      onRevoked?.();
      try {
        await this.dependencies.media.removeParticipant(meeting.id, identity);
      } catch {
        throw domainError('MEDIA_SERVICE_UNAVAILABLE');
      }
      if (this.dependencies.repository.clearShareIdentityIfMatches(meeting.id, identity)) onShareReleased?.();
    });
  }

  async grantShare(host: ActiveHostSession, slug: string, identity: string, onReplaced?: (previous: string) => void): Promise<void> {
    const { media, repository, clock } = this.dependencies;
    const meeting = this.authorize(host, slug);
    await this.mutex.runExclusive(meeting.id, async () => {
      const validate = () => {
        const current = this.authorize(host, slug);
        if (repository.findParticipantSessionByIdentity(identity, clock.now())?.meetingId !== current.id) {
          throw domainError('SHARE_NOT_AUTHORIZED');
        }
        return current;
      };
      let current = validate();
      if (current.shareIdentity !== null && current.shareIdentity !== identity) {
        // A closed tab can miss /leave and its webhook. A revoked session alone
        // does not prove that the old LiveKit publisher has disconnected.
        const previous = current;
        let connected: Set<string>;
        try { connected = await media.listParticipantIdentities(current.id); }
        catch { throw domainError('MEDIA_SERVICE_UNAVAILABLE'); }
        current = validate();
        if (current.shareIdentity !== null && (
          current.shareGrantGeneration !== previous.shareGrantGeneration ||
          connected.has(current.shareIdentity) || !connected.has(identity)
        )) throw domainError('SHARE_ALREADY_ACTIVE');
      }
      const refresh = current.shareIdentity === identity;
      if (!refresh) {
        const acquired = repository.trySetShareIdentity(current.id, current.version, identity);
        if (!acquired.ok) throw domainError('SHARE_ALREADY_ACTIVE');
        if (current.shareIdentity !== null) onReplaced?.(current.shareIdentity);
      }

      // A reconnect may have restored microphone-only permissions. Reapply the
      // sources without rotating or rolling back an existing grant.
      try {
        await media.updateParticipantSources(current.id, identity, [...SHARE_PUBLISH_SOURCES]);
      } catch {
        repository.transaction(() => {
          if (!refresh) this.clearMatchingShare(current.slug, identity);
          this.insertAudit(
            'system_error',
            current.id,
            identity,
            '{"operation":"screen_share_grant"}'
          );
        });
        throw domainError('MEDIA_SERVICE_UNAVAILABLE');
      }
      // Departure webhooks commit independently while LiveKit is updating.
      if (this.requireUsableMeeting(slug).shareIdentity !== identity) throw domainError('SHARE_NOT_AUTHORIZED');
      if (!refresh) this.insertAudit('screen_share_granted', current.id, identity);
    });
  }

  async revokeShare(host: ActiveHostSession, slug: string, onShareReleased?: () => void): Promise<void> {
    const meeting = this.authorize(host, slug);
    await this.mutex.runExclusive(meeting.id, async () => {
      const current = this.authorize(host, slug);
      // A revoke queued during handoff belongs to the grant seen at request time.
      const holder = current.shareIdentity;
      if (holder === null || current.shareGrantGeneration !== meeting.shareGrantGeneration) return;
      try {
        await this.dependencies.media.updateParticipantSources(
          current.id,
          holder,
          [...NORMAL_PUBLISH_SOURCES]
        );
      } catch {
        throw domainError('MEDIA_SERVICE_UNAVAILABLE');
      }
      const released = this.dependencies.repository.transaction(() => {
        if (!this.dependencies.repository.clearShareIdentityIfMatches(current.id, holder)) return false;
        this.insertAudit('screen_share_revoked', current.id, holder);
        return true;
      });
      if (released) onShareReleased?.();
    });
  }

  async releaseParticipantShare(slug: string, identity: string): Promise<boolean> {
    const meeting = this.requireUsableMeeting(slug);
    return this.mutex.runExclusive(meeting.id, async () => {
      const current = this.requireUsableMeeting(slug);
      if (current.shareIdentity !== identity || current.shareGrantGeneration !== meeting.shareGrantGeneration) return false;
      // Stopping capture ends this publication, not the host's permission.
      // Only explicit host revoke, leaving/kicking, or meeting end clears it.
      this.insertAudit('screen_share_stopped', current.id, identity);
      return true;
    });
  }

  private authorize(host: ActiveHostSession, slug: string): MeetingRecord {
    const meeting = this.requireUsableMeeting(slug);
    const now = this.dependencies.clock.now();
    if (host.meetingId !== meeting.id || host.revokedAt !== null || host.expiresAt <= now
      || this.dependencies.repository.currentHostSession(meeting.id, now)?.tokenHash !== host.tokenHash) {
      throw new SessionAuthenticationError();
    }
    return meeting;
  }

  private requireUsableMeeting(slug: string): MeetingRecord {
    const meeting = this.dependencies.repository.findBySlug(slug);
    if (!meeting) throw domainError('MEETING_NOT_FOUND');
    if (meeting.status === 'ended' || meeting.status === 'expired') throw domainError('MEETING_EXPIRED');
    return meeting;
  }

  private clearMatchingShare(slug: string, identity: string): void {
    const current = this.dependencies.repository.findBySlug(slug);
    if (!current || current.shareIdentity !== identity) return;
    this.dependencies.repository.clearShareIdentityIfMatches(current.id, identity);
  }

  private insertAudit(
    eventType: string,
    meetingId: string,
    subjectId: string | null,
    metadataJson = '{}',
    occurredAt = this.dependencies.clock.now()
  ): void {
    this.dependencies.repository.insertAuditEvent({
      id: this.dependencies.ids.uuid(),
      eventType,
      meetingId,
      subjectId,
      occurredAt,
      metadataJson
    });
  }
}
