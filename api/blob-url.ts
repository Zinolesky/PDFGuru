import { issueSignedToken, presignUrl } from '@vercel/blob';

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

export async function GET(request: Request): Promise<Response> {
  if (!isAuthorized(request)) {
    return new Response(
      JSON.stringify({ error: 'Invalid or missing access token' }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const reqUrl = new URL(request.url);
  const pathname = (reqUrl.searchParams.get('pathname') || '').trim().replace(/^\/+/, '');
  if (!pathname || pathname.includes('..')) {
    return new Response(JSON.stringify({ error: 'Invalid blob pathname' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const token = await issueSignedToken({
      pathname,
      operations: ['get'],
      validUntil: Date.now() + 10 * 60 * 1000,
    });
    const { presignedUrl } = await presignUrl(token, {
      pathname,
      operation: 'get',
      access: 'private',
      validUntil: Date.now() + 5 * 60 * 1000,
    });

    return Response.redirect(presignedUrl, 302);
  } catch (error) {
    console.error('Blob presign error:', error);
    const message = error instanceof Error ? error.message : 'Failed to generate download URL';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
