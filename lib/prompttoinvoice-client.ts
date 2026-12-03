export async function requestPromptToInvoiceHandoff(saleId?: string): Promise<string> {
  const response = await fetch('/api/integrations/prompttoinvoice/handoff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(saleId ? { saleId } : {}),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    redirectUrl?: string;
    error?: string;
    data?: { redirectUrl?: string };
  };

  if (!response.ok) {
    throw new Error(payload.error || 'Could not open Branded / AI Invoice');
  }

  const redirectUrl = payload.redirectUrl || payload.data?.redirectUrl;
  if (!redirectUrl) {
    throw new Error('Missing redirect URL from PromptToInvoice');
  }

  return redirectUrl;
}
