import mongoose from 'mongoose';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { identity } from '@/lib/auth';
import { connectDB } from '@/lib/db';
import { fail } from '@/lib/http';
import Customer from '@/models/Customer';
import Sale from '@/models/Sale';
import Shop from '@/models/Shop';
import User from '@/models/User';

const bodySchema = z.object({
  saleId: z.string().trim().optional(),
});

function resolveAppOrigin(req: Request): string {
  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || req.headers.get('host')?.trim() || '';
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const reqUrl = new URL(req.url);
  const proto = forwardedProto || reqUrl.protocol.replace(':', '') || 'https';
  const requestOrigin = host ? `${proto}://${host}` : reqUrl.origin;

  const isLocalHost = (urlStr: string) =>
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(urlStr.trim().replace(/\/+$/, ''));

  const envOrigin = (
    process.env.NEXTAUTH_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');

  if (envOrigin && (!isLocalHost(envOrigin) || isLocalHost(requestOrigin))) {
    return envOrigin;
  }

  return requestOrigin.replace(/\/+$/, '');
}

export async function POST(req: Request) {
  const me = await identity();
  if (!me) return fail('Sign in required', 401);

  const apiBaseUrl = (process.env.PROMPTTOINVOICE_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = (process.env.PROMPTTOINVOICE_API_KEY || '').trim();
  if (!apiBaseUrl || !apiKey) {
    return fail('PromptToInvoice integration is not configured', 500);
  }

  let rawBody: unknown = {};
  try {
    const text = await req.text();
    rawBody = text ? JSON.parse(text) : {};
  } catch {
    return fail('Invalid JSON body', 400);
  }

  const parsed = bodySchema.safeParse(rawBody);
  if (!parsed.success) return fail('Invalid request payload', 400);
  const saleId = parsed.data.saleId || '';
  if (saleId && !mongoose.Types.ObjectId.isValid(saleId)) {
    return fail('Invalid saleId', 400);
  }

  await connectDB();
  const [user, shop, sale] = await Promise.all([
    User.findById(me.userId).select('email name').lean() as Promise<{ email?: string; name?: string } | null>,
    Shop.findById(me.shopId)
      .select('name phone address currency invoiceFooter')
      .lean() as Promise<{
      name?: string;
      phone?: string;
      address?: string;
      currency?: string;
      invoiceFooter?: string;
    } | null>,
    saleId
      ? (Sale.findOne({ _id: saleId, shop: me.shopId }).lean() as Promise<{
          _id: unknown;
          invoiceNumber?: string;
          customer?: unknown;
          customerSnapshot?: { name?: string; phone?: string; address?: string };
          items?: Array<{ name: string; warranty?: string; qty: number; unitPrice: number }>;
          discount?: number;
          paidAmount?: number;
          dueAmount?: number;
          paymentMethod?: string;
        } | null>)
      : Promise.resolve(null),
  ]);

  if (!user?.email || !shop) return fail('User or shop not found', 404);
  if (saleId && !sale) return fail('Sale not found', 404);

  let draft:
    | {
        currency: string;
        fromBusinessName: string;
        fromAddress: string;
        fromPhone: string;
        client: { name: string; address: string; phone: string };
        items: Array<{ description: string; qty: number; unitPrice: number }>;
        notes: string;
      }
    | undefined;

  if (sale) {
    const needsCustomerLookup =
      Boolean(sale.customer) &&
      (!sale.customerSnapshot?.name || !sale.customerSnapshot?.phone || !sale.customerSnapshot?.address);
    const customerDoc = needsCustomerLookup
      ? ((await Customer.findById(sale.customer).select('name phone address').lean()) as {
          name?: string;
          phone?: string;
          address?: string;
        } | null)
      : null;

    const noteParts = [
      sale.invoiceNumber ? `Hisab Invoice: ${sale.invoiceNumber}` : '',
      sale.paymentMethod ? `Payment: ${sale.paymentMethod}` : '',
      Number(sale.discount || 0) > 0 ? `Discount: ${sale.discount}` : '',
      Number(sale.dueAmount || 0) > 0
        ? `Paid: ${sale.paidAmount ?? 0}, Due: ${sale.dueAmount}`
        : '',
      shop.invoiceFooter || '',
    ].filter(Boolean);

    draft = {
      currency: shop.currency || 'BDT',
      fromBusinessName: shop.name || 'My Shop',
      fromAddress: shop.address || '',
      fromPhone: shop.phone || '',
      client: {
        name: sale.customerSnapshot?.name || customerDoc?.name || 'Walk-in Customer',
        address: sale.customerSnapshot?.address || customerDoc?.address || '',
        phone: sale.customerSnapshot?.phone || customerDoc?.phone || '',
      },
      items: (sale.items || []).map((item) => ({
        description:
          item.warranty && item.warranty !== 'No Warranty'
            ? `${item.name} (${item.warranty})`
            : item.name,
        qty: Number(item.qty) || 1,
        unitPrice: Number(item.unitPrice) || 0,
      })),
      notes: noteParts.join(' | '),
    };
  }

  const appOrigin = resolveAppOrigin(req);

  const handoffPayload = {
    user: {
      email: user.email,
      name: user.name || user.email,
    },
    source: 'hisab',
    externalRef: saleId || '',
    returnUrl: `${appOrigin}/sales`,
    webhookUrl: `${appOrigin}/api/integrations/prompttoinvoice/webhook`,
    ...(draft ? { draft } : {}),
  };

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(`${apiBaseUrl}/api/integrations/handoff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(handoffPayload),
      cache: 'no-store',
    });
  } catch {
    return fail('Could not reach PromptToInvoice service', 502);
  }

  const upstreamJson = (await upstreamRes.json().catch(() => ({}))) as {
    redirectUrl?: string;
    url?: string;
    error?: string;
    message?: string;
    data?: { redirectUrl?: string; url?: string };
  };

  if (!upstreamRes.ok) {
    return fail(
      upstreamJson.error || upstreamJson.message || 'PromptToInvoice handoff failed',
      upstreamRes.status >= 400 && upstreamRes.status < 600 ? upstreamRes.status : 502
    );
  }

  const redirectUrl =
    upstreamJson.redirectUrl || upstreamJson.data?.redirectUrl || upstreamJson.url;
  if (!redirectUrl || typeof redirectUrl !== 'string') {
    return fail('PromptToInvoice did not return a redirectUrl', 502);
  }

  return NextResponse.json({ redirectUrl });
}
