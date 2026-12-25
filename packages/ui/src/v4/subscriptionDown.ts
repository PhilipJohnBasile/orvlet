// Subscription-down flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks
// session and subscription state; no pane state is written.
import { isSubscriptionDown } from "@/v4/autoReconnect.js";

export interface SubscriptionDownInput {
  sessionId: string | null;
  state: { status: Parameters<typeof isSubscriptionDown>[0]; lastError: string | null | undefined };
}

export function resolveSubscriptionDown({ sessionId, state }: SubscriptionDownInput) {
  const subscriptionDown = sessionId !== null && isSubscriptionDown(state.status, state.lastError);
  return { subscriptionDown };
}
