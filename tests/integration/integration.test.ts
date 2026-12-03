/**
 * Node SDK integration suite, run against a **live** BillKit API.
 *
 * Skipped entirely unless `BILLKIT_INTEGRATION_BASE_URL` is set, so
 * `make all-tests` on a laptop without a stack stays green. Boot one with
 * `make sdk-integration` (see `sdk/integration/SCENARIOS.md`).
 *
 * Every test is tagged with a scenario id from `sdk/integration/scenarios.json`,
 * and the final `describe` block asserts this suite covers **all** of them.
 * That assertion is what makes the parity matrix real: adding a scenario to
 * the manifest fails this suite until node implements it, and the python /
 * php suites carry the identical check.
 *
 * The unit suites (`tests/*.test.ts`) already cover transport, retry, and
 * error-mapping mechanics against a mock fetch. This suite deliberately does
 * *not* re-test those in isolation. It proves the SDK drives the real wire
 * contract: real cursor pagination, real idempotency records, and the real
 * money path through the fake Mollie provider.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BillKit } from "../../src/client.js";
import {
  AuthenticationError,
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  PermissionDeniedError,
  ServerError,
} from "../../src/errors.js";
import type { AuditLogsListParams, CustomerListParams } from "../../src/params.js";
import { Transport } from "../../src/transport.js";
import { EVENT_TYPES } from "../../src/eventTypes.js";
import { verifyWebhookSignature, WebhookVerificationError } from "../../src/webhooks.js";
import {
  BASE_URL,
  deliverMollieWebhook,
  idemKey,
  INTEGRATION_ENABLED,
  mintScopedKey,
  mollie,
  provisionTenant,
  type TestTenant,
} from "./harness.js";
import { COVERED, assertManifestCoverage } from "./coverage.js";

const d = INTEGRATION_ENABLED ? describe : describe.skip;

/** Tag a test with its manifest scenario id and record the coverage. */
function scenario(id: string, name: string, fn: () => Promise<void>) {
  COVERED.add(id);
  return it(`[${id}] ${name}`, fn, 30_000);
}

let tenant: TestTenant;
let client: BillKit;

/** A product + price pair the money specs charge against. */
async function makePlan(
  c: BillKit,
  opts: {
    amountCents?: number;
    interval?: "month" | "year";
    trialDays?: number;
    usageType?: "licensed" | "metered";
  } = {},
) {
  const product = await c.products.create<{ id: string }>({ name: `Plan ${idemKey()}` });
  const price = await c.prices.create<{ id: string; amount_cents: number; usage_type: string }>({
    product_id: product.id,
    amount_cents: opts.amountCents ?? 2500,
    currency: "EUR",
    interval: opts.interval ?? "month",
    trial_days: opts.trialDays ?? 0,
    ...(opts.usageType === undefined ? {} : { usage_type: opts.usageType }),
  });
  return { product, price };
}

/**
 * Mint an ACTIVE subscription on `priceId` and return it.
 *
 * Same machinery as the money specs: checkout -> settle at the fake
 * Mollie -> deliver the webhook, then find the subscription by price.
 */
async function activeSubscription(c: BillKit, t: TestTenant, priceId: string) {
  await checkoutToActive(c, t, priceId);
  const subs = await c.subscriptions.list({ limit: 100 });
  const sub = subs.data.find((s) => s.price_id === priceId);
  expect(sub, "a subscription should exist for the settled checkout").toBeTruthy();
  expect(sub!.status).toBe("active");
  return sub!;
}

/**
 * Take a checkout session all the way to an active subscription.
 *
 * Order matters and mirrors production: settle the payment at the provider
 * *first*, then deliver the webhook. The API re-fetches payment state from
 * the provider rather than trusting the webhook body, so a webhook delivered
 * before the settle would correctly observe `open` and do nothing.
 */
async function checkoutToActive(c: BillKit, t: TestTenant, priceId: string) {
  const session = await c.checkoutSessions.create<{ id: string; url: string }>({
    price_id: priceId,
    customer_email: `buyer-${idemKey()}@sdk-it.example.com`,
    success_url: "https://merchant.example.com/ok",
    cancel_url: "https://merchant.example.com/cancel",
  });
  const providerPaymentId = mollie.paymentIdFromCheckoutUrl(session.url);
  await mollie.settle(providerPaymentId, "paid");
  await deliverMollieWebhook(t.mollieRouteId, providerPaymentId);
  return { session, providerPaymentId };
}

d("BillKit node SDK against a live API", () => {
  beforeAll(async () => {
    tenant = await provisionTenant();
    client = new BillKit({ apiKey: tenant.apiKey, baseUrl: BASE_URL });
  });

  // ── auth ──────────────────────────────────────────────────────────

  describe("auth", () => {
    scenario("auth.valid_key", "a provisioned key reaches a real resource", async () => {
      const page = await client.products.list();
      expect(page.object).toBe("list");
      expect(Array.isArray(page.data)).toBe(true);
    });

    scenario("auth.bad_key", "an unknown key raises AuthenticationError", async () => {
      const bogus = new BillKit({
        apiKey: "bk_test_0000000000000000000000",
        baseUrl: BASE_URL,
      });
      await expect(bogus.products.list()).rejects.toBeInstanceOf(AuthenticationError);
    });

    scenario(
      "auth.scoped_key_denied",
      "a narrowly-scoped key raises PermissionDeniedError off-scope",
      async () => {
        // products:read only; customers is outside the grant.
        const secret = await mintScopedKey(tenant, ["products:read"]);
        const scoped = new BillKit({ apiKey: secret, baseUrl: BASE_URL });
        await expect(scoped.products.list()).resolves.toBeTruthy();
        await expect(scoped.customers.list()).rejects.toBeInstanceOf(PermissionDeniedError);
      },
    );
  });

  // ── crud ──────────────────────────────────────────────────────────

  describe("crud", () => {
    scenario("crud.product", "product round-trips", async () => {
      const created = await client.products.create<{ id: string; name: string }>({
        name: "Round Trip",
        description: "created by the node integration suite",
      });
      expect(created.id).toMatch(/^prod_/);

      const fetched = await client.products.retrieve<{ id: string; name: string }>(created.id);
      expect(fetched.name).toBe("Round Trip");

      const updated = await client.products.update<{ name: string }>(created.id, {
        name: "Round Trip v2",
      });
      expect(updated.name).toBe("Round Trip v2");

      // Archive is the update route: the product has no delete, because
      // an archived product stays readable.
      const archived = await client.products.update<{ active: boolean }>(created.id, {
        active: false,
      });
      expect(archived.active).toBe(false);
    });

    scenario("crud.price", "price creates under a product and filters by product_id", async () => {
      const { product, price } = await makePlan(client, { amountCents: 1234 });
      expect(price.amount_cents).toBe(1234);

      const fetched = await client.prices.retrieve<{ product_id: string }>(price.id);
      expect(fetched.product_id).toBe(product.id);

      const filtered = await client.prices.list({
        product_id: product.id,
      });
      expect(filtered.data.map((p) => p.id)).toContain(price.id);
    });

    scenario("crud.price_archive", "archiving a price is a readable, repeatable no-op", async () => {
      const { product, price } = await makePlan(client, { amountCents: 777 });

      const archived = await client.prices.update<{ id: string; active: boolean }>(price.id, {
        active: false,
      });
      expect(archived.id).toBe(price.id);
      expect(archived.active).toBe(false);

      // Archiving is not a delete: the row survives, so a subscription
      // that still points at it can be read back rather than dangling.
      const fetched = await client.prices.retrieve<{ id: string; active: boolean }>(price.id);
      expect(fetched.active).toBe(false);
      const listed = await client.prices.list({
        product_id: product.id,
      });
      expect(listed.data.map((p) => p.id)).toContain(price.id);

      // Re-archiving returns it unchanged instead of erroring, which is
      // what makes a retried archive safe.
      const again = await client.prices.update<{ id: string; active: boolean }>(price.id, {
        active: false,
      });
      expect(again.id).toBe(price.id);
      expect(again.active).toBe(false);

      // `active` moves both ways, and the money-bearing fields survive the
      // round trip, which is the immutability claim that actually matters.
      const back = await client.prices.update<{ active: boolean; amount_cents: number }>(price.id, {
        active: true,
      });
      expect(back.active).toBe(true);
      expect(back.amount_cents).toBe(777);
    });

    scenario(
      "crud.product_default_price",
      "a product's default price moves, clears with null, and is released on archive",
      async () => {
        type Product = {
          default_price_id: string | null;
          default_price: { id: string } | null;
        };
        const { product, price: first } = await makePlan(client, { amountCents: 1000 });
        const second = await client.prices.create<{ id: string }>({
          product_id: product.id,
          amount_cents: 1200,
          currency: "EUR",
          interval: "month",
        });

        // The first price claims the default; a later one does not.
        const initial = await client.products.retrieve<Product>(product.id);
        expect(initial.default_price_id).toBe(first.id);

        const moved = await client.products.update<Product>(product.id, {
          default_price_id: second.id,
        });
        expect(moved.default_price_id).toBe(second.id);
        const expanded = await client.products.retrieve<Product>(product.id, {
          expand: ["default_price"],
        });
        expect(expanded.default_price?.id).toBe(second.id);

        // Omitting the field leaves the default alone.
        const renamed = await client.products.update<Product>(product.id, { name: "Renamed" });
        expect(renamed.default_price_id).toBe(second.id);

        // An explicit null is the clear, so it has to reach the wire.
        const cleared = await client.products.update<Product>(product.id, {
          default_price_id: null,
        });
        expect(cleared.default_price_id).toBeNull();

        // Another product's price is refused on the field.
        const other = await makePlan(client);
        const err = await client.products
          .update(product.id, { default_price_id: other.price.id })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InvalidRequestError);
        expect((err as InvalidRequestError).param).toBe("default_price_id");

        // Archiving the default price releases it rather than being refused.
        await client.products.update(product.id, { default_price_id: second.id });
        await client.prices.update(second.id, { active: false });
        const released = await client.products.retrieve<Product>(product.id);
        expect(released.default_price_id).toBeNull();
      },
    );

    scenario(
      "crud.price_update_fields",
      "a price takes every forward-looking field, without sending active",
      async () => {
        const { price } = await makePlan(client, { amountCents: 1500 });

        // No `active` in the body. Every field is optional and an omitted
        // one is left alone, so a refund policy can be set on a live price
        // without restating whether it is on sale.
        const updated = await client.prices.update<{
          active: boolean;
          metadata: Record<string, string>;
          refund_on_cancel: string;
          refund_window_renewal_days: number;
        }>(price.id, {
          metadata: { tier: "pro" },
          refund_on_cancel: "prorated",
          // 0 disables refunds for that charge type, so it has to survive
          // the SDK's own null/undefined pruning.
          refund_window_renewal_days: 0,
        });
        expect(updated.metadata).toEqual({ tier: "pro" });
        expect(updated.refund_on_cancel).toBe("prorated");
        expect(updated.refund_window_renewal_days).toBe(0);
        expect(updated.active).toBe(true);

        // The forward-looking change covers the price as it stands; it did
        // not archive it as a side effect.
        const fetched = await client.prices.retrieve<{ active: boolean; amount_cents: number }>(
          price.id,
        );
        expect(fetched.active).toBe(true);
        expect(fetched.amount_cents).toBe(1500);
      },
    );

    scenario(
      "crud.coupon_percent_off",
      "a percent coupon reads back percent_off, with amount_off_cents null",
      async () => {
        const created = await client.coupons.create({
          code: `PCT${idemKey().slice(-10)}`,
          percent_off: 15,
          duration: "once",
        });
        expect(created.object).toBe("coupon");
        expect(created.discount_type).toBe("percent");
        expect(created.percent_off).toBe(15);
        expect(created.amount_off_cents).toBeNull();

        const fetched = await client.coupons.retrieve(created.id);
        expect(fetched.percent_off).toBe(15);
        expect(fetched.amount_off_cents).toBeNull();
        expect("discount_value" in fetched).toBe(false);

        // Up to two decimal places, read back as the number sent: 12.5 is
        // 12.5, not a rounded 13 or a "12.50" string.
        const fractional = await client.coupons.create({
          code: `PCTD${idemKey().slice(-10)}`,
          percent_off: 12.5,
          duration: "once",
        });
        expect(fractional.percent_off).toBe(12.5);
        expect((await client.coupons.retrieve(fractional.id)).percent_off).toBe(12.5);
      },
    );

    scenario("crud.customer", "customer round-trips and delete removes it from the list", async () => {
      const email = `cust-${idemKey()}@sdk-it.example.com`;
      const created = await client.customers.create<{ id: string; email: string }>({
        email,
        name: "Ada Lovelace",
      });
      expect(created.email).toBe(email);

      const updated = await client.customers.update<{ name: string }>(created.id, {
        name: "Ada L.",
      });
      expect(updated.name).toBe("Ada L.");

      const deleted = await client.customers.delete<{
        id: string;
        object: string;
        deleted: boolean;
      }>(created.id);
      // The customer leaves the API, so the body is a marker, not a row.
      expect(deleted).toEqual({ id: created.id, object: "customer", deleted: true });

      const page = await client.customers.list({ limit: 100 });
      expect(page.data.map((c) => c.id)).not.toContain(created.id);
    });

    scenario("crud.test_clock", "test clock round-trips, carries a customer, and deletes", async () => {
      type Clock = { id: string; object: string; frozen_time: number; name: string | null };
      const start = Math.floor(Date.now() / 1000);
      const clock = await client.testClocks.create<Clock>({ frozen_time: start, name: "SDK IT" });
      expect(clock.object).toBe("test_clock");
      expect(clock.frozen_time).toBe(start);

      expect((await client.testClocks.retrieve<Clock>(clock.id)).id).toBe(clock.id);
      const page = await client.testClocks.list({ limit: 100 });
      expect(page.data.map((c) => c.id)).toContain(clock.id);

      const customer = await client.customers.create({
        email: `clock-${idemKey()}@sdk-it.example.com`,
        test_clock_id: clock.id,
      });
      expect(customer.test_clock_id).toBe(clock.id);
      expect("test_clock" in customer).toBe(false);
      expect((await client.customers.retrieve(customer.id)).test_clock_id).toBe(clock.id);

      const advanced = await client.testClocks.advance<Clock>(clock.id, {
        frozen_time: start + 86_400,
      });
      expect(advanced.frozen_time).toBe(start + 86_400);

      const deleted = await client.testClocks.delete(clock.id);
      expect(deleted).toEqual({ id: clock.id, object: "test_clock", deleted: true });
      await expect(client.testClocks.retrieve(clock.id)).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });

    scenario("crud.coupon", "coupon creates, validates, updates, withdraws", async () => {
      const code = `SAVE${Date.now().toString().slice(-8)}`;
      const created = await client.coupons.create<{ id: string; code: string }>({
        code,
        percent_off: 25,
        duration: "once",
      });
      expect(created.code).toBe(code);

      const validated = await client.coupons.validate<{ valid: boolean }>({ code });
      expect(validated.valid).toBe(true);

      await client.coupons.update(created.id, { max_redemptions: 5 });
      await client.coupons.update(created.id, { active: false });

      // A withdrawn coupon must stop validating, otherwise a retired
      // discount would keep applying at checkout.
      const afterWithdraw = await client.coupons.validate<{ valid: boolean }>({ code });
      expect(afterWithdraw.valid).toBe(false);

      // ...while staying readable, because a discount already applied to
      // a live subscription has to be traceable to the coupon behind it.
      const stillThere = await client.coupons.retrieve<{ active: boolean }>(created.id);
      expect(stillThere.active).toBe(false);
    });

    scenario("crud.tax_rate", "tax rate round-trips", async () => {
      const created = await client.taxRates.create<{ id: string; rate_basis_points: number }>({
        country_code: "NL",
        rate_basis_points: 2100,
        display_name: "NL VAT",
      });
      expect(created.rate_basis_points).toBe(2100);

      const updated = await client.taxRates.update<{ rate_basis_points: number }>(created.id, {
        rate_basis_points: 900,
      });
      expect(updated.rate_basis_points).toBe(900);

      // Retiring is an update, and the rate stays readable: an invoice
      // records the percentage it charged, not the rate row.
      const retired = await client.taxRates.update<{ active: boolean }>(created.id, {
        active: false,
      });
      expect(retired.active).toBe(false);
      const stillReadable = await client.taxRates.retrieve<{ active: boolean }>(created.id);
      expect(stillReadable.active).toBe(false);
    });

    scenario("crud.webhook_endpoint", "endpoint round-trips and rotates its secret", async () => {
      const created = await client.webhookEndpoints.create<{ id: string; secret: string }>({
        url: "https://merchant.example.com/hooks/billkit",
        enabled_events: ["*"],
        description: "node integration suite",
      });
      // The signing secret is returned exactly once, on create.
      expect(created.secret).toMatch(/^bkwhsec_/);

      await client.webhookEndpoints.update(created.id, { description: "renamed" });

      const rotated = await client.webhookEndpoints.rotateSecret<{ secret: string }>(created.id);
      expect(rotated.secret).toMatch(/^bkwhsec_/);
      expect(rotated.secret).not.toBe(created.secret);

      // Disabling stops delivery and keeps everything else, so the
      // endpoint is still listed and can be turned back on.
      const disabled = await client.webhookEndpoints.update<{ status: string }>(created.id, {
        status: "disabled",
      });
      expect(disabled.status).toBe("disabled");
      const page = await client.webhookEndpoints.list({
        limit: 100,
      });
      expect(page.data.map((e) => e.id)).toContain(created.id);

      // Deleting is the other act, and it is a real one: a URL registered
      // by mistake leaves the account rather than sitting there disabled
      // for good.
      const gone = await client.webhookEndpoints.delete<{ id: string; deleted: boolean }>(
        created.id,
      );
      expect(gone).toEqual({ id: created.id, object: "webhook_endpoint", deleted: true });
      await expect(client.webhookEndpoints.retrieve(created.id)).rejects.toThrow();
      const after = await client.webhookEndpoints.list({
        limit: 100,
      });
      expect(after.data.map((e) => e.id)).not.toContain(created.id);
    });

    scenario(
      "crud.price_decimal_rate",
      "a 12-dp unit_amount_decimal round-trips byte-identical as a string",
      async () => {
        const product = await client.products.create<{ id: string }>({
          name: `Metered ${idemKey()}`,
        });
        // Twelve decimal places, in MINOR units. The value is chosen so that
        // any float anywhere on the path visibly destroys it.
        const RATE = "0.000000000001";
        const price = await client.prices.create<{
          id: string;
          unit_amount_decimal: string;
          usage_type: string;
        }>({
          product_id: product.id,
          currency: "EUR",
          interval: "month",
          usage_type: "metered",
          unit_amount_decimal: RATE,
        });
        expect(typeof price.unit_amount_decimal).toBe("string");
        expect(price.unit_amount_decimal).toBe(RATE);

        // And on the read path, which is a separate serializer.
        const fetched = await client.prices.retrieve<{ unit_amount_decimal: string }>(price.id);
        expect(typeof fetched.unit_amount_decimal).toBe("string");
        expect(fetched.unit_amount_decimal).toBe(RATE);
      },
    );

    scenario("crud.price_tiered", "a tiered metered price round-trips every band", async () => {
      const product = await client.products.create<{ id: string }>({
        name: `Tiered ${idemKey()}`,
      });
      const price = await client.prices.create<{
        id: string;
        billing_scheme: string;
        tiers_mode: string;
        tiers: Array<{ up_to: number | string; unit_amount_decimal?: string }>;
      }>({
        product_id: product.id,
        currency: "EUR",
        interval: "month",
        usage_type: "metered",
        billing_scheme: "tiered",
        // Never defaulted: the same table under the two modes is a different
        // bill, not a rounding difference.
        tiers_mode: "graduated",
        tiers: [
          { up_to: 1000, unit_amount_decimal: "0.05" },
          { up_to: "inf", unit_amount_decimal: "0.0125" },
        ],
      });
      expect(price.billing_scheme).toBe("tiered");
      expect(price.tiers_mode).toBe("graduated");
      expect(price.tiers).toHaveLength(2);
      for (const tier of price.tiers) {
        expect(typeof tier.unit_amount_decimal).toBe("string");
      }
      expect(price.tiers[0]!.unit_amount_decimal).toBe("0.05");
      expect(price.tiers[1]!.unit_amount_decimal).toBe("0.0125");
    });

    scenario(
      "crud.nullable_fields_clear",
      "an explicit null clears seven optional fields and an omitted one is left alone",
      async () => {
        // Own tenant: the tax rate below must not collide with another
        // scenario's active rate for the same country.
        const t = await provisionTenant("nullable-clears");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });

        const product = await c.products.create<{ id: string }>({
          name: `Clear ${idemKey()}`,
          description: "Long copy",
        });
        const productKept = await c.products.update<{ description: string | null }>(product.id, {
          name: "Renamed",
        });
        expect(productKept.description).toBe("Long copy");
        const productCleared = await c.products.update<{ description: string | null }>(
          product.id,
          { description: null },
        );
        expect(productCleared.description).toBeNull();

        const customer = await c.customers.create<{ id: string }>({
          email: `clear-${idemKey()}@sdk-it.example.com`,
          name: "Ada",
        });
        const customerKept = await c.customers.update<{ name: string | null }>(customer.id, {
          metadata: { k: "v" },
        });
        expect(customerKept.name).toBe("Ada");
        const customerCleared = await c.customers.update<{ name: string | null }>(customer.id, {
          name: null,
        });
        expect(customerCleared.name).toBeNull();

        const endpoint = await c.webhookEndpoints.create<{ id: string }>({
          url: "https://merchant.example.com/hooks/clear",
          enabled_events: ["*"],
          description: "to be cleared",
        });
        const endpointKept = await c.webhookEndpoints.update<{ description: string | null }>(
          endpoint.id,
          { enabled_events: ["*"] },
        );
        expect(endpointKept.description).toBe("to be cleared");
        const endpointCleared = await c.webhookEndpoints.update<{ description: string | null }>(
          endpoint.id,
          { description: null },
        );
        expect(endpointCleared.description).toBeNull();

        const redeemBy = Math.floor(Date.now() / 1000) + 30 * 86_400;
        const coupon = await c.coupons.create<{ id: string }>({
          code: `CLR${Date.now().toString().slice(-8)}`,
          percent_off: 10,
          duration: "once",
          max_redemptions: 5,
          redeem_by: redeemBy,
        });
        const couponKept = await c.coupons.update<{
          max_redemptions: number | null;
          redeem_by: number | null;
          min_amount_cents: number | null;
        }>(coupon.id, { min_amount_cents: 100 });
        expect(couponKept.max_redemptions).toBe(5);
        expect(couponKept.redeem_by).toBe(redeemBy);
        expect(couponKept.min_amount_cents).toBe(100);
        const couponCleared = await c.coupons.update<{
          max_redemptions: number | null;
          redeem_by: number | null;
          min_amount_cents: number | null;
        }>(coupon.id, { max_redemptions: null, redeem_by: null, min_amount_cents: null });
        expect(couponCleared.max_redemptions).toBeNull();
        expect(couponCleared.redeem_by).toBeNull();
        expect(couponCleared.min_amount_cents).toBeNull();

        const rate = await c.taxRates.create<{ id: string }>({
          country_code: "DE",
          rate_basis_points: 1900,
          display_name: "DE VAT",
        });
        const rateKept = await c.taxRates.update<{ display_name: string | null }>(rate.id, {
          rate_basis_points: 1900,
        });
        expect(rateKept.display_name).toBe("DE VAT");
        const rateCleared = await c.taxRates.update<{ display_name: string | null }>(rate.id, {
          display_name: null,
        });
        expect(rateCleared.display_name).toBeNull();
      },
    );

    scenario(
      "crud.credit_note_absent_until_refunded",
      "credit notes are issued, never created",
      async () => {
        // There is no `create` on the resource at all; issuance hangs off a
        // settled refund. Assert the read surface is reachable and honest
        // about having nothing yet.
        const page = await client.creditNotes.list({
          limit: 10,
        });
        expect(page.object).toBe("list");
        await expect(client.creditNotes.retrieve("cn_does_not_exist")).rejects.toBeInstanceOf(
          NotFoundError,
        );
      },
    );
  });

  // ── filters ───────────────────────────────────────────────────────

  describe("filters", () => {
    scenario(
      "filters.subscription_renewal_state",
      "a paused subscription is found by renewal_state, never by status",
      async () => {
        const t = await provisionTenant("renewal");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const { price } = await makePlan(c, { amountCents: 1500 });
        const sub = await activeSubscription(c, t, price.id);

        const paused = await c.subscriptions.pause<{ status: string; renewal_state: string }>(
          sub.id,
        );
        // The whole point: pausing lands in renewal_state and leaves
        // status alone, because the customer has paid for this period.
        expect(paused.renewal_state).toBe("paused");
        expect(paused.status).toBe("active");

        const byRenewalState = await c.subscriptions.list({
          renewal_state: ["paused"],
        });
        expect(byRenewalState.data.map((s) => s.id)).toContain(sub.id);

        // ...and it is still an `active` subscription to the status filter.
        const byStatus = await c.subscriptions.list({
          status: ["active"],
        });
        expect(byStatus.data.map((s) => s.id)).toContain(sub.id);

        // Both filters take a list and match any of its values.
        const either = await c.subscriptions.list({
          status: ["past_due", "active"],
          renewal_state: ["canceling", "paused"],
        });
        expect(either.data.map((s) => s.id)).toContain(sub.id);
        const neither = await c.subscriptions.list({ renewal_state: ["auto_renew", "canceling"] });
        expect(neither.data.map((s) => s.id)).not.toContain(sub.id);

        // `status=paused` is not a value the API accepts. It used to be,
        // and returned a confident, wrong, empty page; now it is refused
        // so the mistake is visible.
        const err = await c.subscriptions.list({ status: ["paused"] }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InvalidRequestError);
        expect((err as InvalidRequestError).param).toBe("status");
      },
    );

    scenario(
      "filters.customer_provisional",
      "provisional separates buyers from abandoned carts",
      async () => {
        // A checkout that captures an email commits its Customer *before*
        // the charge, so a checkout nobody finished leaves a row behind.
        // `provisional` is the only thing that tells the two apart, and a
        // fresh tenant is what makes the assertion exact.
        const t = await provisionTenant("provisional");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const created = await c.customers.create<{ id: string }>({
          email: `buyer-${idemKey()}@example.com`,
        });

        const ids = async (params: CustomerListParams) =>
          (await c.customers.list<{ id: string }>(params)).data?.map((row) => row.id) ?? [];

        expect(await ids({ provisional: false })).toContain(created.id);
        expect(await ids({ provisional: true })).not.toContain(created.id);
        // Omitted means both kinds, which is why the filter has to be
        // reachable at all: the default answer is not the one a "list my
        // customers" screen wants.
        expect(await ids({})).toContain(created.id);
      },
    );

    scenario(
      "filters.expand",
      "expand attaches the relation on a list and on a retrieve",
      async () => {
        const { product, price } = await makePlan(client, { amountCents: 4200 });

        // On a list. Resolved once for the whole page, which is the point:
        // the alternative a caller reaches for is one request per row.
        const page = await client.products.list<{
          id: string;
          prices?: Array<{ id: string }>;
        }>({ expand: ["prices"], limit: 100 });
        const row = page.data.find((p) => p.id === product.id);
        expect(row, "the product is on the page").toBeDefined();
        expect(row?.prices?.map((p) => p.id)).toContain(price.id);

        // And on a retrieve, as a second argument.
        const one = await client.products.retrieve<{ prices?: Array<{ id: string }> }>(product.id, {
          expand: ["prices"],
        });
        expect(one.prices?.map((p) => p.id)).toContain(price.id);

        // Without it, nothing changes for a caller that never asked.
        const plain = await client.products.retrieve<{ prices?: unknown }>(product.id);
        expect(plain.prices ?? null).toBeNull();

        // An unknown relation is a 400 naming the ones that work, not a
        // response that quietly lacks the key.
        await expect(
          client.products.retrieve(product.id, { expand: ["nonsense"] }),
        ).rejects.toBeInstanceOf(InvalidRequestError);
      },
    );

    scenario(
      "filters.audit_resource_id",
      "resource_id narrows the audit log to one row's history",
      async () => {
        // The question an audit log mostly exists for: everything that
        // ever happened to *this* customer. It was reachable only from
        // php, which forwards an array, while node and python named three
        // of the API's four filters and omitted this one.
        const t = await provisionTenant("audit-resource");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });

        const subject = await c.customers.create<{ id: string }>({
          email: `subject-${idemKey()}@example.com`,
        });
        // A second customer, so "only the subject's rows" is an assertion
        // rather than a restatement of an empty tenant.
        const other = await c.customers.create<{ id: string }>({
          email: `other-${idemKey()}@example.com`,
        });
        await c.customers.update(subject.id, { name: "Renamed" });

        const rows = async (params: AuditLogsListParams) =>
          (await c.auditLogs.list<{ resource_id: string }>(params)).data ?? [];

        const scoped = await rows({ resource_id: subject.id, limit: 100 });
        expect(scoped.length).toBeGreaterThan(0);
        expect(scoped.every((r) => r.resource_id === subject.id)).toBe(true);
        expect(scoped.map((r) => r.resource_id)).not.toContain(other.id);

        // Combines with resource_type rather than replacing it.
        const narrowed = await rows({
          resource_id: subject.id,
          resource_type: "customer",
          limit: 100,
        });
        expect(narrowed.length).toBeGreaterThan(0);
        expect(narrowed.every((r) => r.resource_id === subject.id)).toBe(true);
      },
    );
  });

  // ── customers ─────────────────────────────────────────────────────

  describe("customers", () => {
    scenario(
      "customers.vat_number_clear",
      "an explicit null clears the VAT registration",
      async () => {
        // No country on the customer: VIES needs one, so the API stores
        // the number as unverifiable without opening a socket. That keeps
        // the scenario about the SDK's body rather than about the EU's
        // uptime.
        const customer = await client.customers.create<{ id: string }>({
          email: `vat-${idemKey()}@sdk-it.example.com`,
        });

        const set = await client.customers.setVatNumber<{ vat_number: string | null }>(customer.id, {
          vat_number: "NL123456789B01",
        });
        expect(set.vat_number).toBe("NL123456789B01");

        // The one body where null is a value. Pruned, it would be an empty
        // object, which the API reads as "change nothing".
        const cleared = await client.customers.setVatNumber<{ vat_number: string | null }>(
          customer.id,
          { vat_number: null },
        );
        expect(cleared.vat_number).toBeNull();

        const fetched = await client.customers.retrieve<{ vat_number: string | null }>(customer.id);
        expect(fetched.vat_number).toBeNull();
      },
    );
  });

  // ── routes ────────────────────────────────────────────────────────

  describe("routes", () => {
    scenario("routes.ping", "ping names the key's account and mode, and needs no scope", async () => {
      const pong = await client.ping();
      expect(pong).toEqual({ object: "ping", tenant_id: tenant.tenantId, mode: "test" });

      // The one route with no scope: a key narrowed to one resource answers.
      const secret = await mintScopedKey(tenant, ["products:read"]);
      const scoped = new BillKit({ apiKey: secret, baseUrl: BASE_URL });
      await expect(scoped.ping()).resolves.toMatchObject({ object: "ping", tenant_id: tenant.tenantId });

      const bogus = new BillKit({ apiKey: "bk_test_0000000000000000000000", baseUrl: BASE_URL });
      await expect(bogus.ping()).rejects.toBeInstanceOf(AuthenticationError);
    });

    scenario("routes.api_keys", "an API key can be minted, read, listed and revoked", async () => {
      const t = await provisionTenant("api-keys");
      const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });

      const created = await c.apiKeys.create<{ id: string; secret: string; scopes: string[] }>({
        label: "integration",
        scopes: ["products:read"],
      });
      expect(created.secret).toBeTruthy();
      expect(created.scopes).toEqual(["products:read"]);

      // The secret exists once. Every later read carries the prefix alone.
      const fetched = await c.apiKeys.retrieve<{ id: string; secret?: string; prefix: string }>(
        created.id,
      );
      expect(fetched.id).toBe(created.id);
      expect(fetched.secret ?? null).toBeNull();
      expect(fetched.prefix).toBeTruthy();

      const listed = await c.apiKeys.list<{ id: string }>({ limit: 100 });
      expect(listed.data.map((k) => k.id)).toContain(created.id);

      const revoked = await c.apiKeys.revoke<{ id: string; revoked_at: number | null }>(created.id);
      expect(revoked.revoked_at).toBeTruthy();

      // A revoked key stays listed: "this key was in service until
      // Tuesday" is the question a leak investigation asks.
      const after = await c.apiKeys.list<{ id: string; revoked_at: number | null }>({ limit: 100 });
      expect(after.data.find((k) => k.id === created.id)?.revoked_at).toBeTruthy();
    });

    scenario(
      "routes.one_shot_embedded",
      "an embedded one-shot returns a client_secret once, with no payment_method or redirect",
      async () => {
        const t = await provisionTenant("one-shot-embedded");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const buyer = await c.customers.create<{ id: string }>({
          email: `oneshot-emb-${idemKey()}@sdk-it.example.com`,
          country_code: "NL",
        });
        type OneShot = {
          id: string;
          ui_mode: string;
          payment_method: string | null;
          redirect_url: string | null;
          client_secret: string | null;
          metadata: Record<string, string>;
        };
        const created = await c.oneShotPayments.create<OneShot>({
          customer_id: buyer.id,
          amount_cents: 1500,
          currency: "EUR",
          ui_mode: "embedded",
          success_url: "https://merchant.example.com/ok",
        });
        expect(created.ui_mode).toBe("embedded");
        expect(created.redirect_url).toBeNull();
        expect(created.payment_method).toBeNull();
        expect(created.metadata).toEqual({});
        expect(created.client_secret?.startsWith(`${created.id}_secret_`)).toBe(true);

        const read = await c.oneShotPayments.retrieve<OneShot>(created.id);
        expect(read.client_secret).toBeNull();
        expect(read.ui_mode).toBe("embedded");
      },
    );

    scenario(
      "routes.one_shot_list",
      "one-off charges list per customer, newest first, and filter by status",
      async () => {
        const t = await provisionTenant("one-shot-list");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const buyer = await c.customers.create<{ id: string }>({
          email: `oneshot-${idemKey()}@sdk-it.example.com`,
          country_code: "NL",
        });
        const charge = () =>
          c.oneShotPayments.create<{ id: string; status: string }>({
            customer_id: buyer.id,
            amount_cents: 1500,
            currency: "EUR",
            payment_method: "creditcard",
            success_url: "https://merchant.example.com/ok",
          });
        const first = await charge();
        const second = await charge();

        const page = await c.oneShotPayments.list<{ id: string; status: string }>({
          customer_id: buyer.id,
        });
        expect((page.data ?? []).map((r) => r.id)).toEqual([second.id, first.id]);

        // A charge nobody has paid yet is still open at the provider.
        const open = await c.oneShotPayments.list<{ id: string }>({
          customer_id: buyer.id,
          status: second.status,
        });
        expect((open.data ?? []).map((r) => r.id)).toContain(second.id);
        const paid = await c.oneShotPayments.list<{ id: string }>({
          customer_id: buyer.id,
          status: second.status === "paid" ? "failed" : "paid",
        });
        expect(paid.data).toEqual([]);

        await expect(
          c.oneShotPayments.list({ customer_id: buyer.id, status: "settled" }),
        ).rejects.toBeInstanceOf(InvalidRequestError);

        // Nothing to refund on a charge nobody has paid: the request is well
        // formed and the payment's state refuses it, so it is a 409
        // state_conflict rather than a 400.
        const unpaid = await c.refunds
          .create({ one_shot_payment_id: first.id })
          .catch((e: unknown) => e);
        expect(unpaid).toBeInstanceOf(ConflictError);
        expect((unpaid as ConflictError).code).toBe("state_conflict");
      },
    );

    scenario("routes.event_types", "the deliverable-event catalogue is readable", async () => {
      const catalogue = await client.webhookEndpoints.listEventTypes<{
        object: string;
        data: string[];
        wildcard: string;
      }>();
      expect(catalogue.object).toBe("event_type_list");
      expect(catalogue.data.length).toBeGreaterThan(0);
      expect(catalogue.wildcard).toBeTruthy();

      // enabled_events is validated against exactly this list, so a name
      // it returns has to register.
      const endpoint = await client.webhookEndpoints.create<{ id: string }>({
        url: "https://merchant.example.com/hooks",
        enabled_events: [catalogue.data[0]!],
      });
      expect(endpoint.id).toBeTruthy();
      await client.webhookEndpoints.delete(endpoint.id);
    });

    scenario(
      "routes.tenant_billing_profile",
      "the seller identity sets, reads back, and locks the VAT id once stored",
      async () => {
        // A live-mode key: the billing profile is shared by both modes, so a
        // test-mode key may not write it.
        const c = new BillKit({
          apiKey: (await provisionTenant("billing-profile", "live")).apiKey,
          baseUrl: BASE_URL,
        });
        type Profile = {
          country_code: string | null;
          effective_country_code: string;
          vat_id: string | null;
          city: string | null;
        };

        const set = await c.tenant.setBillingProfile<Profile>({
          country_code: "NL",
          vat_id: "NL123456789B01",
          city: "Amsterdam",
        });
        expect(set.country_code).toBe("NL");
        expect(set.vat_id).toBe("NL123456789B01");

        const read = await c.tenant.retrieveBillingProfile<Profile>();
        expect(read.vat_id).toBe("NL123456789B01");
        // Stored and effective agree once something is stored; they differ
        // only when nothing ever was.
        expect(read.effective_country_code).toBe("NL");

        // A stored VAT id is locked: changing it and clearing it with an
        // explicit null are both refused, and the refusal names the field.
        for (const vatId of ["NL000099998B57", null]) {
          const err = await c.tenant
            .setBillingProfile({ country_code: "NL", vat_id: vatId, city: "Rotterdam" })
            .catch((e: unknown) => e);
          expect(err).toBeInstanceOf(InvalidRequestError);
          const invalid = err as InvalidRequestError;
          expect(invalid.param).toBe("vat_id");
          expect(invalid.code).toBe("parameter_invalid");
          expect(invalid.message).toContain("cannot be changed once it is set");
          expect(
            (invalid.rawBody as { error: { reason?: string } }).error.reason,
          ).toBe("vat_id_locked");
        }

        // The refused call wrote nothing, including the city it carried.
        const after = await c.tenant.retrieveBillingProfile<Profile>();
        expect(after.vat_id).toBe("NL123456789B01");
        expect(after.city).toBe("Amsterdam");

        // Everything else stays editable: omit vat_id and it is left alone.
        const moved = await c.tenant.setBillingProfile<Profile>({
          country_code: "NL",
          city: "Utrecht",
        });
        expect(moved.city).toBe("Utrecht");
        expect(moved.vat_id).toBe("NL123456789B01");
      },
    );
  });

  // ── pagination ────────────────────────────────────────────────────

  describe("pagination", () => {
    scenario("pagination.has_more", "a short limit reports has_more", async () => {
      const c = new BillKit({ apiKey: (await provisionTenant("page")).apiKey, baseUrl: BASE_URL });
      for (let i = 0; i < 5; i++) {
        await c.products.create({ name: `Paged ${i}` });
      }
      const page = await c.products.list({ limit: 2 });
      expect(page.data).toHaveLength(2);
      expect(page.has_more).toBe(true);
    });

    scenario("pagination.auto_iter", "the iterator yields every row exactly once", async () => {
      // A dedicated tenant so the expected set is exactly what we created.
      const t = await provisionTenant("iter");
      const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
      const expected = new Set<string>();
      for (let i = 0; i < 7; i++) {
        const p = await c.products.create<{ id: string }>({ name: `Iter ${i}` });
        expected.add(p.id);
      }

      const seen: string[] = [];
      for await (const product of c.products.iter<{ id: string }>({ limit: 2 })) {
        seen.push(product.id);
      }
      // Exactly-once is the real assertion: a cursor that mis-orders ties
      // shows up here as a duplicate or a dropped row, not as a crash.
      expect(seen).toHaveLength(expected.size);
      expect(new Set(seen)).toEqual(expected);
    });
  });

  // ── idempotency ───────────────────────────────────────────────────

  describe("idempotency", () => {
    scenario("idempotency.replay", "the same key + body replays the same resource", async () => {
      const key = idemKey();
      const body = { name: "Idempotent Product" };
      const first = await client.products.create(body, { idempotencyKey: key });
      const second = await client.products.create(body, { idempotencyKey: key });
      expect(second.id).toBe(first.id);
    });

    scenario(
      "idempotency.blank_key_generated",
      "a blank caller key is replaced with a generated one, not sent",
      async () => {
        // A blank key on the wire is a 400 now, and before that it meant
        // "no idempotency" while the SDK still retried the POST. Each call
        // here gets its own generated key, so both succeed as two products.
        const first = await client.products.create({ name: "Blank Key" }, { idempotencyKey: "" });
        const second = await client.products.create(
          { name: "Blank Key" },
          { idempotencyKey: "   " },
        );
        expect(first.id).toBeTruthy();
        expect(second.id).not.toBe(first.id);
      },
    );

    scenario(
      "idempotency.key_reuse_conflict",
      "the same key with a different body conflicts",
      async () => {
        const key = idemKey();
        await client.products.create({ name: "First Body" }, { idempotencyKey: key });
        await expect(
          client.products.create({ name: "Different Body" }, { idempotencyKey: key }),
        ).rejects.toBeInstanceOf(ConflictError);
      },
    );

    scenario(
      "idempotency.in_progress_converges",
      "concurrent same-key creates all converge on one resource",
      async () => {
        // The contract a caller depends on: firing the same keyed create
        // from N workers yields ONE resource and no exception.
        //
        // A request that arrives while the winner's handler is still
        // running gets `409 idempotency_in_progress`, the one 4xx the
        // client retries, because the charge may already have happened and
        // the obvious workaround (retry with a fresh key) is what turns one
        // charge into two. Whether any given attempt lands inside that
        // window depends on the server's timing, so this can pass without
        // entering it; what it can never do is pass while the client treats
        // that 409 as terminal. The deterministic proof is in
        // `tests/retry.test.ts`.
        const t = await provisionTenant("inflight");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const key = idemKey();
        const name = `Concurrent ${key}`;

        const results = await Promise.all(
          Array.from({ length: 8 }, () =>
            c.products.create({ name }, { idempotencyKey: key }),
          ),
        );

        const ids = new Set(results.map((r) => r.id));
        expect(ids.size, "every attempt must resolve to the same product").toBe(1);

        // And the server really did create only one row.
        const page = await c.products.list<{ id: string; name: string }>({ limit: 100 });
        expect((page.data ?? []).filter((row) => row.name === name)).toHaveLength(1);
      },
    );
  });

  // ── safety ────────────────────────────────────────────────────────

  describe("safety", () => {
    scenario(
      "safety.purge_requires_confirmation",
      "purge without confirmation fails locally and sends nothing; with it, it purges",
      async () => {
        // Count what actually reaches the network, rather than trusting the
        // server to refuse: the point is that nothing is sent at all.
        const sent: string[] = [];
        const counting = new BillKit({
          apiKey: tenant.apiKey,
          baseUrl: BASE_URL,
          fetch: (input, init) => {
            sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
            return fetch(input, init);
          },
        });
        const customer = await counting.customers.create({
          email: `purge-${idemKey()}@sdk-it.example.com`,
          name: "To Be Erased",
        });
        sent.length = 0;

        for (const params of [undefined, {}, { confirmed: false }]) {
          await expect(
            counting.customers.purge(customer.id, params as never),
          ).rejects.toBeInstanceOf(TypeError);
        }
        expect(sent).toEqual([]);

        const purged = await counting.customers.purge(customer.id, { confirmed: true });
        expect(sent).toEqual([`POST /v1/customers/${customer.id}/purge`]);
        // The deletion marker plus `purged`, never the customer: the erased
        // placeholder email would read as live data.
        expect(purged).toEqual({
          id: customer.id,
          object: "customer",
          deleted: true,
          purged: true,
        });
        // ...and the customer is gone from the API, exactly like a delete.
        await expect(client.customers.retrieve(customer.id)).rejects.toBeInstanceOf(
          NotFoundError,
        );
      },
    );
  });

  // ── events ────────────────────────────────────────────────────────

  describe("events", () => {
    scenario(
      "events.previous_attributes_nullable",
      "previous_attributes is null on a creation and carries the old value on an update",
      async () => {
        const t = await provisionTenant("prev-attrs");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });

        const customer = await c.customers.create({
          email: `prev-${idemKey()}@sdk-it.example.com`,
        });
        let createdId: string | undefined;
        for await (const event of c.events.iter({ type: ["customer.created"], limit: 100 })) {
          if ((event.data as { id?: string }).id === customer.id) createdId = event.id;
        }
        expect(createdId, "customer.created should be recorded").toBeTruthy();
        const created = await c.events.retrieve(createdId!);
        // Present and null: the key is never omitted.
        expect("previous_attributes" in created).toBe(true);
        expect(created.previous_attributes).toBeNull();

        const { price } = await makePlan(c, { amountCents: 1500 });
        const sub = await activeSubscription(c, t, price.id);
        await c.subscriptions.pause(sub.id);
        let updatedId: string | undefined;
        for await (const event of c.events.iter({ type: ["subscription.updated"], limit: 100 })) {
          const data = event.data as { id?: string; renewal_state?: string };
          if (data.id === sub.id && data.renewal_state === "paused") updatedId = event.id;
        }
        expect(updatedId, "the pause should emit subscription.updated").toBeTruthy();
        const updated = await c.events.retrieve(updatedId!);
        expect(updated.previous_attributes).toMatchObject({ renewal_state: "auto_renew" });

        // `type` takes several values and matches any of them: both events
        // come back from one filtered walk, and nothing of another type.
        const types = new Set<string>();
        const ids = new Set<string>();
        for await (const event of c.events.iter({
          type: ["customer.created", "subscription.updated"],
          limit: 100,
        })) {
          types.add(event.type);
          ids.add(event.id);
        }
        expect([...types].sort()).toEqual(["customer.created", "subscription.updated"]);
        expect(ids.has(createdId!)).toBe(true);
        expect(ids.has(updatedId!)).toBe(true);
      },
    );

    scenario(
      "events.stream_live",
      "a stream with no cursor yields what happens after it starts, and nothing from before",
      async () => {
        const t = await provisionTenant("stream-live");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        // Two, so "from now" is tested: seeding from the OLDEST event instead
        // of the newest would replay the second one.
        const before = await c.customers.create({ email: `before-${idemKey()}@sdk-it.example.com` });
        const alsoBefore = await c.customers.create({ email: `before2-${idemKey()}@sdk-it.example.com` });

        const stream = c.events.stream(
          { type: ["customer.created"] },
          { signal: AbortSignal.timeout(20_000) },
        );
        try {
          // Starts the stream: the cursor is read, then the connection opens.
          const first = stream.next();
          await new Promise((r) => setTimeout(r, 1_500));
          const after = await c.customers.create({ email: `after-${idemKey()}@sdk-it.example.com` });

          const { value } = await first;
          expect(value).toBeDefined();
          expect(value!.object).toBe("event");
          expect(value!.type).toBe("customer.created");
          expect((value!.data as { id: string }).id).toBe(after.id);
          expect((value!.data as { id: string }).id).not.toBe(before.id);
          expect((value!.data as { id: string }).id).not.toBe(alsoBefore.id);
          expect("previous_attributes" in value!).toBe(true);
          expect(value!.previous_attributes).toBeNull();
        } finally {
          await stream.return(undefined);
        }
      },
    );

    scenario(
      "events.stream_resume",
      "starting_after replays what followed it, in order, under the type filter",
      async () => {
        const t = await provisionTenant("stream-resume");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const first = await c.customers.create({ email: `one-${idemKey()}@sdk-it.example.com` });
        await c.customers.update(first.id, { name: "Ada" });
        const second = await c.customers.create({ email: `two-${idemKey()}@sdk-it.example.com` });

        let cursor: string | undefined;
        for await (const e of c.events.iter({ type: ["customer.created"] })) {
          if ((e.data as { id?: string }).id === first.id) cursor = e.id;
        }
        expect(cursor, "the first customer's customer.created").toBeTruthy();

        const signal = AbortSignal.timeout(20_000);
        const replayed: Array<[string, string]> = [];
        for await (const e of c.events.stream({ starting_after: cursor! }, { signal })) {
          replayed.push([e.type, (e.data as { id: string }).id]);
          if (replayed.length === 2) break;
        }
        expect(replayed).toEqual([
          ["customer.updated", first.id],
          ["customer.created", second.id],
        ]);

        // Filtered: the second customer's creation is skipped, so the next
        // event after the first update is the second customer's update.
        const filtered = c.events.stream({ starting_after: cursor!, type: ["customer.updated"] }, { signal });
        try {
          const one = await filtered.next();
          expect([one.value!.type, (one.value!.data as { id: string }).id]).toEqual([
            "customer.updated",
            first.id,
          ]);
          await c.customers.update(second.id, { name: "Grace" });
          const two = await filtered.next();
          expect([two.value!.type, (two.value!.data as { id: string }).id]).toEqual([
            "customer.updated",
            second.id,
          ]);
        } finally {
          await filtered.return(undefined);
        }
      },
    );

    scenario(
      "events.stream_refused",
      "a refused stream raises on the first iteration instead of reconnecting",
      async () => {
        const options = { signal: AbortSignal.timeout(20_000) };
        const unknownType = await client.events
          .stream({ type: ["customer.subscription.updated"] }, options)
          .next()
          .catch((e: unknown) => e);
        expect(unknownType).toBeInstanceOf(InvalidRequestError);
        expect((unknownType as InvalidRequestError).param).toBe("type");

        const unknownCursor = await client.events
          .stream({ starting_after: "evt_does_not_exist" }, options)
          .next()
          .catch((e: unknown) => e);
        expect(unknownCursor).toBeInstanceOf(InvalidRequestError);
        expect((unknownCursor as InvalidRequestError).param).toBe("starting_after");

        const bogus = new BillKit({ apiKey: "bk_test_0000000000000000000000", baseUrl: BASE_URL });
        await expect(bogus.events.stream({}, options).next()).rejects.toBeInstanceOf(AuthenticationError);
      },
    );
  });

  // ── errors ────────────────────────────────────────────────────────

  describe("errors", () => {
    scenario("errors.not_found", "404 maps to NotFoundError", async () => {
      await expect(client.products.retrieve("prod_does_not_exist")).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });

    scenario(
      "errors.invalid_request",
      "a validation failure maps to InvalidRequestError and carries `param`",
      async () => {
        // A 4-char currency fails schema validation (400,
        // type=invalid_request_error). Asserting on `param` is the point:
        // it proves the envelope's field-level detail survives the wire
        // round-trip into the typed exception, which is what lets a caller
        // highlight the offending input rather than show a generic error.
        const err = await client.prices
          .create({
            product_id: "prod_whatever",
            amount_cents: 100,
            currency: "EURO",
            interval: "month",
          })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(InvalidRequestError);
        expect((err as InvalidRequestError).param).toBe("currency");
        expect((err as InvalidRequestError).code).toBe("parameter_invalid");
      },
    );

    scenario(
      "errors.status_drives_class",
      "the status, not the envelope type, picks the class",
      async () => {
        // An unmatched route answers 404 with
        // `{"type": "invalid_request_error", "code": "route_not_found"}`.
        // Mapping on `type` would raise InvalidRequestError; mapping on the
        // status raises NotFoundError. Before 1.0 the same miss read
        // `{"type": "api_error"}`, and mapping on `type` made a plain 404
        // arrive as ServerError, the class retry and alerting policies key on.
        //
        // Driven through the Transport rather than a resource because
        // that is what a version skew looks like: the SDK asking for a
        // route this API does not have.
        const transport = new Transport({ apiKey: tenant.apiKey, baseUrl: BASE_URL });
        const err = await transport
          .request({ method: "GET", path: "/v1/no_such_resource" })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(NotFoundError);
        expect(err).not.toBeInstanceOf(InvalidRequestError);
        expect(err).not.toBeInstanceOf(ServerError);
        // The envelope values are still carried verbatim; they just do not
        // choose the class.
        expect((err as NotFoundError).type).toBe("invalid_request_error");
        expect((err as NotFoundError).code).toBe("route_not_found");
        expect((err as NotFoundError).statusCode).toBe(404);
      },
    );
  });

  // ── money ─────────────────────────────────────────────────────────

  describe("money", () => {
    scenario("money.checkout_to_active", "checkout settles into an active subscription", async () => {
      const { price } = await makePlan(client, { amountCents: 4200 });
      await checkoutToActive(client, tenant, price.id);

      const subs = await client.subscriptions.list({ limit: 100 });
      const sub = subs.data.find((s) => s.price_id === price.id);
      expect(sub, "a subscription should exist for the settled checkout").toBeTruthy();
      expect(sub!.status).toBe("active");

      const payments = await client.payments.list({ limit: 100 });
      const paid = payments.data.find((p) => p.subscription_id === sub!.id);
      expect(paid, "the settled payment should be listed").toBeTruthy();
      expect(paid!.status).toBe("paid");
      expect(paid!.amount_cents).toBe(4200);
    });

    scenario(
      "money.payment_refund_eligibility",
      "expand=refund_eligibility says what a refund would do now",
      async () => {
        const { price } = await makePlan(client, { amountCents: 10_000 });
        await checkoutToActive(client, tenant, price.id);
        const subs = await client.subscriptions.list<{ id: string; price_id: string }>({
          limit: 100,
        });
        const sub = (subs.data ?? []).find((s) => s.price_id === price.id)!;
        const payments = await client.payments.list<{ id: string; subscription_id: string | null }>(
          { limit: 100 },
        );
        const payment = (payments.data ?? []).find((p) => p.subscription_id === sub.id)!;

        type Eligibility = {
          object: string;
          eligible: boolean;
          amount_cents: number;
          window_ends_at: number | null;
          reason: string | null;
        };
        const read = async () =>
          (
            await client.payments.retrieve<{ refund_eligibility: Eligibility }>(payment.id, {
              expand: ["refund_eligibility"],
            })
          ).refund_eligibility;

        const fresh = await read();
        expect(fresh.object).toBe("refund_eligibility");
        expect(fresh.eligible).toBe(true);
        expect(fresh.amount_cents).toBe(10_000);
        expect(typeof fresh.window_ends_at).toBe("number");
        expect(fresh.reason).toBeNull();

        await client.refunds.create({ payment_id: payment.id, amount_cents: 3000 });
        const after = await read();
        expect(after.eligible).toBe(true);
        expect(after.amount_cents).toBe(7000);

        // Retrieve-only: a list page would pay one query per row for it.
        await expect(
          client.payments.list({ expand: ["refund_eligibility"] }),
        ).rejects.toBeInstanceOf(InvalidRequestError);
      },
    );

    scenario("money.partial_refund", "a partial refund leaves the remainder refundable", async () => {
      const { price } = await makePlan(client, { amountCents: 10_000 });
      await checkoutToActive(client, tenant, price.id);

      const subs = await client.subscriptions.list({ limit: 100 });
      const sub = subs.data.find((s) => s.price_id === price.id)!;

      const payments = await client.payments.list({ limit: 100 });
      const payment = payments.data.find((p) => p.subscription_id === sub.id)!;

      const refund = await client.refunds.create<{ id: string; amount_cents: number }>({
        payment_id: payment.id,
        amount_cents: 3000,
        reason: "integration partial",
      });
      expect(refund.amount_cents).toBe(3000);

      const after = await client.payments.retrieve<{
        amount_refunded_cents: number;
        amount_refundable_cents: number;
      }>(payment.id);
      expect(after.amount_refunded_cents).toBe(3000);
      expect(after.amount_refundable_cents).toBe(7000);
    });

    scenario("money.over_refund_rejected", "refunding beyond the balance is rejected", async () => {
      const { price } = await makePlan(client, { amountCents: 5000 });
      await checkoutToActive(client, tenant, price.id);

      const subs = await client.subscriptions.list({ limit: 100 });
      const sub = subs.data.find((s) => s.price_id === price.id)!;
      const payments = await client.payments.list({ limit: 100 });
      const payment = payments.data.find((p) => p.subscription_id === sub.id)!;

      // The guard that stops BillKit paying out more than it took.
      await expect(
        client.refunds.create({ payment_id: payment.id, amount_cents: 5001 }),
      ).rejects.toBeInstanceOf(InvalidRequestError);
    });

    scenario("money.dispute_opened", "a chargeback opens a listable dispute", async () => {
      const { price } = await makePlan(client, { amountCents: 7700 });
      const { providerPaymentId } = await checkoutToActive(client, tenant, price.id);

      // Open the chargeback at the provider, then re-deliver the payment
      // webhook. The reconciler picks the transition up on that hop.
      await mollie.chargeback(providerPaymentId, "77.00", "fraudulent");
      await deliverMollieWebhook(tenant.mollieRouteId, providerPaymentId);

      const disputes = await client.disputes.list({ limit: 100 });
      expect(disputes.data.length).toBeGreaterThan(0);

      const dispute = disputes.data.find((x) => x.amount_cents === 7700);
      expect(dispute, "a dispute should exist for the charged-back payment").toBeTruthy();
      expect(dispute!.status).toBe("open");

      const fetched = await client.disputes.retrieve(dispute!.id);
      expect(fetched.id).toBe(dispute!.id);
      // An open dispute has not been reversed: the key is present and null.
      expect("reversed_at" in fetched).toBe(true);
      expect(fetched.reversed_at).toBeNull();
      expect("reversed" in fetched).toBe(false);

      // `status` takes a list.
      const open = await client.disputes.list({ status: ["open", "won"], limit: 100 });
      expect(open.data.map((x) => x.id)).toContain(dispute!.id);
    });

    scenario(
      "money.credit_note_for_refund",
      "a settled refund issues a retrievable credit note",
      async () => {
        const { price } = await makePlan(client, { amountCents: 6400 });
        const { providerPaymentId } = await checkoutToActive(client, tenant, price.id);

        const subs = await client.subscriptions.list({ limit: 100 });
        const sub = subs.data.find((s) => s.price_id === price.id)!;
        const payments = await client.payments.list({ limit: 100 });
        const payment = payments.data.find((p) => p.subscription_id === sub.id)!;

        const invoices = await client.invoices.list({ limit: 100 });
        const invoice = invoices.data.find((i) => i.payment_id === payment.id)!;
        expect(invoice, "the settled charge should have produced an invoice").toBeTruthy();

        const refund = await client.refunds.create<{ id: string; status: string }>({
          payment_id: payment.id,
          amount_cents: 6400,
        });
        expect(refund.status).toBe("pending");

        // Nothing yet: the refund is pending and may still fail, and a
        // gapless series cannot un-issue a number.
        const before = await client.creditNotes.list({
          invoice_id: invoice.id,
        });
        expect(before.data).toHaveLength(0);

        // Settle it at the provider, then re-deliver the payment webhook:
        // the same order every money spec here uses.
        await mollie.settleRefundsFor(providerPaymentId, "refunded");
        await deliverMollieWebhook(tenant.mollieRouteId, providerPaymentId);

        const notes = await client.creditNotes.list({ invoice_id: invoice.id });
        expect(notes.data).toHaveLength(1);
        const note = notes.data[0]!;
        expect(note.invoice_id).toBe(invoice.id);
        // Its own series, deliberately distinct from the invoice's: a tax
        // authority reads the two as different document classes.
        expect(note.number.startsWith("CN-")).toBe(true);
        expect(note.number).not.toBe(invoice.number);
        // The identity the whole document rests on.
        expect(note.subtotal_cents + note.tax_cents).toBe(note.total_cents);
        expect(note.total_cents).toBe(6400);

        const fetched = await client.creditNotes.retrieve<{ id: string; object: string }>(note.id);
        expect(fetched.id).toBe(note.id);
        expect(fetched.object).toBe("credit_note");
      },
    );

    scenario(
      "money.void_refused_on_paid_invoice",
      "voiding a paid invoice is a typed conflict",
      async () => {
        const { price } = await makePlan(client, { amountCents: 1900 });
        await checkoutToActive(client, tenant, price.id);

        const subs = await client.subscriptions.list({ limit: 100 });
        const sub = subs.data.find((s) => s.price_id === price.id)!;
        const invoices = await client.invoices.list({ limit: 100 });
        const invoice = invoices.data.find((i) => i.subscription_id === sub.id)!;
        expect(invoice.status).toBe("paid");

        // Not a limitation: the contract. Voiding claims the sale was never
        // owed, which is false once the money moved; the reversal there is a
        // credit note.
        await expect(client.invoices.void(invoice.id)).rejects.toBeInstanceOf(ConflictError);
        await client.invoices.void(invoice.id).catch((err: unknown) => {
          expect((err as { code?: string }).code).toBe("invoice_not_voidable");
        });
      },
    );
  });

  // ── usage ─────────────────────────────────────────────────────────

  describe("usage", () => {
    scenario(
      "usage.record_and_replay",
      "a usage record posts to a metered subscription and replays by key",
      async () => {
        const { price } = await makePlan(client, { amountCents: 5, usageType: "metered" });
        const sub = await activeSubscription(client, tenant, price.id);

        const key = idemKey();
        const record = await client.subscriptions.createUsageRecord<{
          id: string;
          object: string;
          subscription_id: string;
          quantity: number;
          invoice_id: string | null;
        }>(sub.id, { quantity: 42, metadata: { source: "node-it" } }, { idempotencyKey: key });
        expect(record.object).toBe("usage_record");
        expect(record.subscription_id).toBe(sub.id);
        expect(record.quantity).toBe(42);
        expect(record.invoice_id).toBeNull();

        // Replaying the same key must return the same record, not
        // double-count the usage: that is what makes at-least-once
        // reporting pipelines safe to retry.
        const replay = await client.subscriptions.createUsageRecord(
          sub.id,
          { quantity: 42, metadata: { source: "node-it" } },
          { idempotencyKey: key },
        );
        expect(replay.id).toBe(record.id);
      },
    );

    scenario(
      "usage.list_reconciliation",
      "invoice_id=pending returns the posted, not-yet-invoiced records",
      async () => {
        const { price } = await makePlan(client, { amountCents: 3, usageType: "metered" });
        const sub = await activeSubscription(client, tenant, price.id);

        const posted: string[] = [];
        for (const quantity of [10, 20, 30]) {
          const r = await client.subscriptions.createUsageRecord<{ id: string }>(sub.id, {
            quantity,
          });
          posted.push(r.id);
        }

        const pending = await client.subscriptions.listUsageRecords<{
          id: string;
          quantity: number;
          invoice_id: string | null;
        }>(sub.id, { invoice_id: "pending", limit: 100 });
        expect(pending.object).toBe("list");
        const ids = pending.data.map((r) => r.id);
        for (const id of posted) expect(ids).toContain(id);
        // Nothing pending may already claim an invoice.
        for (const r of pending.data) expect(r.invoice_id).toBeNull();
      },
    );

    scenario(
      "usage.non_metered_rejected",
      "posting usage to a licensed subscription is a 409 state_conflict",
      async () => {
        const { price } = await makePlan(client, { amountCents: 2500 });
        const sub = await activeSubscription(client, tenant, price.id);

        const err = await client.subscriptions
          .createUsageRecord(sub.id, { quantity: 1 })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ConflictError);
        expect((err as ConflictError).code).toBe("state_conflict");
      },
    );

    scenario(
      "usage.dedupe_identifier",
      "the same identifier under a different key returns the record on file",
      async () => {
        const { price } = await makePlan(client, { amountCents: 7, usageType: "metered" });
        const sub = await activeSubscription(client, tenant, price.id);

        const identifier = `job-${idemKey()}`;
        const first = await client.subscriptions.createUsageRecord(
          sub.id,
          { quantity: 9, identifier },
          { idempotencyKey: idemKey() },
        );
        // A DIFFERENT idempotency key, so the transport-level replay guard
        // cannot be what dedupes this. Only the natural key can.
        const second = await client.subscriptions.createUsageRecord(
          sub.id,
          { quantity: 9, identifier },
          { idempotencyKey: idemKey() },
        );
        expect(second.id).toBe(first.id);

        const pending = await client.subscriptions.listUsageRecords<{ id: string }>(sub.id, {
          invoice_id: "pending",
          limit: 100,
        });
        expect(pending.data.filter((r) => r.id === first.id)).toHaveLength(1);
      },
    );

    scenario(
      "usage.summary_forecast",
      "usage_summary says what the next close will bill",
      async () => {
        const { price } = await makePlan(client, { amountCents: 11, usageType: "metered" });
        const sub = await activeSubscription(client, tenant, price.id);
        for (const quantity of [100, 250]) {
          await client.subscriptions.createUsageRecord(sub.id, { quantity });
        }

        const summary = await client.subscriptions.retrieveUsageSummary<{
          object: string;
          subscription_id: string;
          pending_quantity: number;
          pending_record_count: number;
          net_cents: number;
          tax_cents: number;
          gross_cents: number;
          currency: string;
          will_charge: boolean;
          minimum_charge_cents: number;
        }>(sub.id);
        expect(summary.subscription_id).toBe(sub.id);
        expect(summary.pending_quantity).toBe(350);
        expect(summary.pending_record_count).toBe(2);
        // 350 units at 11 cents. The forecast and the close share one
        // predicate server-side, so this is the invoice, not an estimate.
        expect(summary.net_cents).toBe(3850);
        expect(summary.net_cents + summary.tax_cents).toBe(summary.gross_cents);
        expect(summary.will_charge).toBe(true);
      },
    );
  });

  // ── webhooks ──────────────────────────────────────────────────────

  describe("webhooks", () => {
    // Sign with the SDK's own algorithm so the round-trip proves the
    // documented wire format ("{t}." + rawBody, HMAC-SHA256, hex).
    async function sign(secret: string, body: string, ts: number): Promise<string> {
      const { createHmac } = await import("node:crypto");
      const mac = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
      return `t=${ts},v1=${mac}`;
    }

    const SECRET = "bkwhsec_integration_secret";
    const BODY = JSON.stringify({ id: "evt_1", type: "subscription.created" });

    scenario("webhooks.verify_roundtrip", "a correctly signed payload verifies", async () => {
      const ts = Math.floor(Date.now() / 1000);
      const event = await verifyWebhookSignature<{ id: string }>({
        payload: BODY,
        signatureHeader: await sign(SECRET, BODY, ts),
        secret: SECRET,
      });
      expect(event.id).toBe("evt_1");
    });

    scenario("webhooks.reject_tampered", "a mutated body fails verification", async () => {
      const ts = Math.floor(Date.now() / 1000);
      const header = await sign(SECRET, BODY, ts);
      await expect(
        verifyWebhookSignature({
          payload: BODY.replace("evt_1", "evt_2"),
          signatureHeader: header,
          secret: SECRET,
        }),
      ).rejects.toBeInstanceOf(WebhookVerificationError);
    });

    scenario("webhooks.reject_stale", "a timestamp outside tolerance fails verification", async () => {
      const stale = Math.floor(Date.now() / 1000) - 10_000;
      await expect(
        verifyWebhookSignature({
          payload: BODY,
          signatureHeader: await sign(SECRET, BODY, stale),
          secret: SECRET,
        }),
      ).rejects.toBeInstanceOf(WebhookVerificationError);
    });

    scenario(
      "webhooks.event_type_constants",
      "the exported event-type constants equal the live catalogue",
      async () => {
        const catalogue = await client.webhookEndpoints.listEventTypes<{
          data: string[];
          wildcard: string;
        }>();
        const live = catalogue.data.filter((t) => t !== catalogue.wildcard).sort();
        expect([...EVENT_TYPES].sort()).toEqual(live);
      },
    );
  });

  // ── methods ───────────────────────────────────────────────────────
  //
  // The two request surfaces take different method sets and this SDK
  // hand-copies both as TypeScript unions. A union that lags the server
  // is invisible at build time (the `(string & {})` tail keeps it
  // compiling), so it has to be checked against the running API.

  describe("methods", () => {
    /**
     * The vocabulary a *price* may offer. Mirrors the server's
     * `RecurringMethod`, which is also what this SDK's checkout
     * `payment_method` union spells out.
     */
    const RECURRING = ["creditcard", "directdebit", "ideal", "eps", "applepay", "paypal"] as const;
    /**
     * The subset that can actually be a checkout's `payment_method`, i.e. that
     * Mollie will mint a mandate from at `sequenceType=first`.
     *
     * `directdebit` is the one member of `RECURRING` missing here, and the
     * distinction is the whole point of this scenario: SEPA belongs in a
     * price's allowlist because it is what the renewals settle on, but it
     * can never be the FIRST charge: the mandate has to be minted by a
     * card, iDEAL, EPS, Apple Pay or PayPal payment before anything can be
     * collected over it.
     */
    const MANDATE_CREATING = ["creditcard", "ideal", "eps", "applepay", "paypal"] as const;
    /** Everything a single `sequenceType=oneoff` charge may use. */
    // Not directdebit: SEPA only collects over a mandate another method
    // minted, so the API refuses it on a one-off (asserted below).
    const ONE_SHOT = [
      ...RECURRING.filter((m) => m !== "directdebit"),
      "bancontact",
      "banktransfer",
    ] as const;

    async function freshBuyer(c: BillKit) {
      return c.customers.create<{ id: string }>({
        email: `method-${idemKey()}@sdk-it.example.com`,
        country_code: "AT",
      });
    }

    scenario(
      "methods.recurring_vocabulary",
      "checkout takes every mandate-minting method and refuses the one-off-only ones",
      async () => {
        const t = await provisionTenant("methods-recurring");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });
        const product = await c.products.create<{ id: string }>({ name: `Plan ${idemKey()}` });
        const price = await c.prices.create<{ id: string }>({
          product_id: product.id,
          amount_cents: 2500,
          currency: "EUR",
          interval: "month",
          // The allowlist has to name them too, or the refusal below is the
          // price's and not the vocabulary's.
          payment_methods: [...RECURRING],
        });

        const startCheckout = async (method: string) => {
          // A customer each: an in-flight initial_checkout is guarded per
          // customer, so reusing one would fail the second method for a
          // reason that has nothing to do with its name.
          const buyer = await freshBuyer(c);
          return c.checkoutSessions.create<{ id: string }>({
            customer_id: buyer.id,
            price_id: price.id,
            payment_method: method,
            success_url: "https://merchant.example.com/ok",
            cancel_url: "https://merchant.example.com/cancel",
          });
        };

        for (const method of MANDATE_CREATING) {
          const session = await startCheckout(method);
          expect(session.id, `${method} should start a checkout`).toBeTruthy();
        }

        // Two different refusals, and they come from two different layers.
        //
        // `directdebit` passes the request literal (it IS a RecurringMethod,
        // and the price above offers it) and is refused by the service,
        // because SEPA is what renewals settle on rather than something a
        // buyer can pay with first.
        //
        // `bancontact` and `banktransfer` never reach the service: neither is
        // in `RecurringMethod` at all, so the schema rejects them. Mollie
        // refuses banktransfer outright anyway ("The payment method does not
        // support sequence type").
        //
        // Both surface as the same exception, which is the contract this
        // asserts; the reasons differ and are worth knowing when one fires.
        for (const method of ["directdebit", "bancontact", "banktransfer"]) {
          const err = await startCheckout(method).catch((e: unknown) => e);
          expect(err, `${method} must not start a subscription`).toBeInstanceOf(
            InvalidRequestError,
          );
        }
      },
    );

    scenario(
      "methods.one_shot_vocabulary",
      "a one-off charge takes every method, banktransfer included, and refuses directdebit and giropay",
      async () => {
        const t = await provisionTenant("methods-oneshot");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });

        for (const method of ONE_SHOT) {
          const buyer = await freshBuyer(c);
          const charge = await c.oneShotPayments.create({
            customer_id: buyer.id,
            amount_cents: 2500,
            currency: "EUR",
            payment_method: method,
            success_url: "https://merchant.example.com/ok",
          });
          expect(charge.id, `${method} should take a one-off charge`).toBeTruthy();
          expect(charge.payment_method).toBe(method);
        }

        // directdebit only collects renewals over a mandate another method
        // minted; giropay shut down at the end of 2024. Both refusals are
        // part of the contract, which is why they are asserted rather than
        // just omitted.
        for (const method of ["directdebit", "giropay"]) {
          const buyer = await freshBuyer(c);
          const err = await c.oneShotPayments
            .create({
              customer_id: buyer.id,
              amount_cents: 2500,
              currency: "EUR",
              payment_method: method,
              success_url: "https://merchant.example.com/ok",
            })
            .catch((e: unknown) => e);
          expect(err, `${method} must not take a one-off charge`).toBeInstanceOf(InvalidRequestError);
        }
      },
    );

    scenario(
      "methods.banktransfer_settles_in_days",
      "a bank transfer is held open for a fortnight, so pending is not failure",
      async () => {
        const t = await provisionTenant("methods-banktransfer");
        const c = new BillKit({ apiKey: t.apiKey, baseUrl: BASE_URL });

        const make = async (method: string) => {
          const buyer = await freshBuyer(c);
          return c.oneShotPayments.create<{ expires_at: number }>({
            customer_id: buyer.id,
            amount_cents: 2500,
            currency: "EUR",
            payment_method: method,
            success_url: "https://merchant.example.com/ok",
          });
        };

        const card = await make("creditcard");
        const transfer = await make("banktransfer");

        // Relative, not absolute: the window is copied from the provider's
        // own answer rather than invented by BillKit, so pinning an exact
        // number would assert the fake's arithmetic instead of the
        // behaviour an integrator has to plan for.
        expect(transfer.expires_at).toBeGreaterThan(card.expires_at);
        const days = (transfer.expires_at - Math.floor(Date.now() / 1000)) / 86_400;
        expect(days, "a bank transfer stays open for days, not minutes").toBeGreaterThan(5);
      },
    );
  });

  // ── parity gate ───────────────────────────────────────────────────

  afterAll(() => {
    assertManifestCoverage();
  });
});
