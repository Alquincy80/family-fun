// Direct PayPal Checkout for Family Fun — Orders API v2, redirect flow.
//
// Stripe does not offer PayPal to US businesses, so PayPal runs beside
// Stripe here. Live payments only happen when PAYPAL_CLIENT_ID and
// PAYPAL_CLIENT_SECRET are set in Render (Environment variables — never
// in chat, never in git). PAYPAL_ENV=sandbox points at PayPal's sandbox;
// anything else uses the live API.
//
// POINTS ARE NEVER FOR SALE: same catalog as Stripe — perks only.

import { PRODUCTS, type ProductId } from "./stripe";

export function isPayPalConfigured(): boolean {
  return Boolean(
    process.env.PAYPAL_CLIENT_ID?.trim() &&
      process.env.PAYPAL_CLIENT_SECRET?.trim(),
  );
}

function apiBase(): string {
  return process.env.PAYPAL_ENV?.trim().toLowerCase() === "sandbox"
    ? "https://api-m.sandbox.paypal.com"
    : "https://api-m.paypal.com";
}

let cachedToken: { value: string; expiresAt: number } | null = null;

async function accessToken(): Promise<string> {
  const clientId = process.env.PAYPAL_CLIENT_ID?.trim();
  const secret = process.env.PAYPAL_CLIENT_SECRET?.trim();
  if (!clientId || !secret) throw new Error("PayPal is not configured.");
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.value;
  }
  const res = await fetch(`${apiBase()}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error(`PayPal auth failed (${res.status}).`);
  const data = (await res.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) throw new Error("PayPal auth returned no token.");
  cachedToken = {
    value: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return cachedToken.value;
}

async function paypalFetch(
  path: string,
  init: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = await accessToken();
  const res = await fetch(`${apiBase()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { status: res.status, body };
}

export async function createPayPalOrder(args: {
  accountId: number;
  product: ProductId;
  origin: string;
}): Promise<string> {
  const product = PRODUCTS[args.product];
  const { status, body } = await paypalFetch("/v2/checkout/orders", {
    method: "POST",
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: {
            currency_code: "USD",
            value: (product.amountCents / 100).toFixed(2),
          },
          custom_id: `${args.accountId}:${args.product}`,
          description: product.name,
        },
      ],
      application_context: {
        brand_name: "Family Fun",
        user_action: "PAY_NOW",
        shipping_preference: "NO_SHIPPING",
        return_url: `${args.origin}/?paypal=success`,
        cancel_url: `${args.origin}/?paypal=cancelled`,
      },
    }),
  });
  if (status !== 201) {
    throw new Error(`PayPal order create failed (${status}).`);
  }
  const links = (body.links ?? []) as Array<{ rel?: string; href?: string }>;
  const approve = links.find((l) => l.rel === "approve")?.href;
  if (!approve) throw new Error("PayPal did not return an approval link.");
  return approve;
}

export interface VerifiedPayPalOrder {
  product: ProductId;
  accountId: number;
  amountCents: number;
  captureId: string;
}

function verifyOrderBody(body: Record<string, unknown>): VerifiedPayPalOrder {
  if (body.status !== "COMPLETED") {
    throw new Error("That PayPal payment has not completed yet.");
  }
  const units = (body.purchase_units ?? []) as Array<
    Record<string, unknown>
  >;
  const unit = units[0];
  const customId = typeof unit?.custom_id === "string" ? unit.custom_id : "";
  const [accountPart, productPart] = customId.split(":");
  const accountId = Number(accountPart ?? "");
  const product = productPart as ProductId | undefined;
  if (!product || !(product in PRODUCTS)) {
    throw new Error("That PayPal payment is not for a Family Fun product.");
  }
  if (!Number.isInteger(accountId) || accountId <= 0) {
    throw new Error("That PayPal payment is not tied to a player account.");
  }
  const payments = (unit?.payments ?? {}) as Record<string, unknown>;
  const captures = (payments.captures ?? []) as Array<
    Record<string, unknown>
  >;
  const capture = captures.find((c) => c.status === "COMPLETED") ?? captures[0];
  if (!capture || capture.status !== "COMPLETED") {
    throw new Error("That PayPal payment has not completed yet.");
  }
  const amount = (capture.amount ?? {}) as Record<string, unknown>;
  if (amount.currency_code !== "USD") {
    throw new Error("That PayPal payment is not in USD.");
  }
  const amountCents = Math.round(Number(amount.value ?? "") * 100);
  if (amountCents !== PRODUCTS[product].amountCents) {
    throw new Error("That PayPal payment amount does not match the product.");
  }
  return {
    product,
    accountId,
    amountCents,
    captureId: typeof capture.id === "string" ? capture.id : "",
  };
}

export async function capturePayPalOrder(
  orderId: string,
): Promise<VerifiedPayPalOrder> {
  const { status, body } = await paypalFetch(
    `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    { method: "POST", body: "{}" },
  );
  if (status === 201 || status === 200) {
    return verifyOrderBody(body);
  }
  // Already captured (e.g. the player refreshed): read the order back
  // and verify it instead of failing.
  const details = (body.details ?? []) as Array<{ issue?: string }>;
  if (
    status === 422 &&
    details.some((d) => d.issue === "ORDER_ALREADY_CAPTURED")
  ) {
    const got = await paypalFetch(
      `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
      { method: "GET" },
    );
    if (got.status === 200) return verifyOrderBody(got.body);
  }
  throw new Error(`PayPal capture failed (${status}).`);
}
