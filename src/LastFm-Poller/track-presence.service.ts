import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from './redis.service';
import { TrackInfo } from './lastfm-api.service';

/**
 * TTL (seconds) on the user→track pointer key.
 *
 * Set to 90 s — slightly longer than the 30-second poll interval plus the
 * two confirmation retries (up to 60 s extra), so the key always expires
 * naturally if the WebSocket session dies unexpectedly.
 */
const USER_TRACK_TTL_SECONDS = 60;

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

        // Add user to the new track's listener set.
        await redis.sadd(this.listenersKey(trackId), userKey);

        // Refresh / set the user→track pointer with TTL.
        await redis.set(userPointerKey, trackId, 'EX', USER_TRACK_TTL_SECONDS);

        // Persist track metadata (idempotent – safe to run every poll).
        await redis.hset(this.metaKey(trackId), {
            name: track.name,
            artist: track.artist,
            album: track.album,
            image: track.image,
            url: track.url,
        });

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
}
