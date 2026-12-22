import { receiptCard } from "../../../../lib/meta";
import { ogResponse } from "../../../../lib/og";
import { SERIAL } from "../../../../lib/pay";
import { getReceipt } from "../../../../lib/server";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ serial: string }> }): Promise<Response> {
  const serial = (await params).serial.toUpperCase();
  return ogResponse(async (signal) => {
    if (!SERIAL.test(serial)) return null;
    const receipt = await getReceipt(serial, signal);
    return receipt && receiptCard(receipt);
  });
}
