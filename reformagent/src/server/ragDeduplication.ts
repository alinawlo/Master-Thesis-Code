import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from '@huggingface/transformers';
import { 
  Proposal, 
  ExistingProposal, 
  DuplicateMatch, 
  CheckDuplicatesResult, 
  parseCsvLine, 
  parseCsvRows,
  escapeCsvField 
} from '../types/deduplication';

export type { 
  Proposal, 
  ExistingProposal, 
  DuplicateMatch, 
  CheckDuplicatesResult 
};
export {
  parseCsvLine, 
  parseCsvRows,
  escapeCsvField 
};

export const EMBEDDING_MODEL_NAME = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
export const EMBEDDING_DIMENSION = 384;

let embeddingPipelinePromise: Promise<any> | null = null;

async function getEmbeddingPipeline() {
  if (!embeddingPipelinePromise) {
    console.log(`[ragDeduplication] Initializing local multilingual embedding model: ${EMBEDDING_MODEL_NAME}`);
    embeddingPipelinePromise = pipeline('feature-extraction', EMBEDDING_MODEL_NAME, {
      dtype: 'fp32'
    });
  }
  return embeddingPipelinePromise;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update((text || '').trim().toLowerCase()).digest('hex');
}

export async function getEmbedding(text: string): Promise<number[]> {
  try {
    const extractor = await getEmbeddingPipeline();
    const output = await extractor(text.trim(), { pooling: 'mean', normalize: true });
    return Array.from(output.data);
  } catch (err: any) {
    console.error('Error generating local embedding:', err.message);
    throw err;
  }
}

export function loadEmbeddingsCache(csvsDir: string): Record<string, { embedding: number[]; vorschlag: string }> {
  const cachePath = path.join(csvsDir, '.embeddings_cache.json');
  if (fs.existsSync(cachePath)) {
    try {
      const content = fs.readFileSync(cachePath, 'utf8');
      const parsed = JSON.parse(content);
      // Validate vector dimension (384 for paraphrase-multilingual-MiniLM-L12-v2)
      // If legacy cache has 768-dim Gemini embeddings, invalidate so it auto-re-embeds cleanly
      const firstEntry = Object.values(parsed)[0] as any;
      if (firstEntry && Array.isArray(firstEntry.embedding) && firstEntry.embedding.length !== EMBEDDING_DIMENSION) {
        console.log(`[ragDeduplication] Migrating cache: replacing legacy ${firstEntry.embedding.length}-dim embeddings with ${EMBEDDING_DIMENSION}-dim local multilingual embeddings.`);
        return {};
      }
      return parsed;
    } catch (e) {
      console.error('Error reading embeddings cache:', e);
    }
  }
  return {};
}

export function saveEmbeddingsCache(
  csvsDir: string,
  cache: Record<string, { embedding: number[]; vorschlag: string }>
): void {
  const cachePath = path.join(csvsDir, '.embeddings_cache.json');
  try {
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving embeddings cache:', e);
  }
}

export function loadProcessedHashes(csvsDir: string): Record<string, { hash: string; fileName: string; processedAt: string }> {
  const hashPath = path.join(csvsDir, '.processed_hashes.json');
  if (fs.existsSync(hashPath)) {
    try {
      const content = fs.readFileSync(hashPath, 'utf8');
      const raw = JSON.parse(content);
      const normalized: Record<string, { hash: string; fileName: string; processedAt: string }> = {};
      for (const [key, val] of Object.entries(raw as Record<string, any>)) {
        const fileName = val.fileName || key;
        const hash = val.hash || (key.length === 64 ? key : '');
        normalized[fileName] = {
          hash,
          fileName,
          processedAt: val.processedAt || ''
        };
      }
      return normalized;
    } catch (e) {
      console.error('Error reading processed hashes:', e);
    }
  }
  return {};
}

export function saveProcessedHashes(
  csvsDir: string,
  hashes: Record<string, { hash: string; fileName: string; processedAt: string }>
): void {
  const hashPath = path.join(csvsDir, '.processed_hashes.json');
  try {
    fs.writeFileSync(hashPath, JSON.stringify(hashes, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving processed hashes:', e);
  }
}

export function syncProcessedHashesWithDisk(
  csvsDir: string,
  filesDir: string = path.resolve(process.cwd(), './documents')
): Record<string, { hash: string; fileName: string; processedAt: string }> {
  const processedHashes = loadProcessedHashes(csvsDir);
  const processedDir = path.join(filesDir, 'processed documents');

  if (!fs.existsSync(processedDir)) {
    try {
      fs.mkdirSync(processedDir, { recursive: true });
    } catch {}
    return processedHashes;
  }

  let modified = false;

  // 1. Get all PDF files actually currently present in "processed documents" on disk
  const diskFiles: string[] = [];
  try {
    const rawFiles = fs.readdirSync(processedDir);
    for (const f of rawFiles) {
      if (f.startsWith('.') || !f.toLowerCase().endsWith('.pdf')) continue;
      try {
        if (fs.statSync(path.join(processedDir, f)).isFile()) {
          diskFiles.push(f);
        }
      } catch {}
    }
  } catch (err) {
    console.error('Error reading processedDir:', err);
    return processedHashes;
  }

  const diskFileSet = new Set(diskFiles);

  // 2. Remove entries for files that no longer exist in "processed documents" on disk
  for (const [key, entry] of Object.entries(processedHashes)) {
    const fileName = entry.fileName || key;
    if (!diskFileSet.has(fileName)) {
      delete processedHashes[key];
      modified = true;
    }
  }

  // 3. Add or update hashes for files currently on disk
  for (const fileName of diskFiles) {
    const fullPath = path.join(processedDir, fileName);
    try {
      const stat = fs.statSync(fullPath);
      const existing = processedHashes[fileName];

      // If missing or hash is empty, compute hash
      if (!existing || !existing.hash) {
        const buf = fs.readFileSync(fullPath);
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        processedHashes[fileName] = {
          hash,
          fileName,
          processedAt: stat.mtime.toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })
        };
        modified = true;
      }
    } catch (e) {
      // skip unreadable file
    }
  }

  if (modified) {
    saveProcessedHashes(csvsDir, processedHashes);
  }

  return processedHashes;
}

export function aggregateTags(existingTagStr?: string, incomingTagStr?: string, defaultTag: string = 'Sonstiges'): string {
  const parseTags = (str?: string) => 
    (str || '')
      .split(/[,;]+/)
      .map(t => t.trim())
      .filter(t => Boolean(t) && t.toLowerCase() !== defaultTag.toLowerCase());

  const existingTags = parseTags(existingTagStr);
  const incomingTags = parseTags(incomingTagStr);
  
  const combined = Array.from(new Set([...existingTags, ...incomingTags]));
  if (combined.length === 0) return defaultTag;
  return combined.join(', ');
}

export function loadExistingProposals(csvsDir: string): ExistingProposal[] {
  const proposals: ExistingProposal[] = [];
  if (!fs.existsSync(csvsDir)) return proposals;

  // If reforms_master.csv exists, it is the authoritative master database
  const masterPath = path.join(csvsDir, 'reforms_master.csv');
  const targetFiles = fs.existsSync(masterPath) 
    ? ['reforms_master.csv'] 
    : fs.readdirSync(csvsDir).filter(f => !f.startsWith('.') && path.extname(f).toLowerCase() === '.csv' && !f.endsWith('.bak'));

  for (const file of targetFiles) {
    const filePath = path.join(csvsDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const rows = parseCsvRows(content);
    let currentDataRow = 0;
    for (let idx = 1; idx < rows.length; idx++) {
      const row = rows[idx];
      currentDataRow++;
      if (row.length >= 4) {
        const hasCluster = row.length >= 7;
        proposals.push({
          vorschlag: (row[0] || '').trim(),
          verbatim: (row[1] || '').trim(),
          quelldokument: (row[2] || '').trim(),
          seitennummer: (row[3] || '').trim(),
          bereich: (row[4] || 'Sonstiges').trim(),
          kategorie: (row[4] || 'Sonstiges').trim(),
          cluster: hasCluster ? (row[5] || 'Allgemein').trim() : 'Allgemein',
          verarbeitungsdatum: hasCluster ? (row[6] || '').trim() : (row[5] || '').trim(),
          file,
          rowIndex: currentDataRow
        });
      }
    }
  }
  return proposals;
}

export function deduplicateIntraDocument(proposals: Proposal[]): Proposal[] {
  if (!proposals || proposals.length <= 1) return proposals;

  const result: Proposal[] = [];
  const seenVerbatims = new Map<string, Proposal>();

  for (const p of proposals) {
    const normVerbatim = (p.verbatim || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!normVerbatim) {
      result.push(p);
      continue;
    }

    if (seenVerbatims.has(normVerbatim)) {
      // Intra-document duplicate found (e.g. from chunk boundary overlap or multi-category split)
      const existing = seenVerbatims.get(normVerbatim)!;
      // 1. Combine category / bereich
      const combinedCat = aggregateTags(existing.kategorie || existing.bereich, p.kategorie || p.bereich, 'Sonstiges');
      existing.kategorie = combinedCat;
      existing.bereich = combinedCat;
      // 2. Combine cluster
      existing.cluster = aggregateTags(existing.cluster, p.cluster, 'Allgemein');
      // 3. Keep real page number if one has "nicht angegeben"
      if ((!existing.seitennummer || existing.seitennummer.toLowerCase().includes('nicht')) && p.seitennummer && !p.seitennummer.toLowerCase().includes('nicht')) {
        existing.seitennummer = p.seitennummer;
      }
      // 4. Prefer longer / more informative vorschlag text
      if ((p.vorschlag || '').length > (existing.vorschlag || '').length) {
        existing.vorschlag = p.vorschlag;
      }
    } else {
      seenVerbatims.set(normVerbatim, p);
      result.push(p);
    }
  }

  return result;
}

function normalizeClusterStem(word: string): string {
  const w = word.toLowerCase().trim();
  for (const suffix of ['ien', 'ium', 'ung', 'en', 'e', 'er']) {
    if (w.endsWith(suffix) && w.length > suffix.length + 3) {
      return w.slice(0, -suffix.length);
    }
  }
  return w;
}

export function areClustersCompatible(
  c1?: string, 
  c2?: string, 
  domainIdentical: boolean = true
): boolean {
  const parseClusters = (str?: string) => {
    const wildcards = ['allgemein', 'tbd', 'unknown', 'sonstiges', ''];
    return (str || '')
      .toLowerCase()
      .split(/[,;]+/)
      .map(s => s.trim())
      .filter(s => Boolean(s) && !wildcards.includes(s));
  };

  const c1List = parseClusters(c1);
  const c2List = parseClusters(c2);
  
  // If either side is unclassified / wildcard, allow candidate presentation
  if (c1List.length === 0 || c2List.length === 0) {
    return true;
  }

  // 1. Direct Cluster Overlap Check: At least one identical cluster label
  const hasDirectOverlap = c1List.some(x => c2List.includes(x));
  if (hasDirectOverlap) {
    return true;
  }

  // 2. Morphological Stem Match (e.g. "Ministerien" <-> "Digitalministerium")
  // Both share the stem "minister"
  for (const x of c1List) {
    const sx = normalizeClusterStem(x);
    for (const y of c2List) {
      const sy = normalizeClusterStem(y);
      if (sx === sy || (sx.length >= 4 && sy.length >= 4 && (sx.includes(sy) || sy.includes(sx)))) {
        return true;
      }
    }
  }

  // 3. Contextual Synonym Check (e.g. "Zusammenarbeit" <-> "übergreifendes Arbeiten")
  // Authorized IF AND ONLY IF domains are identical (Contextual Synonymy Invariant)
  if (domainIdentical) {
    for (const x of c1List) {
      for (const y of c2List) {
        if (x.includes(y) || y.includes(x)) return true;
      }
    }
  }

  // If clusters are completely disjoint and have no shared stem/context, strictly block
  return false;
}

export function isTaxonomyCompatible(
  inc: { bereich?: string; cluster?: string; kategorie?: string },
  base: { bereich?: string; cluster?: string; kategorie?: string }
): boolean {
  const parseDomains = (str?: string) => {
    const wildcards = ['sonstiges', 'allgemein', 'tbd', 'unknown', ''];
    return (str || '')
      .toLowerCase()
      .split(/[,;]+/)
      .map(s => s.trim())
      .filter(s => Boolean(s) && !wildcards.includes(s));
  };

  const incB = parseDomains(inc.bereich || inc.kategorie);
  const baseB = parseDomains(base.bereich || base.kategorie);

  // If either side is missing or unclassified, do not block solely on domain
  if (incB.length === 0 || baseB.length === 0) {
    return true;
  }

  // Domain Overlap (Necessary Condition): Must share at least one administrative macro-domain
  const hasDomainOverlap = incB.some(b => baseB.includes(b));
  if (!hasDomainOverlap) return false;

  // Check if domains are identical for the Contextual Synonymy Invariant
  const incSet = new Set(incB);
  const baseSet = new Set(baseB);
  const domainIdentical = incSet.size === baseSet.size && Array.from(incSet).every(x => baseSet.has(x));

  // Verify functional cluster compatibility
  return areClustersCompatible(inc.cluster, base.cluster, domainIdentical);
}

export function evaluateDualSignalMatch(
  simVorschlag: number,
  simVerbatim: number,
  lowerThreshold = 0.75,
  verbatimFloor = 0.60
): { isMatch: boolean; effectiveSim: number } {
  // If verbatim quote itself matches strongly (>= tau), it's a solid textual duplicate
  if (simVerbatim >= lowerThreshold) {
    return { isMatch: true, effectiveSim: simVerbatim };
  }
  // High confidence proposal match: accepts authentic phrasing variance if verbatim >= 0.50
  if (simVorschlag >= 0.80 && simVerbatim >= 0.50) {
    return { isMatch: true, effectiveSim: Math.max(simVorschlag, simVerbatim) };
  }
  // Standard boundary match: requires verbatim consistency floor >= verbatimFloor (default 0.60)
  if (simVorschlag >= lowerThreshold && simVerbatim >= verbatimFloor) {
    return { isMatch: true, effectiveSim: Math.max(simVorschlag, simVerbatim) };
  }
  return { isMatch: false, effectiveSim: Math.max(simVorschlag, simVerbatim) };
}

export async function checkDuplicates(
  incomingProposals: Proposal[],
  csvsDir: string,
  threshold: number = 0.75
): Promise<CheckDuplicatesResult> {
  const matchThreshold = typeof threshold === 'number' ? threshold : 0.75;

  // 0. Perform intra-document deduplication pass across incoming proposals first
  const cleanIncoming = deduplicateIntraDocument(incomingProposals);

  const existingProposals = loadExistingProposals(csvsDir);
  const cache = loadEmbeddingsCache(csvsDir);
  let cacheModified = false;

  // Helper to get or compute embedding with caching
  const getCachedEmbedding = async (text: string): Promise<number[] | null> => {
    const trimmed = (text || '').trim();
    if (!trimmed) return null;
    const key = hashText(trimmed);
    if (cache[key]?.embedding) {
      return cache[key].embedding;
    }
    try {
      const emb = await getEmbedding(trimmed);
      cache[key] = { embedding: emb, vorschlag: trimmed };
      cacheModified = true;
      return emb;
    } catch (err) {
      console.error(`Failed to embed "${trimmed.substring(0, 30)}...":`, err);
      return null;
    }
  };

  // 1. Ensure all existing proposals have embeddings in cache for both vorschlag and verbatim
  for (const existing of existingProposals) {
    if (existing.vorschlag) await getCachedEmbedding(existing.vorschlag);
    if (existing.verbatim) await getCachedEmbedding(existing.verbatim);
  }

  if (cacheModified) {
    saveEmbeddingsCache(csvsDir, cache);
    cacheModified = false;
  }

  const duplicates: DuplicateMatch[] = [];
  const autoMergeDuplicates: DuplicateMatch[] = [];
  const reviewDuplicates: DuplicateMatch[] = [];
  const unique: Proposal[] = [];

  // 2. Candidate collection with Rule 2 (Taxonomy Gating) and Rule 3 (Verbatim Consistency Floor)
  interface MatchCandidate {
    incomingIdx: number;
    existingIdx: number;
    sim: number;
    simVorschlag: number;
    simVerbatim: number;
    incoming: Proposal;
    existing: ExistingProposal;
  }

  const candidatePool: MatchCandidate[] = [];

  for (let incIdx = 0; incIdx < cleanIncoming.length; incIdx++) {
    const incoming = cleanIncoming[incIdx];
    const incomingVorschlagEmb = incoming.vorschlag ? await getCachedEmbedding(incoming.vorschlag) : null;
    const incomingVerbatimEmb = incoming.verbatim ? await getCachedEmbedding(incoming.verbatim) : null;

    if (!incomingVorschlagEmb && !incomingVerbatimEmb) {
      continue;
    }

    for (let exIdx = 0; exIdx < existingProposals.length; exIdx++) {
      const existing = existingProposals[exIdx];

      // Avoid self-match if same proposal
      if (existing.quelldokument && incoming.quelldokument && existing.quelldokument === incoming.quelldokument && existing.seitennummer === incoming.seitennummer && existing.vorschlag === incoming.vorschlag) {
        continue;
      }

      // Rule 2: Taxonomy / Cluster Gating
      if (!isTaxonomyCompatible(incoming, existing)) {
        continue;
      }

      let simVorschlag = 0;
      let simVerbatim = 0;

      if (incomingVorschlagEmb && existing.vorschlag) {
        const existingKey = hashText(existing.vorschlag);
        const existingEmb = cache[existingKey]?.embedding;
        if (existingEmb) {
          simVorschlag = cosineSimilarity(incomingVorschlagEmb, existingEmb);
        }
      }

      if (incomingVerbatimEmb && existing.verbatim) {
        const existingKey = hashText(existing.verbatim);
        const existingEmb = cache[existingKey]?.embedding;
        if (existingEmb) {
          simVerbatim = cosineSimilarity(incomingVerbatimEmb, existingEmb);
        }
      }

      // Rule 3: Verbatim Consistency Floor
      const matchEval = evaluateDualSignalMatch(simVorschlag, simVerbatim, matchThreshold, 0.65);
      if (matchEval.isMatch) {
        candidatePool.push({
          incomingIdx: incIdx,
          existingIdx: exIdx,
          sim: matchEval.effectiveSim,
          simVorschlag,
          simVerbatim,
          incoming,
          existing
        });
      }
    }
  }

  // Rule 1: Strict 1-to-1 Document Constraint (Global Argmax Bipartite Matching)
  candidatePool.sort((a, b) => b.sim - a.sim);

  const assignedIncoming = new Set<number>();
  const assignedExisting = new Set<number>();

  for (const candidate of candidatePool) {
    if (!assignedIncoming.has(candidate.incomingIdx) && !assignedExisting.has(candidate.existingIdx)) {
      assignedIncoming.add(candidate.incomingIdx);
      assignedExisting.add(candidate.existingIdx);

      const roundedSim = Math.round(candidate.sim * 100) / 100;
      const matchObj: DuplicateMatch = {
        incoming: candidate.incoming,
        existing: candidate.existing,
        similarity: roundedSim,
        existingFile: candidate.existing.file,
        existingRowIndex: candidate.existing.rowIndex
      };

      duplicates.push(matchObj);
      reviewDuplicates.push(matchObj);
    }
  }

  // Any incoming proposal not assigned is unique/standalone
  for (let i = 0; i < cleanIncoming.length; i++) {
    if (!assignedIncoming.has(i)) {
      unique.push(cleanIncoming[i]);
    }
  }

  if (cacheModified) {
    saveEmbeddingsCache(csvsDir, cache);
  }

  return { duplicates, autoMergeDuplicates, reviewDuplicates, unique };
}

function appendNumberedValue(existingStr: string, incomingStr: string): string {
  if (!incomingStr) return existingStr;
  const cleanIncoming = incomingStr.trim().replace(/^(?:\d+\)\s*)+/, '');
  if (!cleanIncoming) return existingStr;

  const trimmed = existingStr.trim();
  const hasMarker1 = /(?:^|\s)1\)\s+/.test(trimmed);
  const hasMarker2 = /(?:^|\s)2\)\s+/.test(trimmed);

  let existingParts: string[];
  if (hasMarker1 && hasMarker2) {
    existingParts = trimmed
      .split(/(?:^|\s)(?=\d+\)\s+)/g)
      .map(p => p.trim().replace(/^(?:\d+\)\s*)+/, ''))
      .filter(Boolean);
  } else {
    existingParts = [trimmed.replace(/^(?:\d+\)\s*)+/, '')].filter(Boolean);
  }

  const allParts = [...existingParts, cleanIncoming];
  return allParts.map((part, idx) => `${idx + 1}) ${part}`).join(' ');
}

export function mergeProposalRow(
  existingRow: string[],
  incoming: { vorschlag?: string; verbatim: string; quelldokument: string; seitennummer: string; bereich?: string; kategorie?: string; cluster?: string; verarbeitungsdatum: string }
): string[] {
  const currentVorschlag = existingRow[0] || '';
  const currentVerbatim = existingRow[1] || '';
  const currentSource = existingRow[2] || '';
  const currentPage = existingRow[3] || '';
  const existingBereich = existingRow[4] || 'Sonstiges';
  const existingCluster = existingRow.length >= 7 ? (existingRow[5] || 'Allgemein') : 'Allgemein';
  const currentDate = existingRow.length >= 7 ? (existingRow[6] || '') : (existingRow[5] || '');

  // Aggregate bereiche and clusters so merged proposals belong to all respective domains
  const incomingBereich = incoming.bereich || incoming.kategorie;
  const bereich = aggregateTags(existingBereich, incomingBereich, 'Sonstiges');
  const cluster = aggregateTags(existingCluster, incoming.cluster, 'Allgemein');

  // Exact verbatim duplicate guard: if incoming verbatim already exists in currentVerbatim, do not append redundant version
  const normIncomingVerb = (incoming.verbatim || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const normCurrentVerb = currentVerbatim.replace(/\s+/g, ' ').trim().toLowerCase();
  if (normIncomingVerb && normCurrentVerb.includes(normIncomingVerb)) {
    return [
      currentVorschlag,
      currentVerbatim,
      currentSource,
      currentPage.toLowerCase().includes('nicht') && incoming.seitennummer && !incoming.seitennummer.toLowerCase().includes('nicht') ? incoming.seitennummer : currentPage,
      bereich,
      cluster,
      currentDate
    ];
  }

  const newVorschlag = incoming.vorschlag
    ? appendNumberedValue(currentVorschlag, incoming.vorschlag)
    : currentVorschlag;
  const newVerbatim = appendNumberedValue(currentVerbatim, incoming.verbatim);
  const newSource = appendNumberedValue(currentSource, incoming.quelldokument);
  const newPage = appendNumberedValue(currentPage, incoming.seitennummer);
  const newDate = appendNumberedValue(currentDate, incoming.verarbeitungsdatum);

  return [
    newVorschlag,
    newVerbatim,
    newSource,
    newPage,
    bereich,
    cluster,
    newDate
  ];
}

// -------------------------------------------------------------
// Known Documents & Exclusion Registry (Prevents Duplicate Retrieval)
// -------------------------------------------------------------

export interface KnownDocumentRecord {
  fileName: string;
  hash: string;
  titles: string[];
  urls: string[];
  status: 'active' | 'processed' | 'rejected';
  addedAt: string;
}

export function loadKnownDocumentsRegistry(csvsDir: string): Record<string, KnownDocumentRecord> {
  const regPath = path.join(csvsDir, '.known_documents_registry.json');
  if (fs.existsSync(regPath)) {
    try {
      const content = fs.readFileSync(regPath, 'utf8');
      return JSON.parse(content);
    } catch (e) {
      console.error('[KnownDocsRegistry] Error reading registry:', e);
    }
  }
  return {};
}

export function saveKnownDocumentsRegistry(csvsDir: string, reg: Record<string, KnownDocumentRecord>): void {
  const regPath = path.join(csvsDir, '.known_documents_registry.json');
  try {
    fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf8');
  } catch (e) {
    console.error('[KnownDocsRegistry] Error saving registry:', e);
  }
}

export function registerDocumentEntry(
  csvsDir: string, 
  entry: { fileName: string; hash: string; title?: string; url?: string; status?: 'active' | 'processed' | 'rejected' }
): void {
  const registry = loadKnownDocumentsRegistry(csvsDir);
  const key = entry.hash || entry.fileName;
  
  if (!registry[key]) {
    registry[key] = {
      fileName: entry.fileName,
      hash: entry.hash,
      titles: entry.title ? [entry.title] : [],
      urls: entry.url ? [entry.url] : [],
      status: entry.status || 'active',
      addedAt: new Date().toISOString()
    };
  } else {
    if (entry.title && !registry[key].titles.includes(entry.title)) {
      registry[key].titles.push(entry.title);
    }
    if (entry.url && !registry[key].urls.includes(entry.url)) {
      registry[key].urls.push(entry.url);
    }
    if (entry.status) {
      registry[key].status = entry.status;
    }
  }
  saveKnownDocumentsRegistry(csvsDir, registry);
}

export function getAllKnownTitlesAndUrls(csvsDir: string): { titles: string[]; urls: string[] } {
  const registry = loadKnownDocumentsRegistry(csvsDir);
  const titlesSet = new Set<string>();
  const urlsSet = new Set<string>();

  for (const item of Object.values(registry)) {
    item.titles.forEach(t => t && titlesSet.add(t));
    item.urls.forEach(u => u && urlsSet.add(u));
  }

  // Also read .processed_hashes.json for any filenames not yet in registry
  const processed = loadProcessedHashes(csvsDir);
  for (const p of Object.values(processed)) {
    if (p.fileName) {
      const clean = p.fileName.replace(/\.pdf$/i, '').replace(/_/g, ' ');
      titlesSet.add(clean);
    }
  }

  return {
    titles: Array.from(titlesSet),
    urls: Array.from(urlsSet)
  };
}
