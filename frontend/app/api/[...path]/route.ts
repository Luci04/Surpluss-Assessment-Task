import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ path: string[] }> };

async function proxy(request: NextRequest, context: Context): Promise<Response> {
  const { path } = await context.params;
  const base = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';
  const target = new URL(`${base.replace(/\/$/, '')}/${path.join('/')}`);
  target.search = request.nextUrl.search;

  const headers = new Headers();
  const init: RequestInit = { method: request.method, headers, cache: 'no-store' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const body = await request.text();
    if (body.length > 0) {
      init.body = body;
      headers.set('content-type', request.headers.get('content-type') ?? 'application/json');
    }
  }

  try {
    const response = await fetch(target, init);
    const responseBody = await response.text();
    return new Response(responseBody, {
      status: response.status,
      headers: {
        'content-type': response.headers.get('content-type') ?? 'application/json',
      },
    });
  } catch {
    return Response.json({ message: 'API unavailable' }, { status: 502 });
  }
}

export const GET = proxy;
export const POST = proxy;
