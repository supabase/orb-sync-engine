import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import fs from 'node:fs';
import { OrbSync, PostgresClient, syncInvoices, syncPrices, syncSubscriptions } from 'orb-sync-lib';
import { createApp } from '../app';
import {
  fetchInvoicesFromDatabase,
  fetchBillingCyclesFromDatabase,
  deleteTestData,
  fetchSubscriptionsFromDatabase,
} from './test-utils';
import type { Invoice, Subscription } from 'orb-billing/resources';

describe('POST /webhooks', () => {
  let app: FastifyInstance;
  let orbSync: OrbSync;

  beforeAll(async () => {
    process.env.TZ = 'UTC'; // Ensure consistent timezone for tests
    const logger = pino({ level: 'silent' });

    // Create a OrbSync instance for integration testing
    orbSync = new OrbSync({
      databaseUrl: process.env.DATABASE_URL!,
      orbWebhookSecret: process.env.ORB_WEBHOOK_SECRET!,
      verifyWebhookSignature: false, // Disable signature verification for tests
      logger: logger.child({ component: 'orb-sync' }),
    });

    app = await createApp(
      {
        loggerInstance: logger,
        disableRequestLogging: true,
        requestIdHeader: 'Request-Id',
      },
      logger,
      orbSync
    );
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function loadWebhookPayload(eventName: string): string {
    const fixturePath = path.join(__dirname, 'orb', `${eventName}.json`);
    return fs.readFileSync(fixturePath, 'utf-8');
  }

  function createWebhookHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'User-Agent': 'Orb-Webhook/1.0',
      'X-Orb-Signature': 'mock-signature',
      'X-Orb-Timestamp': new Date().toISOString(),
    };
  }

  async function sendWebhookRequest(payload: string) {
    return await app.inject({
      method: 'POST',
      url: '/webhooks',
      headers: createWebhookHeaders(),
      payload,
    });
  }

  it('mirrors customer tax IDs as registrations are added and removed', async ({ onTestFinished }) => {
    const id = randomUUID();
    const db = orbSync.postgresClient;
    onTestFinished(() => deleteTestData(db, 'customers', [id]));

    const gst = { country: 'CA', type: 'ca_gst_hst', value: '123456789RT0001' };
    const qst = { country: 'CA', type: 'ca_qst', value: '1234567890TQ0001' };
    const customer = {
      id,
      auto_collection: false,
      balance: '0',
      created_at: '2026-01-01T00:00:00Z',
      email_delivery: false,
      metadata: {},
      timezone: 'UTC',
    };

    async function syncTaxIds(createdAt: string, taxIds: (typeof gst)[]) {
      const response = await sendWebhookRequest(
        JSON.stringify({
          type: 'customer.edited',
          created_at: createdAt,
          customer: { ...customer, tax_id: taxIds[0] ?? null, tax_ids: taxIds },
        })
      );
      expect(response.statusCode).toBe(200);
      const result = await db.query('SELECT tax_id, tax_ids FROM orb.customers WHERE id = $1', [id]);
      return result.rows[0];
    }

    expect(await syncTaxIds('2026-01-01T00:00:00Z', [gst])).toEqual({ tax_id: gst, tax_ids: [gst] });
    expect(await syncTaxIds('2026-01-02T00:00:00Z', [gst, qst])).toEqual({ tax_id: gst, tax_ids: [gst, qst] });
    expect(await syncTaxIds('2026-01-03T00:00:00Z', [])).toEqual({ tax_id: null, tax_ids: [] });
  });

  it('should ignore invoice.invoice_date_elapsed webhook', async () => {
    let payload = loadWebhookPayload('invoice');

    const webhookData = JSON.parse(payload);
    webhookData.type = 'invoice.invoice_date_elapsed';
    payload = JSON.stringify(webhookData);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    const data = response.json();
    expect(data).toMatchObject({
      received: true,
    });

    // Verify that the invoice was not created in the database
    const invoices = await fetchInvoicesFromDatabase(orbSync.postgresClient, ['invoice_id']);
    expect(invoices).toHaveLength(0);
  });

  it('should handle invoice.issued webhook and update the billing cycle dates', async () => {
    let payload = loadWebhookPayload('invoice');
    const postgresClient = orbSync.postgresClient;

    // Parse the payload and update billing cycle dates to sensible values
    const webhookData = JSON.parse(payload);
    const invoiceId = webhookData.invoice.id;
    const subscriptionId = webhookData.invoice.subscription?.id;
    const customerId = webhookData.invoice.customer.id;

    // As preparation, we delete the existing invoice and subscription if they exist
    await deleteTestData(orbSync.postgresClient, 'invoices', [invoiceId]);
    await deleteTestData(orbSync.postgresClient, 'subscriptions', [subscriptionId]);

    webhookData.type = 'invoice.issued';

    const now = new Date();
    const startDate = new Date(now.getTime() - 24 * 60 * 60 * 1000); // 1 day ago
    const endDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000); // 30 days from now

    // Find and update the plan line item dates
    const planLineItem = webhookData.invoice.line_items.find(
      (item: Invoice.LineItem) =>
        item.price?.price_type === 'fixed_price' && item.price.billable_metric === null && item.name.endsWith('Plan')
    );

    planLineItem.start_date = startDate.toISOString();
    planLineItem.end_date = endDate.toISOString();

    // Update the payload with the modified data
    payload = JSON.stringify(webhookData);

    const subscriptionStartDate = new Date('2025-03-01T00:00:00.000Z');
    const subscriptionEndDate = new Date('2025-04-01T00:00:00.000Z');

    // Create a test subscription. The billing cycle dates should be updated by the webhook.
    const testSubscription = {
      id: subscriptionId,
      customer: { id: customerId },
      status: 'active',
      created_at: subscriptionStartDate.toISOString(),
      start_date: subscriptionStartDate.toISOString(),
      current_billing_period_start_date: subscriptionStartDate.toISOString(),
      current_billing_period_end_date: subscriptionEndDate.toISOString(),
      billing_cycle_day: 8,
      net_terms: 0,
      metadata: {},
    } as Subscription;

    await syncSubscriptions(postgresClient, [testSubscription]);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    // Verify that the invoice was created in the database
    const [invoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(invoice).toBeDefined();

    // Verify that billing cycle was updated if subscription exists and has a plan line item
    const billingCycles = await fetchBillingCyclesFromDatabase(orbSync.postgresClient, subscriptionId);
    expect(billingCycles).toHaveLength(1);
    const billingCycle = billingCycles[0];

    // Verify that the billing cycle dates are not the same as the start and end dates
    expect(billingCycle.current_billing_period_start_date).not.toBe(subscriptionStartDate.toISOString());
    expect(new Date(billingCycle.current_billing_period_start_date).getTime()).toBeGreaterThan(
      subscriptionStartDate.getTime()
    );
    expect(billingCycle.current_billing_period_end_date).not.toBe(subscriptionEndDate.toISOString());
    expect(new Date(billingCycle.current_billing_period_end_date).getTime()).toBeGreaterThan(
      subscriptionEndDate.getTime()
    );

    // Verify that the billing cycle dates are valid dates
    expect(new Date(billingCycle.current_billing_period_start_date).getTime()).not.toBeNaN();
    expect(new Date(billingCycle.current_billing_period_end_date).getTime()).not.toBeNaN();

    // Verify that the billing cycle start date is before the end date
    expect(new Date(billingCycle.current_billing_period_start_date).getTime()).toBeLessThan(
      new Date(billingCycle.current_billing_period_end_date).getTime()
    );
  });

  it('should handle invoice.issued webhook and resync subscription if billing cycle outdated', async () => {
    let payload = loadWebhookPayload('invoice');

    // Parse the payload and update billing cycle dates to sensible values
    const webhookData = JSON.parse(payload);
    const invoiceId = webhookData.invoice.id;
    const subscriptionId = webhookData.invoice.subscription?.id;
    const customerId = webhookData.invoice.customer.id;

    // As preparation, we delete the existing invoice and subscription if they exist
    await deleteTestData(orbSync.postgresClient, 'invoices', [invoiceId]);
    await deleteTestData(orbSync.postgresClient, 'subscriptions', [subscriptionId]);

    webhookData.type = 'invoice.issued';

    const now = new Date();
    const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000); // 1 day ago
    const thirtyOneDaysAgo = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000); // 31 days ago
    const thirtyDaysInFuture = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000); // 30 days in future

    // Find and update the plan and change to in_arrear
    const planLineItem = webhookData.invoice.line_items.find(
      (item: Invoice.LineItem) =>
        item.price?.price_type === 'fixed_price' && item.price.billable_metric === null && item.name.endsWith('Plan')
    );
    planLineItem.price.billing_mode = 'in_arrear';

    // Update the payload with the modified data
    payload = JSON.stringify(webhookData);

    // For an outdated billing cycle, the webhook handler resyncs the subscription from the Orb API
    // to get the new billing cycle. We mock that fetch to return the subscription with the
    // updated billing period dates.
    const testSubscription = {
      id: subscriptionId,
      customer: { id: customerId },
      status: 'active',
      current_billing_period_start_date: thirtyOneDaysAgo.toISOString(),
      // Billing cycle end date in past
      current_billing_period_end_date: oneDayAgo.toISOString(),
      billing_cycle_day: 8,
      net_terms: 0,
      metadata: {},
      created_at: new Date().toISOString(),
      start_date: new Date().toISOString(),
    } as Subscription;

    syncSubscriptions(orbSync.postgresClient, [testSubscription]);

    // Mock the Orb SDK call that fetches the subscription during the in-arrears resync
    const orb = (orbSync as unknown as { orb: { subscriptions: { fetch: (id: string) => Promise<Subscription> } } })
      .orb;

    const latestSubscription = {
      ...testSubscription,
      current_billing_period_start_date: oneDayAgo.toISOString(),
      current_billing_period_end_date: thirtyDaysInFuture.toISOString(),
    };
    const fetchSpy = vi.spyOn(orb.subscriptions, 'fetch').mockResolvedValue(latestSubscription);

    const response = await sendWebhookRequest(payload);
    expect(fetchSpy).toHaveBeenCalledWith(subscriptionId);
    expect(response.statusCode).toBe(200);

    // Verify that the invoice was created in the database
    const [invoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(invoice).toBeDefined();

    // Verify that billing cycle was updated if subscription exists and has a plan line item
    const billingCycles = await fetchBillingCyclesFromDatabase(orbSync.postgresClient, subscriptionId);
    expect(billingCycles).toHaveLength(1);
    const billingCycle = billingCycles[0];

    // The billing cycle should reflect the resynced subscription's billing period (startDate/endDate),
    // proving the in-arrears branch fetched the subscription from the Orb API rather than deriving the
    // cycle from the invoice line item.
    expect(new Date(billingCycle.current_billing_period_start_date).toISOString()).toBe(oneDayAgo.toISOString());
    expect(new Date(billingCycle.current_billing_period_end_date).toISOString()).toBe(thirtyDaysInFuture.toISOString());
  });

  it.each([
    'invoice.edited',
    'invoice.manually_marked_as_void',
    'invoice.payment_failed',
    'invoice.issue_failed',
    'invoice.manually_marked_as_paid',
    'invoice.payment_processing',
    'invoice.sync_failed',
    'invoice.sync_succeeded',
    'invoice.undo_mark_as_paid',
    'invoice.payment_succeeded',
  ])('should handle %s webhook and create an invoice', async (webhookType) => {
    let payload = loadWebhookPayload('invoice');

    const webhookData = JSON.parse(payload);
    webhookData.type = webhookType;

    const webhookTimestamp = new Date('2025-01-15T10:30:00.000Z').toISOString();
    webhookData.created_at = webhookTimestamp;

    payload = JSON.stringify(webhookData);

    const invoiceId = webhookData.invoice.id;

    // Delete the invoice from the database if it exists
    await deleteTestData(orbSync.postgresClient, 'invoices', [invoiceId]);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    // Verify that the invoice was created in the database
    const [invoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(invoice).toBeDefined();
    expect(invoice.invoice_number).toBe(webhookData.invoice.invoice_number);
    expect(invoice.customer_id).toBe(webhookData.invoice.customer.id);
    expect(invoice.total).toBe(webhookData.invoice.amount_due);
    expect(invoice.currency).toBe(webhookData.invoice.currency);
    expect(invoice.status).toBe(webhookData.invoice.status);

    // Verify that last_synced_at gets set to the webhook timestamp for new invoices
    expect(invoice.last_synced_at).toBeDefined();
    expect(new Date(invoice.last_synced_at).toISOString()).toBe(webhookTimestamp);
  });

  it.each([
    'subscription.created',
    'subscription.edited',
    'subscription.plan_changed',
    'subscription.started',
    'subscription.ended',
  ])('should handle %s webhook and create an subscription', async (webhookType) => {
    let payload = loadWebhookPayload('subscription');

    const webhookData = JSON.parse(payload);
    webhookData.type = webhookType;

    const webhookTimestamp = new Date('2025-01-15T10:30:00.000Z').toISOString();
    webhookData.created_at = webhookTimestamp;

    payload = JSON.stringify(webhookData);

    const subscriptonId = webhookData.subscription.id;

    // Delete the subscription from the database if it exists
    await deleteTestData(orbSync.postgresClient, 'subscriptions', [subscriptonId]);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    // Verify that the subscription was created in the database
    const [subscription] = await fetchSubscriptionsFromDatabase(orbSync.postgresClient, [subscriptonId]);
    expect(subscription).toBeDefined();
    expect(subscription.status).toBe(webhookData.subscription.status);
    expect(subscription.id).toBe(webhookData.subscription.id);

    // Verify that last_synced_at gets set to the webhook timestamp for new subscriptions
    expect(subscription.last_synced_at).toBeDefined();
    expect(new Date(subscription.last_synced_at).toISOString()).toBe(webhookTimestamp);
  });

  it.each(['credit_note.issued', 'credit_note.marked_as_void'])(
    'should handle %s webhook and resync the credit note invoice from the Orb API',
    async (webhookType) => {
      const invoiceWebhook = JSON.parse(loadWebhookPayload('invoice'));
      const invoiceId = invoiceWebhook.invoice.id;
      await deleteTestData(orbSync.postgresClient, 'invoices', [invoiceId]);

      // Stale invoice already stored in the database
      await syncInvoices(
        orbSync.postgresClient,
        [{ ...invoiceWebhook.invoice, status: 'issued' }],
        new Date('2025-01-10T10:00:00.000Z').toISOString()
      );

      const creditNoteWebhook = JSON.parse(loadWebhookPayload('credit_note'));
      creditNoteWebhook.type = webhookType;
      creditNoteWebhook.credit_note.invoice_id = invoiceId;
      const creditNoteId = creditNoteWebhook.credit_note.id;

      await deleteTestData(orbSync.postgresClient, 'credit_notes', [creditNoteId]);

      const orb = (orbSync as unknown as { orb: { invoices: { fetch: (id: string) => Promise<Invoice> } } }).orb;
      const fetchSpy = vi
        .spyOn(orb.invoices, 'fetch')
        .mockResolvedValue({ ...invoiceWebhook.invoice, status: 'void' } as Invoice);

      const payload = JSON.stringify(creditNoteWebhook);

      const response = await sendWebhookRequest(payload);
      expect(response.statusCode).toBe(200);
      expect(fetchSpy).toHaveBeenCalledWith(invoiceId);

      const creditNotes = await orbSync.postgresClient.query('SELECT id FROM orb.credit_notes WHERE id = $1', [
        creditNoteId,
      ]);
      expect(creditNotes.rows).toHaveLength(1);

      const [invoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
      expect(invoice.status).toBe('void');
    }
  );

  it('should update an existing invoice when webhook arrives', async () => {
    let payload = loadWebhookPayload('invoice');
    const postgresClient = orbSync.postgresClient;

    const webhookData = JSON.parse(payload);
    const invoiceId = webhookData.invoice.id;
    await deleteTestData(orbSync.postgresClient, 'invoices', [invoiceId]);

    webhookData.type = 'invoice.payment_succeeded';

    // Create an initial invoice and store it in the database using the syncInvoices function
    const initialAmount = 1000;
    const initialStatus = 'pending';
    webhookData.invoice.amount_due = initialAmount.toString();
    webhookData.invoice.total = initialAmount.toString();
    webhookData.invoice.status = initialStatus;

    payload = JSON.stringify(webhookData);

    // Create initial invoice data
    const initialInvoiceData = {
      ...webhookData.invoice,
      amount_due: initialAmount.toString(),
      total: initialAmount.toString(),
      status: initialStatus,
    };

    // Store the initial invoice in the database with an old timestamp
    const oldTimestamp = new Date('2025-01-10T10:00:00.000Z').toISOString();
    await syncInvoices(postgresClient, [initialInvoiceData], oldTimestamp);

    // Verify the initial invoice was created with the old timestamp
    const [initialInvoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(initialInvoice).toBeDefined();
    expect(new Date(initialInvoice.last_synced_at).toISOString()).toBe(oldTimestamp);

    // Now update the webhook data with new values
    const updatedAmount = 1500;
    const updatedStatus = 'paid';
    webhookData.invoice.amount_due = updatedAmount.toString();
    webhookData.invoice.total = updatedAmount.toString();
    webhookData.invoice.status = updatedStatus;
    webhookData.invoice.paid_at = new Date().toISOString();

    // Set a newer webhook timestamp that should trigger an update
    const newWebhookTimestamp = new Date('2025-01-15T10:30:00.000Z').toISOString();
    webhookData.created_at = newWebhookTimestamp;

    payload = JSON.stringify(webhookData);

    // Send the webhook with updated data
    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    const data = response.json();
    expect(data).toMatchObject({
      received: true,
    });

    // Verify that the invoice was updated in the database
    const [updatedInvoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(updatedInvoice).toBeDefined();
    expect(Number(updatedInvoice.total)).toBe(updatedAmount);
    expect(updatedInvoice.status).toBe(updatedStatus);

    // Verify that the updated_at timestamp was changed
    expect(updatedInvoice.updated_at).toBeDefined();
    expect(new Date(updatedInvoice.updated_at).getTime()).toBeGreaterThan(
      new Date(webhookData.invoice.created_at).getTime()
    );

    // Verify that last_synced_at was updated to the new webhook timestamp
    expect(updatedInvoice.last_synced_at).toBeDefined();
    expect(new Date(updatedInvoice.last_synced_at).toISOString()).toBe(newWebhookTimestamp);

    // Verify that the new timestamp is newer than the old timestamp
    expect(new Date(updatedInvoice.last_synced_at).getTime()).toBeGreaterThan(new Date(oldTimestamp).getTime());
  });

  it('should NOT update invoice when webhook timestamp is older than last_synced_at', async () => {
    let payload = loadWebhookPayload('invoice');
    const postgresClient = orbSync.postgresClient;

    const webhookData = JSON.parse(payload);
    const invoiceId = webhookData.invoice.id;
    await deleteTestData(orbSync.postgresClient, 'invoices', [invoiceId]);

    webhookData.type = 'invoice.payment_succeeded';

    // Insert an invoice with a "new" timestamp and known values
    const originalAmount = 2000;
    const originalStatus = 'paid';
    webhookData.invoice.amount_due = originalAmount.toString();
    webhookData.invoice.total = originalAmount.toString();
    webhookData.invoice.status = originalStatus;

    const newTimestamp = new Date('2025-01-15T10:30:00.000Z').toISOString();
    const initialInvoiceData = {
      ...webhookData.invoice,
      amount_due: originalAmount.toString(),
      total: originalAmount.toString(),
      status: originalStatus,
    };
    await syncInvoices(postgresClient, [initialInvoiceData], newTimestamp);

    // Verify the invoice was created with the new timestamp
    const [initialInvoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(initialInvoice).toBeDefined();
    expect(Number(initialInvoice.total)).toBe(originalAmount);
    expect(initialInvoice.status).toBe(originalStatus);
    expect(new Date(initialInvoice.last_synced_at).toISOString()).toBe(newTimestamp);

    // Now attempt to update with an older webhook timestamp and different values
    const outdatedAmount = 1000;
    const outdatedStatus = 'pending';
    webhookData.invoice.amount_due = outdatedAmount.toString();
    webhookData.invoice.total = outdatedAmount.toString();
    webhookData.invoice.status = outdatedStatus;
    webhookData.invoice.paid_at = undefined;
    const oldWebhookTimestamp = new Date('2025-01-10T10:00:00.000Z').toISOString();
    webhookData.created_at = oldWebhookTimestamp;
    payload = JSON.stringify(webhookData);

    // Send the webhook with the outdated data
    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);
    const data = response.json();
    expect(data).toMatchObject({ received: true });

    // Fetch the invoice again and verify it was NOT updated
    const [afterWebhookInvoice] = await fetchInvoicesFromDatabase(orbSync.postgresClient, [invoiceId]);
    expect(afterWebhookInvoice).toBeDefined();
    // Data should remain unchanged
    expect(Number(afterWebhookInvoice.total)).toBe(originalAmount);
    expect(afterWebhookInvoice.status).toBe(originalStatus);
    // last_synced_at should remain the new timestamp
    expect(new Date(afterWebhookInvoice.last_synced_at).toISOString()).toBe(newTimestamp);
  });

  it('should ignore outdated webhook for invoice when last_synced_at is newer, even with multiple invoices', async () => {
    const postgresClient = orbSync.postgresClient;
    let payload = loadWebhookPayload('invoice');
    const webhookData = JSON.parse(payload);

    webhookData.type = 'invoice.payment_succeeded';

    // Prepare two invoices with different ids
    const invoiceId1 = webhookData.invoice.id;
    const invoiceId2 = invoiceId1 + '_other';

    // Insert both invoices with different last_synced_at values
    const webhookInvoice1Timestamp = new Date('2025-01-10T09:30:00.000Z').toISOString(); // This is older than invoice1Timestamp, so it should not update invoice1
    const invoice1Timestamp = new Date('2025-01-10T10:00:00.000Z').toISOString();
    const invoice2Timestamp = new Date('2025-01-10T10:30:00.000Z').toISOString();

    // Invoice 1: will be updated
    const invoiceData1 = {
      ...webhookData.invoice,
      id: invoiceId1,
      total: '1500',
      status: 'paid',
    };

    // Invoice 2 data is irrelevant for this test
    const invoiceData2 = {
      ...webhookData.invoice,
      id: invoiceId2,
    };

    await deleteTestData(postgresClient, 'invoices', [invoiceId1, invoiceId2]);
    await syncInvoices(postgresClient, [invoiceData1], invoice1Timestamp);
    await syncInvoices(postgresClient, [invoiceData2], invoice2Timestamp);

    // Now, send a webhook for invoiceId1 with an older timestamp and outdated values
    webhookData.invoice.id = invoiceId1;
    webhookData.invoice.total = '1000';
    webhookData.invoice.status = 'pending';
    webhookData.created_at = webhookInvoice1Timestamp;
    payload = JSON.stringify(webhookData);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    // Fetch both invoices
    const [updatedInvoice1] = await fetchInvoicesFromDatabase(postgresClient, [invoiceId1]);

    // Invoice 1 should NOT be updated because the webhook timestamp is older than the invoice's last_synced_at
    expect(updatedInvoice1).toBeDefined();
    expect(updatedInvoice1.total).toBe('1500');
    expect(updatedInvoice1.status).toBe('paid');
    expect(new Date(updatedInvoice1.last_synced_at).toISOString()).toBe(invoice1Timestamp);
  });

  it('should handle price.edited webhook and upsert the price from the payload', async () => {
    let payload = loadWebhookPayload('price');
    const webhookData = JSON.parse(payload);
    const priceId = webhookData.price.id;

    await deleteTestData(orbSync.postgresClient, 'prices', [priceId]);

    const webhookTimestamp = new Date('2025-01-15T10:30:00.000Z').toISOString();
    webhookData.created_at = webhookTimestamp;
    payload = JSON.stringify(webhookData);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    // Verify that the price was created in the database with fields derived from the price payload
    const [price] = await fetchPricesFromDatabase(orbSync.postgresClient, [priceId]);
    expect(price).toBeDefined();
    expect(price.name).toBe(webhookData.price.name);
    expect(price.model_type).toBe(webhookData.price.model_type);
    expect(price.item_id).toBe(webhookData.price.item.id);
    expect(price.currency).toBe(webhookData.price.currency);
    expect(price.model_config).toEqual(webhookData.price.unit_config);

    // Verify that last_synced_at gets set to the webhook timestamp for new prices
    expect(price.last_synced_at).toBeDefined();
    expect(new Date(price.last_synced_at).toISOString()).toBe(webhookTimestamp);
  });

  it('should NOT update price when webhook timestamp is older than last_synced_at', async () => {
    let payload = loadWebhookPayload('price');
    const webhookData = JSON.parse(payload);
    const priceId = webhookData.price.id;

    await deleteTestData(orbSync.postgresClient, 'prices', [priceId]);

    const newTimestamp = new Date('2025-01-15T10:30:00.000Z').toISOString();
    await syncPrices(orbSync.postgresClient, [webhookData.price], newTimestamp);

    const [initialPrice] = await fetchPricesFromDatabase(orbSync.postgresClient, [priceId]);
    expect(initialPrice).toBeDefined();
    expect(new Date(initialPrice.last_synced_at).toISOString()).toBe(newTimestamp);

    // Send an outdated webhook with a different name for the same price
    webhookData.price.name = 'Outdated Name';
    const oldWebhookTimestamp = new Date('2025-01-10T10:00:00.000Z').toISOString();
    webhookData.created_at = oldWebhookTimestamp;
    payload = JSON.stringify(webhookData);

    const response = await sendWebhookRequest(payload);
    expect(response.statusCode).toBe(200);

    // Verify that the price was NOT updated because the webhook timestamp is older
    const [afterWebhookPrice] = await fetchPricesFromDatabase(orbSync.postgresClient, [priceId]);
    expect(afterWebhookPrice.name).not.toBe('Outdated Name');
    expect(new Date(afterWebhookPrice.last_synced_at).toISOString()).toBe(newTimestamp);
  });
});

async function fetchPricesFromDatabase(postgresClient: PostgresClient, priceIds: string[]) {
  if (priceIds.length === 0) return [];

  const placeholders = priceIds.map((_, index) => `$${index + 1}`).join(',');
  const result = await postgresClient.query(
    `SELECT id, name, model_type, item_id, currency, model_config, last_synced_at FROM orb.prices WHERE id IN (${placeholders})`,
    priceIds
  );
  return result.rows;
}
