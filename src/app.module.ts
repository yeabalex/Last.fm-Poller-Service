import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LastFmPollerModule } from './LastFm-Poller/lastfm-poller.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    LastFmPollerModule,
  ],
})
export class AppModule { }
