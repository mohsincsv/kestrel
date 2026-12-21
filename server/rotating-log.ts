import { closeSync, existsSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

const MAX_BYTES = Number(process.env.KESTREL_LOG_MAX_BYTES) || 5 * 1024 * 1024;
const KEEP = Number(process.env.KESTREL_LOG_KEEP) || 3;

/** An append-only log file that moves to `<file>.1` (then `.2`, up to KEEP) once a write would push it past MAX_BYTES. */
export class RotatingLog {
  private fd: number;
  private size: number;

  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.fd = openSync(file, "a");
    this.size = fstatSync(this.fd).size;
  }

  write(chunk: string | Buffer): void {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (this.size > 0 && this.size + data.length > MAX_BYTES) this.rotate();
    writeSync(this.fd, data);
    this.size += data.length;
  }

  private rotate(): void {
    closeSync(this.fd);
    for (let i = KEEP - 1; i >= 1; i--) if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    renameSync(this.file, `${this.file}.1`);
    this.fd = openSync(this.file, "a");
    this.size = 0;
  }
}
