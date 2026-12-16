import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';

function isAuthorized(request: Request): boolean {
  const expectedToken = (process.env.PDFGURU_ACCESS_TOKEN || '').trim();
  if (!expectedToken) return true;
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const apiKey = (request.headers.get('x-api-key') || '').trim();
  return (apiKey || bearer) === expectedToken;
}

export async function POST(request: Request): Promise<Response> {
  const maxPdfMb = Math.max(1, Number(process.env.MAX_PDF_MB || '25') || 25);

  try {
    const body = (await request.json()) as HandleUploadBody;
    if (body?.type !== 'blob.upload-completed' && !isAuthorized(request)) {
      return new Response(
        JSON.stringify({ error: 'Invalid or missing access token' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!pathname.toLowerCase().endsWith('.pdf')) {
          throw new Error('Uploaded file must be a PDF document');
        }
        return {
          allowedContentTypes: ['application/pdf'],
          maximumSizeInBytes: maxPdfMb * 1024 * 1024,
          addRandomSuffix: true,
          tokenPayload: JSON.stringify({ maxPdfMb }),
        };
      },
      onUploadCompleted: async ({ blob }) => {
        console.log('PDFGuru Blob upload completed:', blob.pathname);
      },
    });

    return new Response(JSON.stringify(jsonResponse), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Blob upload token error:', error);
    const message = error instanceof Error ? error.message : 'Blob upload failed';
    return new Response(JSON.stringify({ error: message }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
