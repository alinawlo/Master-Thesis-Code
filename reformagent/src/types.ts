export type ReformStatus = 'Planned' | 'In Progress' | 'Completed' | 'Unknown';

export interface ReformProposal {
  id: string;
  // Canonical CSV properties (matching Reformvorschlaege_JSA.csv)
  vorschlag: string;
  verbatim: string;
  quelldokument: string;
  seitennummer: string;
  bereich: string;
  cluster?: string;
  verarbeitungsdatum: string;

  // Backward-compatible aliases for legacy prototype code
  goal?: string;
  quotation?: string;
  sourceDocument?: string;
  pageNumber?: string;
  category?: string;
  extractedAt?: string;
  responsibleEntity?: string;
  status?: ReformStatus;
  progressScore?: number;
  statusEvidence?: string;
  confidence?: number;
  isAutoMerged?: boolean;
  reviewStatus?: 'auto_merged' | 'reviewed' | 'standalone';
}

export interface ExtractionResult {
  proposals: ReformProposal[];
  summary: string;
}

export type PipelineStep = 'upload' | 'extract' | 'results' | 'error';

export interface ProcessedDocument {
  id: string;
  name: string;
  processedAt: string;
  proposalCount: number;
  csvBlob?: Blob;
}
