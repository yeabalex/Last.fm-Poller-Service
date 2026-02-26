import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from './redis.service';
import { TrackInfo } from './lastfm-api.service';

/**
 * TTL (seconds) applied to ALL track-related Redis keys
 * (user pointer, listeners SET, meta HASH).
 *
 * Set to 180 s — covers the 60-second poll interval × the two confirmation
 * retries (up to 120 s) with a comfortable buffer, so keys always expire
 * naturally if the service is force-killed while a track is in flight.
 * Every successful poll refreshes the TTL, keeping active sessions alive.
 */
const TRACK_TTL_SECONDS = 180;

export interface TrackPresence {
    trackId: string;
    listenerCount: number;
}

/**
 * Manages the Redis data structures that track which users are listening
 * to which tracks in real time.
 *
 * Data layout
 * ───────────
 *   track:{trackId}:listeners   Redis SET    – member = "username_country"
 *   track:{trackId}:meta        Redis HASH   – name, artist, album, image, url
 *   user:{userKey}:track        Redis STRING – trackId  (TTL = 90 s)
 *
 * trackId  = md5( lowercase("artist::trackName") )
 * userKey  = "username_country"  (e.g. "alice_Ethiopia")
 */
@Injectable()
export class TrackPresenceService {
    private readonly logger = new Logger(TrackPresenceService.name);

    constructor(private readonly redisService: RedisService) { }

    // ─────────────────────────────────────────────────────────────────────────
    //  Public API
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Records that `userKey` is now playing `track`.
     * Handles moving the user from their previous track if they switched.
     *
     * @returns The trackId and updated listener count.
     */
    async setPlaying(userKey: string, track: TrackInfo): Promise<TrackPresence> {
        const redis = this.redisService.getClient();
        const trackId = this.buildTrackId(track.artist, track.name);

        const userPointerKey = this.userPointerKey(userKey);
        const prevTrackId = await redis.get(userPointerKey);

        // If the user switched tracks, clean up the old set membership.
        if (prevTrackId && prevTrackId !== trackId) {
            await redis.srem(this.listenersKey(prevTrackId), userKey);
            this.logger.debug(
                `[${userKey}] Removed from previous track set (${prevTrackId})`,
            );
        }

        // Store track in their personal history if it's a new play
        if (prevTrackId !== trackId) {
            const historyKey = this.userHistoryKey(userKey);
            const trackJson = JSON.stringify(track);
            // Remove the track if it already exists in the history (so we can move it to the front)
            await redis.lrem(historyKey, 0, trackJson);
            // Add to the front of the list
            await redis.lpush(historyKey, trackJson);
            // Keep exactly 10, removing the oldest if we go above 10
            await redis.ltrim(historyKey, 0, 9);
        }

        // Add user to the new track's listener set.
        await redis.sadd(this.listenersKey(trackId), userKey);

        // Refresh / set the user→track pointer with TTL.
        await redis.set(userPointerKey, trackId, 'EX', TRACK_TTL_SECONDS);

        // Persist track metadata (idempotent – safe to run every poll).
        await redis.hset(this.metaKey(trackId), {
            name: track.name,
            artist: track.artist,
            album: track.album,
            image: track.image,
            url: track.url,
        });

        // Refresh TTL on the shared SET and HASH so they also expire if the
        // service is killed mid-session. Active polls keep renewing the TTL.
        await redis.expire(this.listenersKey(trackId), TRACK_TTL_SECONDS);
        await redis.expire(this.metaKey(trackId), TRACK_TTL_SECONDS);

        const listenerCount = await redis.scard(this.listenersKey(trackId));

        this.logger.debug(
            `[${userKey}] Playing "${track.name}" (${trackId}) — ${listenerCount} listener(s)`,
        );

        return { trackId, listenerCount };
    }

    /**
     * Records that `userKey` has stopped playing.
     * Removes them from their current track's listener set and deletes the pointer.
     */
    async setNotPlaying(userKey: string): Promise<void> {
        const redis = this.redisService.getClient();
        const userPointerKey = this.userPointerKey(userKey);
        const trackId = await redis.get(userPointerKey);

        if (trackId) {
            await redis.srem(this.listenersKey(trackId), userKey);
            this.logger.debug(
                `[${userKey}] Removed from track set (${trackId})`,
            );

            // If nobody is listening any more, clean up the track keys immediately
            // rather than waiting for the TTL to expire.
            const remaining = await redis.scard(this.listenersKey(trackId));
            if (remaining === 0) {
                await redis.del(
                    this.listenersKey(trackId),
                    this.metaKey(trackId),
                );
                this.logger.debug(
                    `[${userKey}] Last listener left — deleted track keys for ${trackId}`,
                );
            }
        }

        await redis.del(userPointerKey);
    }

    /**
     * Returns the current listener count for a track.
     */
    async getListenerCount(trackId: string): Promise<number> {
        return this.redisService.getClient().scard(this.listenersKey(trackId));
    }

    /**
     * Returns all userKeys currently listening to a track.
     */
    async getListeners(trackId: string): Promise<string[]> {
        return this.redisService.getClient().smembers(this.listenersKey(trackId));
    }

    /**
     * Returns the user's latest played tracks history (FIFO, up to 10 items).
     */
    async getHistory(userKey: string): Promise<TrackInfo[]> {
        const history = await this.redisService.getClient().lrange(this.userHistoryKey(userKey), 0, -1);
        return history.map(item => JSON.parse(item));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  Key helpers
    // ─────────────────────────────────────────────────────────────────────────

    /**
     * Deterministic track ID: md5 of "artist::trackname" (lowercase).
     * Two users playing the same song always produce the same key.
     */
    buildTrackId(artist: string, trackName: string): string {
        const raw = `${artist.toLowerCase()}::${trackName.toLowerCase()}`;
        return createHash('md5').update(raw, 'utf8').digest('hex');
    }

    private listenersKey(trackId: string): string {
        return `track:${trackId}:listeners`;
    }

    private metaKey(trackId: string): string {
        return `track:${trackId}:meta`;
    }

    private userPointerKey(userKey: string): string {
        return `user:${userKey}:track`;
    }

    private userHistoryKey(userKey: string): string {
        return `user:${userKey}:history`;
    }
}
