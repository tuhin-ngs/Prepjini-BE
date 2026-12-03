import fs from 'fs';
import path from 'path';
import winston from 'winston';
import { pipelineLogEnabled } from './env';

/**
 * Logger for the human-readable worker pipeline trace (src/modules/generation/pipelineLog.ts).
 * Separate from the app logger: messages are printed as is (no JSON, no timestamp prefix; the
 * trace writes its own timestamps), to the console (coloured) and logs/pipeline.log (plain).
 * Silent unless GEN_PIPELINE_LOG is on (default: development only, never in test).
 */

const ANSI = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  dim: '\x1b[2m',
};

/** Colour a whole line by what it contains (console only). */
const colourLine = (line: string) => {
  const t = line.trimStart();
  if (t.startsWith('═') || t.startsWith('─') || t.startsWith('║')) return `${ANSI.cyan}${line}${ANSI.reset}`;
  if (/\bERROR\b|✗ FAILED/.test(line)) return `${ANSI.red}${line}${ANSI.reset}`;
  if (line.includes('✗') || line.includes('⚑') || line.includes('⏸') || line.includes('⏹'))
    return `${ANSI.yellow}${line}${ANSI.reset}`;
  if (line.includes('✓')) return `${ANSI.green}${line}${ANSI.reset}`;
  if (line.includes('… waiting')) return `${ANSI.dim}${line}${ANSI.reset}`;
  return line;
};

const raw = winston.format.printf(({ message }) => String(message));
const coloured = winston.format.printf(({ message }) =>
  String(message).split('\n').map(colourLine).join('\n'),
);

const transports: winston.transport[] = [new winston.transports.Console({ format: coloured })];
if (pipelineLogEnabled) {
  const logDir = path.resolve(process.cwd(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  transports.push(new winston.transports.File({ filename: path.join(logDir, 'pipeline.log'), format: raw }));
}

/** Raw-text pipeline logger. Use through createPipelineTrace(), not directly. */
export const pipelineLogger = winston.createLogger({
  level: 'info',
  silent: !pipelineLogEnabled,
  transports,
});
