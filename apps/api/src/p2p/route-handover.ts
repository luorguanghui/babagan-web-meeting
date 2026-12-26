import {
  allowsDirectRouteTrickle, directRouteFamily, directRouteSdp, P2P_NATIVE_ONLY_HANDOVER_ATTRIBUTE,
  P2P_QUALITY_HANDOVER_ATTRIBUTE, stripHandoverIceCandidates, type P2pHandover, type P2pHandoverRoute
} from '@meeting/contracts';

const sessionDescription = (sdp: string): string => sdp.split(/\r?\nm=/, 1)[0];
const capability = /^a=x-babagan-handover:1\r?$/m;
const sessionAttribute = (sdp: string, prefix: string): string | undefined => {
  const lines = sessionDescription(sdp).split(/\r?\n/).filter(line => line.startsWith(prefix));
  return lines.length > 1 ? '' : lines[0]?.slice(prefix.length);
};
export const handoverParent = (sdp: string): string | undefined => sessionAttribute(sdp, 'a=x-babagan-handover-from:');
export const handoverAttempt = (sdp: string): string | undefined => sessionAttribute(sdp, 'a=x-babagan-handover-attempt:');
export const turnDescription = (sdp: string): boolean => /^a=x-babagan-ice-route:turn\r?$/m.test(sdp);
const routeAttribute = 'a=x-babagan-ice-route:';
const routeLines = (sdp: string) => sdp.split(/\r?\n/).filter(line => line.startsWith(routeAttribute));
const nativeOnlyDescription = (sdp: string) => sdp.split(/\r?\n/).includes(P2P_NATIVE_ONLY_HANDOVER_ATTRIBUTE);

interface Route {
  generation: string;
  answered: boolean;
  capable: boolean;
  qualityCapable: boolean;
  ipv6Punch?: boolean;
  qualityRoute?: P2pHandoverRoute;
  nativeOnly?: true;
}

/** Tracks the displayed generation and at most one independently negotiated route. */
export class RouteHandover {
  private active?: Route;
  private alternate?: Route;
  private requested?: Extract<P2pHandover, { action: 'prepare' }>;
  private supplementalGeneration?: string;
  private readonly seen = new Set<string>();
  private readonly qualityAttempts = new Set<string>();

  constructor(private readonly qualitySupported = false) {}

  baseOffer(generation: string | undefined, sdp: string): boolean {
    if (generation && this.seen.has(generation)) return false;
    this.reset();
    if (generation) {
      this.seen.add(generation);
      const session = sessionDescription(sdp);
      this.active = { generation, answered: false, capable: capability.test(session),
        qualityCapable: session.split(/\r?\n/).includes(P2P_QUALITY_HANDOVER_ATTRIBUTE) };
    }
    return true;
  }

  offer(generation: string | undefined, parent: string, sdp: string, punch: boolean): boolean {
    if (!generation || this.seen.has(generation)) return false;
    this.seen.add(generation);
    const request = this.requested;
    if (this.active?.generation !== parent || !request || request.attemptId !== handoverAttempt(sdp) || this.alternate) return false;
    const routes = routeLines(sdp);
    const routeName = routeAttribute + request.route;
    const routeMatches = routes.length === 1 && routes[0] === routeName
      && sessionDescription(sdp).split(/\r?\n/).includes(routeName);
    const legacyIpv4 = !request.qualityProbe && request.route === 'ipv4-direct' && routes.length === 0;
    if ((!routeMatches && !legacyIpv4) || nativeOnlyDescription(sdp) !== !!request.nativeOnly) return false;
    const ipv6Punch = request.route === 'ipv6-direct' && punch && sessionAttribute(sdp, 'a=x-babagan-ipv6-punch:') === '1';
    if (request.qualityProbe && !this.validProbeSdp(request.route, request.nativeOnly, sdp, punch, ipv6Punch)) return false;
    this.alternate = {
      generation, answered: false, capable: true, ipv6Punch,
      qualityCapable: sessionDescription(sdp).split(/\r?\n/).includes(P2P_QUALITY_HANDOVER_ATTRIBUTE),
      qualityRoute: request.qualityProbe ? request.route : undefined, nativeOnly: request.nativeOnly
    };
    this.supplementalGeneration = generation;
    this.requested = undefined;
    return true;
  }

  canSuggestDirectProbe(generation: string): boolean {
    return this.active?.generation === generation && this.active.answered && this.active.capable;
  }

  canRelay(generation?: string): boolean {
    return generation === undefined || !this.seen.has(generation) || this.route(generation) !== undefined;
  }

  answer(generation: string | undefined, sdp: string, punch: boolean): boolean {
    const route = this.route(generation);
    if (route?.answered) return false;
    if (route?.qualityRoute && (turnDescription(sdp) || !this.validProbeSdp(route.qualityRoute, route.nativeOnly, sdp, punch, route.ipv6Punch))) {
      return false;
    }
    if (route) route.answered = true;
    return this.canRelay(generation);
  }

  allowsIce(generation: string | undefined, candidate: string | null): boolean {
    if (!this.canRelay(generation)) return false;
    const route = this.route(generation);
    return !route?.nativeOnly && allowsDirectRouteTrickle(candidate, route?.qualityRoute);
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
      if ((message.nativeOnly && (!message.qualityProbe || message.route !== 'ipv4-direct'))
        || (message.route === 'ipv6-direct' && !message.qualityProbe)) return false;
      if (message.qualityProbe) {
        if (!this.qualitySupported || !this.active.qualityCapable || !this.active.answered
          || !message.attemptId || this.qualityAttempts.has(message.attemptId) || !directRouteFamily(message.route)) return false;
        this.qualityAttempts.add(message.attemptId);
      }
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

  isIPv6Punch(generation?: string): boolean {
    return this.route(generation)?.ipv6Punch === true;
  }

  private validProbeSdp(route: P2pHandoverRoute, nativeOnly: boolean | undefined, sdp: string, punch: boolean,
    ipv6Punch = false): boolean {
    if (route === 'ipv6-direct' && punch && !ipv6Punch) return false;
    return nativeOnly ? punch && stripHandoverIceCandidates(sdp) === sdp : directRouteSdp(sdp, route) === sdp;
  }

  private route(generation?: string): Route | undefined {
    if (this.active?.generation === generation) return this.active;
    if (this.alternate?.generation === generation) return this.alternate;
    return undefined;
  }
}
