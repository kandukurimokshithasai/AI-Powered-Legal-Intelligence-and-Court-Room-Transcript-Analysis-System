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

export interface CaseRecord {
  caseId: string;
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
  formatNotice?: string | null;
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

export interface JobProgressState {
  fileId: string;
  stage: 'uploaded' | 'validating' | 'extracting_audio' | 'transcribing' | 'analyzing' | 'completed' | 'failed';
  pipelineStep?: number;
  pipelineStepKey?: string;
  extractionProgress: number;
  transcriptionProgress: number;
  detail: string;
  errorMessage: string | null;
  updatedAt: number;
}

export interface DashboardStats {
  totalFiles: number;
  completedFiles: number;
  totalCases: number;
  totalContradictions: number;
  totalRiskIndicators: number;
  totalStorageBytes: number;
  maxFileSizeMb: number;
  retentionDays: number;
}

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  organization: string;
  role: 'admin' | 'counsel';
  createdAt: string;
}

