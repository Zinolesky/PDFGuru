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
    };
  }
  return {
    blob: await res.blob(),
    filename: null,
  };
}
