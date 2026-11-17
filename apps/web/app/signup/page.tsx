import type { Metadata } from "next";
import { CodeFlow } from "../../components/CodeFlow";

export const metadata: Metadata = { title: "Sign up · Settle" };

export default function SignUp() {
  return <CodeFlow mode="signup" />;
}
