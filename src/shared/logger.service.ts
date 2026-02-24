import * as fs from 'fs';
import * as path from 'path';

export class LoggerService {
    private readonly logDir = path.join(process.cwd(), 'logs');
    private readonly logFile = path.join(this.logDir, 'error-logs.json');

    constructor() {
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }

        if (!fs.existsSync(this.logFile)) {
            fs.writeFileSync(this.logFile, JSON.stringify([]));
        }
    }

    logError(error: any, context?: string) {
        const logEntry = {
            timestamp: new Date().toISOString(),
            context: context || 'Application',
            message: error.message || 'Unknown error',
            stack: error.stack,
            response: error.response?.data,
            status: error.response?.status
        };

        try {
            const existingLogs = JSON.parse(fs.readFileSync(this.logFile, 'utf8'));
            existingLogs.push(logEntry);
            fs.writeFileSync(this.logFile, JSON.stringify(existingLogs, null, 2));
        } catch (e) {
            console.error('Failed to write to log file:', e);
        }
    }
}
