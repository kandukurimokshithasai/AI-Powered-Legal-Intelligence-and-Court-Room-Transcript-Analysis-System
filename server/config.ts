import fs from 'node:fs';
import path from 'node:path';

export interface StorageConfig {
  rootDir: string;
  uploadsDir: string;
  originalsDir: string;
  extractedAudioDir: string;
  reportsDir: string;
  tmpDir: string;
  dataDir: string;
  dbPath: string;
  maxFileSizeMb: number;
  maxFileSizeBytes: number;
  retentionDays: number;
}

const parsedMaxMb = Number.parseInt(process.env.MAX_FILE_SIZE_MB ?? '100', 10);
const maxFileSizeMb = Number.isFinite(parsedMaxMb) && parsedMaxMb > 0 ? parsedMaxMb : 100;

const parsedRetention = Number.parseInt(process.env.RETENTION_DAYS ?? '90', 10);
const retentionDays = Number.isFinite(parsedRetention) && parsedRetention > 0 ? parsedRetention : 90;

const rootDir = process.cwd();
const configuredUploadsDir = process.env.UPLOAD_STORAGE_DIR
  ? path.resolve(rootDir, process.env.UPLOAD_STORAGE_DIR)
  : path.resolve(rootDir, 'uploads');

const dataDir = process.env.DATA_DIR
  ? path.resolve(rootDir, process.env.DATA_DIR)
  : path.resolve(rootDir, 'data');

export const STORAGE_CONFIG: StorageConfig = {
  rootDir,
  uploadsDir: configuredUploadsDir,
  originalsDir: path.join(configuredUploadsDir, 'originals'),
  extractedAudioDir: path.join(configuredUploadsDir, 'extracted_audio'),
  reportsDir: path.join(configuredUploadsDir, 'reports'),
  tmpDir: path.join(configuredUploadsDir, 'tmp'),
  dataDir,
  dbPath: path.join(dataDir, 'legal_insight.db'),
  maxFileSizeMb,
  maxFileSizeBytes: maxFileSizeMb * 1024 * 1024,
  retentionDays,
};

export const SUPPORTED_AUDIO_EXTENSIONS = [
  'mp3',
  'wav',
  'm4a',
  'aac',
  'ogg',
  'flac',
  'opus',
  'wma',
  'aiff',
  'amr',
] as const;

export const SUPPORTED_VIDEO_EXTENSIONS = [
  'mp4',
  'mpeg',
  'mpg',
  'mov',
  'avi',
  'mkv',
  'webm',
  'wmv',
  'flv',
  'm4v',
  '3gp',
] as const;

export type SupportedAudioExt = (typeof SUPPORTED_AUDIO_EXTENSIONS)[number];
export type SupportedVideoExt = (typeof SUPPORTED_VIDEO_EXTENSIONS)[number];

export const ALL_SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([
  ...SUPPORTED_AUDIO_EXTENSIONS,
  ...SUPPORTED_VIDEO_EXTENSIONS,
  'aif',
]);

export function ensureStorageDirectories(): void {
  const dirs = [
    STORAGE_CONFIG.uploadsDir,
    STORAGE_CONFIG.originalsDir,
    STORAGE_CONFIG.extractedAudioDir,
    STORAGE_CONFIG.reportsDir,
    STORAGE_CONFIG.tmpDir,
    STORAGE_CONFIG.dataDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function resolveSafePath(baseDir: string, relativePath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relativePath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep) && resolvedTarget !== resolvedBase) {
    throw new Error('Access denied: resolved path escapes confined storage directory.');
  }
  return resolvedTarget;
}

export function resolveFromStorageRoot(relativePath: string): string {
  return resolveSafePath(STORAGE_CONFIG.uploadsDir, relativePath);
}

export function sanitizeDisplayFilename(rawName: string): string {
  const base = path.basename(rawName || 'recording').replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_');
  const trimmed = base.trim();
  if (!trimmed) {
    return 'recording';
  }
  return trimmed.slice(0, 180);
}

export function sanitizeErrorMessage(rawMessage: string): string {
  if (!rawMessage) return 'An unexpected processing error occurred.';
  let cleaned = rawMessage;
  const sensitiveRoots = [
    STORAGE_CONFIG.tmpDir,
    STORAGE_CONFIG.originalsDir,
    STORAGE_CONFIG.extractedAudioDir,
    STORAGE_CONFIG.reportsDir,
    STORAGE_CONFIG.uploadsDir,
    STORAGE_CONFIG.dataDir,
    STORAGE_CONFIG.rootDir,
  ];
  for (const dir of sensitiveRoots) {
    if (dir) {
      cleaned = cleaned.split(dir).join('[storage]');
    }
  }
  // Remove any remaining Unix absolute paths that look like server directories
  cleaned = cleaned.replace(/\/(?:app|home|root|var|tmp|usr|etc)\/[^\s"']+/g, '[server-path]');
  return cleaned.trim();
}

