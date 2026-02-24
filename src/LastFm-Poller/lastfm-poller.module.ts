import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { DatabaseService } from './database.service';
import { LastFmAuthService } from './lastfm-auth.service';
import { LastFmApiService } from './lastfm-api.service';
import { LastFmPollerGateway } from './lastfm-poller.gateway';
import { RedisService } from './redis.service';
import { TrackPresenceService } from './track-presence.service';

@Module({
    imports: [HttpModule],
    providers: [
        DatabaseService,
        LastFmAuthService,
        LastFmApiService,
        RedisService,
        TrackPresenceService,
        LastFmPollerGateway,
    ],
    exports: [DatabaseService, RedisService, TrackPresenceService],
})
export class LastFmPollerModule { }
