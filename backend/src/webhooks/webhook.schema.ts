import { z } from 'zod';

export const webhookBodySchema = z.object({
  eventId: z.string().trim().min(1).max(512),
  type: z.string().trim().min(1).max(256),
  data: z.record(z.string(), z.unknown()).optional(),
});

export type WebhookBody = z.infer<typeof webhookBodySchema>;

export type StoredPayload = {
  eventId: string;
  type: string;
  data: Record<string, unknown>;
};

export function storedPayload(body: WebhookBody): StoredPayload {
  return {
    eventId: body.eventId,
    type: body.type,
    data: body.data ?? {},
  };
}

export function readOrderId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const orderId = (data as { orderId?: unknown }).orderId;
  if (typeof orderId !== 'string') return null;
  const trimmed = orderId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readSimulate(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return undefined;
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  return (data as { simulate?: unknown }).simulate;
}

export function asStoredPayload(value: unknown): StoredPayload {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (!parsed || typeof parsed !== 'object') {
    return { eventId: '', type: '', data: {} };
  }
  const record = parsed as Partial<StoredPayload>;
  return {
    eventId: typeof record.eventId === 'string' ? record.eventId : '',
    type: typeof record.type === 'string' ? record.type : '',
    data:
      record.data && typeof record.data === 'object' && !Array.isArray(record.data)
        ? (record.data as Record<string, unknown>)
        : {},
  };
}
