import type { ReviewedAction, Senders } from "../shared/reviewed-actions.mts";

/** A receipt means the provider accepted the request. An ambiguous response is never retried. */
export type Delivery = { state: "sent"; receiptId: string } | { state: "failed" | "unknown" | "external" };
export type ExternalDelivery = {
  senders: Senders;
  deliver: (action: ReviewedAction) => Promise<Delivery>;
};

/** Optional, explicitly configured gateway transports. No account data comes from the Bot. */
export function externalDelivery(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch): ExternalDelivery {
  const { THREEBOT_RESEND_API_KEY: key, THREEBOT_MAIL_FROM: email,
    THREEBOT_TWILIO_ACCOUNT_SID: account, THREEBOT_TWILIO_AUTH_TOKEN: token, THREEBOT_SMS_FROM: sms } = env;
  const senders = {
    email: key && email ? email : null,
    sms: account && /^AC[\da-f]{32}$/i.test(account) && token && sms ? sms : null,
  };

  async function deliver(action: ReviewedAction): Promise<Delivery> {
    const draft = action.content;
    if (draft.kind === "bot" || action.sender !== senders[draft.kind]) return { state: "failed" };
    if (!action.sender) return { state: "external" };
    const options = { method: "POST", redirect: "error", signal: AbortSignal.timeout(25_000) } as const;
    const response = draft.kind === "email"
      ? await request("https://api.resend.com/emails", {
        ...options,
        headers: { authorization: "Bearer " + key, "content-type": "application/json", "idempotency-key": action.id + "/" + action.revision },
        body: JSON.stringify({ from: action.sender, to: draft.to.split(", "), ...(draft.cc ? { cc: draft.cc.split(", ") } : {}),
          subject: draft.subject, text: draft.text }),
      })
      : await request("https://api.twilio.com/2010-04-01/Accounts/" + account + "/Messages.json", {
        ...options,
        headers: { authorization: "Basic " + Buffer.from(account + ":" + token).toString("base64") },
        body: new URLSearchParams({ From: action.sender, To: draft.to, Body: draft.text }),
      });
    if ([400, 401, 403, 404, 413, 422, 429].includes(response.status)) return { state: "failed" };
    if (!response.ok) return { state: "unknown" };
    const result = await response.json() as { id?: unknown; sid?: unknown; status?: string };
    if (result?.status === "failed" || result?.status === "undelivered") return { state: "failed" };
    const receiptId = draft.kind === "email" ? result?.id : result?.sid;
    return typeof receiptId === "string" && receiptId.length > 0 && receiptId.length <= 128
      ? { state: "sent", receiptId } : { state: "unknown" };
  }
  return { senders, deliver };
}
