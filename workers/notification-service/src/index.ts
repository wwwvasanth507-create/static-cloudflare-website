import { verifySessionToken } from '@vkshop/auth';
import type { VkshopEnv } from '../../gateway/src/env.ts';
import { resolveSessionSecret } from '../../gateway/src/session-secret.ts';

interface SocketAttachment {
  userId: string;
  role: string;
  channels: string[];
}

/**
 * Cloudflare Durable Object for authenticated real-time notifications:
 * - Payment verification live queue (`verifier`)
 * - Admin alerts (`admin`)
 * - Per-customer private order & payment updates (`customer:<id>`)
 */
export class RealtimeHub implements DurableObject {
  private state: DurableObjectState;
  private env: VkshopEnv;

  constructor(state: DurableObjectState, env: VkshopEnv) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/internal/broadcast' && request.method === 'POST') {
      const payload = (await request.json()) as {
        channel: string;
        event: string;
        data: unknown;
      };
      const serialized = JSON.stringify({
        channel: payload.channel,
        event: payload.event,
        data: payload.data,
        timestamp: new Date().toISOString(),
      });

      for (const ws of this.state.getWebSockets()) {
        const meta = ws.deserializeAttachment() as SocketAttachment | null;
        if (meta && meta.channels.includes(payload.channel)) {
          try {
            ws.send(serialized);
          } catch {
            // ignore closed socket
          }
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const token = url.searchParams.get('token');
    const secret = token ? await resolveSessionSecret(this.env) : null;
    const claims = token && secret ? await verifySessionToken(token, secret) : null;
    if (token && !claims) {
      return new Response('Invalid or expired session', { status: 401 });
    }

    const channels = ['public'];
    let userId = 'guest';
    let role = 'guest';

    if (claims) {
      userId = claims.sub;
      role = claims.role;
      channels.push(`customer:${claims.sub}`);
      if (claims.role === 'payment_verifier' || claims.role === 'super_admin' || claims.role === 'admin') {
        channels.push('verifier');
      }
      if (claims.role === 'admin' || claims.role === 'sub_admin' || claims.role === 'super_admin') {
        channels.push('admin', 'admin:all');
      }
      if (claims.role === 'seller') {
        channels.push(`seller:${claims.storeId || claims.sub}`);
      }
      if (claims.role === 'verifier' && claims.storeId) {
        channels.push(`verifier:${claims.storeId}`, `seller:${claims.storeId}`);
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    server.serializeAttachment({
      userId,
      role,
      channels,
    } satisfies SocketAttachment);

    this.state.acceptWebSocket(server);
    server.send(
      JSON.stringify({
        channel: 'system',
        event: 'CONNECTED',
        data: { channels, role },
      })
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === 'string' && message === 'ping') {
      ws.send('pong');
    }
  }

  webSocketClose(): void {}
}

export async function publishRealtimeEvent(
  env: VkshopEnv,
  channel: string,
  event: string,
  data: unknown
): Promise<void> {
  if (!env.REALTIME_HUB) return;
  try {
    const id = env.REALTIME_HUB.idFromName('global-hub');
    const stub = env.REALTIME_HUB.get(id);
    await stub.fetch('https://realtime.internal/internal/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, event, data }),
    });
  } catch {
    // Non-fatal; DB remains source of truth and clients have polling fallback
  }
}
