import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STORAGE_CONFIG } from './config.ts';
import type {
  CaseRecord,
  EvidenceReference,
  LegalAnalysisRecord,
  LegalEntity,
  LegalRiskIndicator,
  SpeakerProfile,
  StatementContradiction,
  StructuredLegalReport,
  TranscriptSegment,
} from './db.ts';
import { splitWavIntoChunks } from './media.ts';

export type AiPipelineStageKey =
  | 'transcription'
  | 'timestamps'
  | 'diarization'
  | 'entities'
  | 'evidence'
  | 'contradictions'
  | 'summarization'
  | 'report';

function getApiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured. Open Settings > Secrets in AI Studio (or set GEMINI_API_KEY in your environment) to enable real speech-to-text transcription and legal analysis.',
    );
  }
  return key;
}

let cachedAi: GoogleGenAI | null = null;
let cachedAudioAi: GoogleGenAI | null = null;
let cachedKey = '';

function getClients(): { ai: GoogleGenAI; audioAi: GoogleGenAI } {
  const apiKey = getApiKey();
  if (!cachedAi || !cachedAudioAi || cachedKey !== apiKey) {
    cachedKey = apiKey;
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        timeout: 90_000,
      },
    });
    cachedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        timeout: 90_000,
      },
    });
  }
  return { ai: cachedAi, audioAi: cachedAudioAi };
}

function parseJsonResponse<T>(rawText: string | undefined): T {
  const trimmed = (rawText ?? '').trim();
  const stripped = trimmed
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(stripped || '{}') as T;
}

function formatSecondsToTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function isAuthOrKeyError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  const status =
    (err as { status?: number; statusCode?: number } | null)?.status ??
    (err as { status?: number; statusCode?: number } | null)?.statusCode;
  return (
    status === 401 ||
    status === 403 ||
    raw.includes('API_KEY_INVALID') ||
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('not configured')
  );
}

function isRateLimitError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  const status =
    (err as { status?: number; statusCode?: number } | null)?.status ??
    (err as { status?: number; statusCode?: number } | null)?.statusCode;
  return (
    status === 429 ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    raw.includes('too_many_requests') ||
    raw.includes('429')
  );
}

function isTransientServiceError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  const status =
    (err as { status?: number; statusCode?: number } | null)?.status ??
    (err as { status?: number; statusCode?: number } | null)?.statusCode;
  return (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    raw.includes('503') ||
    raw.includes('502') ||
    raw.includes('504') ||
    raw.includes('UNAVAILABLE') ||
    raw.includes('service_unavailable') ||
    raw.includes('high demand') ||
    raw.includes('DEADLINE_EXCEEDED') ||
    raw.includes('ETIMEDOUT') ||
    raw.includes('ECONNRESET')
  );
}

function formatGeminiError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (isAuthOrKeyError(err)) {
    return new Error(
      'Gemini API authentication failed. Please verify your GEMINI_API_KEY in Settings > Secrets.',
    );
  }
  if (isRateLimitError(err)) {
    return new Error(
      'Gemini API rate limit or quota reached (429). Please retry shortly or select a billing-enabled API key in Settings > Secrets.',
    );
  }
  if (isTransientServiceError(err)) {
    return new Error(
      'Gemini AI service is temporarily busy (503). Please click Retry to re-run transcription and analysis from the extracted WAV audio.',
    );
  }
  return err instanceof Error ? err : new Error(raw);
}

async function withRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isAuthOrKeyError(err) || isRateLimitError(err) || attempt === retries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  throw lastErr;
}

let hydrogenCooldownUntil = 0;

async function createLegalInteractionWithFallback(
  ai: GoogleGenAI,
  params: {
    input: Parameters<GoogleGenAI['interactions']['create']>[0]['input'];
    system_instruction: string;
    response_format: Parameters<GoogleGenAI['interactions']['create']>[0]['response_format'];
  },
) {
  const skipHydrogen = Date.now() < hydrogenCooldownUntil;
  if (!skipHydrogen) {
    try {
      return await withRetry(
        () =>
          ai.interactions.create({
            model: 'gemini-4-hydrogen',
            input: params.input,
            system_instruction: params.system_instruction,
            generation_config: { thinking_level: 'low' },
            store: false,
            response_format: params.response_format,
          }),
        1,
      );
    } catch (err) {
      if (!isRateLimitError(err) && !isTransientServiceError(err)) {
        throw formatGeminiError(err);
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isDailyQuota = msg.includes('per day') || msg.includes('20 requests');
      // Short cooldown on 503/transient demand, longer cooldown on 429 quota
      hydrogenCooldownUntil =
        Date.now() + (isDailyQuota ? 6 * 60 * 60 * 1000 : isRateLimitError(err) ? 10 * 60 * 1000 : 2 * 60 * 1000);
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await ai.interactions.create({
        model: 'gemini-3.5-flash-lite',
        input: params.input,
        system_instruction: params.system_instruction,
        store: false,
        response_format: params.response_format,
      });
    } catch (fallbackErr) {
      const msg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      const isDailyQuota = msg.includes('per day') || msg.includes('limit: 20');
      if ((isRateLimitError(fallbackErr) || isTransientServiceError(fallbackErr)) && !isDailyQuota && attempt < 2) {
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
        continue;
      }
      throw formatGeminiError(fallbackErr);
    }
  }
  throw new Error('Gemini API request failed after retries.');
}

async function transcribeChunkVerbatim(audioAi: GoogleGenAI, wavBase64: string): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const interaction = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data: wavBase64,
            mime_type: 'audio/wav',
          },
          {
            type: 'text',
            text: 'Transcribe all spoken words verbatim in this legal recording. Preserve exact wording, names, numbers, dates, and legal terms. If there is no intelligible speech, respond with an empty string.',
          },
        ],
        store: false,
      });
      return interaction.output_text?.trim() ?? '';
    } catch (err) {
      if (isAuthOrKeyError(err)) {
        throw formatGeminiError(err);
      }
      if ((isRateLimitError(err) || isTransientServiceError(err)) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      // Fallback handled by multimodal audio diarization step below if transcribe endpoint is unavailable
      return '';
    }
  }
  return '';
}

interface DiarizationChunkResult {
  segments: Array<{
    startSeconds: number;
    endSeconds: number;
    speakerId: string;
    speakerName: string;
    speakerRole: string;
    speakerConfidence: 'identified' | 'uncertain';
    text: string;
  }>;
  speakers: Array<{
    speakerId: string;
    label: string;
    inferredRole: string;
    confidence: 'identified' | 'uncertain';
    notes: string;
  }>;
}

async function diarizeAudioChunk(
  ai: GoogleGenAI,
  wavBase64: string,
  verbatimHint: string,
  chunkDurationHint: number,
  knownSpeakers: SpeakerProfile[],
): Promise<DiarizationChunkResult> {
  const speakerContinuityNote =
    knownSpeakers.length > 0
      ? `Previously identified speakers in earlier segments of this recording (reuse these exact speakerId, label, and inferredRole values when the same voices speak):\n${knownSpeakers
          .map((s) => `- ${s.speakerId}: ${s.label} (${s.inferredRole}, confidence=${s.confidence ?? 'identified'})`)
          .join('\n')}`
      : 'Assign consistent speaker identifiers (SPEAKER_1, SPEAKER_2, etc.) across all turns.';

  const promptText = [
    'Analyze this legal audio recording carefully.',
    verbatimHint
      ? `Verbatim speech-to-text transcript (preserve original spoken words accurately):\n"""\n${verbatimHint}\n"""`
      : 'Transcribe every spoken utterance verbatim from the audio.',
    speakerContinuityNote,
    'Identify distinct speakers (e.g., Counsel, Witness, Deponent, Judge, Client, Court Reporter, Interviewer) and segment the conversation chronologically with accurate startSeconds and endSeconds timestamps relative to the start of this audio clip.',
    'CRITICAL SPEAKER IDENTIFICATION RULE: If a speaker\'s name or legal role is not explicitly stated or cannot be reliably determined from the audio, set speakerConfidence/confidence to "uncertain" and use an explicit placeholder such as "Speaker 1 (Unidentified)" and role "Unidentified Participant" — NEVER guess or fabricate a person\'s name or title.',
    `Total audio clip duration is approximately ${Math.round(chunkDurationHint)} seconds. Ensure timestamps fall within [0, ${Math.max(1, Math.ceil(chunkDurationHint))}].`,
    'If the audio has no intelligible speech (for example, purely instrumental tone or silence), return empty segments and speakers arrays.',
  ].join('\n\n');

  const interaction = await createLegalInteractionWithFallback(ai, {
    input: [
      {
        type: 'audio',
        mime_type: 'audio/wav',
        data: wavBase64,
      },
      {
        type: 'text',
        text: promptText,
      },
    ],
    system_instruction:
      'You are a certified legal transcriptionist and forensic audio analyst. Produce accurate, verbatim, speaker-diarized transcript segments with timestamps directly from the audio. Never invent dialogue, names, or roles not supported by the audio.',
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          segments: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                startSeconds: { type: 'number' },
                endSeconds: { type: 'number' },
                speakerId: { type: 'string' },
                speakerName: { type: 'string' },
                speakerRole: { type: 'string' },
                speakerConfidence: { type: 'string', enum: ['identified', 'uncertain'] },
                text: { type: 'string' },
              },
              required: [
                'startSeconds',
                'endSeconds',
                'speakerId',
                'speakerName',
                'speakerRole',
                'speakerConfidence',
                'text',
              ],
            },
          },
          speakers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                speakerId: { type: 'string' },
                label: { type: 'string' },
                inferredRole: { type: 'string' },
                confidence: { type: 'string', enum: ['identified', 'uncertain'] },
                notes: { type: 'string' },
              },
              required: ['speakerId', 'label', 'inferredRole', 'confidence', 'notes'],
            },
          },
        },
        required: ['segments', 'speakers'],
      },
    },
  });

  const parsed = parseJsonResponse<Partial<DiarizationChunkResult>>(interaction.output_text);
  return {
    segments: Array.isArray(parsed.segments) ? parsed.segments : [],
    speakers: Array.isArray(parsed.speakers) ? parsed.speakers : [],
  };
}

interface LegalInsightsResult {
  legalEntities: LegalEntity[];
  evidenceReferences: EvidenceReference[];
  contradictions: StatementContradiction[];
  riskIndicators: LegalRiskIndicator[];
  caseSummary: string;
  executiveOverview: string;
  proceduralPosture: string;
  keyAdmissionsAndFindings: string[];
  credibilityAssessment: string;
  evidentiaryChecklist: string[];
  recommendedNextSteps: string[];
}

async function analyzeLegalTranscript(
  ai: GoogleGenAI,
  segments: TranscriptSegment[],
  caseRecord: CaseRecord,
  filename: string,
  mediaFormat: string,
  durationSeconds: number,
): Promise<LegalInsightsResult> {
  if (segments.length === 0) {
    return {
      legalEntities: [],
      evidenceReferences: [],
      contradictions: [],
      riskIndicators: [
        {
          id: 'risk-no-speech',
          category: 'Audio Quality / Completeness',
          severity: 'medium',
          title: 'No intelligible speech detected in recording',
          description:
            'Audio extraction completed cleanly, but no spoken testimony or dialogue was detected in the waveform.',
          timestamp: '00:00',
          recommendation:
            'Verify whether the recording is non-verbal ambient audio, muted microphone capture, or requires manual review.',
        },
      ],
      caseSummary: `Recording "${filename}" (${mediaFormat}, ${formatSecondsToTimestamp(durationSeconds)}) was validated and converted to 16kHz PCM WAV, but contained no intelligible spoken dialogue for legal entity or contradiction extraction.`,
      executiveOverview:
        'Audio stream extracted successfully; no spoken statements were present in the recording.',
      proceduralPosture: `Matter ${caseRecord.caseNumber} — ${caseRecord.title}`,
      keyAdmissionsAndFindings: ['No spoken statements detected in recording.'],
      credibilityAssessment: 'Not applicable — no spoken testimony recorded.',
      evidentiaryChecklist: ['Confirm source recording audio track integrity with custodian.'],
      recommendedNextSteps: ['Verify original recording microphone channel or upload alternate capture.'],
    };
  }

  const formattedTranscript = segments
    .map(
      (s) =>
        `[${s.startTime} - ${s.endTime}] ${s.speakerName} (${s.speakerRole}${s.speakerConfidence === 'uncertain' ? ', uncertain identity' : ''}): ${s.text}`,
    )
    .join('\n');

  const prompt = [
    `Case Context: ${caseRecord.caseNumber} | ${caseRecord.title} | Client: ${caseRecord.clientName || 'N/A'} | Opposing: ${caseRecord.opposingParty || 'N/A'} | Matter Type: ${caseRecord.matterType}`,
    `Recording: ${filename} (${mediaFormat}, duration ${formatSecondsToTimestamp(durationSeconds)})`,
    `Timestamped Speaker-Diarized Transcript:\n"""\n${formattedTranscript}\n"""`,
    [
      'Perform a thorough legal intelligence analysis strictly grounded in the transcript above:',
      '1. Legal Entities: extract people, organizations, statutes, dates, monetary figures, locations, and case references actually mentioned, with exact firstMentionTime and verbatim supportingQuote.',
      '2. Evidence & Important Statements: extract only exhibits, contracts, documents, communications, or key factual statements explicitly referenced in the transcript, with speaker, exact timestamp, and verbatim supportingQuote. NEVER fabricate evidence.',
      '3. Contradiction Detection: identify direct inconsistencies or conflicting statements across timestamps, citing exact statementA/statementB quotes, speakers, and timestamps. Return [] if none exist.',
      '4. Legal Risk Indicators: identify admissions, privilege issues, timeline gaps, or compliance risks grounded in specific timestamps.',
      '5. Legal Case Summarization & Structured Assessment: summarize the recording accurately without extrapolating unstated facts.',
    ].join('\n'),
  ].join('\n\n');

  const interaction = await createLegalInteractionWithFallback(ai, {
    input: prompt,
    system_instruction:
      'You are a senior litigation analyst and legal counsel assistant. Every entity, evidence citation, contradiction, and risk indicator MUST be strictly grounded in verbatim transcript text and exact timestamps from the provided transcript. Never fabricate facts, exhibits, or contradictions.',
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          legalEntities: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                category: {
                  type: 'string',
                  enum: ['Person', 'Organization', 'Statute', 'Date', 'Monetary', 'Location', 'CaseRef'],
                },
                context: { type: 'string' },
                firstMentionTime: { type: 'string' },
                supportingQuote: { type: 'string' },
              },
              required: ['name', 'category', 'context', 'firstMentionTime', 'supportingQuote'],
            },
          },
          evidenceReferences: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                referenceType: { type: 'string' },
                description: { type: 'string' },
                timestamp: { type: 'string' },
                speaker: { type: 'string' },
                supportingQuote: { type: 'string' },
              },
              required: ['title', 'referenceType', 'description', 'timestamp', 'speaker', 'supportingQuote'],
            },
          },
          contradictions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                severity: { type: 'string', enum: ['low', 'medium', 'high'] },
                topic: { type: 'string' },
                statementA: { type: 'string' },
                speakerA: { type: 'string' },
                timestampA: { type: 'string' },
                statementB: { type: 'string' },
                speakerB: { type: 'string' },
                timestampB: { type: 'string' },
                analysis: { type: 'string' },
              },
              required: [
                'id',
                'severity',
                'topic',
                'statementA',
                'speakerA',
                'timestampA',
                'statementB',
                'speakerB',
                'timestampB',
                'analysis',
              ],
            },
          },
          riskIndicators: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                category: { type: 'string' },
                severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
                title: { type: 'string' },
                description: { type: 'string' },
                timestamp: { type: 'string' },
                recommendation: { type: 'string' },
              },
              required: ['id', 'category', 'severity', 'title', 'description', 'timestamp', 'recommendation'],
            },
          },
          caseSummary: { type: 'string' },
          executiveOverview: { type: 'string' },
          proceduralPosture: { type: 'string' },
          keyAdmissionsAndFindings: { type: 'array', items: { type: 'string' } },
          credibilityAssessment: { type: 'string' },
          evidentiaryChecklist: { type: 'array', items: { type: 'string' } },
          recommendedNextSteps: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'legalEntities',
          'evidenceReferences',
          'contradictions',
          'riskIndicators',
          'caseSummary',
          'executiveOverview',
          'proceduralPosture',
          'keyAdmissionsAndFindings',
          'credibilityAssessment',
          'evidentiaryChecklist',
          'recommendedNextSteps',
        ],
      },
    },
  });

  const parsed = parseJsonResponse<Partial<LegalInsightsResult>>(interaction.output_text);
  return {
    legalEntities: Array.isArray(parsed.legalEntities) ? parsed.legalEntities : [],
    evidenceReferences: Array.isArray(parsed.evidenceReferences) ? parsed.evidenceReferences : [],
    contradictions: Array.isArray(parsed.contradictions) ? parsed.contradictions : [],
    riskIndicators: Array.isArray(parsed.riskIndicators) ? parsed.riskIndicators : [],
    caseSummary: parsed.caseSummary?.trim() || 'Summary unavailable.',
    executiveOverview: parsed.executiveOverview?.trim() || parsed.caseSummary?.trim() || '',
    proceduralPosture:
      parsed.proceduralPosture?.trim() || `Matter ${caseRecord.caseNumber} — ${caseRecord.title}`,
    keyAdmissionsAndFindings: Array.isArray(parsed.keyAdmissionsAndFindings)
      ? parsed.keyAdmissionsAndFindings
      : [],
    credibilityAssessment: parsed.credibilityAssessment?.trim() || '',
    evidentiaryChecklist: Array.isArray(parsed.evidentiaryChecklist) ? parsed.evidentiaryChecklist : [],
    recommendedNextSteps: Array.isArray(parsed.recommendedNextSteps) ? parsed.recommendedNextSteps : [],
  };
}

export async function runTranscriptionAndLegalAnalysis(params: {
  fileId: string;
  wavPath: string;
  durationSeconds: number;
  filename: string;
  mediaFormat: string;
  caseRecord: CaseRecord;
  onProgress?: (
    stage: 'transcribing' | 'analyzing',
    percent: number,
    detail: string,
    aiStageKey?: AiPipelineStageKey,
  ) => void;
}): Promise<{
  analysis: Omit<LegalAnalysisRecord, 'createdAt'>;
  reportRelativePath: string;
}> {
  const { ai, audioAi } = getClients();
  const chunkDir = path.join(STORAGE_CONFIG.tmpDir, `${params.fileId}_chunks`);

  const allSegments: TranscriptSegment[] = [];
  const speakerMap = new Map<string, SpeakerProfile>();
  const rawParts: string[] = [];

  try {
    params.onProgress?.(
      'transcribing',
      10,
      'Stage 4/11: Preparing 16kHz PCM WAV audio for speech-to-text transcription',
      'transcription',
    );
    const chunks = await splitWavIntoChunks(params.wavPath, chunkDir, params.durationSeconds);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const wavBase64 = fs.readFileSync(chunk.chunkPath).toString('base64');

      const basePct = Math.round(15 + (i / chunks.length) * 45);
      params.onProgress?.(
        'transcribing',
        basePct,
        `Stage 4/11: Running verbatim speech-to-text transcription (segment ${i + 1} of ${chunks.length})`,
        'transcription',
      );

      const verbatimHint = await transcribeChunkVerbatim(audioAi, wavBase64);
      if (verbatimHint) {
        rawParts.push(verbatimHint);
      }

      params.onProgress?.(
        'transcribing',
        Math.min(60, basePct + 10),
        `Stage 5-6/11: Generating timestamps & speaker diarization (segment ${i + 1} of ${chunks.length})`,
        'timestamps',
      );

      const diarized = await diarizeAudioChunk(
        ai,
        wavBase64,
        verbatimHint,
        chunk.durationSeconds,
        Array.from(speakerMap.values()),
      );

      params.onProgress?.(
        'transcribing',
        Math.min(65, basePct + 18),
        `Stage 6/11: Speaker diarization completed for segment ${i + 1} of ${chunks.length}`,
        'diarization',
      );

      for (const sp of diarized.speakers) {
        const key = sp.speakerId || sp.label;
        const conf = sp.confidence === 'uncertain' ? 'uncertain' : 'identified';
        if (!speakerMap.has(key)) {
          speakerMap.set(key, {
            speakerId: key,
            label: sp.label || key,
            inferredRole: sp.inferredRole || 'Unidentified Participant',
            confidence: conf,
            speakingTurns: 0,
            notes: sp.notes || '',
          });
        }
      }

      for (const seg of diarized.segments) {
        if (!seg.text?.trim()) continue;
        const absStart = Math.max(0, chunk.offsetSeconds + (seg.startSeconds || 0));
        const absEnd = Math.max(absStart, chunk.offsetSeconds + (seg.endSeconds || absStart));
        const spKey = seg.speakerId || seg.speakerName || 'SPEAKER_1';
        const segConf = seg.speakerConfidence === 'uncertain' ? 'uncertain' : 'identified';

        const existingSpeaker = speakerMap.get(spKey);
        if (existingSpeaker) {
          existingSpeaker.speakingTurns += 1;
          if (segConf === 'uncertain' && existingSpeaker.confidence !== 'identified') {
            existingSpeaker.confidence = 'uncertain';
          }
        } else {
          speakerMap.set(spKey, {
            speakerId: spKey,
            label: seg.speakerName || spKey,
            inferredRole: seg.speakerRole || 'Unidentified Participant',
            confidence: segConf,
            speakingTurns: 1,
            notes: segConf === 'uncertain' ? 'Speaker identity could not be confirmed from audio.' : '',
          });
        }

        allSegments.push({
          id: `seg-${allSegments.length + 1}`,
          startTime: formatSecondsToTimestamp(absStart),
          endTime: formatSecondsToTimestamp(absEnd),
          startSeconds: Number(absStart.toFixed(2)),
          endSeconds: Number(absEnd.toFixed(2)),
          speakerId: spKey,
          speakerName: seg.speakerName || existingSpeaker?.label || spKey,
          speakerRole: seg.speakerRole || existingSpeaker?.inferredRole || 'Unidentified Participant',
          speakerConfidence: segConf,
          text: seg.text.trim(),
        });
      }
    }

    const rawTranscript =
      rawParts.join('\n\n').trim() ||
      allSegments.map((s) => `[${s.startTime}] ${s.speakerName}: ${s.text}`).join('\n');

    params.onProgress?.(
      'analyzing',
      70,
      'Stage 7/11: Extracting legal entities, evidence, contradictions & case summary',
      'entities',
    );

    const insights = await analyzeLegalTranscript(
      ai,
      allSegments,
      params.caseRecord,
      params.filename,
      params.mediaFormat,
      params.durationSeconds,
    );

    params.onProgress?.(
      'analyzing',
      80,
      `Stage 8/11: Extracted ${insights.evidenceReferences.length} evidence reference(s) and key statements`,
      'evidence',
    );

    params.onProgress?.(
      'analyzing',
      85,
      `Stage 9/11: Completed contradiction detection (${insights.contradictions.length} conflict(s) identified)`,
      'contradictions',
    );

    params.onProgress?.(
      'analyzing',
      90,
      'Stage 10/11: Finalized legal case summary and risk assessment',
      'summarization',
    );

    params.onProgress?.(
      'analyzing',
      95,
      'Stage 11/11: Generating structured legal report (JSON & Markdown)',
      'report',
    );

    const reportId = `RPT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const generatedAt = new Date().toISOString();

    const structuredReport: StructuredLegalReport = {
      reportId,
      generatedAt,
      fileId: params.fileId,
      caseId: params.caseRecord.caseId,
      caseNumber: params.caseRecord.caseNumber,
      caseTitle: params.caseRecord.title,
      recordingFilename: params.filename,
      mediaFormat: params.mediaFormat,
      durationSeconds: params.durationSeconds,
      executiveOverview: insights.executiveOverview,
      proceduralPosture: insights.proceduralPosture,
      keyAdmissionsAndFindings: insights.keyAdmissionsAndFindings,
      credibilityAssessment: insights.credibilityAssessment,
      evidentiaryChecklist: insights.evidentiaryChecklist,
      recommendedNextSteps: insights.recommendedNextSteps,
    };

    const reportFilename = `${params.fileId}_report.json`;
    const reportFullPath = path.join(STORAGE_CONFIG.reportsDir, reportFilename);
    const fullReportPayload = {
      report: structuredReport,
      caseSummary: insights.caseSummary,
      rawTranscript,
      speakers: Array.from(speakerMap.values()),
      legalEntities: insights.legalEntities,
      evidenceReferences: insights.evidenceReferences,
      contradictions: insights.contradictions,
      riskIndicators: insights.riskIndicators,
      transcriptSegments: allSegments,
    };
    fs.writeFileSync(reportFullPath, JSON.stringify(fullReportPayload, null, 2), 'utf8');

    const analysis: Omit<LegalAnalysisRecord, 'createdAt'> = {
      fileId: params.fileId,
      caseId: params.caseRecord.caseId,
      rawTranscript,
      transcriptSegments: allSegments,
      speakers: Array.from(speakerMap.values()),
      legalEntities: insights.legalEntities,
      evidenceReferences: insights.evidenceReferences,
      contradictions: insights.contradictions,
      riskIndicators: insights.riskIndicators,
      caseSummary: insights.caseSummary,
      structuredReport,
    };

    return {
      analysis,
      reportRelativePath: path.posix.join('reports', reportFilename),
    };
  } finally {
    if (fs.existsSync(chunkDir)) {
      fs.rmSync(chunkDir, { recursive: true, force: true });
    }
  }
}

export function formatReportAsMarkdown(
  analysis: LegalAnalysisRecord,
  caseRecord: CaseRecord | null,
  filename: string,
  mediaFormat: string,
): string {
  const rpt = analysis.structuredReport;
  const lines: string[] = [
    `# Legal Insight Case Brief & Transcription Report`,
    '',
    `- **Report ID:** ${rpt?.reportId ?? 'N/A'}`,
    `- **Generated:** ${rpt?.generatedAt ?? analysis.createdAt}`,
    `- **Case Number:** ${caseRecord?.caseNumber ?? rpt?.caseNumber ?? 'N/A'}`,
    `- **Case Title:** ${caseRecord?.title ?? rpt?.caseTitle ?? 'N/A'}`,
    `- **Recording:** ${filename} (${mediaFormat})`,
    '',
    `## Executive Case Summary`,
    analysis.caseSummary || 'No summary generated.',
    '',
    `## Structured Legal Assessment`,
    `### Executive Overview`,
    rpt?.executiveOverview || '',
    '',
    `### Procedural Posture`,
    rpt?.proceduralPosture || '',
    '',
    `### Key Admissions & Findings`,
    ...(rpt?.keyAdmissionsAndFindings?.length
      ? rpt.keyAdmissionsAndFindings.map((item) => `- ${item}`)
      : ['- None recorded.']),
    '',
    `### Credibility Assessment`,
    rpt?.credibilityAssessment || '',
    '',
    `## Identified Speakers`,
    ...(analysis.speakers.length
      ? analysis.speakers.map(
          (sp) =>
            `- **${sp.label}** (${sp.inferredRole}${sp.confidence === 'uncertain' ? ' — Uncertain Identity' : ''}) — ${sp.speakingTurns} turns. ${sp.notes}`,
        )
      : ['- No speakers identified.']),
    '',
    `## Statement Contradictions (${analysis.contradictions.length})`,
    ...(analysis.contradictions.length
      ? analysis.contradictions.flatMap((c) => [
          `### [${c.severity.toUpperCase()}] ${c.topic}`,
          `- **Statement A (${c.speakerA} at ${c.timestampA}):** "${c.statementA}"`,
          `- **Statement B (${c.speakerB} at ${c.timestampB}):** "${c.statementB}"`,
          `- **Analysis:** ${c.analysis}`,
          '',
        ])
      : ['- No contradictions detected.']),
    `## Legal Risk Indicators (${analysis.riskIndicators.length})`,
    ...(analysis.riskIndicators.length
      ? analysis.riskIndicators.map(
          (r) =>
            `- **[${r.severity.toUpperCase()}] ${r.title}** (${r.category} @ ${r.timestamp}): ${r.description} *Recommendation: ${r.recommendation}*`,
        )
      : ['- No significant risk indicators detected.']),
    '',
    `## Legal Entities (${analysis.legalEntities.length})`,
    ...(analysis.legalEntities.length
      ? analysis.legalEntities.map(
          (e) =>
            `- **${e.name}** (${e.category}, @ ${e.firstMentionTime}): ${e.context}${e.supportingQuote ? ` — Quote: "${e.supportingQuote}"` : ''}`,
        )
      : ['- None extracted.']),
    '',
    `## Evidence References (${analysis.evidenceReferences.length})`,
    ...(analysis.evidenceReferences.length
      ? analysis.evidenceReferences.map(
          (ev) =>
            `- **${ev.title}** [${ev.referenceType}] (${ev.speaker} @ ${ev.timestamp}): ${ev.description}${ev.supportingQuote ? ` — Quote: "${ev.supportingQuote}"` : ''}`,
        )
      : ['- None detected.']),
    '',
    `## Evidentiary Checklist & Next Steps`,
    ...(rpt?.evidentiaryChecklist?.map((x) => `- [ ] ${x}`) ?? []),
    ...(rpt?.recommendedNextSteps?.map((x) => `- Next: ${x}`) ?? []),
    '',
    `## Timestamped Verbatim Transcript`,
    ...(analysis.transcriptSegments.length
      ? analysis.transcriptSegments.map(
          (s) =>
            `- **[${s.startTime} - ${s.endTime}] ${s.speakerName} (${s.speakerRole}${s.speakerConfidence === 'uncertain' ? ' — Uncertain Identity' : ''}):** ${s.text}`,
        )
      : [analysis.rawTranscript || 'No transcript segments available.']),
  ];
  return lines.join('\n');
}
