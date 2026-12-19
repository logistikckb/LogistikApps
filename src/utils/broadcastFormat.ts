export interface ParsedBroadcastMessage {
  recipient: string | null;
  body: string;
}

export function formatBroadcastReply(body: string, recipient?: string | null): string {
  const cleanBody = (body || '').trim();
  const cleanRecipient = (recipient || '').trim();
  if (!cleanRecipient) return cleanBody;
  return `Kepada : ${cleanRecipient}\n${cleanBody}`;
}

export function parseBroadcastMessage(rawMessage?: string | null): ParsedBroadcastMessage {
  const raw = String(rawMessage || '').trim();
  if (!raw) {
    return { recipient: null, body: '' };
  }

  const match = raw.match(/^kepada\s*:\s*([^\r\n]+)\r?\n([\s\S]*)$/i);
  if (match) {
    return {
      recipient: match[1].trim(),
      body: match[2].trim()
    };
  }

  return {
    recipient: null,
    body: raw
  };
}
