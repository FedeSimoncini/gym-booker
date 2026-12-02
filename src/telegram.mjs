// Sends a message to every chat in TELEGRAM_CHAT_IDS (comma separated). No-op if not configured.
export async function notify(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chats = (process.env.TELEGRAM_CHAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!token || !chats.length) return;
  await Promise.all(chats.map(chat_id =>
    fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id, text }),
    }).then(r => { if (!r.ok) console.error('telegram error', r.status); })
      .catch(e => console.error('telegram error', e.message))));
}
