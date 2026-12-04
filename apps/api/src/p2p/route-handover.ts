import type { P2pHandover } from '@meeting/contracts';

const sessionDescription = (sdp: string): string => sdp.split(/\r?\nm=/, 1)[0];
const capability = /^a=x-babagan-handover:1\r?$/m;
export const handoverParent = (sdp: string): string | undefined =>
  /^a=x-babagan-handover-from:([^\r\n]*)\r?$/m.exec(sessionDescription(sdp))?.[1];
export const handoverAttempt = (sdp: string): string | undefined =>
  /^a=x-babagan-handover-attempt:([^\r\n]*)\r?$/m.exec(sessionDescription(sdp))?.[1];
export const turnDescription = (sdp: string): boolean => /^a=x-babagan-ice-route:turn\r?$/m.test(sdp);

interface Route {
  generation: string;
  answered: boolean;
  capable: boolean;
}

/** Tracks the displayed generation and at most one independently negotiated route. */
export class RouteHandover {
  private active?: Route;
  private alternate?: Route;
  private requested?: Extract<P2pHandover, { action: 'prepare' }>;
  private supplementalGeneration?: string;
  private readonly seen = new Set<string>();

  baseOffer(generation: string | undefined, sdp: string): boolean {
    if (generation && this.seen.has(generation)) return false;
    this.reset();
    if (generation) this.seen.add(generation);
    if (generation) this.active = { generation, answered: false, capable: capability.test(sessionDescription(sdp)) };
    return true;
  }

  offer(generation: string | undefined, parent: string, turn: boolean, attemptId?: string): boolean {
    if (!generation || this.seen.has(generation) || this.active?.generation !== parent || !this.requested
      || (this.requested.route === 'turn') !== turn || this.requested.attemptId !== attemptId || this.alternate) return false;
    this.seen.add(generation);
    this.alternate = { generation, answered: false, capable: true };
    this.supplementalGeneration = generation;
    this.requested = undefined;
    return true;
  }

  canRelay(generation?: string): boolean {
    return generation === undefined || !this.seen.has(generation) || this.route(generation) !== undefined;
  }

  answer(generation?: string): boolean {
    const route = this.route(generation);
    if (route?.answered) return false;
    if (route) route.answered = true;
    return this.canRelay(generation);
  }

  isSupplemental(generation?: string): boolean {
    // The initially signaled route remains the coordinator's base lane until final selection.
    return generation !== undefined && this.supplementalGeneration === generation;
  }

  reset(): void {
    this.active = undefined;
    this.alternate = undefined;
    this.supplementalGeneration = undefined;
    this.requested = undefined;
  }

  control(message: P2pHandover): boolean {
    if (message.action === 'prepare') {
      if (this.active?.generation !== message.generation || !this.active.capable || this.alternate || this.requested) return false;
      this.requested = message;
      return true;
    }
    const chosen = this.route(message.generation);
    if (!chosen?.capable || (chosen !== this.active && !chosen.answered)) return false;
    if (chosen === this.alternate) this.alternate = this.active;
    this.active = chosen;
    if (!message.keepProbing) {
      this.alternate = undefined;
      this.supplementalGeneration = undefined;
    }
    this.requested = undefined;
    return true;
  }

  private route(generation?: string): Route | undefined {
    if (this.active?.generation === generation) return this.active;
    if (this.alternate?.generation === generation) return this.alternate;
    return undefined;
  }
}
