import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from './database.service';

export interface TokenValidationResult {
    username: string;
}

export interface SessionResult {
    sessionKey: string;
}

/**
 * Handles WebSocket token validation and Last.fm session lookups.
 */
@Injectable()
export class LastFmAuthService {
    private readonly logger = new Logger(LastFmAuthService.name);

    constructor(private readonly db: DatabaseService) { }

    /**
     * Validates a one-time WebSocket token.
     *
     * - Checks the ws_tokens table for a valid, non-expired token.
     * - If valid, deletes the token (one-time use) and returns the username.
     * - Returns null if the token is invalid or expired.
     */
    async validateToken(token: string): Promise<TokenValidationResult | null> {
        const result = await this.db.query(
            `SELECT username FROM ws_tokens WHERE token = $1 AND expires_at > NOW()`,
            [token],
        );

        if (result.rows.length === 0) {
            return null;
        }

        const { username } = result.rows[0];

        // Delete the token — it's one-time use
        await this.db.query(`DELETE FROM ws_tokens WHERE token = $1`, [token]);

        this.logger.log(`Token validated and consumed for user: ${username}`);
        return { username };
    }

    /**
     * Retrieves the Last.fm session key for a given username.
     * Returns null if no session is found.
     */
    async getSessionKey(username: string): Promise<SessionResult | null> {
        const result = await this.db.query(
            `SELECT session_key FROM sessions WHERE username = $1`,
            [username],
        );

        if (result.rows.length === 0) {
            return null;
        }

        return { sessionKey: result.rows[0].session_key };
    }
}
