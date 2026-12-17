import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  SESSION_TTL_SECONDS,
  clearSessionCookie,
  createRequireAuthMiddleware,
  extractRequestToken,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  isTrustedCsrfRequest,
  setSessionCookie,
  verifyPassword,
  type AuthenticatedRequest,
} from './server/auth.ts';
import {
  ALL_SUPPORTED_EXTENSIONS,
  STORAGE_CONFIG,
  ensureStorageDirectories,
  resolveFromStorageRoot,
  sanitizeDisplayFilename,
  sanitizeErrorMessage,
} from './server/config.ts';
import {
  countUsers,
  createCase,
  createSession,
  createUploadSession,
  createUserAccount,
  deleteCaseAndAssets,
  deleteMediaFileAndAssets,
  deleteSession,
  deleteUploadSession,
  enforceRetentionPolicy,
  getCaseById,
  getDashboardStats,
  getLegalAnalysisByFileId,
  getMediaFileRowById,
  getOrCreateDefaultCaseForUser,
  getPublicMediaFileById,
  getSessionUser,
  getUploadSession,
  getUserWithHashByEmail,
  insertMediaFile,
  listCases,
  listInterruptedMediaFiles,
  listPublicMediaFiles,
  pruneExpiredSessions,
  pruneStaleUploadSessions,
  recordUploadChunk,
  saveLegalAnalysis,
  updateMediaFileStatus,
} from './server/db.ts';
import {
  extractAudioToWav,
  inspectMediaFile,
  MediaValidationError,
  verifyFfmpegAvailable,
} from './server/media.ts';
import {
  formatReportAsMarkdown,
  runTranscriptionAndLegalAnalysis,
  type AiPipelineStageKey,
} from './server/ai.ts';

ensureStorageDirectories();

let cachedBinaryStatus: { ffmpeg: boolean; ffprobe: boolean } | null = null;
void verifyFfmpegAvailable().then((status) => {
  cachedBinaryStatus = status;
  if (!status.ffmpeg || !status.ffprobe) {
    console.error('WARNING: FFmpeg/FFprobe availability check failed:', status);
  }
});

export type PipelineStageKey =
  | 'upload'
  | 'format_validation'
  | 'wav_conversion'
  | AiPipelineStageKey;

interface JobProgressState {
  fileId: string;
  stage: 'uploaded' | 'validating' | 'extracting_audio' | 'transcribing' | 'analyzing' | 'completed' | 'failed';
  pipelineStep: number;
  pipelineStepKey: PipelineStageKey;
  extractionProgress: number;
  transcriptionProgress: number;
  detail: string;
  errorMessage: string | null;
  updatedAt: number;
}

const AI_STAGE_STEP_MAP: Record<AiPipelineStageKey, number> = {
  transcription: 4,
  timestamps: 5,
  diarization: 6,
  entities: 7,
  evidence: 8,
  contradictions: 9,
  summarization: 10,
  report: 11,
};

const jobProgressMap = new Map<string, JobProgressState>();
const sseListeners = new Map<string, Set<Response>>();
const activeJobs = new Set<string>();

function emitJobProgress(state: JobProgressState): void {
  jobProgressMap.set(state.fileId, state);
  const listeners = sseListeners.get(state.fileId);
  if (!listeners || listeners.size === 0) return;

  const payload = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of listeners) {
    try {
      res.write(payload);
    } catch {
      listeners.delete(res);
    }
  }
}

const CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MB chunks bypass proxy 32 MB request limits safely

function cleanupTempFiles(removeAllOnBoot = false): void {
  try {
    const cutoffMs = Date.now() - 60 * 60 * 1000;
    const cutoffIso = new Date(removeAllOnBoot ? Date.now() + 1000 : cutoffMs).toISOString();
    const stalePaths = pruneStaleUploadSessions(cutoffIso);
    for (const stalePath of stalePaths) {
      if (stalePath && fs.existsSync(stalePath)) {
        fs.rmSync(stalePath, { force: true });
      }
    }

    const entries = fs.readdirSync(STORAGE_CONFIG.tmpDir);
    for (const entry of entries) {
      const fullPath = path.join(STORAGE_CONFIG.tmpDir, entry);
      const st = fs.statSync(fullPath);
      if (removeAllOnBoot || st.mtimeMs < cutoffMs) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

cleanupTempFiles(true);
enforceRetentionPolicy();
pruneExpiredSessions();

setInterval(() => {
  cleanupTempFiles(false);
  enforceRetentionPolicy();
  pruneExpiredSessions();
}, 6 * 60 * 60 * 1000).unref();

function moveFileSafe(srcPath: string, destPath: string): void {
  try {
    fs.renameSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
    fs.unlinkSync(srcPath);
  }
}

function isValidUuid(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureStorageDirectories();
      cb(null, STORAGE_CONFIG.tmpDir);
    },
    filename: (_req, _file, cb) => {
      cb(null, `tmp_${crypto.randomUUID()}.media`);
    },
  }),
  limits: {
    fileSize: STORAGE_CONFIG.maxFileSizeBytes,
    files: 1,
  },
});

const chunkUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // Up to 5 MB per individual chunk
    files: 1,
  },
});

async function processUploadedMediaJob(params: {
  fileId: string;
  originalFullPath: string;
  durationSeconds: number;
  filename: string;
  mediaFormat: string;
  caseId: string;
  formatNotice?: string | null;
}): Promise<void> {
  const { fileId, originalFullPath, durationSeconds, filename, mediaFormat, caseId, formatNotice } = params;
  if (activeJobs.has(fileId)) return;
  activeJobs.add(fileId);

  const wavFilename = `${fileId}.wav`;
  const wavFullPath = path.join(STORAGE_CONFIG.extractedAudioDir, wavFilename);
  const wavRelativePath = path.posix.join('extracted_audio', wavFilename);

  try {
    updateMediaFileStatus(fileId, {
      processingStatus: 'extracting_audio',
      transcriptionStatus: 'pending',
      errorMessage: null,
    });

    emitJobProgress({
      fileId,
      stage: 'extracting_audio',
      pipelineStep: 3,
      pipelineStepKey: 'wav_conversion',
      extractionProgress: 5,
      transcriptionProgress: 0,
      detail: formatNotice
        ? `${formatNotice} Extracting audio track to 16kHz PCM WAV...`
        : `Extracting ${mediaFormat} audio track and converting to 16kHz mono PCM WAV...`,
      errorMessage: null,
      updatedAt: Date.now(),
    });

    const wavInfo = await extractAudioToWav(originalFullPath, wavFullPath, durationSeconds, (pct) => {
      emitJobProgress({
        fileId,
        stage: 'extracting_audio',
        pipelineStep: 3,
        pipelineStepKey: 'wav_conversion',
        extractionProgress: pct,
        transcriptionProgress: 0,
        detail: `Stage 3/11: Converting ${mediaFormat} audio to verified 16kHz PCM WAV (${pct}%)`,
        errorMessage: null,
        updatedAt: Date.now(),
      });
    });

    const effectiveDuration = wavInfo.durationSeconds > 0 ? wavInfo.durationSeconds : durationSeconds;

    updateMediaFileStatus(fileId, {
      extractedAudioPath: wavRelativePath,
      durationSeconds: effectiveDuration,
      processingStatus: 'extracted',
      transcriptionStatus: 'transcribing',
      errorMessage: null,
    });

    emitJobProgress({
      fileId,
      stage: 'transcribing',
      pipelineStep: 4,
      pipelineStepKey: 'transcription',
      extractionProgress: 100,
      transcriptionProgress: 8,
      detail: 'Stage 4/11: Starting speech-to-text transcription on verified WAV audio',
      errorMessage: null,
      updatedAt: Date.now(),
    });

    const caseRecord = getCaseById(caseId);
    if (!caseRecord) {
      throw new Error('Associated case record not found in SQLite.');
    }

    const { analysis, reportRelativePath } = await runTranscriptionAndLegalAnalysis({
      fileId,
      wavPath: wavFullPath,
      durationSeconds: effectiveDuration,
      filename,
      mediaFormat,
      caseRecord,
      onProgress: (stage, percent, detail, aiStageKey) => {
        if (stage === 'analyzing') {
          updateMediaFileStatus(fileId, { transcriptionStatus: 'analyzing' });
        }
        const stepKey = aiStageKey ?? (stage === 'analyzing' ? 'entities' : 'transcription');
        emitJobProgress({
          fileId,
          stage,
          pipelineStep: AI_STAGE_STEP_MAP[stepKey] ?? 4,
          pipelineStepKey: stepKey,
          extractionProgress: 100,
          transcriptionProgress: percent,
          detail,
          errorMessage: null,
          updatedAt: Date.now(),
        });
      },
    });

    saveLegalAnalysis(analysis);
    updateMediaFileStatus(fileId, {
      transcriptionStatus: 'completed',
      reportPath: reportRelativePath,
      errorMessage: null,
    });

    emitJobProgress({
      fileId,
      stage: 'completed',
      pipelineStep: 11,
      pipelineStepKey: 'report',
      extractionProgress: 100,
      transcriptionProgress: 100,
      detail: 'All 11 pipeline stages completed: WAV extracted, speakers diarized, and legal report generated.',
      errorMessage: null,
      updatedAt: Date.now(),
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : 'Media processing failed.';
    const message = sanitizeErrorMessage(rawMessage);
    console.error(`[processUploadedMediaJob:${fileId}] Failed:`, message);
    const row = getMediaFileRowById(fileId);
    const extractionDone = Boolean(row?.extracted_audio_path);

    updateMediaFileStatus(fileId, {
      processingStatus: extractionDone ? 'extracted' : 'failed',
      transcriptionStatus: 'failed',
      errorMessage: message,
    });

    const currentProgress = jobProgressMap.get(fileId);
    emitJobProgress({
      fileId,
      stage: 'failed',
      pipelineStep: extractionDone ? Math.max(4, currentProgress?.pipelineStep ?? 4) : 3,
      pipelineStepKey: extractionDone ? (currentProgress?.pipelineStepKey ?? 'transcription') : 'wav_conversion',
      extractionProgress: extractionDone ? 100 : 0,
      transcriptionProgress: 0,
      detail: message,
      errorMessage: message,
      updatedAt: Date.now(),
    });
  } finally {
    activeJobs.delete(fileId);
  }
}

async function runTranscriptionOnlyJob(fileId: string): Promise<void> {
  if (activeJobs.has(fileId)) return;
  const row = getMediaFileRowById(fileId);
  if (!row) {
    throw new Error('Recording not found.');
  }

  // If extraction never completed but the original recording exists, run the full extraction + AI pipeline
  if (!row.extracted_audio_path) {
    const originalFullPath = resolveFromStorageRoot(row.original_file_path);
    if (!fs.existsSync(originalFullPath)) {
      throw new Error('Neither original media nor extracted WAV audio exists for reprocessing.');
    }
    const probed = await inspectMediaFile(originalFullPath, row.original_filename, row.mime_type);
    await processUploadedMediaJob({
      fileId: row.id,
      originalFullPath,
      durationSeconds: probed.durationSeconds,
      filename: row.original_filename,
      mediaFormat: probed.detectedFormat,
      caseId: row.case_id,
      formatNotice: probed.formatNotice,
    });
    return;
  }

  const caseRecord = getCaseById(row.case_id);
  if (!caseRecord) {
    throw new Error('Associated case record not found.');
  }
  const wavFullPath = resolveFromStorageRoot(row.extracted_audio_path);
  if (!fs.existsSync(wavFullPath)) {
    throw new Error('Extracted WAV audio file could not be found on local storage.');
  }

  activeJobs.add(fileId);
  try {
    updateMediaFileStatus(fileId, {
      transcriptionStatus: 'transcribing',
      errorMessage: null,
    });

    emitJobProgress({
      fileId,
      stage: 'transcribing',
      pipelineStep: 4,
      pipelineStepKey: 'transcription',
      extractionProgress: 100,
      transcriptionProgress: 10,
      detail: 'Stage 4/11: Reprocessing speech-to-text transcription',
      errorMessage: null,
      updatedAt: Date.now(),
    });

    const { analysis, reportRelativePath } = await runTranscriptionAndLegalAnalysis({
      fileId,
      wavPath: wavFullPath,
      durationSeconds: row.duration_seconds,
      filename: row.original_filename,
      mediaFormat: row.file_format,
      caseRecord,
      onProgress: (stage, percent, detail, aiStageKey) => {
        if (stage === 'analyzing') {
          updateMediaFileStatus(fileId, { transcriptionStatus: 'analyzing' });
        }
        const stepKey = aiStageKey ?? (stage === 'analyzing' ? 'entities' : 'transcription');
        emitJobProgress({
          fileId,
          stage,
          pipelineStep: AI_STAGE_STEP_MAP[stepKey] ?? 4,
          pipelineStepKey: stepKey,
          extractionProgress: 100,
          transcriptionProgress: percent,
          detail,
          errorMessage: null,
          updatedAt: Date.now(),
        });
      },
    });

    saveLegalAnalysis(analysis);
    updateMediaFileStatus(fileId, {
      transcriptionStatus: 'completed',
      reportPath: reportRelativePath,
      errorMessage: null,
    });

    emitJobProgress({
      fileId,
      stage: 'completed',
      pipelineStep: 11,
      pipelineStepKey: 'report',
      extractionProgress: 100,
      transcriptionProgress: 100,
      detail: 'All 11 pipeline stages completed: transcription and legal analysis finished.',
      errorMessage: null,
      updatedAt: Date.now(),
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : 'Transcription failed.';
    const message = sanitizeErrorMessage(rawMessage);
    console.error(`[runTranscriptionOnlyJob:${fileId}] Failed:`, message);
    const currentProgress = jobProgressMap.get(fileId);
    updateMediaFileStatus(fileId, {
      transcriptionStatus: 'failed',
      errorMessage: message,
    });
    emitJobProgress({
      fileId,
      stage: 'failed',
      pipelineStep: Math.max(4, currentProgress?.pipelineStep ?? 4),
      pipelineStepKey: currentProgress?.pipelineStepKey ?? 'transcription',
      extractionProgress: 100,
      transcriptionProgress: 0,
      detail: message,
      errorMessage: message,
      updatedAt: Date.now(),
    });
  } finally {
    activeJobs.delete(fileId);
  }
}

function recoverInterruptedJobs(): void {
  const stuck = listInterruptedMediaFiles();
  for (const row of stuck) {
    if (row.extracted_audio_path) {
      void runTranscriptionOnlyJob(row.id).catch(() => {
        // Error state already persisted inside runTranscriptionOnlyJob
      });
    } else {
      updateMediaFileStatus(row.id, {
        processingStatus: 'failed',
        transcriptionStatus: 'failed',
        errorMessage: 'Media extraction was interrupted by a server restart. Click Retry to reprocess the recording.',
      });
    }
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      try {
        const originHost = new URL(origin).host;
        const expectedHost =
          (typeof req.headers['x-forwarded-host'] === 'string' &&
            req.headers['x-forwarded-host'].split(',')[0].trim()) ||
          req.headers.host ||
          '';
        let configuredHost = '';
        if (process.env.APP_URL) {
          try {
            configuredHost = new URL(process.env.APP_URL).host;
          } catch {
            configuredHost = '';
          }
        }
        if ((expectedHost && originHost === expectedHost) || (configuredHost && originHost === configuredHost)) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Access-Control-Allow-Credentials', 'true');
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With');
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
          res.setHeader('Vary', 'Origin');
        }
      } catch {
        // Ignore malformed Origin headers
      }
    }

    if (req.method === 'OPTIONS' && req.path.startsWith('/api/')) {
      res.status(204).end();
      return;
    }

    next();
  });
  app.use(express.json({ limit: '2mb' }));

  const requireAuth = createRequireAuthMiddleware(getSessionUser);

  app.get('/api/health', async (_req: Request, res: Response) => {
    const key = process.env.GEMINI_API_KEY?.trim();
    const geminiConfigured = Boolean(key && key !== 'MY_GEMINI_API_KEY');
    const binaryStatus = cachedBinaryStatus ?? (await verifyFfmpegAvailable());
    cachedBinaryStatus = binaryStatus;
    res.json({
      status: 'ok',
      storage: 'local_filesystem',
      maxFileSizeMb: STORAGE_CONFIG.maxFileSizeMb,
      retentionDays: STORAGE_CONFIG.retentionDays,
      geminiConfigured,
      ffmpegAvailable: binaryStatus.ffmpeg,
      ffprobeAvailable: binaryStatus.ffprobe,
      hasUsers: countUsers() > 0,
    });
  });

  app.get('/api/auth/status', (req: Request, res: Response) => {
    const hasUsers = countUsers() > 0;
    const { token } = extractRequestToken(req);
    const user = token ? getSessionUser(hashSessionToken(token)) : null;
    res.json({
      authenticated: Boolean(user),
      user: user ?? null,
      hasUsers,
    });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({ user: req.user });
  });

  app.post('/api/auth/register', (req: Request, res: Response) => {
    if (!isTrustedCsrfRequest(req) && req.headers.origin) {
      res.status(403).json({ error: 'Cross-site registration blocked.' });
      return;
    }

    const body = req.body as {
      email?: unknown;
      password?: unknown;
      fullName?: unknown;
      organization?: unknown;
    };

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const organization = typeof body.organization === 'string' ? body.organization.trim() : '';

    if (!isValidEmail(email)) {
      res.status(400).json({ error: 'Please enter a valid work email address.' });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters long.' });
      return;
    }
    if (!fullName) {
      res.status(400).json({ error: 'Full name is required.' });
      return;
    }

    if (getUserWithHashByEmail(email)) {
      res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
      return;
    }

    const passwordHash = hashPassword(password);
    const user = createUserAccount({
      email,
      fullName,
      organization,
      passwordHash,
    });

    const { rawToken, tokenHash } = generateSessionToken();
    createSession(tokenHash, user.id, SESSION_TTL_SECONDS);
    setSessionCookie(req, res, rawToken);

    res.status(201).json({ user, token: rawToken });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    if (!isTrustedCsrfRequest(req) && req.headers.origin) {
      res.status(403).json({ error: 'Cross-site sign-in blocked.' });
      return;
    }

    const body = req.body as {
      email?: unknown;
      password?: unknown;
    };

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const existing = getUserWithHashByEmail(email);
    if (!existing || !verifyPassword(password, existing.passwordHash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const { rawToken, tokenHash } = generateSessionToken();
    createSession(tokenHash, existing.user.id, SESSION_TTL_SECONDS);
    setSessionCookie(req, res, rawToken);

    res.json({ user: existing.user, token: rawToken });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const { token, source } = extractRequestToken(req);
    if (source === 'cookie' && !isTrustedCsrfRequest(req)) {
      res.status(403).json({ error: 'Cross-site request verification failed.' });
      return;
    }
    if (token) {
      deleteSession(hashSessionToken(token));
    }
    clearSessionCookie(req, res);
    res.json({ loggedOut: true });
  });

  app.get('/api/stats', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json(getDashboardStats(req.user!.id));
  });

  app.get('/api/cases', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({ cases: listCases(req.user!.id) });
  });

  app.post('/api/cases', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const body = req.body as {
      caseNumber?: unknown;
      title?: unknown;
      clientName?: unknown;
      opposingParty?: unknown;
      matterType?: unknown;
      jurisdiction?: unknown;
      notes?: unknown;
    };

    const caseNumber = typeof body.caseNumber === 'string' ? body.caseNumber.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';

    if (!caseNumber || !title) {
      res.status(400).json({ error: 'Both caseNumber and title are required.' });
      return;
    }

    const created = createCase(
      {
        caseNumber,
        title,
        clientName: typeof body.clientName === 'string' ? body.clientName : '',
        opposingParty: typeof body.opposingParty === 'string' ? body.opposingParty : '',
        matterType: typeof body.matterType === 'string' ? body.matterType : 'Litigation',
        jurisdiction: typeof body.jurisdiction === 'string' ? body.jurisdiction : '',
        notes: typeof body.notes === 'string' ? body.notes : '',
      },
      req.user!.id,
    );

    res.status(201).json({ caseRecord: created });
  });

  app.delete('/api/cases/:caseId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const caseId = String(req.params.caseId ?? '').trim();
    if (!caseId) {
      res.status(400).json({ error: 'Case ID is required.' });
      return;
    }
    const existingFiles = listPublicMediaFiles(req.user!.id, caseId);
    const deleted = deleteCaseAndAssets(caseId, req.user!.id);
    if (!deleted) {
      res.status(404).json({ error: 'Case dossier not found.' });
      return;
    }
    for (const file of existingFiles) {
      jobProgressMap.delete(file.id);
    }
    res.json({ deleted: true });
  });

  app.get('/api/files', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const caseId = typeof req.query.caseId === 'string' && req.query.caseId.trim() ? req.query.caseId.trim() : undefined;
    res.json({ files: listPublicMediaFiles(req.user!.id, caseId) });
  });

  app.get('/api/files/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }

    const file = getPublicMediaFileById(id, req.user!.id);
    if (!file) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }

    const analysis = getLegalAnalysisByFileId(id, req.user!.id);
    const liveProgress = jobProgressMap.get(id) ?? null;
    res.json({ file, analysis, progress: liveProgress });
  });

  app.get('/api/files/:id/progress', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }

    const row = getMediaFileRowById(id, req.user!.id);
    if (!row) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const listeners = sseListeners.get(id) ?? new Set<Response>();
    listeners.add(res);
    sseListeners.set(id, listeners);

    const initialState: JobProgressState = jobProgressMap.get(id) ?? {
      fileId: id,
      stage:
        row.transcription_status === 'completed'
          ? 'completed'
          : row.transcription_status === 'failed' || row.processing_status === 'failed'
            ? 'failed'
            : row.processing_status === 'extracted'
              ? 'transcribing'
              : 'extracting_audio',
      pipelineStep:
        row.transcription_status === 'completed'
          ? 11
          : row.processing_status === 'extracted'
            ? 4
            : 3,
      pipelineStepKey:
        row.transcription_status === 'completed'
          ? 'report'
          : row.processing_status === 'extracted'
            ? 'transcription'
            : 'wav_conversion',
      extractionProgress: row.extracted_audio_path ? 100 : 0,
      transcriptionProgress: row.transcription_status === 'completed' ? 100 : 0,
      detail: row.error_message ?? `Current status: ${row.transcription_status}`,
      errorMessage: row.error_message,
      updatedAt: Date.now(),
    };
    res.write(`data: ${JSON.stringify(initialState)}\n\n`);

    req.on('close', () => {
      const set = sseListeners.get(id);
      if (set) {
        set.delete(res);
        if (set.size === 0) {
          sseListeners.delete(id);
        }
      }
    });
  });

  function resolveTargetCaseForUser(userId: string, requestedCaseId?: string) {
    const trimmed = requestedCaseId?.trim() ?? '';
    if (!trimmed) {
      return getOrCreateDefaultCaseForUser(userId);
    }
    const owned = getCaseById(trimmed, userId);
    if (owned) {
      return owned;
    }
    if (trimmed === 'default-intake-matter') {
      return getOrCreateDefaultCaseForUser(userId);
    }
    return null;
  }

  async function finalizeUploadedTempFile(params: {
    tempPath: string;
    displayFilename: string;
    mimeType: string;
    fileSize: number;
    caseId: string;
    userId: string;
  }) {
    const { tempPath, displayFilename, mimeType, fileSize, caseId, userId } = params;
    const targetCase = getCaseById(caseId, userId);
    if (!targetCase) {
      throw new MediaValidationError('Selected case does not exist or access is denied.', 400);
    }

    const rawExt = path.extname(displayFilename).replace(/^\./, '').toLowerCase();
    if (rawExt && !ALL_SUPPORTED_EXTENSIONS.has(rawExt)) {
      throw new MediaValidationError(
        `Unsupported file format ".${rawExt}". Supported audio: MP3, WAV, M4A, AAC, OGG, FLAC, OPUS, WMA, AIFF, AMR. Supported video: MP4, MPEG, MPG, MOV, AVI, MKV, WebM, WMV, FLV, M4V, 3GP.`,
        400,
      );
    }

    const probed = await inspectMediaFile(tempPath, displayFilename, mimeType);
    const fileId = crypto.randomUUID();
    // Always store using the ACTUAL detected container extension (never a misleading outer extension like .mp4.wav -> .wav)
    const safeExt = `.${probed.canonicalExt}`;
    const storedFilename = `${fileId}${safeExt}`;
    const originalFullPath = path.join(STORAGE_CONFIG.originalsDir, storedFilename);
    const originalRelativePath = path.posix.join('originals', storedFilename);

    ensureStorageDirectories();
    moveFileSafe(tempPath, originalFullPath);

    insertMediaFile({
      id: fileId,
      userId,
      caseId: targetCase.caseId,
      originalFilename: displayFilename,
      storedFilename,
      mediaType: probed.mediaType,
      fileFormat: probed.detectedFormat,
      mimeType: probed.canonicalMimeType,
      fileSize,
      durationSeconds: probed.durationSeconds,
      originalFilePath: originalRelativePath,
      extractedAudioPath: null,
      processingStatus: 'validating',
      transcriptionStatus: 'pending',
      reportPath: null,
      errorMessage: null,
      formatNotice: probed.formatNotice,
    });

    emitJobProgress({
      fileId,
      stage: 'validating',
      pipelineStep: 2,
      pipelineStepKey: 'format_validation',
      extractionProgress: 10,
      transcriptionProgress: 0,
      detail: probed.formatNotice
        ? probed.formatNotice
        : `Stage 2/11: Validated ${probed.detectedFormat} ${probed.mediaType} (${probed.audioCodec ?? 'audio'}, ${Math.round(probed.durationSeconds)}s).`,
      errorMessage: null,
      updatedAt: Date.now(),
    });

    void processUploadedMediaJob({
      fileId,
      originalFullPath,
      durationSeconds: probed.durationSeconds,
      filename: displayFilename,
      mediaFormat: probed.detectedFormat,
      caseId: targetCase.caseId,
      formatNotice: probed.formatNotice,
    });

    return getPublicMediaFileById(fileId, userId);
  }

  // Chunked upload session initialization (handles files up to 100 MB reliably behind reverse proxies)
  app.post('/api/upload/init', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const body = req.body as {
      caseId?: unknown;
      filename?: unknown;
      fileSize?: unknown;
      mimeType?: unknown;
    };

    const requestedCaseId = typeof body.caseId === 'string' ? body.caseId.trim() : '';
    const rawFilename = typeof body.filename === 'string' ? body.filename : '';
    const fileSize = typeof body.fileSize === 'number' ? body.fileSize : Number(body.fileSize);
    const mimeType =
      typeof body.mimeType === 'string' && body.mimeType.trim()
        ? body.mimeType.trim()
        : 'application/octet-stream';

    const targetCase = resolveTargetCaseForUser(req.user!.id, requestedCaseId);
    if (!targetCase) {
      res.status(400).json({ error: 'Selected case does not exist.' });
      return;
    }

    const displayFilename = sanitizeDisplayFilename(rawFilename);
    const rawExt = path.extname(displayFilename).replace(/^\./, '').toLowerCase();
    if (!rawExt || !ALL_SUPPORTED_EXTENSIONS.has(rawExt)) {
      res.status(400).json({
        error: `Unsupported file format "${rawExt ? `.${rawExt}` : 'unknown'}". Supported audio: MP3, WAV, M4A, AAC, OGG, FLAC, OPUS, WMA, AIFF, AMR. Supported video: MP4, MPEG, MPG, MOV, AVI, MKV, WebM, WMV, FLV, M4V, 3GP.`,
      });
      return;
    }

    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      res.status(400).json({ error: 'Uploaded file is empty (0 bytes).' });
      return;
    }

    if (fileSize > STORAGE_CONFIG.maxFileSizeBytes) {
      res.status(413).json({
        error: `File exceeds the configured maximum size limit of ${STORAGE_CONFIG.maxFileSizeMb} MB.`,
      });
      return;
    }

    ensureStorageDirectories();
    const uploadSessionId = crypto.randomUUID();
    const totalChunks = Math.max(1, Math.ceil(fileSize / CHUNK_SIZE_BYTES));
    // Store temporary upload with neutral .media extension so container inspection relies on actual file bytes
    const tempPath = path.join(STORAGE_CONFIG.tmpDir, `session_${uploadSessionId}.media`);
    fs.writeFileSync(tempPath, Buffer.alloc(0));

    createUploadSession({
      uploadSessionId,
      userId: req.user!.id,
      caseId: targetCase.caseId,
      displayFilename,
      mimeType,
      expectedSize: fileSize,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
      totalChunks,
      tempPath,
    });

    res.status(201).json({
      uploadSessionId,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
      totalChunks,
      maxFileSizeMb: STORAGE_CONFIG.maxFileSizeMb,
    });
  });

  app.post(
    '/api/upload/chunk',
    requireAuth,
    chunkUpload.single('chunk'),
    (req: AuthenticatedRequest, res: Response) => {
      const uploadSessionId =
        typeof req.body?.uploadSessionId === 'string' ? req.body.uploadSessionId.trim() : '';
      const chunkIndex = Number.parseInt(String(req.body?.chunkIndex ?? ''), 10);

      if (!isValidUuid(uploadSessionId)) {
        res.status(400).json({ error: 'Invalid upload session ID.' });
        return;
      }

      const session = getUploadSession(uploadSessionId);
      if (!session || session.userId !== req.user!.id) {
        res.status(404).json({ error: 'Upload session expired or not found. Please retry the upload.' });
        return;
      }

      if (!req.file || !req.file.buffer) {
        res.status(400).json({ error: 'Missing file chunk payload.' });
        return;
      }

      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= session.totalChunks) {
        res.status(400).json({
          error: `Invalid chunk index ${chunkIndex} (expected 0 to ${session.totalChunks - 1}).`,
        });
        return;
      }

      const offset = chunkIndex * session.chunkSizeBytes;
      const expectedChunkLength = Math.min(
        session.chunkSizeBytes,
        session.expectedSize - offset,
      );

      if (
        req.file.buffer.length !== expectedChunkLength ||
        offset + req.file.buffer.length > STORAGE_CONFIG.maxFileSizeBytes
      ) {
        if (fs.existsSync(session.tempPath)) {
          fs.rmSync(session.tempPath, { force: true });
        }
        deleteUploadSession(uploadSessionId);
        res.status(413).json({
          error: `Chunk payload size (${req.file.buffer.length} bytes) does not match expected byte range or exceeds ${STORAGE_CONFIG.maxFileSizeMb} MB limit.`,
        });
        return;
      }

      ensureStorageDirectories();
      const fd = fs.openSync(session.tempPath, fs.existsSync(session.tempPath) ? 'r+' : 'w+');
      try {
        fs.writeSync(fd, req.file.buffer, 0, req.file.buffer.length, offset);
      } finally {
        fs.closeSync(fd);
      }

      const updated = recordUploadChunk(uploadSessionId, chunkIndex, req.file.buffer.length);
      res.json({
        uploadSessionId,
        receivedChunks: updated?.receivedIndices.length ?? chunkIndex + 1,
        totalChunks: session.totalChunks,
        bytesReceived: updated?.bytesReceived ?? offset + req.file.buffer.length,
      });
    },
  );

  app.post('/api/upload/complete', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const body = req.body as { uploadSessionId?: unknown };
    const uploadSessionId =
      typeof body.uploadSessionId === 'string' ? body.uploadSessionId.trim() : '';

    if (!isValidUuid(uploadSessionId)) {
      res.status(400).json({ error: 'Invalid upload session ID.' });
      return;
    }

    const session = getUploadSession(uploadSessionId);
    if (!session || session.userId !== req.user!.id) {
      res.status(404).json({ error: 'Upload session expired or not found. Please retry the upload.' });
      return;
    }

    deleteUploadSession(uploadSessionId);

    try {
      const actualSize = fs.existsSync(session.tempPath) ? fs.statSync(session.tempPath).size : 0;
      if (
        session.receivedIndices.length !== session.totalChunks ||
        session.bytesReceived !== session.expectedSize ||
        actualSize !== session.expectedSize
      ) {
        throw new MediaValidationError(
          `Incomplete upload (${session.receivedIndices.length}/${session.totalChunks} chunks, ${actualSize} of ${session.expectedSize} bytes received). Please retry.`,
          400,
        );
      }

      const publicFile = await finalizeUploadedTempFile({
        tempPath: session.tempPath,
        displayFilename: session.displayFilename,
        mimeType: session.mimeType,
        fileSize: session.expectedSize,
        caseId: session.caseId,
        userId: req.user!.id,
      });

      res.status(202).json({ file: publicFile });
    } catch (err) {
      if (fs.existsSync(session.tempPath)) {
        fs.rmSync(session.tempPath, { force: true });
      }
      if (err instanceof MediaValidationError) {
        res.status(err.statusCode).json({ error: sanitizeErrorMessage(err.message) });
        return;
      }
      const message = err instanceof Error ? err.message : 'Failed to validate uploaded recording.';
      res.status(400).json({ error: sanitizeErrorMessage(message) });
    }
  });

  app.delete('/api/upload/:uploadSessionId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const uploadSessionId = String(req.params.uploadSessionId ?? '');
    if (!isValidUuid(uploadSessionId)) {
      res.status(400).json({ error: 'Invalid upload session ID.' });
      return;
    }
    const session = getUploadSession(uploadSessionId);
    if (session && session.userId === req.user!.id) {
      if (fs.existsSync(session.tempPath)) {
        fs.rmSync(session.tempPath, { force: true });
      }
      deleteUploadSession(uploadSessionId);
    }
    res.json({ cancelled: true });
  });

  // Standard single-request multipart/form-data upload endpoint (preserved for direct API/client calls)
  app.post(
    '/api/upload',
    requireAuth,
    upload.single('file'),
    async (req: AuthenticatedRequest, res: Response) => {
      const uploadedFile = req.file;
      if (!uploadedFile) {
        res.status(400).json({ error: 'No audio or video file was received.' });
        return;
      }

      const tempPath = uploadedFile.path;
      const requestedCaseId = typeof req.body?.caseId === 'string' ? req.body.caseId.trim() : '';

      try {
        const targetCase = resolveTargetCaseForUser(req.user!.id, requestedCaseId);
        if (!targetCase) {
          throw new MediaValidationError('Selected case does not exist.', 400);
        }

        const displayFilename = sanitizeDisplayFilename(uploadedFile.originalname);
        const publicFile = await finalizeUploadedTempFile({
          tempPath,
          displayFilename,
          mimeType: uploadedFile.mimetype || 'application/octet-stream',
          fileSize: uploadedFile.size,
          caseId: targetCase.caseId,
          userId: req.user!.id,
        });
        res.status(202).json({ file: publicFile });
      } catch (err) {
        if (fs.existsSync(tempPath)) {
          fs.rmSync(tempPath, { force: true });
        }
        if (err instanceof MediaValidationError) {
          res.status(err.statusCode).json({ error: sanitizeErrorMessage(err.message) });
          return;
        }
        const message = err instanceof Error ? err.message : 'Failed to process uploaded recording.';
        res.status(400).json({ error: sanitizeErrorMessage(message) });
      }
    },
  );

  app.post('/api/files/:id/reprocess', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }
    const row = getMediaFileRowById(id, req.user!.id);
    if (!row) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }
    if (activeJobs.has(id)) {
      res.status(409).json({ error: 'Processing is already in progress for this recording.' });
      return;
    }
    if (!row.extracted_audio_path && !row.original_file_path) {
      res.status(422).json({ error: 'Neither extracted WAV audio nor original recording exists for reprocessing.' });
      return;
    }

    void runTranscriptionOnlyJob(id).catch((err) => {
      console.error(`[reprocess:${id}] Failed:`, err);
    });
    res.status(202).json({ file: getPublicMediaFileById(id, req.user!.id) });
  });

  app.get('/api/files/:id/audio', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }
    const row = getMediaFileRowById(id, req.user!.id);
    if (!row || !row.extracted_audio_path) {
      res.status(404).json({ error: 'Extracted WAV audio not found.' });
      return;
    }

    const wavFullPath = resolveFromStorageRoot(row.extracted_audio_path);
    if (!fs.existsSync(wavFullPath)) {
      res.status(404).json({ error: 'Extracted WAV audio file missing from storage.' });
      return;
    }

    const stat = fs.statSync(wavFullPath);
    const total = stat.size;
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const start = Number.parseInt(match[1], 10);
      const end = match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(end - start + 1));
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'private, no-store');
      const rangeStream = fs.createReadStream(wavFullPath, { start, end });
      rangeStream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      rangeStream.pipe(res);
      return;
    }

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', String(total));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    const fullStream = fs.createReadStream(wavFullPath);
    fullStream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    fullStream.pipe(res);
  });

  app.get('/api/files/:id/original', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }
    const row = getMediaFileRowById(id, req.user!.id);
    if (!row) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }
    const fullPath = resolveFromStorageRoot(row.original_file_path);
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ error: 'Original file missing from storage.' });
      return;
    }
    const safeDownloadName = row.original_filename.replace(/[\r\n";\\]/g, '_');
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(fullPath, safeDownloadName);
  });

  app.get('/api/files/:id/report', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }
    const row = getMediaFileRowById(id, req.user!.id);
    if (!row) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }
    const analysis = getLegalAnalysisByFileId(id, req.user!.id);
    if (!analysis) {
      res.status(404).json({ error: 'Legal report has not been generated for this recording yet.' });
      return;
    }

    const format = req.query.format === 'md' ? 'md' : 'json';
    const baseName = path.parse(row.original_filename).name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    res.setHeader('Cache-Control', 'private, no-store');

    if (format === 'md') {
      const caseRecord = getCaseById(row.case_id, req.user!.id);
      const md = formatReportAsMarkdown(analysis, caseRecord, row.original_filename, row.file_format);
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}_legal_report.md"`);
      res.send(md);
      return;
    }

    if (row.report_path) {
      const reportPath = resolveFromStorageRoot(row.report_path);
      if (fs.existsSync(reportPath)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}_legal_report.json"`);
        const rptStream = fs.createReadStream(reportPath);
        rptStream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.end();
        });
        rptStream.pipe(res);
        return;
      }
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}_legal_report.json"`);
    res.json(analysis);
  });

  app.delete('/api/files/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id ?? '');
    if (!isValidUuid(id)) {
      res.status(400).json({ error: 'Invalid file ID format.' });
      return;
    }
    const deleted = deleteMediaFileAndAssets(id, req.user!.id);
    if (!deleted) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }
    jobProgressMap.delete(id);
    res.json({ deleted: true });
  });

  // Guarantee unmatched /api/* routes always return JSON (never fall through to Vite/SPA HTML)
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Multer & API error handler — always return JSON for /api/* routes
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      fs.rmSync(req.file.path, { force: true });
    }
    const isApiRequest = req.path.startsWith('/api/') || req.originalUrl.startsWith('/api/');
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          error: `File exceeds the configured maximum size limit of ${STORAGE_CONFIG.maxFileSizeMb} MB.`,
        });
        return;
      }
      res.status(400).json({ error: sanitizeErrorMessage(err.message) });
      return;
    }
    if (isApiRequest) {
      const msg = err instanceof Error ? err.message : 'Internal server error during API request.';
      res.status(500).json({ error: sanitizeErrorMessage(msg) });
      return;
    }
    next(err);
  });

  const port = Number.parseInt(process.env.PORT ?? '3000', 10);
  const httpServer = http.createServer(app);

  const distDir = path.resolve(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isProd =
    process.env.NODE_ENV === 'production' ||
    (process.env.npm_lifecycle_event === 'start' && fs.existsSync(distIndex));

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        port,
        ws: {
          server: httpServer,
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    if (!fs.existsSync(distIndex)) {
      console.error('Production build not found in dist/index.html. Run "npm run build" before "npm start".');
      process.exit(1);
    }
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(distIndex);
    });
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Legal Insight Transcriber server (${isProd ? 'production' : 'development'}) listening on http://0.0.0.0:${port}`);
    recoverInterruptedJobs();
  });
}

void startServer();
