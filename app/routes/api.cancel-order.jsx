/**
 * api.cancel-order.jsx
 *
 * POST /api/cancel-order
 *
 * Accepts { orderId } in the request body.
 * Verifies the Shopify checkout session token from the Authorization header.
 * Validates the order (exists, not cancelled, within 1 hour, not fulfilled).
 * Calls the Shopify Admin GraphQL orderCancel mutation.
 * Returns { success: true } or { error: "..." }.
 *
 * Called from the cancel-order-button checkout UI extension on the Thank You page.
 * Store: Aaroh (k21a71-xk.myshopify.com) — COD only, no refund logic.
 */

import { jwtVerify } from "jose";

// ─── CORS helpers ────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

function corsResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function jsonOk(data) {
  return corsResponse(JSON.stringify(data), 200);
}

function jsonError(message, status) {
  return corsResponse(JSON.stringify({ error: message }), status);
}

// ─── Session token verification ───────────────────────────────────────────────

/**
 * Verifies the Shopify checkout extension session token (JWT, HS256).
 *
 * Checkout extension tokens are signed with the app's SHOPIFY_API_SECRET.
 * Claims we check:
 *   - exp  : token must not be expired (jose checks automatically)
 *   - aud  : must contain the app's API key (SHOPIFY_API_KEY)
 *   - dest : must contain the store domain
 *
 * Reference:
 *   https://shopify.dev/docs/api/checkout-ui-extensions/latest/target-apis/platform-apis/session-token-api
 *   https://shopify.dev/docs/apps/auth/session-tokens/app-bridge-session-tokens
 */
async function verifySessionToken(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new Error("Missing or malformed Authorization header");
  }

  const token = authHeader.slice(7); // strip "Bearer "
  const secret = process.env.SHOPIFY_API_SECRET;
  const apiKey = process.env.SHOPIFY_API_KEY;
  const storeDomain = process.env.STORE_DOMAIN;

  if (!secret) throw new Error("SHOPIFY_API_SECRET not configured");
  if (!apiKey) throw new Error("SHOPIFY_API_KEY not configured");
  if (!storeDomain) throw new Error("STORE_DOMAIN not configured");

  // jose requires the secret as a Uint8Array for HMAC verification
  const secretBytes = new TextEncoder().encode(secret);

  const { payload } = await jwtVerify(token, secretBytes, {
    algorithms: ["HS256"],
  });

  // Validate audience — must include the app's API key
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(apiKey)) {
    throw new Error(
      `Token audience mismatch: got [${aud.join(", ")}], expected ${apiKey}`,
    );
  }

  // Validate destination — must reference this store
  const dest = payload.dest || payload.iss || "";
  if (!dest.includes(storeDomain)) {
    throw new Error(
      `Token destination mismatch: got ${dest}, expected domain containing ${storeDomain}`,
    );
  }

  return payload;
}

// ─── GID normalisation ────────────────────────────────────────────────────────

function toOrderGid(rawId) {
  if (!rawId) throw new Error("orderId is required");
  const s = String(rawId);
  if (s.startsWith("gid://shopify/Order/")) return s;
  // Numeric ID
  if (/^\d+$/.test(s)) return `gid://shopify/Order/${s}`;
  throw new Error(`Cannot parse orderId: ${s}`);
}

// ─── Admin GraphQL helper ─────────────────────────────────────────────────────

const API_VERSION = "2026-07"; // Latest stable as of July 2026 (ApiVersion.July26)

async function adminGraphql(query, variables = {}) {
  const domain = process.env.STORE_DOMAIN;
  const token = process.env.ADMIN_API_TOKEN;

  if (!domain) throw new Error("STORE_DOMAIN env var not set");
  if (!token) throw new Error("ADMIN_API_TOKEN env var not set");

  const url = `https://${domain}/admin/api/${API_VERSION}/graphql.json`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": token,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Shopify Admin API HTTP ${response.status}: ${text.slice(0, 200)}`,
    );
  }

  const json = await response.json();

  if (json.errors && json.errors.length > 0) {
    const msgs = json.errors.map((e) => e.message).join("; ");
    throw new Error(`GraphQL errors: ${msgs}`);
  }

  return json.data;
}

// ─── Main action ──────────────────────────────────────────────────────────────

// React Router uses `action` for non-GET requests and `loader` for GET.
// This route is API-only (no UI), so we only export `action`.
export const action = async ({ request }) => {
  // ── Handle CORS preflight ──
  if (request.method === "OPTIONS") {
    return corsResponse(null, 200);
  }

  // ── Only accept POST ──
  if (request.method !== "POST") {
    return jsonError("Method not allowed", 405);
  }

  // ── Step 3: Verify session token FIRST ──
  try {
    await verifySessionToken(request.headers.get("Authorization"));
  } catch (err) {
    console.error("[cancel-order] Session token verification failed:", err.message);
    return jsonError("Unauthorized: " + err.message, 401);
  }

  // ── Parse body ──
  let orderId;
  try {
    const body = await request.json();
    orderId = body.orderId;
  } catch {
    return jsonError("Invalid JSON body", 400);
  }

  // ── Normalize orderId to GID ──
  let orderGid;
  try {
    orderGid = toOrderGid(orderId);
  } catch (err) {
    return jsonError(err.message, 400);
  }

  // ── Query order from Shopify ──
  let order;
  try {
    const data = await adminGraphql(
      `#graphql
      query GetOrderForCancellation($id: ID!) {
        order(id: $id) {
          id
          createdAt
          cancelledAt
          displayFulfillmentStatus
        }
      }`,
      { id: orderGid },
    );
    order = data?.order;
  } catch (err) {
    console.error("[cancel-order] Order query failed:", err);
    return jsonError("Failed to retrieve order: " + err.message, 500);
  }

  // ── Validation 1: Order exists ──
  if (!order) {
    return jsonError("Order not found", 404);
  }

  // ── Validation 2: Not already cancelled ──
  if (order.cancelledAt) {
    return jsonError("Order is already cancelled", 400);
  }

  // ── Validation 3: Within 1-hour window ──
  const createdAt = new Date(order.createdAt);
  const now = new Date();
  const elapsedMs = now - createdAt;
  const ONE_HOUR_MS = 60 * 60 * 1000;

  if (elapsedMs > ONE_HOUR_MS) {
    return jsonError("Cancellation window expired (orders can only be cancelled within 1 hour of placement)", 400);
  }

  // ── Validation 4: Not being fulfilled ──
  // Shopify returns UNFULFILLED when no fulfillment has started, null for some legacy orders.
  const fulfillmentStatus = order.displayFulfillmentStatus;
  if (
    fulfillmentStatus !== "UNFULFILLED" &&
    fulfillmentStatus !== null &&
    fulfillmentStatus !== undefined
  ) {
    return jsonError(
      `Order already being fulfilled (status: ${fulfillmentStatus}), cannot cancel`,
      400,
    );
  }

  // ── Call orderCancel mutation ──
  // NOTE on API changes:
  //   - In API version 2025-07+, the `refund` boolean was replaced by `refundMethod`.
  //   - For a COD store with no refund needed, we intentionally omit `refundMethod`.
  //   - `restock: true` returns inventory to stock.
  //   - `notifyCustomer: false` — no payment notification (COD).
  //     Set to true if you want Shopify to send a cancellation email.
  try {
    const cancelData = await adminGraphql(
      `#graphql
      mutation CancelOrder($orderId: ID!) {
        orderCancel(
          orderId: $orderId
          reason: CUSTOMER
          restock: true
          notifyCustomer: false
          staffNote: "Customer-requested cancellation via Thank You page (within 1-hour window)"
        ) {
          orderCancelUserErrors {
            field
            message
            code
          }
          job {
            id
            done
          }
        }
      }`,
      { orderId: orderGid },
    );

    const userErrors = cancelData?.orderCancel?.orderCancelUserErrors ?? [];
    if (userErrors.length > 0) {
      const msg = userErrors.map((e) => `${e.field}: ${e.message}`).join("; ");
      console.error("[cancel-order] orderCancel userErrors:", msg);
      return jsonError("Cancellation failed: " + msg, 400);
    }
  } catch (err) {
    console.error("[cancel-order] orderCancel mutation failed:", err);
    return jsonError("Cancellation failed: " + err.message, 500);
  }

  return jsonOk({ success: true });
};

// loader handles GET — return 405 for any GET to this API route
export const loader = async ({ request }) => {
  if (request.method === "OPTIONS") {
    return corsResponse(null, 200);
  }
  return jsonError("Method not allowed", 405);
};
