import { uploadPresigned } from '@vercel/blob/client';

export const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

export const DIRECT_UPLOAD_THRESHOLD_BYTES =
  Math.max(1, Number(import.meta.env.VITE_DIRECT_UPLOAD_MAX_MB || 4) || 4) * 1024 * 1024;

export function apiUrl(path) {
  if (!path) return API_BASE || '';
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE}${normalized}`;
}

export async function apiFetch(path, options) {
  return fetch(apiUrl(path), options);
}

export async function postFileToStatelessApi(
  endpointPath,
  file,
  fields = {},
  fileFieldName = 'file',
  extraFiles = {}
) {
  const fd = new FormData();
  const isLocalhost =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  if (file.size > DIRECT_UPLOAD_THRESHOLD_BYTES && !isLocalhost && !API_BASE) {
    const blob = await uploadPresigned(file.name, file, {
      access: 'private',
      handleUploadUrl: '/api/blob-upload',
    });
    fd.append('blob_url', blob.url);
    fd.append('filename', file.name);
  } else {
    fd.append(fileFieldName, file);
    fd.append('filename', file.name);
  }

  Object.entries(fields || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) {
      fd.append(k, String(v));
    }
  });

  Object.entries(extraFiles || {}).forEach(([k, fileObj]) => {
    if (fileObj) {
      fd.append(k, fileObj);
    }
  });

  return apiFetch(endpointPath, {
    method: 'POST',
    body: fd,
  });
}

export async function postPdfToStatelessApi(
  endpointPath,
  file,
  fields = {},
  extraFiles = {}
) {
  return postFileToStatelessApi(endpointPath, file, fields, 'pdf_file', extraFiles);
}

function parseFilenameFromDisposition(disposition) {
  if (!disposition) return null;
  const utfMatch = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (utfMatch?.[1]) {
    try {
      return decodeURIComponent(utfMatch[1].trim());
    } catch {
      return utfMatch[1].trim();
    }
  }
  const basicMatch = /filename="?([^";]+)"?/i.exec(disposition);
  return basicMatch?.[1]?.trim() || null;
}

export async function fetchBlobOrDirectResponse(res) {
  const resContentType = res.headers.get('content-type') || '';
  if (resContentType.includes('application/json')) {
    const data = await res.json();
    if (!data?.download_url) {
      throw new Error('Missing download URL for generated file');
    }
    const blobRes = await fetch(apiUrl(data.download_url));
    if (!blobRes.ok) {
      throw new Error(`Failed to fetch generated file (HTTP ${blobRes.status})`);
    }
    return {
      blob: await blobRes.blob(),
      filename: data.filename || null,
      jsonMeta: data,
    };
  }
  return {
    blob: await res.blob(),
    filename: parseFilenameFromDisposition(res.headers.get('content-disposition')),
    jsonMeta: null,
  };
}
