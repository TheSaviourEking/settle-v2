// web-push 4 ships no types, and @types/web-push describes 3.x. This covers the one call we make.
declare module "web-push" {
  export function generateRequestDetails(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options: {
      vapidDetails: { subject: string; publicKey: string; privateKey: string };
      TTL: number;
      urgency: "very-low" | "low" | "normal" | "high";
      topic: string;
    },
  ): { method: "POST"; endpoint: string; headers: Record<string, string | number>; body: Buffer };
}
