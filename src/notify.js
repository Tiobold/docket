// Messages to people, through a Slack incoming webhook (DOCKET_SLACK_WEBHOOK): when something needs a person, and when
// work lands or is turned away. Each message links to the review page (DOCKET_PUBLIC_URL). Sending never blocks or
// breaks the queue: a webhook that fails is logged and forgotten.

const DEFAULT_EVENTS = ['awaiting-approval', 'merged', 'rejected', 'reverted'];
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function messageFor(e, { engine, publicUrl, pagePath = '' }) {
  const intent = e.intent ? engine.intent(e.intent) : null;
  const what = esc(intent?.title ?? `intent ${e.intent}`);
  const link = (label) => (publicUrl && e.attempt ? `<${publicUrl.replace(/\/+$/, '')}/#${pagePath}/attempt/${e.attempt}|${esc(label)}>` : esc(label));
  const by = e.agent ? ` by ${esc(e.agent)}` : '';
  switch (e.type) {
    case 'awaiting-approval': return `:raised_hand: *${what}* needs a person: attempt ${e.attempt}${by} passed its checks. Why: ${esc((e.because ?? []).slice(0, 3).join(', '))}. ${link('Review it')}`;
    case 'merged': return `:white_check_mark: *${what}* merged into ${esc(e.base)}${by}${e.approvedBy ? `, ${e.selfApproved ? 'self-approved by' : 'approved by'} ${esc(e.approvedBy)}${e.approvedVia ? ` through ${esc(e.approvedVia)}` : ''}` : ''}. ${link('Details')}`;
    case 'rejected': return `:no_entry: *${what}*: attempt ${e.attempt} rejected${e.by ? ` by ${esc(e.by)}` : ''}${e.reason ? `: ${esc(e.reason)}` : ''}. ${link('Details')}`;
    case 'reverted': return `:rewind: *${what}* reverted by ${esc(e.by)}.`;
    case 'failed': return `:x: *${what}*: attempt ${e.attempt}${by} failed: ${esc(e.reason)}. ${link('Details')}`;
    case 'conflict': return `:repeat: *${what}*: attempt ${e.attempt}${by} conflicts with the new base and went back to its agent. ${link('Details')}`;
    default: return null;
  }
}

export function makeNotifier({ webhook, publicUrl, events, engine, log = () => {}, pagePath = '' }) {
  if (!webhook) return () => {};
  const wanted = new Set(events ? String(events).split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_EVENTS);
  return (e) => {
    if (!wanted.has(e.type)) return;
    let text;
    try { text = messageFor(e, { engine, publicUrl, pagePath }); } catch { return; }
    if (!text) return;
    fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000) })
      .then((r) => { if (!r.ok) log(`slack: webhook answered ${r.status}`); })
      .catch((err) => log(`slack: ${err.message}`));
  };
}
