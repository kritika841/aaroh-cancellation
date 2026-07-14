/**
 * CancelOrderButton.jsx
 * Target: purchase.thank-you.block.render
 *
 * Renders a "Cancel Order" button on the Shopify Thank You / Order Status page.
 * - Reads the order ID from the OrderConfirmation API.
 * - Shows a live countdown (order can be cancelled for 60 minutes from page load).
 * - Hides itself once 60 minutes have elapsed.
 * - On click: gets a session token, POSTs to the app backend to cancel the order.
 * - Shows success or error states.
 *
 * ⚠️  OPEN QUESTION — APP URL:
 *     Replace __APP_URL__ with the actual deployed HTTPS URL of the app backend
 *     (e.g. https://aaroh-cancellation.fly.dev).
 *     This CANNOT be localhost — it must be a public HTTPS endpoint.
 *     Update this constant and re-deploy (`shopify app deploy`) after setting it.
 *
 * NOTE on createdAt:
 *     The checkout extension OrderConfirmation API does NOT expose createdAt/processedAt.
 *     The countdown is based on the time the Thank You page loaded (i.e., just after
 *     order placement). The server enforces the real 1-hour check from order.createdAt.
 *     This means: if a customer lands on the page late (e.g. via email link), the button
 *     may briefly appear but the backend will reject the request correctly.
 */

import { useState, useEffect, useCallback } from "react";
import {
  useApi,
  useSessionToken,
  reactExtension,
  BlockStack,
  Text,
  Button,
  Banner,
  InlineStack,
  Icon,
} from "@shopify/ui-extensions-react/checkout";

// ─────────────────────────────────────────────────────────────────────────────
// ⚠️  Replace this with your deployed app's public HTTPS URL before going live
// ─────────────────────────────────────────────────────────────────────────────
const APP_URL = "https://aaroh-cancellation.onrender.com";
const CANCEL_ENDPOINT = `${APP_URL}/api/cancel-order`;

const ONE_HOUR_MS = 60 * 60 * 1000;

export default reactExtension(
  "purchase.thank-you.block.render",
  () => <CancelOrderButton />,
);

function CancelOrderButton() {
  const api = useApi();
  const sessionToken = useSessionToken();

  // Order ID from the OrderConfirmation API
  const orderId = api.orderConfirmation?.current?.order?.id;

  // Page load time — used as the countdown start
  const [pageLoadTime] = useState(() => Date.now());

  // Time remaining in ms
  const [timeRemainingMs, setTimeRemainingMs] = useState(
    () => ONE_HOUR_MS - (Date.now() - Date.now()), // starts at ONE_HOUR_MS
  );

  // UI state
  const [isCancelling, setIsCancelling] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);

  // ── Countdown timer ──────────────────────────────────────────────────────
  useEffect(() => {
    const update = () => {
      const elapsed = Date.now() - pageLoadTime;
      const remaining = ONE_HOUR_MS - elapsed;
      setTimeRemainingMs(remaining);
    };

    update(); // immediate first tick
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [pageLoadTime]);

  // ── Don't render if window expired ──────────────────────────────────────
  if (timeRemainingMs <= 0) {
    return null; // Hide the block entirely once 60 minutes have passed
  }

  // ── Format countdown ─────────────────────────────────────────────────────
  const totalSeconds = Math.max(0, Math.floor(timeRemainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const countdownText = `${minutes}:${String(seconds).padStart(2, "0")}`;

  // ── Cancel handler ───────────────────────────────────────────────────────
  const handleCancel = useCallback(async () => {
    if (!orderId) {
      setErrorMessage("Unable to identify your order. Please contact support.");
      return;
    }

    setIsCancelling(true);
    setErrorMessage(null);

    try {
      // Get a signed session token from Shopify
      const token = await sessionToken.get();

      const response = await fetch(CANCEL_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ orderId }),
      });

      let data;
      try {
        data = await response.json();
      } catch {
        data = {};
      }

      if (!response.ok || !data.success) {
        const msg =
          data.error ||
          `Request failed (HTTP ${response.status}). Please try again or contact support.`;
        setErrorMessage(msg);
      } else {
        setCancelled(true);
      }
    } catch (err) {
      console.error("[cancel-order-button] fetch error:", err);
      setErrorMessage(
        "A network error occurred. Please check your connection and try again.",
      );
    } finally {
      setIsCancelling(false);
    }
  }, [orderId, sessionToken]);

  // ── Success state ────────────────────────────────────────────────────────
  if (cancelled) {
    return (
      <BlockStack spacing="base">
        <Banner status="success">
          <Text>
            Your order has been cancelled. No payment was collected.
          </Text>
        </Banner>
      </BlockStack>
    );
  }

  // ── Default render ───────────────────────────────────────────────────────
  return (
    <BlockStack spacing="base">
      {errorMessage && (
        <Banner status="critical">
          <Text>{errorMessage}</Text>
        </Banner>
      )}

      <InlineStack spacing="base" blockAlignment="center">
        <Button
          kind="secondary"
          onPress={handleCancel}
          loading={isCancelling}
          disabled={isCancelling}
          id="cancel-order-btn"
        >
          Cancel this order
        </Button>
        <Text appearance="subdued" size="small">
          You can cancel this order for the next {countdownText}
        </Text>
      </InlineStack>
    </BlockStack>
  );
}
