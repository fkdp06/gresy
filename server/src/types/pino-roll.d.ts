// Ambient types for pino-roll (ships no .d.ts). The runtime module is CJS
// exporting a single async factory (module.exports = async function), so the
// default import IS the factory.
declare module "pino-roll" {
  import type { DestinationStream } from "pino";

  export interface PinoRollOptions {
    /** Absolute or relative path to the log file base name. */
    file: string;
    /** Max size per file; string forms 'k'/'m'/'g'/'b' — numeric values are MB. */
    size?: string | number;
    /** Time-based rotation: 'daily'/'hourly' or milliseconds. */
    frequency?: string | number;
    /** File extension appended after the roll number. */
    extension?: string;
    /** Rotation pruning: number of rolled files kept (besides the active one). */
    limit?: { count: number };
    /** Create a symlink to the active file. */
    symlink?: boolean;
    /** date-fns format appended to the file name (with frequency). */
    dateFormat?: string;
    /** Remaining options are passed through to sonic-boom (sync, mode, ...). */
    [key: string]: unknown;
  }

  export interface PinoRollStream extends DestinationStream {
    flushSync(): void;
    end(): void;
    destroy(): void;
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
  }

  function createWriteStream(options: PinoRollOptions): Promise<PinoRollStream>;
  export default createWriteStream;
}
