/**
 * A loopback HTTP server for the PB-063 tool tests. Binds 127.0.0.1 on a
 * random port; every request stays inside this process. No public site is
 * ever contacted.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface LoopbackRoute {
  status?: number;
  headers?: Record<string, string>;
  body: string | Uint8Array;
}

export interface LoopbackServer {
  /** http://127.0.0.1:<port> */
  url: string;
  requests: { path: string; headers: IncomingHttpHeaders }[];
  close(): Promise<void>;
}

export async function startLoopback(
  routes: Record<string, LoopbackRoute>,
): Promise<LoopbackServer> {
  const requests: { path: string; headers: IncomingHttpHeaders }[] = [];
  const server: Server = createServer((request, response) => {
    requests.push({ path: request.url ?? '', headers: request.headers });
    const route = routes[request.url ?? ''];
    if (route === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('no such route');
      return;
    }
    response.writeHead(route.status ?? 200, {
      'content-type': 'text/plain',
      ...(route.headers ?? {}),
    });
    response.end(route.body);
  });
  await new Promise<void>((resolveClose) => server.listen(0, '127.0.0.1', resolveClose));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
