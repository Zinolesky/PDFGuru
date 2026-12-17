import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import JSZip from 'jszip';

function sanitizeBaseName(name, fallback = 'document') {
  const stem = String(name || fallback).replace(/\.pdf$/i, '').trim();
  return stem.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
}

function hexToRgb(hex) {
  const clean = String(hex || '#64748b').replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    return rgb(0.39, 0.45, 0.55);
  }
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return rgb(r, g, b);
}

/**
 * Parses comma-separated page numbers/ranges (e.g. "1-3, 5, 8-10") into
 * deduplicated sorted 1-based page numbers clamped to [1, totalPages].
 */
export function parsePageRanges(rangeStr, totalPages) {
  const maxPage = Math.max(0, Number(totalPages) || 0);
  if (!maxPage) return [];
  const raw = String(rangeStr || '').trim();
  if (!raw) return [];

  const result = new Set();
  for (const token of raw.split(',')) {
    const part = token.trim();
    if (!part) continue;
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      let start = Math.max(1, Math.min(maxPage, Number(rangeMatch[1])));
      let end = Math.max(1, Math.min(maxPage, Number(rangeMatch[2])));
      if (start > end) [start, end] = [end, start];
      for (let p = start; p <= end; p += 1) {
        result.add(p);
      }
      continue;
    }
    if (/^\d+$/.test(part)) {
      const p = Math.max(1, Math.min(maxPage, Number(part)));
      result.add(p);
    }
  }
  return Array.from(result).sort((a, b) => a - b);
}

/**
 * Parses comma-separated page ranges into separate ordered groups for splitting.
 * E.g. "1-3, 5, 8-10" -> [[1,2,3], [5], [8,9,10]].
 */
export function parsePageRangeGroups(rangeStr, totalPages) {
  const maxPage = Math.max(0, Number(totalPages) || 0);
  if (!maxPage) return [];
  const raw = String(rangeStr || '').trim();
  if (!raw) return [];

  const groups = [];
  for (const token of raw.split(',')) {
    const part = token.trim();
    if (!part) continue;
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      let start = Math.max(1, Math.min(maxPage, Number(rangeMatch[1])));
      let end = Math.max(1, Math.min(maxPage, Number(rangeMatch[2])));
      if (start > end) [start, end] = [end, start];
      const grp = [];
      for (let p = start; p <= end; p += 1) grp.push(p);
      if (grp.length) groups.push(grp);
      continue;
    }
    if (/^\d+$/.test(part)) {
      const p = Math.max(1, Math.min(maxPage, Number(part)));
      groups.push([p]);
    }
  }
  return groups;
}

export async function renderPdfThumbnails(pdfBytes, maxWidth = 220) {
  const { default: pdfjsLib } = await import('./pdfjsSetup.js');
  const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });
  const pdfDoc = await loadingTask.promise;
  const pageCount = pdfDoc.numPages;
  const thumbnails = [];

  try {
    for (let pageNum = 1; pageNum <= pageCount; pageNum += 1) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1.0 });
      const scale = Math.min(2.0, Math.max(0.25, maxWidth / Math.max(1, baseViewport.width)));
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;
      thumbnails.push(canvas.toDataURL('image/jpeg', 0.8));
      page.cleanup?.();
    }
  } finally {
    await pdfDoc.destroy?.();
  }

  return { pageCount, thumbnails };
}

export async function loadPdfSource(fileOrBytes, name = 'document.pdf') {
  let bytes;
  let docName = name;
  if (fileOrBytes instanceof Uint8Array) {
    bytes = fileOrBytes.slice();
  } else if (fileOrBytes && typeof fileOrBytes.arrayBuffer === 'function') {
    docName = fileOrBytes.name || name;
    bytes = new Uint8Array(await fileOrBytes.arrayBuffer());
  } else {
    throw new Error('Invalid PDF input');
  }

  const sourceId = `src_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const { pageCount, thumbnails } = await renderPdfThumbnails(bytes, 220);

  const pages = thumbnails.map((thumbnailUrl, idx) => ({
    id: `${sourceId}_p${idx + 1}_${Math.random().toString(36).slice(2, 6)}`,
    kind: 'pdf',
    sourceId,
    sourceName: docName,
    pageIndex: idx,
    rotation: 0,
    thumbnailUrl,
  }));

  return {
    source: { id: sourceId, name: docName, bytes, pageCount },
    pages,
  };
}

function formatPageNumberLabel(indexZeroBased, totalPages, config) {
  const startNum = Number(config?.startNumber ?? 1) || 1;
  const n = startNum + indexZeroBased;
  const total = startNum + totalPages - 1;
  switch (config?.format) {
    case 'number':
      return `${n}`;
    case 'page_n':
      return `Page ${n}`;
    case 'n_slash_total':
      return `${n} / ${total}`;
    case 'page_n_of_total':
    default:
      return `Page ${n} of ${total}`;
  }
}

export async function buildOrganizedPdf(pages, sourcesMap, options = {}) {
  if (!pages || pages.length === 0) {
    throw new Error('Add at least one page before building a PDF');
  }

  const outDoc = await PDFDocument.create();
  const loadedDocs = new Map();

  for (const pageItem of pages) {
    if (pageItem.kind === 'blank') {
      const dims = pageItem.pageSize === 'letter' ? [612, 792] : [595.28, 841.89];
      outDoc.addPage(dims);
      continue;
    }

    const source = sourcesMap instanceof Map ? sourcesMap.get(pageItem.sourceId) : sourcesMap?.[pageItem.sourceId];
    if (!source?.bytes) {
      throw new Error(`Missing source PDF data for "${pageItem.sourceName || pageItem.sourceId}"`);
    }

    let srcDoc = loadedDocs.get(pageItem.sourceId);
    if (!srcDoc) {
      srcDoc = await PDFDocument.load(source.bytes, { ignoreEncryption: true });
      loadedDocs.set(pageItem.sourceId, srcDoc);
    }

    const [copiedPage] = await outDoc.copyPages(srcDoc, [pageItem.pageIndex]);
    const addedPage = outDoc.addPage(copiedPage);
    if (pageItem.rotation) {
      const currentAngle = addedPage.getRotation()?.angle || 0;
      addedPage.setRotation(degrees((((currentAngle + pageItem.rotation) % 360) + 360) % 360));
    }
  }

  const watermark = options.watermark;
  const pageNumbers = options.pageNumbers;
  const allPages = outDoc.getPages();
  const totalPages = allPages.length;

  let boldFont = null;
  let regularFont = null;
  if (watermark?.enabled && String(watermark.text || '').trim()) {
    boldFont = await outDoc.embedFont(StandardFonts.HelveticaBold);
  }
  if (pageNumbers?.enabled) {
    regularFont = await outDoc.embedFont(StandardFonts.Helvetica);
  }

  if (boldFont || regularFont) {
    for (let idx = 0; idx < totalPages; idx += 1) {
      const page = allPages[idx];
      const { width, height } = page.getSize();

      if (boldFont) {
        const text = String(watermark.text).trim();
        const fontSize = Math.max(12, Math.min(120, Number(watermark.fontSize) || 44));
        const opacity = Math.max(0.05, Math.min(0.95, Number(watermark.opacity) || 0.22));
        const angleDeg = Number.isFinite(Number(watermark.angle)) ? Number(watermark.angle) : -35;
        const rad = (angleDeg * Math.PI) / 180;
        const tw = boldFont.widthOfTextAtSize(text, fontSize);
        const th = boldFont.heightAtSize(fontSize);

        const x = width / 2 - (tw / 2) * Math.cos(rad) + (th / 2) * Math.sin(rad);
        const y = height / 2 - (tw / 2) * Math.sin(rad) - (th / 2) * Math.cos(rad);

        page.drawText(text, {
          x,
          y,
          size: fontSize,
          font: boldFont,
          color: hexToRgb(watermark.colorHex || '#64748b'),
          opacity,
          rotate: degrees(angleDeg),
        });
      }

      if (regularFont) {
        const label = formatPageNumberLabel(idx, totalPages, pageNumbers);
        const fontSize = Math.max(7, Math.min(24, Number(pageNumbers.fontSize) || 10));
        const tw = regularFont.widthOfTextAtSize(label, fontSize);
        const margin = 24;
        const pos = pageNumbers.position || 'bottom-center';

        let x = (width - tw) / 2;
        let y = margin;
        if (pos === 'bottom-right') {
          x = Math.max(margin, width - tw - margin);
        } else if (pos === 'bottom-left') {
          x = margin;
        } else if (pos === 'top-right') {
          x = Math.max(margin, width - tw - margin);
          y = Math.max(margin, height - margin - fontSize);
        }

        page.drawText(label, {
          x,
          y,
          size: fontSize,
          font: regularFont,
          color: rgb(0.2, 0.25, 0.33),
        });
      }
    }
  }

  return outDoc.save();
}

export async function splitPdfToZip(
  pages,
  sourcesMap,
  { mode = 'each', rangeStr = '', baseName = 'document', options = {} } = {}
) {
  if (!pages || pages.length === 0) {
    throw new Error('Add at least one page before splitting');
  }

  const safeBase = sanitizeBaseName(baseName, 'document');
  const zip = new JSZip();
  let count = 0;

  if (mode === 'ranges') {
    const groups = parsePageRangeGroups(rangeStr, pages.length);
    if (groups.length === 0) {
      throw new Error('Enter valid page ranges to split (e.g. 1-3, 4-6)');
    }
    for (let i = 0; i < groups.length; i += 1) {
      const grp = groups[i];
      const subset = grp.map((pNum) => pages[pNum - 1]).filter(Boolean);
      if (subset.length === 0) continue;
      const bytes = await buildOrganizedPdf(subset, sourcesMap, options);
      const suffix = grp.length === 1 ? `p${grp[0]}` : `p${grp[0]}-${grp[grp.length - 1]}`;
      zip.file(`${safeBase}_part${i + 1}_${suffix}.pdf`, bytes);
      count += 1;
    }
  } else {
    for (let i = 0; i < pages.length; i += 1) {
      const bytes = await buildOrganizedPdf([pages[i]], sourcesMap, options);
      zip.file(`${safeBase}_page_${String(i + 1).padStart(2, '0')}.pdf`, bytes);
      count += 1;
    }
  }

  if (count === 0) {
    throw new Error('No pages matched the split configuration');
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  return { blob, filename: `${safeBase}_split.zip`, count };
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Could not decode image "${file.name}"`));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode canvas image'));
      },
      mime,
      quality
    );
  });
}

async function normalizeImageForPdf(file, rotationDeg = 0) {
  const img = await loadImageElement(file);
  const rot = (((rotationDeg % 360) + 360) % 360);
  const swap = rot === 90 || rot === 270;
  const w = swap ? img.naturalHeight : img.naturalWidth;
  const h = swap ? img.naturalWidth : img.naturalHeight;

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);

  let hasAlpha = false;
  if (file.type === 'image/png' || file.type === 'image/webp') {
    const sampleW = Math.min(canvas.width, 64);
    const sampleH = Math.min(canvas.height, 64);
    const probeCanvas = document.createElement('canvas');
    probeCanvas.width = sampleW;
    probeCanvas.height = sampleH;
    const pCtx = probeCanvas.getContext('2d');
    pCtx.drawImage(canvas, 0, 0, sampleW, sampleH);
    const data = pCtx.getImageData(0, 0, sampleW, sampleH).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) {
        hasAlpha = true;
        break;
      }
    }
  }

  if (hasAlpha) {
    const pngBlob = await canvasToBlob(canvas, 'image/png');
    return {
      kind: 'png',
      bytes: new Uint8Array(await pngBlob.arrayBuffer()),
      width: canvas.width,
      height: canvas.height,
    };
  }

  const jpgBlob = await canvasToBlob(canvas, 'image/jpeg', 0.92);
  return {
    kind: 'jpg',
    bytes: new Uint8Array(await jpgBlob.arrayBuffer()),
    width: canvas.width,
    height: canvas.height,
  };
}

export async function imagesToPdf(
  imageItems,
  { pageSize = 'a4', marginPt = 24 } = {}
) {
  if (!imageItems || imageItems.length === 0) {
    throw new Error('Add at least one image first');
  }

  const outDoc = await PDFDocument.create();
  const margin = Math.max(0, Number(marginPt) || 0);

  for (const item of imageItems) {
    const file = item.file || item;
    const rot = item.rotation || 0;
    const norm = await normalizeImageForPdf(file, rot);
    const embedded =
      norm.kind === 'png'
        ? await outDoc.embedPng(norm.bytes)
        : await outDoc.embedJpg(norm.bytes);

    let pageW;
    let pageH;
    if (pageSize === 'letter') {
      pageW = 612;
      pageH = 792;
    } else if (pageSize === 'fit') {
      const pxScale = Math.min(1, 1440 / Math.max(norm.width, norm.height));
      pageW = Math.max(72, norm.width * pxScale + margin * 2);
      pageH = Math.max(72, norm.height * pxScale + margin * 2);
    } else {
      pageW = 595.28;
      pageH = 841.89;
    }

    const page = outDoc.addPage([pageW, pageH]);
    const availW = Math.max(10, pageW - margin * 2);
    const availH = Math.max(10, pageH - margin * 2);
    const scale = Math.min(availW / norm.width, availH / norm.height);
    const drawW = norm.width * scale;
    const drawH = norm.height * scale;

    page.drawImage(embedded, {
      x: (pageW - drawW) / 2,
      y: (pageH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
  }

  return outDoc.save();
}

export async function pdfToImages(
  pdfBytes,
  {
    format = 'png',
    scale = 2,
    quality = 0.92,
    pageNumbers = null,
    baseName = 'document',
    onProgress = null,
  } = {}
) {
  const { default: pdfjsLib } = await import('./pdfjsSetup.js');
  const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });
  const pdfDoc = await loadingTask.promise;
  const totalPages = pdfDoc.numPages;

  const targets =
    Array.isArray(pageNumbers) && pageNumbers.length > 0
      ? pageNumbers.filter((p) => p >= 1 && p <= totalPages)
      : Array.from({ length: totalPages }, (_, i) => i + 1);

  if (targets.length === 0) {
    await pdfDoc.destroy?.();
    throw new Error('No matching pages found in PDF');
  }

  const ext = format === 'jpeg' ? 'jpg' : format;
  const mime =
    format === 'jpeg'
      ? 'image/jpeg'
      : format === 'webp'
      ? 'image/webp'
      : 'image/png';
  const safeBase = sanitizeBaseName(baseName, 'document');

  try {
    if (targets.length === 1) {
      const p = targets[0];
      const page = await pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      page.cleanup?.();
      const blob = await canvasToBlob(canvas, mime, quality);
      if (onProgress) onProgress(1, 1);
      return { blob, filename: `${safeBase}_p${p}.${ext}`, count: 1 };
    }

    const zip = new JSZip();
    const padLen = String(totalPages).length;
    for (let i = 0; i < targets.length; i += 1) {
      const p = targets[i];
      const page = await pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      page.cleanup?.();
      const blob = await canvasToBlob(canvas, mime, quality);
      zip.file(`${safeBase}_page_${String(p).padStart(padLen, '0')}.${ext}`, blob);
      if (onProgress) onProgress(i + 1, targets.length);
    }

    const zipBlob = await zip.generateAsync({ type: 'blob' });
    return { blob: zipBlob, filename: `${safeBase}_images.zip`, count: targets.length };
  } finally {
    await pdfDoc.destroy?.();
  }
}

export function triggerBlobDownload(blobOrBytes, filename, mimeType = 'application/pdf') {
  const blob =
    blobOrBytes instanceof Blob
      ? blobOrBytes
      : new Blob([blobOrBytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
