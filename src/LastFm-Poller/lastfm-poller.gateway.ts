import {
    WebSocketGateway,
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnGatewayInit,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server } from 'ws';
import { IncomingMessage } from 'http';
import { URL } from 'url';
import { LastFmAuthService } from './lastfm-auth.service';
import { LastFmApiService } from './lastfm-api.service';
import { TrackPresenceService } from './track-presence.service';

/** Custom close codes for authentication failures */
const CLOSE_INVALID_TOKEN = 4001;
const CLOSE_NO_SESSION = 4002;

/**
 * Per-client state tracked for the "not-playing confirmation" + Redis cleanup logic.
 *
 * notPlayingRetries  – how many consecutive "not playing" responses we have
 *                      seen so far without emitting (max = MAX_NOT_PLAYING_RETRIES).
 * cooldownTimer      – a timer set when playback resumes; while it's running
 *                      the retry counter resets only after 60 s of continuous
 *                      playback, which prevents rapid play/pause from flooding
 *                      the downstream with state changes.
 * userKey            – "username_country" composite used as the Redis member key.
 */
interface ClientState {
    notPlayingRetries: number;
    cooldownTimer: NodeJS.Timeout | null;
    userKey: string;
}

/**
 * How many extra "not playing" polls we make before accepting the state.
 * 2 retries → 3 total checks (initial + 2 × 30 s = up to 60 s delay).
 */
const MAX_NOT_PLAYING_RETRIES = 2;

/** Cooldown after playback resumes before the retry counter is considered "clean". */
const PLAYING_COOLDOWN_MS = 60_000;

/**
 * WebSocket gateway that handles real-time Last.fm "now playing" data.
 *
 * Connection query params expected:
 *   ?token=<oneTimeToken>&username=<lastFmUsername>&country=<countryName>
 *
 * "Not playing" confirmation flow
 * ────────────────────────────────
 * 1. First time Last.fm says "not playing" → start a retry counter.
 * 2. Re-poll after 30 s (up to MAX_NOT_PLAYING_RETRIES times) before emitting
 *    { isPlaying: false, track: null } to the client.
 * 3. If Last.fm says "playing" during a retry → emit immediately, reset counter,
 *    and start a 60-second cooldown.
 *
 * Redis presence updates
 * ────────────────────────────────
 * - isPlaying: true  → TrackPresenceService.setPlaying(userKey, track)
 * - isPlaying: false (confirmed) → TrackPresenceService.setNotPlaying(userKey)
 * - on disconnect → TrackPresenceService.setNotPlaying(userKey)
 */
@WebSocketGateway(8080, {
    transports: ['websocket'],
})
export class LastFmPollerGateway
    implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
    private readonly logger = new Logger(LastFmPollerGateway.name);

    /** Main polling interval handle per client */
    private readonly clientIntervals = new Map<any, NodeJS.Timeout>();

    /** Per-client debounce / retry state */
    private readonly clientState = new Map<any, ClientState>();

    private readonly pollIntervalMs = 60_000;

    constructor(
        private readonly authService: LastFmAuthService,
        private readonly lastFmApiService: LastFmApiService,
        private readonly trackPresenceService: TrackPresenceService,
    ) { }

    // ─────────────────────────────────────────────────────────────────────────
    //  Lifecycle hooks
    // ─────────────────────────────────────────────────────────────────────────

    afterInit(_server: Server): void {
        this.logger.log('Last.fm WebSocket gateway initialized on port 8080');
    }

    async handleConnection(client: any, ...args: any[]): Promise<void> {
        const req: IncomingMessage = args[0];
        const clientIp = req?.socket?.remoteAddress || 'unknown';

        try {
            // --- Step 1: Parse all query params ---
            const params = this.extractQueryParams(req);
            const token = params.get('token');
            const username = params.get('username');
            const country = params.get('country');

            if (!token) {
                this.logger.warn(`[${clientIp}] Rejected: no token`);
                client.close(CLOSE_INVALID_TOKEN, 'Missing token');
                return;
            }

            if (!username || !country) {
                this.logger.warn(
                    `[${clientIp}] Rejected: missing username or country query params`,
                );
                client.close(CLOSE_INVALID_TOKEN, 'Missing username or country');
                return;
            }

            // --- Step 2: Validate one-time token ---
            const tokenResult = await this.authService.validateToken(token);
            if (!tokenResult) {
                this.logger.warn(`[${clientIp}] Rejected: invalid/expired token`);
                client.close(CLOSE_INVALID_TOKEN, 'Invalid or expired token');
                return;
            }

            // --- Step 3: Look up Last.fm session ---
            const session = await this.authService.getSessionKey(
                tokenResult.username,
            );
            if (!session) {
                this.logger.warn(
                    `[${tokenResult.username}] Rejected: no Last.fm session`,
                );
                client.close(CLOSE_NO_SESSION, 'No Last.fm session');
                return;
            }

            // Composite key used as the Redis set member: "alice_Ethiopia"
            const userKey = `${username}_${country}`;

            this.logger.log(`Client authenticated: ${userKey} (${clientIp})`);

            // --- Step 4: Initialise per-client state ---
            this.clientState.set(client, {
                notPlayingRetries: 0,
                cooldownTimer: null,
                userKey,
            });

            // --- Step 5: Start polling ---
            this.startPolling(client, tokenResult.username, session.sessionKey);
        } catch (err: any) {
            this.logger.error(`Unhandled error from ${clientIp}: ${err.message}`);
            client.close(CLOSE_INVALID_TOKEN, 'Internal error');
        }
    }

    async handleDisconnect(client: any): Promise<void> {
        const state = this.clientState.get(client);

        // Stop the polling interval
        this.stopPolling(client);

        // Clean up cooldown timer
        if (state?.cooldownTimer) {
            clearTimeout(state.cooldownTimer);
        }

        // Remove the user from Redis presence
        if (state?.userKey) {
            await this.trackPresenceService.setNotPlaying(state.userKey);
            this.logger.log(`[${state.userKey}] Removed from Redis on disconnect`);
        }

        this.clientState.delete(client);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  Private helpers
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Parses all query parameters from the WebSocket upgrade request URL.
     */
    private extractQueryParams(req: IncomingMessage): URLSearchParams {
        try {
            const url = new URL(
                req.url || '',
                `http://${req.headers.host || 'localhost'}`,
            );
            return url.searchParams;
        } catch {
            return new URLSearchParams();
        }
    }

    /**
     * Starts periodic polling of the Last.fm API for a connected client.
     * Sends an initial poll immediately, then every `pollIntervalMs`.
     */
    private startPolling(
        client: any,
        username: string,
        sessionKey: string,
    ): void {
        // Immediate first poll
        this.pollAndSend(client, username, sessionKey);

        const intervalId = setInterval(() => {
            if (client.readyState !== 1 /* WebSocket.OPEN */) {
                this.stopPolling(client);
                return;
            }
            this.pollAndSend(client, username, sessionKey);
        }, this.pollIntervalMs);

        this.clientIntervals.set(client, intervalId);
    }

    /**
     * Stops the main polling interval for a given client.
     */
    private stopPolling(client: any): void {
        const intervalId = this.clientIntervals.get(client);
        if (intervalId) {
            clearInterval(intervalId);
            this.clientIntervals.delete(client);
        }
    }

    /**
     * Core polling function with "not playing" confirmation logic + Redis updates.
     *
     * isPlaying = true
     *   → reset retry counter
     *   → (re)start 60-second cooldown timer
     *   → call TrackPresenceService.setPlaying → updates Redis Sets/Hash/String
     *   → emit { isPlaying: true, track, listenerCount } to client
     *
     * isPlaying = false
     *   → if retries < MAX: increment, do NOT emit (next 30 s poll is the retry)
     *   → if retries >= MAX: confirmed → call TrackPresenceService.setNotPlaying
     *                                  → emit { isPlaying: false, track: null }
     */
    private async pollAndSend(
        client: any,
        username: string,
        sessionKey: string,
    ): Promise<void> {
        try {
            const result = await this.lastFmApiService.fetchNowPlaying(
                username,
                sessionKey,
            );
            const state = this.clientState.get(client);

            // Client may have been removed before this async call resolved
            if (!state) return;

            if (result.isPlaying && result.track) {
                // ── Playback is active ───────────────────────────────────────

                // Reset retry counter
                state.notPlayingRetries = 0;

                // (Re)start 60-second cooldown
                if (state.cooldownTimer) clearTimeout(state.cooldownTimer);
                state.cooldownTimer = setTimeout(() => {
                    const s = this.clientState.get(client);
                    if (s) {
                        s.notPlayingRetries = 0;
                        s.cooldownTimer = null;
                        this.logger.debug(`[${s.userKey}] 60-second cooldown elapsed`);
                    }
                }, PLAYING_COOLDOWN_MS);

                // Update Redis presence and get live listener count
                const presence = await this.trackPresenceService.setPlaying(
                    state.userKey,
                    result.track,
                );

                this.sendMessage(client, {
                    isPlaying: true,
                    track: result.track,
                    listenerCount: presence.listenerCount,
                    trackId: presence.trackId,
                });

                this.logger.debug(
                    `[${state.userKey}] Playing: "${result.track.name}" — ${presence.listenerCount} total listener(s)`,
                );
            } else {
                // ── Not playing ──────────────────────────────────────────────

                if (state.notPlayingRetries < MAX_NOT_PLAYING_RETRIES) {
                    state.notPlayingRetries++;
                    this.logger.debug(
                        `[${state.userKey}] Not playing — retry ${state.notPlayingRetries}/${MAX_NOT_PLAYING_RETRIES}`,
                    );
                    // Don't emit yet; wait for the next scheduled poll
                } else {
                    // Confirmed not playing — update Redis and emit
                    this.logger.debug(
                        `[${state.userKey}] Not playing confirmed — emitting and updating Redis`,
                    );
                    state.notPlayingRetries = 0;

                    if (state.cooldownTimer) {
                        clearTimeout(state.cooldownTimer);
                        state.cooldownTimer = null;
                    }

                    await this.trackPresenceService.setNotPlaying(state.userKey);

                    this.sendMessage(client, {
                        isPlaying: false,
                        track: null,
                        listenerCount: 0,
                        trackId: null,
                    });
                }
            }
        } catch (err: any) {
            this.logger.error(`Poll error for "${username}": ${err.message}`);
        }
    }

    /**
     * Sends a `now_playing` WebSocket message if the socket is still open.
     */
    private sendMessage(
        client: any,
        data: {
            isPlaying: boolean;
            track: any;
            listenerCount: number;
            trackId: string | null;
        },
    ): void {
        if (client.readyState === 1 /* WebSocket.OPEN */) {
            client.send(JSON.stringify({ type: 'now_playing', data }));
        }
    }
}
