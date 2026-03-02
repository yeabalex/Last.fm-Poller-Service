import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { createHash } from 'crypto';

export interface TrackInfo {
    name: string;
    artist: string;
    album: string;
    image: string;
    url: string;
}

export interface NowPlayingResult {
    isPlaying: boolean;
    track: TrackInfo | null;
}

/**
 * Service that fetches "now playing" data from the Last.fm API.
 * All requests are authenticated using sk + api_key + api_sig.
 */
@Injectable()
export class LastFmApiService {
    private readonly logger = new Logger(LastFmApiService.name);
    private readonly apiKey: string;
    private readonly apiSecret: string;

    constructor(
        private readonly httpService: HttpService,
        private readonly configService: ConfigService,
    ) {
        this.apiKey = this.configService.get<string>('LAST_FM_API_KEY') || '';
        this.apiSecret = this.configService.get<string>('LAST_FM_SECRET') || '';

        if (!this.apiKey) {
            this.logger.warn('LAST_FM_API_KEY is not set — API calls will fail');
        }
        if (!this.apiSecret) {
            this.logger.warn(
                'LAST_FM_SECRET is not set — API signature generation will fail',
            );
        }
    }

    /**
     * Generates the api_sig for Last.fm authenticated requests.
     *
     * Per Last.fm docs (Section 6):
     * 1. Order all params alphabetically by key (excluding `format`)
     * 2. Concatenate them: key1value1key2value2...
     * 3. Append the shared secret
     * 4. MD5 hash the result
     */
    private generateApiSignature(params: Record<string, string>): string {
        // Exclude 'format' from signature calculation
        const filteredParams = Object.entries(params)
            .filter(([key]) => key !== 'format')
            .sort(([a], [b]) => a.localeCompare(b));

        let sigString = '';
        for (const [key, value] of filteredParams) {
            sigString += `${key}${value}`;
        }
        sigString += this.apiSecret;

        return createHash('md5').update(sigString, 'utf8').digest('hex');
    }

    /**
     * Fetches the user's most recent track from Last.fm and checks
     * whether it is currently playing.
     *
     * @param username - The Last.fm username
     * @param sessionKey - The Last.fm session key (sk) for authenticated requests
     */
    async fetchNowPlaying(
        username: string,
        sessionKey: string,
    ): Promise<NowPlayingResult> {
        const params: Record<string, string> = {
            method: 'user.getRecentTracks',
            user: username,
            api_key: this.apiKey,
            sk: sessionKey,
            limit: '1',
            format: 'json',
        };

        // Generate the api_sig and add it to params
        const apiSig = this.generateApiSignature(params);
        params['api_sig'] = apiSig;

        // Build query string
        const queryString = Object.entries(params)
            .map(
                ([key, value]) =>
                    `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
            )
            .join('&');

        const url = `http://ws.audioscrobbler.com/2.0/?${queryString}`;

        try {
            const response = await firstValueFrom(this.httpService.get(url));

            const tracks = response.data?.recenttracks?.track;

            if (!tracks || !Array.isArray(tracks) || tracks.length === 0) {
                return { isPlaying: false, track: null };
            }

            const topTrack = tracks[0];
            const isNowPlaying = topTrack['@attr']?.nowplaying === 'true';

            if (!isNowPlaying) {
                return { isPlaying: false, track: null };
            }

            // Extract the largest available image (last in the array)
            const images: Array<{ '#text': string; size: string }> =
                topTrack.image || [];
            const largestImage =
                images.length > 0 ? images[images.length - 1]['#text'] : '';

            const track: TrackInfo = {
                name: topTrack.name || 'Unknown',
                artist: topTrack.artist?.['#text'] || topTrack.artist || 'Unknown',
                album: topTrack.album?.['#text'] || topTrack.album || 'Unknown',
                image: largestImage,
                url: topTrack.url || '',
            };

            return { isPlaying: true, track };
        } catch (err: any) {
            this.logger.error(
                `Failed to fetch now playing for "${username}": ${err.message}`,
            );
            return { isPlaying: false, track: null };
        }
    }
}
