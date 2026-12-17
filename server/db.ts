import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AuthUser } from './auth.ts';
import { STORAGE_CONFIG, ensureStorageDirectories, resolveFromStorageRoot } from './config.ts';

export interface CaseRecord {
  caseId: string;
  userId?: string;
  caseNumber: string;
  title: string;
  clientName: string;
  opposingParty: string;
  matterType: string;
  jurisdiction: string;
  notes: string;
  createdAt: string;
  updatedAt: string;
  fileCount?: number;
}

export type ProcessingStatus =
  | 'uploaded'
  | 'validating'
  | 'extracting_audio'
  | 'extracted'
  | 'failed';

export type TranscriptionStatus =
  | 'pending'
  | 'transcribing'
  | 'analyzing'
  | 'completed'
  | 'failed';

export interface MediaFileRow {
  id: string;
  user_id: string | null;
  case_id: string;
  original_filename: string;
  stored_filename: string;
  media_type: 'audio' | 'video';
  file_format: string;
  mime_type: string;
  file_size: number;
  duration_seconds: number;
  upload_date: string;
  original_file_path: string;
  extracted_audio_path: string | null;
  processing_status: ProcessingStatus;
  transcription_status: TranscriptionStatus;
  report_path: string | null;
  error_message: string | null;
  format_notice: string | null;
  retention_expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface PublicMediaFile {
  id: string;
  caseId: string;
  caseNumber?: string;
  caseTitle?: string;
  filename: string;
  mediaType: 'audio' | 'video';
  fileFormat: string;
  mimeType: string;
  fileSize: number;
  durationSeconds: number;
  uploadDate: string;
  processingStatus: ProcessingStatus;
  transcriptionStatus: TranscriptionStatus;
  hasOriginalFile: boolean;
  hasExtractedAudio: boolean;
  hasReport: boolean;
  errorMessage: string | null;
  formatNotice: string | null;
  retentionExpiresAt: string;
  contradictionCount: number;
  riskCount: number;
  speakerCount: number;
}

export interface TranscriptSegment {
  id: string;
  startTime: string;
  endTime: string;
  startSeconds: number;
  endSeconds: number;
  speakerId: string;
  speakerName: string;
  speakerRole: string;
  speakerConfidence?: 'identified' | 'uncertain';
  text: string;
}

export interface SpeakerProfile {
  speakerId: string;
  label: string;
  inferredRole: string;
  confidence?: 'identified' | 'uncertain';
  speakingTurns: number;
  notes: string;
}

export interface LegalEntity {
  name: string;
  category: 'Person' | 'Organization' | 'Statute' | 'Date' | 'Monetary' | 'Location' | 'CaseRef';
  context: string;
  firstMentionTime: string;
  supportingQuote?: string;
}

export interface EvidenceReference {
  title: string;
  referenceType: string;
  description: string;
  timestamp: string;
  speaker: string;
  supportingQuote?: string;
}

export interface StatementContradiction {
  id: string;
  severity: 'low' | 'medium' | 'high';
  topic: string;
  statementA: string;
  speakerA: string;
  timestampA: string;
  statementB: string;
  speakerB: string;
  timestampB: string;
  analysis: string;
}

export interface LegalRiskIndicator {
  id: string;
  category: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  title: string;
  description: string;
  timestamp: string;
  recommendation: string;
}

export interface StructuredLegalReport {
  reportId: string;
  generatedAt: string;
  fileId: string;
  caseId: string;
  caseNumber: string;
  caseTitle: string;
  recordingFilename: string;
  mediaFormat: string;
  durationSeconds: number;
  executiveOverview: string;
  proceduralPosture: string;
  keyAdmissionsAndFindings: string[];
  credibilityAssessment: string;
  evidentiaryChecklist: string[];
  recommendedNextSteps: string[];
}

export interface LegalAnalysisRecord {
  fileId: string;
  caseId: string;
  rawTranscript: string;
  transcriptSegments: TranscriptSegment[];
  speakers: SpeakerProfile[];
  legalEntities: LegalEntity[];
  evidenceReferences: EvidenceReference[];
  contradictions: StatementContradiction[];
  riskIndicators: LegalRiskIndicator[];
  caseSummary: string;
  structuredReport: StructuredLegalReport | null;
  createdAt: string;
}

ensureStorageDirectories();

const db = new Database(STORAGE_CONFIG.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL,
    organization TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'counsel' CHECK(role IN ('admin', 'counsel')),
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cases (
    case_id TEXT PRIMARY KEY,
    user_id TEXT,
    case_number TEXT NOT NULL,
    title TEXT NOT NULL,
    client_name TEXT NOT NULL DEFAULT '',
    opposing_party TEXT NOT NULL DEFAULT '',
    matter_type TEXT NOT NULL DEFAULT 'Litigation',
    jurisdiction TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS media_files (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    case_id TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    stored_filename TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK(media_type IN ('audio', 'video')),
    file_format TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    duration_seconds REAL NOT NULL DEFAULT 0,
    upload_date TEXT NOT NULL,
    original_file_path TEXT NOT NULL,
    extracted_audio_path TEXT,
    processing_status TEXT NOT NULL,
    transcription_status TEXT NOT NULL,
    report_path TEXT,
    error_message TEXT,
    format_notice TEXT,
    retention_expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS legal_analyses (
    file_id TEXT PRIMARY KEY,
    case_id TEXT NOT NULL,
    raw_transcript TEXT NOT NULL DEFAULT '',
    transcript_segments_json TEXT NOT NULL DEFAULT '[]',
    speakers_json TEXT NOT NULL DEFAULT '[]',
    legal_entities_json TEXT NOT NULL DEFAULT '[]',
    evidence_references_json TEXT NOT NULL DEFAULT '[]',
    contradictions_json TEXT NOT NULL DEFAULT '[]',
    risk_indicators_json TEXT NOT NULL DEFAULT '[]',
    case_summary TEXT NOT NULL DEFAULT '',
    structured_report_json TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (file_id) REFERENCES media_files(id) ON DELETE CASCADE,
    FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS upload_sessions (
    upload_session_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    display_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    expected_size INTEGER NOT NULL,
    chunk_size_bytes INTEGER NOT NULL,
    total_chunks INTEGER NOT NULL,
    received_indices_json TEXT NOT NULL DEFAULT '[]',
    bytes_received INTEGER NOT NULL DEFAULT 0,
    temp_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE
  );
`);

function ensureColumn(tableName: 'cases' | 'media_files', columnName: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

ensureColumn('cases', 'user_id', 'TEXT');
ensureColumn('media_files', 'user_id', 'TEXT');
ensureColumn('media_files', 'format_notice', 'TEXT');

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_cases_user_id ON cases(user_id);
  CREATE INDEX IF NOT EXISTS idx_media_files_user_id ON media_files(user_id);
  CREATE INDEX IF NOT EXISTS idx_media_files_case_id ON media_files(case_id);
  CREATE INDEX IF NOT EXISTS idx_media_files_upload_date ON media_files(upload_date DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`);

export function countUsers(): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
  return row.cnt;
}

export function getUserWithHashByEmail(email: string): {
  user: AuthUser;
  passwordHash: string;
} | null {
  const normalized = email.trim().toLowerCase();
  const row = db
    .prepare('SELECT id, email, full_name, organization, role, password_hash, created_at FROM users WHERE email = ?')
    .get(normalized) as
    | {
        id: string;
        email: string;
        full_name: string;
        organization: string;
        role: 'admin' | 'counsel';
        password_hash: string;
        created_at: string;
      }
    | undefined;

  if (!row) return null;
  return {
    user: {
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      organization: row.organization,
      role: row.role,
      createdAt: row.created_at,
    },
    passwordHash: row.password_hash,
  };
}

export function createUserAccount(input: {
  email: string;
  fullName: string;
  organization: string;
  passwordHash: string;
}): AuthUser {
  const normalizedEmail = input.email.trim().toLowerCase();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  const tx = db.transaction(() => {
    const existingCount = countUsers();
    const isFirstUser = existingCount === 0;
    const role: 'admin' | 'counsel' = isFirstUser ? 'admin' : 'counsel';

    db.prepare(`
      INSERT INTO users (id, email, full_name, organization, role, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, normalizedEmail, input.fullName.trim(), input.organization.trim(), role, input.passwordHash, now);

    if (isFirstUser) {
      db.prepare('UPDATE cases SET user_id = ? WHERE user_id IS NULL').run(id);
      db.prepare('UPDATE media_files SET user_id = ? WHERE user_id IS NULL').run(id);
    }

    const userCases = db.prepare('SELECT COUNT(*) AS cnt FROM cases WHERE user_id = ?').get(id) as {
      cnt: number;
    };
    if (userCases.cnt === 0) {
      db.prepare(`
        INSERT INTO cases (case_id, user_id, case_number, title, client_name, opposing_party, matter_type, jurisdiction, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(),
        id,
        'LIT-2026-001',
        'General Legal Intake & Discovery',
        'Client Intake',
        'Unassigned',
        'Civil Litigation',
        'Federal / State',
        'Default workspace matter for incoming depositions, client interviews, and evidentiary recordings.',
        now,
        now,
      );
    }

    return {
      id,
      email: normalizedEmail,
      fullName: input.fullName.trim(),
      organization: input.organization.trim(),
      role,
      createdAt: now,
    };
  });

  return tx();
}

export function createSession(tokenHash: string, userId: string, ttlSeconds: number): void {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(tokenHash, userId, expiresAt, now.toISOString());
}

export function getSessionUser(tokenHash: string): AuthUser | null {
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(`
      SELECT u.id, u.email, u.full_name, u.organization, u.role, u.created_at, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `)
    .get(tokenHash) as
    | {
        id: string;
        email: string;
        full_name: string;
        organization: string;
        role: 'admin' | 'counsel';
        created_at: string;
        expires_at: string;
      }
    | undefined;

  if (!row) return null;
  if (row.expires_at <= nowIso) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }

  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    organization: row.organization,
    role: row.role,
    createdAt: row.created_at,
  };
}

export function deleteSession(tokenHash: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function pruneExpiredSessions(): number {
  const nowIso = new Date().toISOString();
  const info = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);
  return info.changes;
}

export function listCases(userId: string): CaseRecord[] {
  const rows = db.prepare(`
    SELECT
      c.case_id, c.user_id, c.case_number, c.title, c.client_name, c.opposing_party,
      c.matter_type, c.jurisdiction, c.notes, c.created_at, c.updated_at,
      COUNT(m.id) AS file_count
    FROM cases c
    LEFT JOIN media_files m ON m.case_id = c.case_id
    WHERE c.user_id = ?
    GROUP BY c.case_id
    ORDER BY c.updated_at DESC
  `).all(userId) as Array<{
    case_id: string;
    user_id: string;
    case_number: string;
    title: string;
    client_name: string;
    opposing_party: string;
    matter_type: string;
    jurisdiction: string;
    notes: string;
    created_at: string;
    updated_at: string;
    file_count: number;
  }>;

  return rows.map((r) => ({
    caseId: r.case_id,
    userId: r.user_id,
    caseNumber: r.case_number,
    title: r.title,
    clientName: r.client_name,
    opposingParty: r.opposing_party,
    matterType: r.matter_type,
    jurisdiction: r.jurisdiction,
    notes: r.notes,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    fileCount: r.file_count,
  }));
}

export function getCaseById(caseId: string, userId?: string): CaseRecord | null {
  const row = (
    userId
      ? db.prepare('SELECT * FROM cases WHERE case_id = ? AND user_id = ?').get(caseId, userId)
      : db.prepare('SELECT * FROM cases WHERE case_id = ?').get(caseId)
  ) as
    | {
        case_id: string;
        user_id: string | null;
        case_number: string;
        title: string;
        client_name: string;
        opposing_party: string;
        matter_type: string;
        jurisdiction: string;
        notes: string;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) return null;
  return {
    caseId: row.case_id,
    userId: row.user_id ?? undefined,
    caseNumber: row.case_number,
    title: row.title,
    clientName: row.client_name,
    opposingParty: row.opposing_party,
    matterType: row.matter_type,
    jurisdiction: row.jurisdiction,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getOrCreateDefaultCaseForUser(userId: string): CaseRecord {
  const existing = db
    .prepare('SELECT case_id FROM cases WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1')
    .get(userId) as { case_id: string } | undefined;
  if (existing) {
    return getCaseById(existing.case_id, userId)!;
  }
  return createCase(
    {
      caseNumber: 'LIT-2026-001',
      title: 'General Legal Intake & Discovery',
      clientName: 'Client Intake',
      opposingParty: 'Unassigned',
      matterType: 'Civil Litigation',
      jurisdiction: 'Federal / State',
      notes: 'Default workspace matter for incoming depositions, client interviews, and evidentiary recordings.',
    },
    userId,
  );
}

export function createCase(
  input: {
    caseNumber: string;
    title: string;
    clientName?: string;
    opposingParty?: string;
    matterType?: string;
    jurisdiction?: string;
    notes?: string;
  },
  userId: string,
): CaseRecord {
  const caseId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO cases (case_id, user_id, case_number, title, client_name, opposing_party, matter_type, jurisdiction, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    caseId,
    userId,
    input.caseNumber.trim(),
    input.title.trim(),
    (input.clientName ?? '').trim(),
    (input.opposingParty ?? '').trim(),
    (input.matterType ?? 'Litigation').trim(),
    (input.jurisdiction ?? '').trim(),
    (input.notes ?? '').trim(),
    now,
    now,
  );
  return getCaseById(caseId, userId)!;
}

export function deleteCaseAndAssets(caseId: string, userId: string): boolean {
  const target = getCaseById(caseId, userId);
  if (!target) return false;

  const files = db
    .prepare('SELECT original_file_path, extracted_audio_path, report_path FROM media_files WHERE case_id = ? AND user_id = ?')
    .all(caseId, userId) as Array<{
    original_file_path: string;
    extracted_audio_path: string | null;
    report_path: string | null;
  }>;

  for (const file of files) {
    const pathsToDelete = [
      file.original_file_path,
      file.extracted_audio_path,
      file.report_path,
    ].filter((p): p is string => Boolean(p));

    for (const relPath of pathsToDelete) {
      try {
        const fullPath = resolveFromStorageRoot(relPath);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Ignore missing artifacts
      }
    }
  }

  const info = db.prepare('DELETE FROM cases WHERE case_id = ? AND user_id = ?').run(caseId, userId);
  return info.changes > 0;
}

export function insertMediaFile(params: {
  id: string;
  userId: string;
  caseId: string;
  originalFilename: string;
  storedFilename: string;
  mediaType: 'audio' | 'video';
  fileFormat: string;
  mimeType: string;
  fileSize: number;
  durationSeconds: number;
  originalFilePath: string;
  extractedAudioPath: string | null;
  processingStatus: ProcessingStatus;
  transcriptionStatus: TranscriptionStatus;
  reportPath: string | null;
  errorMessage: string | null;
  formatNotice?: string | null;
}): MediaFileRow {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(
    now.getTime() + STORAGE_CONFIG.retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  db.prepare(`
    INSERT INTO media_files (
      id, user_id, case_id, original_filename, stored_filename, media_type, file_format, mime_type,
      file_size, duration_seconds, upload_date, original_file_path, extracted_audio_path,
      processing_status, transcription_status, report_path, error_message, format_notice,
      retention_expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.id,
    params.userId,
    params.caseId,
    params.originalFilename,
    params.storedFilename,
    params.mediaType,
    params.fileFormat,
    params.mimeType,
    params.fileSize,
    params.durationSeconds,
    nowIso,
    params.originalFilePath,
    params.extractedAudioPath,
    params.processingStatus,
    params.transcriptionStatus,
    params.reportPath,
    params.errorMessage,
    params.formatNotice ?? null,
    expiresAt,
    nowIso,
    nowIso,
  );

  db.prepare('UPDATE cases SET updated_at = ? WHERE case_id = ?').run(nowIso, params.caseId);
  return getMediaFileRowById(params.id)!;
}

export function updateMediaFileStatus(
  id: string,
  updates: Partial<{
    mediaType: 'audio' | 'video';
    fileFormat: string;
    mimeType: string;
    durationSeconds: number;
    extractedAudioPath: string | null;
    processingStatus: ProcessingStatus;
    transcriptionStatus: TranscriptionStatus;
    reportPath: string | null;
    errorMessage: string | null;
    formatNotice: string | null;
  }>,
): void {
  const existing = getMediaFileRowById(id);
  if (!existing) return;

  const nowIso = new Date().toISOString();
  db.prepare(`
    UPDATE media_files SET
      media_type = ?,
      file_format = ?,
      mime_type = ?,
      duration_seconds = ?,
      extracted_audio_path = ?,
      processing_status = ?,
      transcription_status = ?,
      report_path = ?,
      error_message = ?,
      format_notice = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    updates.mediaType ?? existing.media_type,
    updates.fileFormat ?? existing.file_format,
    updates.mimeType ?? existing.mime_type,
    updates.durationSeconds ?? existing.duration_seconds,
    updates.extractedAudioPath !== undefined ? updates.extractedAudioPath : existing.extracted_audio_path,
    updates.processingStatus ?? existing.processing_status,
    updates.transcriptionStatus ?? existing.transcription_status,
    updates.reportPath !== undefined ? updates.reportPath : existing.report_path,
    updates.errorMessage !== undefined ? updates.errorMessage : existing.error_message,
    updates.formatNotice !== undefined ? updates.formatNotice : existing.format_notice,
    nowIso,
    id,
  );
}

export function getMediaFileRowById(id: string, userId?: string): MediaFileRow | null {
  const row = (
    userId
      ? db.prepare('SELECT * FROM media_files WHERE id = ? AND user_id = ?').get(id, userId)
      : db.prepare('SELECT * FROM media_files WHERE id = ?').get(id)
  ) as MediaFileRow | undefined;
  return row ?? null;
}

function safeJsonParseArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function listPublicMediaFiles(userId: string, caseId?: string): PublicMediaFile[] {
  const rows = (
    caseId
      ? db
          .prepare(`
            SELECT m.*, c.case_number, c.title AS case_title,
              a.contradictions_json, a.risk_indicators_json, a.speakers_json
            FROM media_files m
            JOIN cases c ON c.case_id = m.case_id
            LEFT JOIN legal_analyses a ON a.file_id = m.id
            WHERE m.user_id = ? AND m.case_id = ?
            ORDER BY m.upload_date DESC
          `)
          .all(userId, caseId)
      : db
          .prepare(`
            SELECT m.*, c.case_number, c.title AS case_title,
              a.contradictions_json, a.risk_indicators_json, a.speakers_json
            FROM media_files m
            JOIN cases c ON c.case_id = m.case_id
            LEFT JOIN legal_analyses a ON a.file_id = m.id
            WHERE m.user_id = ?
            ORDER BY m.upload_date DESC
          `)
          .all(userId)
  ) as Array<
    MediaFileRow & {
      case_number: string;
      case_title: string;
      contradictions_json?: string;
      risk_indicators_json?: string;
      speakers_json?: string;
    }
  >;

  return rows.map((row) => ({
    id: row.id,
    caseId: row.case_id,
    caseNumber: row.case_number,
    caseTitle: row.case_title,
    filename: row.original_filename,
    mediaType: row.media_type,
    fileFormat: row.file_format,
    mimeType: row.mime_type,
    fileSize: row.file_size,
    durationSeconds: row.duration_seconds,
    uploadDate: row.upload_date,
    processingStatus: row.processing_status,
    transcriptionStatus: row.transcription_status,
    hasOriginalFile: Boolean(row.original_file_path),
    hasExtractedAudio: Boolean(row.extracted_audio_path),
    hasReport: Boolean(row.report_path),
    errorMessage: row.error_message,
    formatNotice: row.format_notice ?? null,
    retentionExpiresAt: row.retention_expires_at,
    contradictionCount: safeJsonParseArray(row.contradictions_json).length,
    riskCount: safeJsonParseArray(row.risk_indicators_json).length,
    speakerCount: safeJsonParseArray(row.speakers_json).length,
  }));
}

export function getPublicMediaFileById(id: string, userId?: string): PublicMediaFile | null {
  const row = (
    userId
      ? db
          .prepare(`
            SELECT m.*, c.case_number, c.title AS case_title,
              a.contradictions_json, a.risk_indicators_json, a.speakers_json
            FROM media_files m
            JOIN cases c ON c.case_id = m.case_id
            LEFT JOIN legal_analyses a ON a.file_id = m.id
            WHERE m.id = ? AND m.user_id = ?
          `)
          .get(id, userId)
      : db
          .prepare(`
            SELECT m.*, c.case_number, c.title AS case_title,
              a.contradictions_json, a.risk_indicators_json, a.speakers_json
            FROM media_files m
            JOIN cases c ON c.case_id = m.case_id
            LEFT JOIN legal_analyses a ON a.file_id = m.id
            WHERE m.id = ?
          `)
          .get(id)
  ) as
    | (MediaFileRow & {
        case_number: string;
        case_title: string;
        contradictions_json?: string;
        risk_indicators_json?: string;
        speakers_json?: string;
      })
    | undefined;

  if (!row) return null;

  return {
    id: row.id,
    caseId: row.case_id,
    caseNumber: row.case_number,
    caseTitle: row.case_title,
    filename: row.original_filename,
    mediaType: row.media_type,
    fileFormat: row.file_format,
    mimeType: row.mime_type,
    fileSize: row.file_size,
    durationSeconds: row.duration_seconds,
    uploadDate: row.upload_date,
    processingStatus: row.processing_status,
    transcriptionStatus: row.transcription_status,
    hasOriginalFile: Boolean(row.original_file_path),
    hasExtractedAudio: Boolean(row.extracted_audio_path),
    hasReport: Boolean(row.report_path),
    errorMessage: row.error_message,
    formatNotice: row.format_notice ?? null,
    retentionExpiresAt: row.retention_expires_at,
    contradictionCount: safeJsonParseArray(row.contradictions_json).length,
    riskCount: safeJsonParseArray(row.risk_indicators_json).length,
    speakerCount: safeJsonParseArray(row.speakers_json).length,
  };
}

export function saveLegalAnalysis(record: Omit<LegalAnalysisRecord, 'createdAt'>): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO legal_analyses (
      file_id, case_id, raw_transcript, transcript_segments_json, speakers_json,
      legal_entities_json, evidence_references_json, contradictions_json,
      risk_indicators_json, case_summary, structured_report_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_id) DO UPDATE SET
      raw_transcript = excluded.raw_transcript,
      transcript_segments_json = excluded.transcript_segments_json,
      speakers_json = excluded.speakers_json,
      legal_entities_json = excluded.legal_entities_json,
      evidence_references_json = excluded.evidence_references_json,
      contradictions_json = excluded.contradictions_json,
      risk_indicators_json = excluded.risk_indicators_json,
      case_summary = excluded.case_summary,
      structured_report_json = excluded.structured_report_json,
      created_at = excluded.created_at
  `).run(
    record.fileId,
    record.caseId,
    record.rawTranscript,
    JSON.stringify(record.transcriptSegments),
    JSON.stringify(record.speakers),
    JSON.stringify(record.legalEntities),
    JSON.stringify(record.evidenceReferences),
    JSON.stringify(record.contradictions),
    JSON.stringify(record.riskIndicators),
    record.caseSummary,
    record.structuredReport ? JSON.stringify(record.structuredReport) : null,
    now,
  );
}

export function getLegalAnalysisByFileId(fileId: string, userId?: string): LegalAnalysisRecord | null {
  const row = (
    userId
      ? db
          .prepare(`
            SELECT a.*
            FROM legal_analyses a
            JOIN media_files m ON m.id = a.file_id
            WHERE a.file_id = ? AND m.user_id = ?
          `)
          .get(fileId, userId)
      : db.prepare('SELECT * FROM legal_analyses WHERE file_id = ?').get(fileId)
  ) as
    | {
        file_id: string;
        case_id: string;
        raw_transcript: string;
        transcript_segments_json: string;
        speakers_json: string;
        legal_entities_json: string;
        evidence_references_json: string;
        contradictions_json: string;
        risk_indicators_json: string;
        case_summary: string;
        structured_report_json: string | null;
        created_at: string;
      }
    | undefined;

  if (!row) return null;

  let structuredReport: StructuredLegalReport | null = null;
  if (row.structured_report_json) {
    try {
      structuredReport = JSON.parse(row.structured_report_json) as StructuredLegalReport;
    } catch {
      structuredReport = null;
    }
  }

  return {
    fileId: row.file_id,
    caseId: row.case_id,
    rawTranscript: row.raw_transcript,
    transcriptSegments: safeJsonParseArray<TranscriptSegment>(row.transcript_segments_json),
    speakers: safeJsonParseArray<SpeakerProfile>(row.speakers_json),
    legalEntities: safeJsonParseArray<LegalEntity>(row.legal_entities_json),
    evidenceReferences: safeJsonParseArray<EvidenceReference>(row.evidence_references_json),
    contradictions: safeJsonParseArray<StatementContradiction>(row.contradictions_json),
    riskIndicators: safeJsonParseArray<LegalRiskIndicator>(row.risk_indicators_json),
    caseSummary: row.case_summary,
    structuredReport,
    createdAt: row.created_at,
  };
}

export function deleteMediaFileAndAssets(id: string, userId?: string): boolean {
  const existing = getMediaFileRowById(id, userId);
  if (!existing) return false;

  const pathsToDelete = [
    existing.original_file_path,
    existing.extracted_audio_path,
    existing.report_path,
  ].filter((p): p is string => Boolean(p));

  for (const relPath of pathsToDelete) {
    try {
      const fullPath = resolveFromStorageRoot(relPath);
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      // Ignore missing or already-removed local artifacts
    }
  }

  const info = userId
    ? db.prepare('DELETE FROM media_files WHERE id = ? AND user_id = ?').run(id, userId)
    : db.prepare('DELETE FROM media_files WHERE id = ?').run(id);
  return info.changes > 0;
}

export function getDashboardStats(userId: string): {
  totalFiles: number;
  completedFiles: number;
  totalCases: number;
  totalContradictions: number;
  totalRiskIndicators: number;
  totalStorageBytes: number;
  maxFileSizeMb: number;
  retentionDays: number;
} {
  const filesStats = db.prepare(`
    SELECT
      COUNT(*) AS total_files,
      SUM(CASE WHEN transcription_status = 'completed' THEN 1 ELSE 0 END) AS completed_files,
      COALESCE(SUM(file_size), 0) AS total_bytes
    FROM media_files
    WHERE user_id = ?
  `).get(userId) as { total_files: number; completed_files: number | null; total_bytes: number };

  const caseStats = db.prepare('SELECT COUNT(*) AS total_cases FROM cases WHERE user_id = ?').get(userId) as {
    total_cases: number;
  };

  const analyses = db.prepare(`
    SELECT a.contradictions_json, a.risk_indicators_json
    FROM legal_analyses a
    JOIN media_files m ON m.id = a.file_id
    WHERE m.user_id = ?
  `).all(userId) as Array<{
    contradictions_json: string;
    risk_indicators_json: string;
  }>;

  let totalContradictions = 0;
  let totalRiskIndicators = 0;
  for (const row of analyses) {
    totalContradictions += safeJsonParseArray(row.contradictions_json).length;
    totalRiskIndicators += safeJsonParseArray(row.risk_indicators_json).length;
  }

  return {
    totalFiles: filesStats.total_files,
    completedFiles: filesStats.completed_files ?? 0,
    totalCases: caseStats.total_cases,
    totalContradictions,
    totalRiskIndicators,
    totalStorageBytes: filesStats.total_bytes,
    maxFileSizeMb: STORAGE_CONFIG.maxFileSizeMb,
    retentionDays: STORAGE_CONFIG.retentionDays,
  };
}

export function listInterruptedMediaFiles(): MediaFileRow[] {
  return db
    .prepare(
      `SELECT * FROM media_files
       WHERE processing_status IN ('uploaded', 'validating', 'extracting_audio')
          OR transcription_status IN ('pending', 'transcribing', 'analyzing')`,
    )
    .all() as MediaFileRow[];
}

export function enforceRetentionPolicy(): number {
  const nowIso = new Date().toISOString();
  const expiredRows = db
    .prepare('SELECT id FROM media_files WHERE retention_expires_at < ?')
    .all(nowIso) as Array<{ id: string }>;

  let removedCount = 0;
  for (const row of expiredRows) {
    if (deleteMediaFileAndAssets(row.id)) {
      removedCount += 1;
    }
  }
  return removedCount;
}

export interface UploadSessionRecord {
  uploadSessionId: string;
  userId: string;
  caseId: string;
  displayFilename: string;
  mimeType: string;
  expectedSize: number;
  chunkSizeBytes: number;
  totalChunks: number;
  receivedIndices: number[];
  bytesReceived: number;
  tempPath: string;
  createdAt: string;
  updatedAt: string;
}

function mapUploadSessionRow(row: {
  upload_session_id: string;
  user_id: string;
  case_id: string;
  display_filename: string;
  mime_type: string;
  expected_size: number;
  chunk_size_bytes: number;
  total_chunks: number;
  received_indices_json: string;
  bytes_received: number;
  temp_path: string;
  created_at: string;
  updated_at: string;
}): UploadSessionRecord {
  return {
    uploadSessionId: row.upload_session_id,
    userId: row.user_id,
    caseId: row.case_id,
    displayFilename: row.display_filename,
    mimeType: row.mime_type,
    expectedSize: row.expected_size,
    chunkSizeBytes: row.chunk_size_bytes,
    totalChunks: row.total_chunks,
    receivedIndices: safeJsonParseArray<number>(row.received_indices_json),
    bytesReceived: row.bytes_received,
    tempPath: row.temp_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createUploadSession(input: {
  uploadSessionId: string;
  userId: string;
  caseId: string;
  displayFilename: string;
  mimeType: string;
  expectedSize: number;
  chunkSizeBytes: number;
  totalChunks: number;
  tempPath: string;
}): UploadSessionRecord {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO upload_sessions (
      upload_session_id, user_id, case_id, display_filename, mime_type,
      expected_size, chunk_size_bytes, total_chunks, received_indices_json,
      bytes_received, temp_path, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, ?)
  `).run(
    input.uploadSessionId,
    input.userId,
    input.caseId,
    input.displayFilename,
    input.mimeType,
    input.expectedSize,
    input.chunkSizeBytes,
    input.totalChunks,
    input.tempPath,
    now,
    now,
  );
  return getUploadSession(input.uploadSessionId)!;
}

export function getUploadSession(uploadSessionId: string): UploadSessionRecord | null {
  const row = db
    .prepare('SELECT * FROM upload_sessions WHERE upload_session_id = ?')
    .get(uploadSessionId) as
    | {
        upload_session_id: string;
        user_id: string;
        case_id: string;
        display_filename: string;
        mime_type: string;
        expected_size: number;
        chunk_size_bytes: number;
        total_chunks: number;
        received_indices_json: string;
        bytes_received: number;
        temp_path: string;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  return row ? mapUploadSessionRow(row) : null;
}

export function recordUploadChunk(
  uploadSessionId: string,
  chunkIndex: number,
  chunkSize: number,
): UploadSessionRecord | null {
  const tx = db.transaction(() => {
    const existing = getUploadSession(uploadSessionId);
    if (!existing) return null;

    const indexSet = new Set(existing.receivedIndices);
    const isNew = !indexSet.has(chunkIndex);
    if (isNew) {
      indexSet.add(chunkIndex);
    }

    const updatedIndices = Array.from(indexSet).sort((a, b) => a - b);
    const newBytes = isNew ? existing.bytesReceived + chunkSize : existing.bytesReceived;
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE upload_sessions
      SET received_indices_json = ?, bytes_received = ?, updated_at = ?
      WHERE upload_session_id = ?
    `).run(JSON.stringify(updatedIndices), newBytes, now, uploadSessionId);

    return getUploadSession(uploadSessionId);
  });

  return tx();
}

export function deleteUploadSession(uploadSessionId: string): void {
  db.prepare('DELETE FROM upload_sessions WHERE upload_session_id = ?').run(uploadSessionId);
}

export function pruneStaleUploadSessions(cutoffIso: string): string[] {
  const stale = db
    .prepare('SELECT upload_session_id, temp_path FROM upload_sessions WHERE updated_at < ?')
    .all(cutoffIso) as Array<{ upload_session_id: string; temp_path: string }>;

  const tempPaths: string[] = [];
  for (const row of stale) {
    tempPaths.push(row.temp_path);
    db.prepare('DELETE FROM upload_sessions WHERE upload_session_id = ?').run(row.upload_session_id);
  }
  return tempPaths;
}

