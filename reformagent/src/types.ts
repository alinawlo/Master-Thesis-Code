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

  // Deduplication & Review flags
  isAutoMerged?: boolean;
  reviewStatus?: 'auto_merged' | 'reviewed' | 'standalone';
}

export type PipelineStep = 'upload' | 'extract' | 'results' | 'error';

export interface ProcessedDocument {
  id: string;
  name: string;
  processedAt: string;
  proposalCount: number;
  csvBlob?: Blob;
}
