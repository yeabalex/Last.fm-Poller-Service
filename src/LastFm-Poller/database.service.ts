import { Injectable, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool, QueryResult } from 'pg';

/**
 * Service that manages the Postgres connection pool.
 * Uses SSL with rejectUnauthorized: false for Aiven cloud compatibility.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
    private readonly pool: Pool;
    private readonly logger = new Logger(DatabaseService.name);

    constructor(private readonly configService: ConfigService) {
        const databaseUrl = this.configService.get<string>('DATABASE_URL');

        if (!databaseUrl) {
            throw new Error('DATABASE_URL environment variable is not set');
        }

        this.pool = new Pool({
            connectionString: databaseUrl,
            ssl: {
                rejectUnauthorized: false,
            },
        });

        this.pool.on('error', (err) => {
            this.logger.error('Unexpected database pool error', err.message);
        });

        this.logger.log('Database connection pool initialized');
    }

    /**
     * Executes a parameterized SQL query.
     */
    async query(text: string, params?: any[]): Promise<QueryResult> {
        return this.pool.query(text, params);
    }

    /**
     * Gracefully shuts down the connection pool on module destroy.
     */
    async onModuleDestroy(): Promise<void> {
        await this.pool.end();
        this.logger.log('Database connection pool closed');
    }
}
