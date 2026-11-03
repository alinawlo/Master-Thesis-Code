import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
// @ts-ignore - pdf-parse v2 export
import { PDFParse } from "pdf-parse";

export interface PageText {
  page: number;
  text: string;
}

const pdfPagesCache: Record<string, PageText[]> = {};

/**
 * Universal cross-platform PDF page-by-page text extractor.
 * 1. Uses pure-JS Mozilla-based `pdf-parse` (works on Linux/Docker, Windows, macOS).
 * 2. On macOS, includes an optional native PDFKit fallback if a corrupt PDF stream is encountered.
 */
export async function getPdfPages(pdfPath: string): Promise<PageText[]> {
  if (pdfPagesCache[pdfPath]) {
    return pdfPagesCache[pdfPath];
  }

  if (!fs.existsSync(pdfPath)) {
    console.warn(`[pdfPageResolver] PDF file does not exist: ${pdfPath}`);
    return [];
  }

  // 1. Primary: Universal Pure JavaScript extraction (cross-platform Linux/Docker, macOS, Windows)
  try {
    const fileBuf = fs.readFileSync(pdfPath);
    const parser = new PDFParse(new Uint8Array(fileBuf));
    const result = await parser.getText();
    if (result && Array.isArray(result.pages) && result.pages.length > 0) {
      const pages: PageText[] = result.pages.map((p: any, idx: number) => ({
        page: typeof p.num === 'number' ? p.num : idx + 1,
        text: typeof p.text === 'string' ? p.text : String(p || '')
      }));
      pdfPagesCache[pdfPath] = pages;
      return pages;
    }
  } catch (err: any) {
    console.warn(`[pdfPageResolver] Universal parser warning for "${path.basename(pdfPath)}": ${err.message}. Trying OS fallback...`);
  }

  // 2. Secondary macOS Native PDFKit Fallback (if on Darwin)
  if (process.platform === "darwin") {
    const tmpOut = path.join("/tmp", `pdf_pages_${Date.now()}_${Math.random().toString(36).substring(7)}.json`);
    const jxaScript = `
ObjC.import('PDFKit');
ObjC.import('Foundation');

var args = $.NSProcessInfo.processInfo.arguments;
var pdfPath = ObjC.unwrap(args.objectAtIndex(args.count - 2));
var outPath = ObjC.unwrap(args.objectAtIndex(args.count - 1));

var url = $.NSURL.fileURLWithPath(pdfPath);
var doc = $.PDFDocument.alloc.initWithURL(url);

if (!doc || doc.pageCount === 0) {
  var errStr = JSON.stringify({ error: "Failed to open PDF or 0 pages", pages: [] });
  var errData = $(errStr).dataUsingEncoding($.NSUTF8StringEncoding);
  errData.writeToFileAtomically($(outPath), true);
} else {
  var result = {
    fileName: ObjC.unwrap(url.lastPathComponent),
    pageCount: doc.pageCount,
    pages: []
  };

  for (var i = 0; i < doc.pageCount; i++) {
    var page = doc.pageAtIndex(i);
    var str = ObjC.unwrap(page.string);
    result.pages.push({
      page: i + 1,
      text: str || ""
    });
  }

  var jsonStr = JSON.stringify(result);
  var data = $(jsonStr).dataUsingEncoding($.NSUTF8StringEncoding);
  data.writeToFileAtomically($(outPath), true);
}
`;

    const scriptPath = path.join("/tmp", `extract_pages_${Date.now()}.js`);
    try {
      fs.writeFileSync(scriptPath, jxaScript, "utf8");
      execFileSync("osascript", ["-l", "JavaScript", scriptPath, pdfPath, tmpOut], {
        timeout: 15000,
        stdio: "pipe"
      });

      if (fs.existsSync(tmpOut)) {
        const parsed = JSON.parse(fs.readFileSync(tmpOut, "utf8"));
        if (parsed && Array.isArray(parsed.pages)) {
          pdfPagesCache[pdfPath] = parsed.pages;
          return parsed.pages;
        }
      }
    } catch (jxaErr: any) {
      console.error(`[pdfPageResolver] JXA fallback failed:`, jxaErr.message);
    } finally {
      try { if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath); } catch {}
      try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
    }
  }

  return [];
}

function normalizeSnippet(s: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Resolves the authentic physical page number in a PDF for a given verbatim or proposal text.
 * Universal and cross-platform: runs on Linux, macOS, and Windows.
 * Never returns 'nicht angegeben' or empty string; returns an integer string e.g. '4', or fallback '1'.
 */
export async function resolvePdfPageNumber(pdfPath: string, verbatim: string, vorschlag?: string): Promise<string> {
  const pages = await getPdfPages(pdfPath);
  if (!pages || pages.length === 0) {
    return "1";
  }

  const normVerb = normalizeSnippet(verbatim);
  const words = normVerb.split(/\s+/).filter(w => w.length >= 4);

  // 1. Direct substring match with 8-word anchor
  if (words.length >= 4) {
    const anchor = words.slice(0, Math.min(words.length, 8)).join(" ");
    for (const p of pages) {
      const normPage = normalizeSnippet(p.text);
      if (normPage.includes(anchor)) {
        return String(p.page);
      }
    }
  }

  // 2. High word-overlap matching
  let bestPage = 1;
  let maxScore = 0;

  for (const p of pages) {
    const normPage = normalizeSnippet(p.text);
    if (!normPage) continue;

    let score = 0;
    for (const w of words) {
      if (normPage.includes(w)) {
        score++;
      }
    }

    if (score > maxScore) {
      maxScore = score;
      bestPage = p.page;
    }
  }

  if (maxScore >= 3 || (words.length > 0 && maxScore / words.length >= 0.4)) {
    return String(bestPage);
  }

  // 3. Fallback on vorschlag words
  if (vorschlag) {
    const normVor = normalizeSnippet(vorschlag);
    const vorWords = normVor.split(/\s+/).filter(w => w.length >= 5);
    let vBestPage = 1;
    let vMaxScore = 0;
    for (const p of pages) {
      const normPage = normalizeSnippet(p.text);
      let score = 0;
      for (const w of vorWords) {
        if (normPage.includes(w)) score++;
      }
      if (score > vMaxScore) {
        vMaxScore = score;
        vBestPage = p.page;
      }
    }
    if (vMaxScore >= 2) {
      return String(vBestPage);
    }
  }

  return "1";
}
