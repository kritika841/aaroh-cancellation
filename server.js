import express from "express";
import cors from "cors";
import { jwtVerify } from "jose";

const app = express();

// Enable CORS for all routes (important for checkout UI extensions)
app.use(cors());

// Parse JSON bodies
app.use(express.json());

// ─── Session token verification ───────────────────────────────────────────────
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
      `Token audience mismatch: got [${aud.join(", ")}], expected ${apiKey}`
    );
  }

  // Validate destination — must reference this store
  const dest = payload.dest || payload.iss || "";
  if (!dest.includes(storeDomain)) {
    throw new Error(
      `Token destination mismatch: got ${dest}, expected domain containing ${storeDomain}`
    );
  }

  return payload;
}

// ─── GID normalisation ────────────────────────────────────────────────────────
function toOrderGid(rawId) {
  if (!rawId) throw new Error("orderId is required");
  const s = String(rawId);
  
  // Extract just the trailing numeric ID regardless of the GID format
  const numericId = s.split('/').pop();
  
  if (!/^\d+$/.test(numericId)) {
    throw new Error(`Cannot parse numeric ID from orderId: ${s}`);
  }
  
  return `gid://shopify/Order/${numericId}`;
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
      `Shopify Admin API HTTP ${response.status}: ${text.slice(0, 200)}`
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
app.post("/api/cancel-order", async (req, res) => {
  // ── Step 1: Verify session token ──
  try {
    await verifySessionToken(req.headers.authorization);
  } catch (err) {
    console.error("[cancel-order] Session token verification failed:", err.message);
    return res.status(401).json({ error: "Unauthorized: " + err.message });
  }

  // ── Parse body ──
  const orderId = req.body?.orderId;
  if (!orderId) {
    return res.status(400).json({ error: "Missing orderId" });
  }

  // ── Normalize orderId to GID ──
  let orderGid;
  try {
    orderGid = toOrderGid(orderId);
  } catch (err) {
    return res.status(400).json({ error: err.message });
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
      { id: orderGid }
    );
    order = data?.order;
  } catch (err) {
    console.error("[cancel-order] Order query failed:", err);
    return res.status(500).json({ error: "Failed to retrieve order: " + err.message });
  }

  // ── Validation 1: Order exists ──
  if (!order) {
    return res.status(404).json({ error: "Order not found" });
  }

  // ── Add "cancellation" tag to indicate an attempt ──
  try {
    await adminGraphql(
      `#graphql
      mutation addCancellationTag($id: ID!, $tags: [String!]!) {
        tagsAdd(id: $id, tags: $tags) {
          userErrors {
            field
            message
          }
        }
      }`,
      { id: orderGid, tags: ["cancellation"] }
    );
  } catch (err) {
    console.error("[cancel-order] Failed to add cancellation tag:", err);
    // Proceed even if tagging fails
  }

  // ── Validation 2: Not already cancelled ──
  if (order.cancelledAt) {
    return res.status(400).json({ error: "Order is already cancelled" });
  }

  // ── Validation 3: Within 1-hour window ──
  const createdAt = new Date(order.createdAt);
  const now = new Date();
  const elapsedMs = now - createdAt;
  const ONE_HOUR_MS = 60 * 60 * 1000;

  if (elapsedMs > ONE_HOUR_MS) {
    return res.status(400).json({
      error: "Cancellation window expired (orders can only be cancelled within 1 hour of placement)",
    });
  }

  // ── Validation 4: Not being fulfilled ──
  // Shopify returns UNFULFILLED when no fulfillment has started, null for some legacy orders.
  const fulfillmentStatus = order.displayFulfillmentStatus;
  if (
    fulfillmentStatus !== "UNFULFILLED" &&
    fulfillmentStatus !== null &&
    fulfillmentStatus !== undefined
  ) {
    return res.status(400).json({
      error: `Order already being fulfilled (status: ${fulfillmentStatus}), cannot cancel`,
    });
  }

  // ── Call orderCancel mutation ──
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
      { orderId: orderGid }
    );

    const userErrors = cancelData?.orderCancel?.orderCancelUserErrors ?? [];
    if (userErrors.length > 0) {
      const msg = userErrors.map((e) => `${e.field}: ${e.message}`).join("; ");
      console.error("[cancel-order] orderCancel userErrors:", msg);
      return res.status(400).json({ error: "Cancellation failed: " + msg });
    }
  } catch (err) {
    console.error("[cancel-order] orderCancel mutation failed:", err);
    return res.status(500).json({ error: "Cancellation failed: " + err.message });
  }

  return res.json({ success: true });
});

// ─── Minimal stub routes for required Shopify webhooks ────────────────────────
app.post("/webhooks/app/uninstalled", (req, res) => {
  // Stub for app uninstalled webhook
  console.log("Received app/uninstalled webhook.");
  res.sendStatus(200);
});

app.post("/webhooks/app/scopes_update", (req, res) => {
  // Stub for scopes_update webhook
  console.log("Received app/scopes_update webhook.");
  res.sendStatus(200);
});

// Start the server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
