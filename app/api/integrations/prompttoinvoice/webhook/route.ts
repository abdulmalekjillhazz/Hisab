import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { NextResponse } from 'next/server';
import { connectDB } from '@/lib/db';
import { fail } from '@/lib/http';
import ActivityLog from '@/models/ActivityLog';
import Sale from '@/models/Sale';

const MAX_TIMESTAMP_AGE_MS = 5 * 60 * 1000;

function parseTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return null;
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export async function POST(req: Request) {
  const secret = (
    process.env.PROMPTTOINVOICE_WEBHOOK_SECRET ||
    process.env.PROMPTTOINVOICE_API_KEY ||
    ''
  ).trim();
  if (!secret) return fail('Webhook secret is not configured', 500);

  const signatureHeader = req.headers.get('x-prompttoinvoice-signature') || '';
  const timestampHeader = req.headers.get('x-prompttoinvoice-timestamp') || '';
  if (!signatureHeader || !timestampHeader) {
    return fail('Missing webhook signature or timestamp', 401);
  }

  const timestampMs = parseTimestampMs(timestampHeader);
  if (timestampMs === null || Math.abs(Date.now() - timestampMs) > MAX_TIMESTAMP_AGE_MS) {
    return fail('Expired or invalid webhook timestamp', 401);
  }

  const rawBody = await req.text();

  const sigMatch = /^sha256=([a-f0-9]{64})$/i.exec(signatureHeader.trim());
  if (!sigMatch) return fail('Invalid webhook signature format', 401);

  const providedSig = Buffer.from(sigMatch[1], 'hex');
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampHeader}.${rawBody}`)
    .digest('hex');
  const expectedSig = Buffer.from(expectedHex, 'hex');

  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return fail('Invalid webhook signature', 401);
  }

  let payload: {
    event?: string;
    externalRef?: string;
    invoice?: {
      id?: string;
      _id?: string;
      invoiceId?: string;
      invoiceNumber?: string;
      number?: string;
      status?: string;
    };
  };

  try {
    payload = JSON.parse(rawBody || '{}');
  } catch {
    return fail('Invalid JSON payload', 400);
  }

  const externalRef = typeof payload.externalRef === 'string' ? payload.externalRef.trim() : '';
  const invoice = payload.invoice || {};
  const event = typeof payload.event === 'string' ? payload.event.trim() : '';

  let updatedSaleId: string | null = null;
  if (externalRef && mongoose.Types.ObjectId.isValid(externalRef)) {
    await connectDB();

    const externalInvoiceId =
      typeof invoice.id === 'string'
        ? invoice.id
        : typeof invoice._id === 'string'
        ? invoice._id
        : typeof invoice.invoiceId === 'string'
        ? invoice.invoiceId
        : undefined;
    const externalInvoiceNumber =
      typeof invoice.invoiceNumber === 'string'
        ? invoice.invoiceNumber
        : typeof invoice.number === 'string'
        ? invoice.number
        : undefined;
    const externalInvoiceStatus =
      typeof invoice.status === 'string' && invoice.status.trim()
        ? invoice.status.trim()
        : event || 'synced';

    const updateFields: Record<string, unknown> = {
      externalInvoiceSyncedAt: new Date(),
      externalInvoiceStatus,
    };
    if (externalInvoiceId) updateFields.externalInvoiceId = externalInvoiceId;
    if (externalInvoiceNumber) updateFields.externalInvoiceNumber = externalInvoiceNumber;

    const sale = (await Sale.findByIdAndUpdate(
      externalRef,
      { $set: updateFields },
      { new: true }
    )
      .select('_id shop invoiceNumber')
      .lean()) as { _id: unknown; shop: unknown; invoiceNumber?: string } | null;

    if (sale) {
      updatedSaleId = String(sale._id);
      const label = externalInvoiceNumber || externalInvoiceId || 'Branded invoice';
      const saleRef = sale.invoiceNumber ? `sale ${sale.invoiceNumber}` : `sale ${externalRef}`;
      await ActivityLog.create({
        shop: sale.shop,
        action: 'sale.external_invoice_synced',
        message: `${label} synced (${externalInvoiceStatus}) for ${saleRef}`,
        entityType: 'Sale',
        entityId: sale._id,
      });
    }
  }

  return NextResponse.json({
    received: true,
    updated: Boolean(updatedSaleId),
    saleId: updatedSaleId,
  });
}
