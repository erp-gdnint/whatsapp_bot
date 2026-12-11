// Thin client for the official WhatsApp Cloud API (graph.facebook.com).
// Converts the engine's simple messages into WhatsApp payloads, and
// incoming webhook payloads into simple engine events.

function createWhatsAppClient({ token, phoneNumberId, version = 'v23.0', logger = console }) {
  const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;

  async function post(body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.text();
      throw new Error(`WhatsApp API ${res.status}: ${detail}`);
    }
    return res.json();
  }

  // Header image (by public URL) and body values, when the template has them.
  function templateComponents(msg) {
    const components = [];
    if (msg.headerImage)
      components.push({ type: 'header', parameters: [{ type: 'image', image: { link: msg.headerImage } }] });
    if (msg.params && msg.params.length)
      components.push({ type: 'body', parameters: msg.params.map((text) => ({ type: 'text', text })) });
    return components;
  }

  function toPayload(to, msg) {
    const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
    switch (msg.type) {
      case 'text':
        return { ...base, type: 'text', text: { body: msg.text, preview_url: false } };
      case 'buttons':
        return {
          ...base,
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: msg.text },
            action: {
              buttons: msg.options.map((o) => ({ type: 'reply', reply: { id: o.id, title: o.title } })),
            },
          },
        };
      case 'list':
        return {
          ...base,
          type: 'interactive',
          interactive: {
            type: 'list',
            body: { text: msg.text },
            action: {
              button: msg.button,
              sections: [
                {
                  title: msg.sectionTitle || 'Options',
                  rows: msg.options.map((o) => ({
                    id: o.id,
                    title: o.title,
                    ...(o.description ? { description: o.description } : {}),
                  })),
                },
              ],
            },
          },
        };
      case 'template':
        return {
          ...base,
          type: 'template',
          template: {
            name: msg.name,
            language: { code: msg.language },
            ...(templateComponents(msg).length ? { components: templateComponents(msg) } : {}),
          },
        };
      case 'media': {
        // Media is sent by public URL; WhatsApp downloads it. Captions work on all three types.
        const media = { link: msg.url };
        if (msg.caption) media.caption = msg.caption;
        if (msg.mediaType === 'document' && msg.filename) media.filename = msg.filename;
        return { ...base, type: msg.mediaType, [msg.mediaType]: media };
      }
      default:
        throw new Error(`Unknown outgoing message type "${msg.type}"`);
    }
  }

  // Sends one message and returns Meta's message ID. This means accepted, not yet delivered.
  async function send(to, msg) {
    const result = await post(toPayload(to, msg));
    return result.messages && result.messages[0] && result.messages[0].id;
  }

  // Sends messages one by one so they arrive in order.
  async function sendAll(to, messages) {
    for (const msg of messages) await post(toPayload(to, msg));
  }

  // Shows blue ticks to the user. Failure here is harmless, so it is only logged.
  async function markRead(messageId) {
    try {
      await post({ messaging_product: 'whatsapp', status: 'read', message_id: messageId });
    } catch (err) {
      logger.warn('markRead failed:', err.message);
    }
  }

  return { send, sendAll, markRead, toPayload };
}

// Pulls user messages out of a webhook body, with the sender's WhatsApp profile name.
// Delivery/read status updates are ignored.
function parseIncoming(body) {
  const events = [];
  if (!body || body.object !== 'whatsapp_business_account') return events;
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const contacts = value.contacts || [];
      for (const m of value.messages || []) {
        const profile = contacts.find((c) => c.wa_id === m.from) || contacts[0] || {};
        const contact = { name: (profile.profile && profile.profile.name) || '', phone: m.from };
        let incoming;
        if (m.type === 'text') incoming = { kind: 'text', text: m.text.body };
        else if (m.type === 'interactive' && m.interactive.button_reply)
          incoming = { kind: 'reply', id: m.interactive.button_reply.id };
        else if (m.type === 'interactive' && m.interactive.list_reply)
          incoming = { kind: 'reply', id: m.interactive.list_reply.id };
        else if (m.type === 'button') incoming = { kind: 'reply', id: m.button.payload };
        else incoming = { kind: 'unsupported' };
        events.push({ from: m.from, messageId: m.id, incoming, contact });
      }
    }
  }
  return events;
}

module.exports = { createWhatsAppClient, parseIncoming };
