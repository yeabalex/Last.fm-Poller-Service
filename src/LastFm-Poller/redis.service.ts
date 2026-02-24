import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/**
 * Thin wrapper around ioredis that provides a single shared Redis client
 * for the entire module. Connects on module init and gracefully disconnects
 * on module destroy.
 */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(RedisService.name);
    private client!: Redis;

    constructor(private readonly configService: ConfigService) { }

    onModuleInit(): void {
        const uri = this.configService.get<string>('REDIS_URI');
        if (!uri) {
            throw new Error('REDIS_URI is not set in environment variables');
        }

        this.client = new Redis(uri, {
            // Aiven requires TLS – the rediss:// scheme enables it automatically.
            // Retry with back-off on transient errors.
            retryStrategy: (times) => Math.min(times * 200, 5_000),
            lazyConnect: false,
        });

        this.client.on('connect', () =>
            this.logger.log('Connected to Redis (Aiven Valkey)'),
        );
        this.client.on('error', (err) =>
            this.logger.error(`Redis error: ${err.message}`),
        );
    }

    async onModuleDestroy(): Promise<void> {
        await this.client.quit();
        this.logger.log('Redis connection closed');
    }

    /** Expose the raw ioredis client for use in other services. */
    getClient(): Redis {
        return this.client;
    }
}
