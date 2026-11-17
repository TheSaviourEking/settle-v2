import type { Metadata } from "next";
import { CodeFlow } from "../../components/CodeFlow";

export const metadata: Metadata = { title: "Sign in · Settle" };

export default function SignIn() {
  return <CodeFlow mode="signin" />;
}
