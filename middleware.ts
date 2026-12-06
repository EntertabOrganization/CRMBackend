import { NextResponse, type NextRequest } from 'next/server';

const methods = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

export function middleware(request: NextRequest) {
  const origin = request.headers.get('origin');
  const allowed = !!origin && (process.env.CORS_ORIGIN ?? '').split(',').some(value => value.trim() === origin);
  const method = request.headers.get('access-control-request-method');
  const preflight = request.method === 'OPTIONS' && origin && method;
  if (preflight && (!allowed || !methods.split(', ').includes(method))) {
    return new NextResponse(null, { status: 403, headers: { Vary: 'Origin, Access-Control-Request-Method' } });
  }
  const response = preflight ? new NextResponse(null, { status: 204 }) : NextResponse.next();
  response.headers.append('Vary', 'Origin');
  if (!allowed) return response;
  response.headers.set('Access-Control-Allow-Origin', origin);
  if (preflight) {
    response.headers.set('Access-Control-Allow-Methods', methods);
    response.headers.set('Access-Control-Allow-Headers', request.headers.get('access-control-request-headers') ?? 'Content-Type, Authorization');
    response.headers.append('Vary', 'Access-Control-Request-Method, Access-Control-Request-Headers');
  }
  return response;
}

export const config = { matcher: '/api/v1/:path*' };
